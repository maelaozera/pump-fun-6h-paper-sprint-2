// main.ts — entrypoint. The grader runs `node /bot/main.ts` with this
// repository mounted at /bot; Node 22 strips the types and runs it as-is,
// with no build step and no install.
//
// The bot is a two-leg paper trader on the pump.fun bonding-curve replay:
//   - Leg A (coverage): young coins that attracted >= 8 SOL of real reserve
//     get a minimum 0.015 SOL ticket, exited at +10% / -5% / 300 slots, to
//     bank the 20 distinct-mint round trips the guardrail demands.
//   - Leg B (late stage): coins whose real reserve reached 50 SOL and is
//     still within 2.5% of its peak get up to ~0.5 SOL, with a 5% slippage
//     guard against blow-off tops, exited at +50% / -30%.
// See strategy.ts for the reasoning and the numbers behind each leg.

import { runBot } from './shim.ts';
import { createStrategy } from './strategy.ts';

const result = await runBot(createStrategy());
const cashSol = Number(result.state.cash) / 1_000_000_000;
console.error(
  `done after ${result.batches} batches: ` +
    `cash ${cashSol.toFixed(6)} SOL, ` +
    `${result.state.positions.size} positions left`,
);
