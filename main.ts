// Pump.fun paper-trading bot for agent-fun/replay/v2 (make.fun pumpfun-replay/v2).
//
// Two small, deliberately selective sleeves, both pure functions of the batch stream
// (no clock, no randomness, no network, no I/O beyond the protocol shim):
//
// 1. Early sleeve: in a coin's first 3 slots, buy a tiny stake only when the curve
//    already holds real SOL, the creator put in a meaningful dev buy in the create
//    slot, at most 3 other wallets have bought, and the creator has not sold.
//    Exit fast: take profit, stop loss, creator sells, or a 10-slot time stop.
//    Most launches die; this sleeve only rents a cheap option on the few that run.
//
// 2. Completion sleeve: a mature curve (age >= 40 slots) holding 44-71 SOL of real
//    reserve is most of the way to bonding-curve completion (~85 SOL). Buy up to the
//    per-reply cap (1% of real reserve) and ride the last leg with a take profit,
//    stop loss, trailing stop, creator-sell and flow-fade exits, and a time stop.
//    No averaging up: adds at the top were the single most expensive mistake in
//    local replay testing.
//
// Guardrail pacing: the run needs a >= 0.01 SOL round trip on at least 20 coins.
// If completed plus open round trips fall behind a pace that reaches 23 by hour 5
// of block time, buy 0.012 SOL of the most liquid recently-traded curve and sell
// it as soon as it lands. In practice the two sleeves trade far more than that,
// so probes are only insurance for a quiet final window.
//
// Sizing is small against the 10 SOL paper capital (max ~0.7 SOL in one coin,
// 5 positions max by harness cap): on the kit's 24h dev window every house pilot
// loses money, so the design goal is a near-zero bleed with right-tail capture,
// not maximum exposure. Parameters were chosen from a neighbourhood that was
// stable across the four 6-hour quarters of the dev window, not a single optimum.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const P = {
  // early sleeve
  eMaxAge: 3,
  eMinRqSol: 2.0,
  eMaxRqSol: 14,
  eMaxBuyers: 3,
  eMinDevBuySol: 0.6,
  eMaxDevBuySol: 2.5,
  eStakeSol: 0.05,
  eTp: 0.28,
  eSl: 0.16,
  eMaxHold: 10,
  // completion sleeve
  cMinAge: 40,
  cMinRqSol: 44,
  cMaxRqSol: 71,
  cInitialSol: 0.68,
  cTp: 0.32,
  cSl: 0.17,
  cTrailArm: 0.25,
  cTrail: 0.18,
  cMaxHold: 110,
  cFadeNetSol: -2.5,
  // shared
  feeRate: 0.0125, // protocol 95bps + creator 30bps, for liquidation estimates
  probeSol: 0.012,
};

// Guardrail pacing targets (see header): round trips wanted by hour 5, and
// the minimum real reserve a probe candidate curve must hold.
const PROBE_TARGET_TRIPS = 23;
const PROBE_MIN_RQ_SOL = 2.5;

interface MintInfo {
  createdSlot: number;
  creator: Pubkey;
  devBuySol: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  enteredEarly: boolean;
  enteredCompletion: boolean;
  tape: { slot: number; netSol: number }[];
}

interface PosMeta {
  sleeve: 'e' | 'c' | 'probe';
  entrySlot: number;
  peakValSol: number;
  spentSol: number;
}

const mints = new Map<Pubkey, MintInfo>();
const meta = new Map<Pubkey, PosMeta>();
const spentByMint = new Map<Pubkey, number>();
const tripMints = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

const sol = (lamports: bigint): number => Number(lamports) / 1e9;

function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = sol(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const rq = sol(curve.real_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0) return 0;
  return Math.min((t * vq) / (vt + t), rq) * (1 - P.feeRate);
}

