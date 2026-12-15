// Early-flow sniper bot for make.fun's "Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid" bounty.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// protocol shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
// This variant's tuning is the parameter set below; see README.md for the idea.
// Revision: paper-only, zero-fee entry; early-flow sniper parameters reviewed before submission.
// Risk note: the short 180s flow window favours speed over confirmation, so the
// tight max-hold and inactivity exits below are what bound a false early signal.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy({
  ...DEFAULT_PARAMS,
  stakeSol: 0.015,
  minReserveSol: 2,
  maxReserveSol: 25,
  minAgeSec: 20,
  maxAgeSec: 1200,
  windowSec: 180,
  minBuyers: 8,
  maxBuyers: 50,
  minTrades: 15,
  minFlowRatio: 1.8,
  minFlowBuySol: 0.3,
  maxSellShare: 0.3,
  minMomentum: 0.03,
  maxMomentum: 0.6,
  takeProfit: 0.35,
  stopLoss: 0.13,
  trailArm: 0.2,
  trailDrop: 0.12,
  maxHoldSec: 900,
  scratchAfterSec: 300,
  inactivitySec: 180,
  buySlippageBps: 1500,
  maxBuysPerBatch: 2,
}));
