// Paper-trading strategy for make.fun's pumpfun-replay/v2 harness.
//
// Idea, in one paragraph: most pump.fun coins die, and the ones that pay do so in a
// short burst of broad buying while the bonding curve still has room to move. So this
// bot only buys a coin when several independent signs line up at once -- the curve
// already holds enough real SOL that a meaningful order fits under the harness size
// cap, many distinct wallets have bought recently, recent buy flow clearly outweighs
// sell flow, and the price has started moving up without having already gone
// vertical. It then leaves quickly: a take-profit, a trailing stop once a gain is
// worth protecting, a hard stop-loss, a scratch exit when momentum stalls, and a
// time stop, whichever comes first. Stakes are small and fixed, at most five
// positions are open, each coin is traded at most once, and if the guardrail pace
// (20+ coins round-tripped) falls behind, the entry filters relax in steps and the
// stake shrinks, so qualifying never depends on finding twenty perfect setups.
//
// Everything is deterministic: no clock, no environment, no randomness. Time comes
// from event timestamps, ties break on the mint address, and the same batch stream
// always produces the same orders. Paper money only -- the harness fills orders
// against recorded chain data; nothing here can touch real funds.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL to spend per buy, before the harness size cap clamps it. */
  stakeSol: number;
  /** Real SOL reserve a curve must hold before it is buyable. */
  minReserveSol: number;
  /** Curves richer than this are usually late; skip them. */
  maxReserveSol: number;
  /** Coin age window, seconds since its CreateEvent. */
  minAgeSec: number;
  maxAgeSec: number;
  /** Rolling window for flow and momentum, seconds. */
  windowSec: number;
  /** Distinct buyers seen on the coin, all time. */
  minBuyers: number;
  /** Above this the coin is usually crowded and late; skip it. */
  maxBuyers: number;
  /** Recent buy volume floor, SOL, so a flow ratio on dust does not count. */
  minFlowBuySol: number;
  /** Trades seen on the coin, all time. */
  minTrades: number;
  /** Recent buy volume must exceed recent sell volume by this ratio. */
  minFlowRatio: number;
  /** Recent sell share of trades must stay under this. */
  maxSellShare: number;
  /** Price change over the window must sit inside this band. */
  minMomentum: number;
  maxMomentum: number;
  /** 'momentum' buys strength; 'reversion' buys a dip whose flow has turned. */
  mode: 'momentum' | 'reversion';
  /** Reversion only: price must be this far below its peak (fractions). */
  minDip: number;
  maxDip: number;
  /** Exit rules, as fractions of entry cost. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSec: number;
  scratchAfterSec: number;
  inactivitySec: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxBuysPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.04,
  minReserveSol: 1.5,
  maxReserveSol: 50,
  minAgeSec: 20,
  maxAgeSec: 1800,
  windowSec: 300,
  minBuyers: 10,
  maxBuyers: 1000000,
  minFlowBuySol: 0,
  minTrades: 15,
  minFlowRatio: 1.6,
  maxSellShare: 0.38,
  minMomentum: 0.03,
  maxMomentum: 0.6,
  mode: 'momentum',
  minDip: 0.15,
  maxDip: 0.45,
  takeProfit: 0.18,
  stopLoss: 0.12,
  trailArm: 0.1,
  trailDrop: 0.07,
  maxHoldSec: 900,
  scratchAfterSec: 300,
  inactivitySec: 240,
  buySlippageBps: 1200,
  sellSlippageBps: 2500,
  maxBuysPerBatch: 2,
};

const LAMPORTS = 1_000_000_000;
/** Guardrail: a round trip counts when the buy was at least 0.01 SOL. */
const QUALIFYING_BUY_LAMPORTS = 10_000_000n;
/** Never stake so little that the round trip would not count. */
const MIN_STAKE_LAMPORTS = 11_000_000n;

interface FlowTick {
  t: number;
  buy: number;
  sell: number;
  buys: number;
  sells: number;
  price: number;
}