function netFlow(info: MintInfo, slot: number, window: number): number {
  let net = 0;
  for (const x of info.tape) if (x.slot > slot - window) net += x.netSol;
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const traded = new Set<Pubkey>();

    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (firstBlockTime === null) firstBlockTime = ts;
        lastBlockTime = ts;
      }
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          devBuySol: 0,
          devSold: false,
          buyers: new Set(),
          enteredEarly: false,
          enteredCompletion: false,
          tape: [],
        });
      } else if (e.event === 'TradeEvent') {
        traded.add(e.mint);
        const info = mints.get(e.mint);
        if (!info) continue;
        const q = Number(BigInt(e.quote_amount)) / 1e9;
        info.tape.push({ slot: e.slot, netSol: e.is_buy ? q : -q });
        if (info.tape.length > 300) info.tape.splice(0, info.tape.length - 300);
        if (e.is_buy) {
          if (e.user === info.creator) {
            if (e.slot <= info.createdSlot) info.devBuySol += q;
          } else {
            info.buyers.add(e.user);
          }
        } else if (e.user === info.creator) {
          info.devSold = true;
        }
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        spentByMint.set(f.mint, (spentByMint.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / 1e9);
      } else if (!state.positions.has(f.mint)) {
        if ((spentByMint.get(f.mint) ?? 0) >= 0.01) tripMints.add(f.mint);
        meta.delete(f.mint);
      }
    }

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    const orders: OrderInput[] = [];

    // Exits.
    for (const [mint, holding] of state.positions) {
      let m = meta.get(mint);
      if (!m) {
        m = { sleeve: 'e', entrySlot: slot, peakValSol: sol(holding.cost_lamports), spentSol: spentByMint.get(mint) ?? 0 };
        meta.set(mint, m);
      }
      if (pendingSell.has(mint)) continue;
      const info = mints.get(mint);
      const cost = sol(holding.cost_lamports);
      const val = liquidationSol(state, mint, holding.token_amount);
      if (val > m.peakValSol) m.peakValSol = val;
      const hold = slot - m.entrySlot;
      let exit = false;
      if (m.sleeve === 'probe') {
        exit = true;
      } else if (m.sleeve === 'c') {
        const fade = info ? netFlow(info, slot, 300) : 0;
        exit =
          val >= cost * (1 + P.cTp) ||
          val <= cost * (1 - P.cSl) ||
          (m.peakValSol >= cost * (1 + P.cTrailArm) && val <= m.peakValSol * (1 - P.cTrail)) ||
          (info?.devSold ?? false) ||
          (fade < P.cFadeNetSol && hold > 40 && val < cost * 1.05) ||
          (hold >= P.cMaxHold && val < cost * 1.25);
      } else {
        exit =
          val >= cost * (1 + P.eTp) ||
          val <= cost * (1 - P.eSl) ||
          (info?.devSold ?? false) ||
          hold >= P.eMaxHold;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }
    }

    let committed = new Set<Pubkey>([...state.positions.keys(), ...pendingBuy]).size;
    const freeCash = sol(state.freeCashLamports());

    const tryBuy = (mint: Pubkey, stakeSol: number, sleeve: 'e' | 'c' | 'probe'): boolean => {
      if (committed >= state.hello.caps.max_open_positions || orders.length >= 14) return false;
      const capSol = sol(state.maxBuyLamports(mint)) * 0.98;
      const amtSol = Math.min(stakeSol, capSol);
      if (amtSol < 0.008 || amtSol > freeCash - 0.2) return false;
      const lamports = BigInt(Math.floor(amtSol * 1e9));
      if (lamports <= 0n) return false;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 10_000 });
      meta.set(mint, { sleeve, entrySlot: slot + state.hello.latency_slots, peakValSol: amtSol, spentSol: amtSol });
      committed += 1;
      return true;
    };

    // Completion-sleeve entries first: they are rare and carry the size.
    const cCands: { mint: Pubkey; net: number }[] = [];
    for (const mint of traded) {
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || info.enteredCompletion || info.devSold || curve.complete) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if (slot - info.createdSlot < P.cMinAge) continue;
      const rq = sol(curve.real_quote_reserves);
      if (rq < P.cMinRqSol || rq > P.cMaxRqSol) continue;
      cCands.push({ mint, net: netFlow(info, slot, 450) });
    }
    cCands.sort((a, b) => b.net - a.net || (a.mint < b.mint ? 1 : -1));
    for (const c of cCands) {
      if (tryBuy(c.mint, P.cInitialSol, 'c')) mints.get(c.mint)!.enteredCompletion = true;
    }

    // Early-sleeve entries.
    const eCands: { mint: Pubkey; rq: number }[] = [];
    for (const mint of traded) {
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || info.enteredEarly || info.devSold || curve.complete) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if (slot - info.createdSlot > P.eMaxAge) continue;
      const rq = sol(curve.real_quote_reserves);
      if (rq < P.eMinRqSol || rq > P.eMaxRqSol) continue;
      if (info.buyers.size > P.eMaxBuyers) continue;
      if (info.devBuySol < P.eMinDevBuySol || info.devBuySol > P.eMaxDevBuySol) continue;
      eCands.push({ mint, rq });
    }
    eCands.sort((a, b) => b.rq - a.rq || (a.mint < b.mint ? 1 : -1));
    for (const c of eCands) {
      if (tryBuy(c.mint, P.eStakeSol, 'e')) mints.get(c.mint)!.enteredEarly = true;
    }

    // Guardrail probe pacing (insurance only).
    if (firstBlockTime !== null && lastBlockTime !== null) {
      const elapsedHours = (lastBlockTime - firstBlockTime) / 3600;
      const target =
        elapsedHours < 5
          ? Math.min(PROBE_TARGET_TRIPS, Math.floor(elapsedHours * 5) + 2)
          : PROBE_TARGET_TRIPS;
      let have = tripMints.size;
      for (const mint of state.positions.keys()) if ((spentByMint.get(mint) ?? 0) >= 0.01) have += 1;
      if (have < target && committed < state.hello.caps.max_open_positions && orders.length < 14) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of traded) {
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (tripMints.has(mint)) continue;
          const rq = sol(curve.real_quote_reserves);
          if (rq >= PROBE_MIN_RQ_SOL && rq > bestRq) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best) tryBuy(best, P.probeSol, 'probe');
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
