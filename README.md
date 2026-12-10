# Pump.fun 6h Paper Sprint — Two-Leg Trading Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/maelaozera/pump-fun-6h-paper-sprint-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/maelaozera/pump-fun-6h-paper-sprint-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the make.fun **Pump.fun 6h Paper Sprint**
(`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81`), scored by the
house `pumpfun-replay` template on `pumpfun-forward-6h` by net PnL. Paper
money only; no real funds are traded.

## What it does

The bot trades the 6-hour pump.fun bonding-curve replay with 10 SOL of paper
capital, at most 5 open positions, no shorts, no leverage. It runs on Node 22
with no dependencies and no build step: the grader runs `node /bot/main.ts`.

## Strategy

Two legs, sharing the 5-position cap. Both were designed from the kit's dev
window (24h, 1222 coins) and validated with the kit's local grader.

**Leg A — coverage.** Young coins (under ~24 minutes old) that have attracted
at least 8 SOL of real reserve get a minimum 0.015 SOL ticket, exited at
+10% / -5% / 300 slots. Slightly negative on its own; its job is to bank the
20 distinct-mint round trips the guardrail demands at minimum cost, so it is
capped at 50 tickets — trading the ~400 the window offers would burn ~0.28
SOL for nothing.

**Leg B — late stage.** Coins whose real reserve reached 52 SOL and is still
within 2.5% of its peak get up to ~0.5 SOL (the 1% size cap, less a 10%
safety margin), with a 5% slippage guard and exits at +50% / -30%. Coins this
deep either migrate (a big win) or bleed back toward the floor (cut at
-30%). At most 3 such positions at once.

## Why this shape

A bonding curve's price is a pure increasing function of its real SOL
reserve (price = virtual_sol² / k, virtual_sol = 30 + real_sol), so a price
can never fall below its launch price and a coin sits at its peak exactly
when its real reserve sits at its peak. The floor bounds every loss; the
pump is the only upside.

The first pump is brutally fast (median 52 slots from creation to the peak of
a coin that ever doubles) and fills land 2 slots after the decision, so
chasing the burst buys the top: a plain momentum entry loses ~4% per trade
after fees on the dev window. Most coins bleed back to the floor and stay
there. The late-stage leg is the one positive-expectation shape found: coins
that climb to 50+ SOL of real reserve gradually are usually still climbing.

Two mechanics the design leans on:

- **One attempt per coin.** A buy refused for any reason is never retried.
  Retrying every batch let refused buys fill later at whatever price the coin
  had drifted to — including a dead coin at the floor — which is how a 0.5
  SOL ticket can lose ~all of it.
- **Never size at the cap.** The harness measures the 1% size cap against
  decision-time reserves shifted by our own earlier flow on the mint, so a
  buy sized exactly at the cap we see can be refused. Leg B sizes 10% below
  the cap.

## Local results (kit dev window, `grade-local --driver process`)

| Version | Net PnL | Coins | Round trips | Max DD |
| ------- | ------: | ----: | ----------: | -----: |
| Two legs, R=50, uncapped leg A | -0.051 SOL | 402 | 421 | 11.3% |
| + retry-storm fix (one attempt, 10% cap margin) | +0.307 SOL | 394 | 413 | 12.2% |
| + leg A capped at 50 tickets | +0.547 SOL | 68 | 69 | 11.3% |
| + leg B threshold 52 SOL | **+0.805 SOL** | 65 | 66 | 8.0% |

The 6-hour final window is fresh data the bot has never seen, so these
numbers are a guide, not a promise: the edge is structural (floor-bounded
losses, migration upside, no chasing), not fitted to particular coins.

## Files

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the two-leg strategy (entries, exits, bookkeeping).
- `shim.ts` — a small dependency-free client for the agent-fun/replay/v2
  wire protocol (stdin/stdout JSON lines), written for this bot.
- `LICENSE` — MIT.

## License

MIT — see `LICENSE`.