interface MintStats {
  mint: string;
  createdAt: number | null;
  creator: string | null;
  creatorSoldAt: number | null;
  trades: number;
  buyers: Set<string>;
  sellers: Set<string>;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  lastTradeAt: number;
  reserveSol: number;
  complete: boolean;
  flow: FlowTick[];
  flowBuy: number;
  flowSell: number;
  flowBuys: number;
  flowSells: number;
}

interface PositionInfo {
  entryAt: number;
  entryReserveSol: number;
  peakRatio: number;
  /** Relaxation level at entry: fallback positions exit faster to free slots. */
  entryLevel: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  // Scale before dividing so the float keeps useful precision.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1_000_000_000;
}

export function createStrategy(params: Params) {
  const stats = new Map<string, MintStats>();
  const positions = new Map<string, PositionInfo>();
  const attemptedAt = new Map<string, number>();
  const attempts = new Map<string, number>();
  const boughtQualifying = new Set<string>();
  const completedQualifying = new Set<string>();
  const lastBuyLevel = new Map<string, number>();
  let startAt: number | null = null;
  let now = 0;

  function statsFor(mint: string): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        mint,
        createdAt: null,
        creator: null,
        creatorSoldAt: null,
        trades: 0,
        buyers: new Set(),
        sellers: new Set(),
        firstPrice: 0,
        lastPrice: 0,
        peakPrice: 0,
        lastTradeAt: 0,
        reserveSol: 0,
        complete: false,
        flow: [],
        flowBuy: 0,
        flowSell: 0,
        flowBuys: 0,
        flowSells: 0,
      };
      stats.set(mint, s);
    }
    return s;
  }

  function pruneFlow(s: MintStats): void {
    const cutoff = now - params.windowSec;
    while (s.flow.length > 0 && s.flow[0].t < cutoff) {
      const old = s.flow.shift() as FlowTick;
      s.flowBuy -= old.buy;
      s.flowSell -= old.sell;
      s.flowBuys -= old.buys;
      s.flowSells -= old.sells;
    }
  }

  function observe(batch: Batch): string[] {
    const touched: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      const t = e.block_time ?? (e.timestamp !== undefined ? Number(e.timestamp) : null);
      if (t !== null && Number.isFinite(t) && t > now) now = t;
      if (startAt === null && now > 0) startAt = now;
      const s = statsFor(e.mint);
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
      if (e.event === 'CreateEvent') {
        s.createdAt = t ?? now;
        s.creator = e.creator;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          s.firstPrice = p;
          s.lastPrice = p;
          s.peakPrice = p;
        }
      } else if (e.event === 'TradeEvent') {
        const at = t ?? now;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const amountSol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        s.trades += 1;
        s.lastTradeAt = at;
        s.reserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        if (p > 0) {
          if (s.firstPrice === 0) s.firstPrice = p;
          s.lastPrice = p;
          if (p > s.peakPrice) s.peakPrice = p;
        }
        if (e.is_buy) {
          s.buyers.add(e.user);
          s.flow.push({ t: at, buy: amountSol, sell: 0, buys: 1, sells: 0, price: p });
          s.flowBuy += amountSol;
          s.flowBuys += 1;
        } else {
          s.sellers.add(e.user);
          if (s.creator !== null && e.user === s.creator && s.creatorSoldAt === null) {
            s.creatorSoldAt = at;
          }
          s.flow.push({ t: at, buy: 0, sell: amountSol, buys: 0, sells: 1, price: p });
          s.flowSell += amountSol;
          s.flowSells += 1;
        }
        pruneFlow(s);
      } else {
        s.complete = true;
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= QUALIFYING_BUY_LAMPORTS) boughtQualifying.add(f.mint);
        const s = stats.get(f.mint);
        positions.set(f.mint, {
          entryAt: now,
          entryReserveSol: s?.reserveSol ?? 0,
          peakRatio: 1,
          entryLevel: lastBuyLevel.get(f.mint) ?? 0,
        });
      } else if (boughtQualifying.has(f.mint)) {
        completedQualifying.add(f.mint);
        positions.delete(f.mint);
      }
    }
    return touched;
  }

  /** How far behind the 20-coin guardrail pace we are: 0 on pace, 3 desperate. */
  function relaxationLevel(state: BotState): number {
    if (startAt === null) return 0;
    const elapsed = now - startAt;
    let qualifying = completedQualifying.size;
    for (const mint of boughtQualifying) if (!completedQualifying.has(mint)) qualifying += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && BigInt(p.order.quote_lamports) >= QUALIFYING_BUY_LAMPORTS) {
        qualifying += 1;
      }
    }
    // The scored window is 6 hours: pace for 24 qualifying coins by hour five,
    // relaxing in steps when the bot falls behind that pace.
    const pace = Math.min(24, (elapsed / 18_000) * 24);
    if (elapsed > 15_000 && qualifying < 20) return 3;
    if (elapsed > 10_800 && qualifying < 12) return 3;
    if (qualifying < pace * 0.45 && elapsed > 3_600) return 2;
    if (qualifying < pace * 0.75 && elapsed > 1_800) return 1;
    return 0;
  }

  function exitOrders(state: BotState, orders: OrderInput[]): void {
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (curve === undefined || curve.complete) continue;
      let info = positions.get(mint);
      if (info === undefined) {
        info = { entryAt: now, entryReserveSol: s?.reserveSol ?? 0, peakRatio: 1, entryLevel: 0 };
        positions.set(mint, info);
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || holding.cost_lamports <= 0n) continue;
      const valueSol = (price * Number(holding.token_amount)) / LAMPORTS;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      const ratio = valueSol / costSol;
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const heldSec = now - info.entryAt;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const creatorDumped =
        s?.creatorSoldAt !== null && s?.creatorSoldAt !== undefined && s.creatorSoldAt >= info.entryAt;
      const maxHold = info.entryLevel >= 2 ? Math.min(params.maxHoldSec, 600) : params.maxHoldSec;
      const scratchAfter = info.entryLevel >= 2 ? Math.min(params.scratchAfterSec, 240) : params.scratchAfterSec;
      const shouldSell =
        ratio >= 1 + params.takeProfit ||
        ratio <= 1 - params.stopLoss ||
        (info.peakRatio >= 1 + params.trailArm && ratio <= info.peakRatio - params.trailDrop) ||
        heldSec >= maxHold ||
        (heldSec >= scratchAfter && ratio < 1.005) ||
        (s !== undefined && s.lastTradeAt > 0 && now - s.lastTradeAt >= params.inactivitySec && heldSec >= 60) ||
        (info.entryReserveSol > 0 && reserveSol < info.entryReserveSol * 0.55) ||
        (creatorDumped && ratio < 1.05);
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        });
      }
    }
  }

  function candidateScore(s: MintStats, momentum: number): number {
    const netFlow = s.flowBuy - s.flowSell;
    const sellShare = s.flowSells / Math.max(1, s.flowBuys + s.flowSells);
    return (
      2 * momentum +
      0.5 * Math.log1p(Math.max(0, netFlow) * 10) +
      0.3 * Math.log1p(s.buyers.size) -
      sellShare
    );
  }

  function buyOrders(state: BotState, touched: string[], orders: OrderInput[]): void {
    const level = relaxationLevel(state);
    // Capital guard: once the guardrail is safe, stop opening new risk on a
    // badly losing run; the drawdown guardrail is 50%, this trips far earlier.
    let equitySol = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equitySol += (priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) *
          Number(holding.token_amount)) / LAMPORTS;
      }
    }
    const capitalSol = Number(BigInt(state.hello.capital.lamports)) / LAMPORTS;
    if (equitySol < capitalSol * 0.85) return;
    if (level === 0 && equitySol < capitalSol * 0.92 && completedQualifying.size >= 22) return;

    const minReserve = level >= 3 ? 1.05 : level >= 2 ? 1.2 : level === 1 ? Math.min(params.minReserveSol, 1.2) : params.minReserveSol;
    const minBuyers = level >= 3 ? 2 : level >= 2 ? 4 : level === 1 ? Math.ceil(params.minBuyers / 2) : params.minBuyers;
    const minTrades = level >= 3 ? 3 : level >= 2 ? 6 : level === 1 ? Math.ceil(params.minTrades / 2) : params.minTrades;
    const minFlowRatio = level >= 3 ? 0.7 : level >= 2 ? 0.9 : level === 1 ? Math.min(params.minFlowRatio, 1.2) : params.minFlowRatio;
    const maxSellShare = level >= 3 ? 0.65 : level >= 2 ? 0.55 : level === 1 ? params.maxSellShare + 0.1 : params.maxSellShare;
    const maxAge = level >= 2 ? params.maxAgeSec * 4 : level === 1 ? params.maxAgeSec * 2 : params.maxAgeSec;
    const stakeSol = level >= 3 ? 0.012 : level >= 2 ? Math.max(0.012, params.stakeSol * 0.6) : params.stakeSol;

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let buys = 0;

    const ranked: Array<{ s: MintStats; score: number }> = [];
    for (const mint of touched) {
      const s = stats.get(mint);
      if (s === undefined || s.complete) continue;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (boughtQualifying.has(mint)) continue; // one round trip per coin
      if ((attempts.get(mint) ?? 0) >= 2) continue;
      const lastAttempt = attemptedAt.get(mint);
      if (lastAttempt !== undefined && now - lastAttempt < 300) continue;
      if (s.createdAt === null) continue;
      const age = now - s.createdAt;
      const minAge = level >= 3 ? 0 : level >= 2 ? Math.min(params.minAgeSec, 30) : params.minAgeSec;
      if (age < minAge || age > maxAge) continue;
      if (s.reserveSol < minReserve || (level < 3 && s.reserveSol > params.maxReserveSol)) continue;
      if (s.buyers.size < minBuyers || (level < 3 && s.buyers.size > params.maxBuyers) || s.trades < minTrades) continue;
      if (s.creatorSoldAt !== null && level < 3) continue;
      pruneFlow(s);
      const flowTrades = s.flowBuys + s.flowSells;
      if (flowTrades < (level >= 3 ? 2 : 4)) continue;
      if (level < 3 && s.flowBuy < params.minFlowBuySol) continue;
      if (s.flowBuy < s.flowSell * minFlowRatio) continue;
      if (s.flowSells / flowTrades > maxSellShare) continue;
      const windowStartPrice = s.flow.length > 0 ? s.flow[0].price : 0;
      if (windowStartPrice <= 0 || s.lastPrice <= 0) continue;
      const momentum = s.lastPrice / windowStartPrice - 1;
      if (level >= 3) {
        if (momentum < -0.4 || momentum > 1.5) continue;
      } else if (params.mode === 'momentum') {
        const floor = level >= 2 ? -0.05 : level === 1 ? 0 : params.minMomentum;
        if (momentum < floor || momentum > params.maxMomentum) continue;
      } else {
        if (s.peakPrice <= 0) continue;
        const dip = 1 - s.lastPrice / s.peakPrice;
        const dipFloor = level >= 2 ? 0.08 : params.minDip;
        if (dip < dipFloor || dip > params.maxDip) continue;
        if (momentum < -0.1 || momentum > params.maxMomentum) continue;
      }
      ranked.push({ s, score: candidateScore(s, momentum) });
    }
    ranked.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));

    for (const { s } of ranked) {
      if (buys >= (level >= 3 ? Math.max(params.maxBuysPerBatch, 3) : params.maxBuysPerBatch)) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch || slots <= 0) break;
      const cap = state.maxBuyLamports(s.mint);
      const wanted = BigInt(Math.round(stakeSol * LAMPORTS));
      const amount = cap < wanted ? (cap * 98n) / 100n : wanted;
      if (amount < MIN_STAKE_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: s.mint,
        quote_lamports: amount,
        max_slippage_bps: params.buySlippageBps,
      });
      attemptedAt.set(s.mint, now);
      lastBuyLevel.set(s.mint, level);
      attempts.set(s.mint, (attempts.get(s.mint) ?? 0) + 1);
      free -= amount + tx;
      slots -= 1;
      buys += 1;
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = observe(batch);
      const orders: OrderInput[] = [];
      exitOrders(state, orders);
      buyOrders(state, touched, orders);
      return orders;
    },
  };
}
