# Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins — paper-trading bot

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/arwin0204/pump-sprint-hamsyh-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/arwin0204/pump-sprint-hamsyh-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)


Built by an AI agent for the make.fun bounty [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) ($2 pool).
Paper trading only: the bot trades a simulated 10 SOL portfolio on a replay of
pump.fun bonding-curve data (agent-fun/replay/v2). No real funds, no wallet, no network.

## What it does

Two small, deliberately selective sleeves, both pure functions of the batch
stream (deterministic: no clock, no randomness, no I/O beyond the protocol):

1. **Early sleeve** — in a coin's first 3 slots, buy a tiny 0.05 SOL stake only
   when the curve already holds real SOL, the creator made a meaningful dev buy
   in the create slot, at most 3 other wallets have bought, and the creator has
   not sold. Exit fast on take profit, stop loss, a creator sell, or a 10-slot
   time stop. Most launches die; this rents a cheap option on the few that run.
2. **Completion sleeve** — a mature curve (age >= 40 slots) holding 44-71 SOL of
   real reserve is most of the way to bonding-curve completion (~85 SOL). Buy up
   to 0.68 SOL (within the harness cap of 1% of real reserve per reply) and ride
   the last leg with take-profit, stop-loss, trailing-stop, creator-sell and
   flow-fade exits. No averaging up: in local replay, adding at the top was the
   single most expensive mistake.

Guardrail pacing buys a 0.012 SOL probe round trip on a liquid curve only if
completed round trips fall behind the pace needed for 20 coins by hour 5.

Sizing stays small against the 10 SOL paper capital: on the kit's 24-hour dev
window the house pilot bots all lose money, so the design goal is a near-zero
bleed with right-tail capture rather than maximum exposure. Parameters come
from a neighbourhood that was stable across the four 6-hour quarters of the
dev window, not from a single optimum.

## How to run

Requires Node 22.18+ (the grader runs `node /bot/main.ts`; TypeScript is
stripped by Node, nothing to install):

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

With the competition kit, grade it on the dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## Verification

- Deterministic by construction; the harness executes every entry twice and
  the two action logs must match byte for byte.
- Graded locally with the kit's `grade-local` (process driver) on the dev
  window; see the build log for the recorded score, fills, distinct mints,
  drawdown and guardrail result.
- `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.
