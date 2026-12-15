import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BotState } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from '../strategy.ts';

const MINT = 'So11111111111111111111111111111111111111112';
const VT = '1073000000000000';

function hello() {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 15 } },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
}

function batch(seq, t, events, account = { cash_lamports: '10000000000', positions: [] }, fills = []) {
  return { type: 'batch', seq, slot: 1000 + seq, events, marks: [], fills, account };
}

function create(t) {
  return { event: 'CreateEvent', mint: MINT, creator: 'creator1', user: 'creator1', timestamp: String(t), block_time: t, slot: 1000, virtual_quote_reserves: '30000000000', virtual_token_reserves: VT, real_token_reserves: '793100000000000' };
}

function trade(t, i, { buy = true, user = `buyer${i}`, quoteSol = 0.2, virtualSol = 34, reserveSol = 4 } = {}) {
  return {
    event: 'TradeEvent', mint: MINT, user, is_buy: buy, timestamp: String(t), block_time: t, slot: 1000 + i,
    quote_amount: String(Math.round(quoteSol * 1e9)),
    virtual_quote_reserves: String(Math.round(virtualSol * 1e9)),
    virtual_token_reserves: VT,
    real_quote_reserves: String(Math.round(reserveSol * 1e9)),
    real_token_reserves: '700000000000000',
  };
}

function runStream(strategy) {
  const state = new BotState(hello());
  const out = [];
  const b1 = batch(1, 1000, [create(1000)]);
  state.applyBatch(b1);
  out.push(strategy.onBatch(state, b1));
  const trades = Array.from({ length: 20 }, (_, i) =>
    trade(1100, i, { virtualSol: 30.2 + (3.8 * i) / 19, reserveSol: 0.5 + (3.5 * i) / 19 }));
  const b2 = batch(2, 1100, trades);
  state.applyBatch(b2);
  out.push(strategy.onBatch(state, b2));
  return out;
}

test('buys broad rising flow with a qualifying stake under the size cap', () => {
  const [, orders] = runStream(createStrategy(DEFAULT_PARAMS));
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.equal(orders[0].mint, MINT);
  // Cap is 1% of the 4 SOL real reserve = 0.04 SOL; stake is 0.04 SOL.
  assert.equal(orders[0].quote_lamports, 40_000_000n);
});

test('same stream twice gives identical orders (determinism)', () => {
  const a = runStream(createStrategy(DEFAULT_PARAMS));
  const b = runStream(createStrategy(DEFAULT_PARAMS));
  assert.deepEqual(JSON.parse(JSON.stringify(a, (_, v) => (typeof v === 'bigint' ? String(v) : v))),
                   JSON.parse(JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? String(v) : v))));
});

test('does not buy when sell flow dominates', () => {
  const state = new BotState(hello());
  const strategy = createStrategy(DEFAULT_PARAMS);
  const b1 = batch(1, 1000, [create(1000)]);
  state.applyBatch(b1); strategy.onBatch(state, b1);
  const trades = Array.from({ length: 20 }, (_, i) =>
    trade(1100, i, { buy: i % 4 === 0, user: `trader${i}`, virtualSol: 34 - i * 0.1 }));
  const b2 = batch(2, 1100, trades);
  state.applyBatch(b2);
  assert.deepEqual(strategy.onBatch(state, b2), []);
});

test('does not buy after the creator has sold', () => {
  const state = new BotState(hello());
  const strategy = createStrategy(DEFAULT_PARAMS);
  const b1 = batch(1, 1000, [create(1000)]);
  state.applyBatch(b1); strategy.onBatch(state, b1);
  const trades = Array.from({ length: 20 }, (_, i) =>
    trade(1100, i, { virtualSol: 30.2 + (3.8 * i) / 19 }));
  trades.push(trade(1101, 99, { buy: false, user: 'creator1', quoteSol: 0.01 }));
  const b2 = batch(2, 1101, trades);
  state.applyBatch(b2);
  assert.deepEqual(strategy.onBatch(state, b2), []);
});

test('sells a position that reaches take-profit', () => {
  const state = new BotState(hello());
  const strategy = createStrategy(DEFAULT_PARAMS);
  const b1 = batch(1, 1000, [create(1000)]);
  state.applyBatch(b1); strategy.onBatch(state, b1);
  // Price at 34 SOL virtual quote; tokens worth ~0.052 SOL against 0.04 cost (+30%).
  const price = 34e9 / 1.073e15;
  const tokens = String(Math.round((0.052 * 1e9) / price));
  const account = { cash_lamports: '9960000000', positions: [{ mint: MINT, token_amount: tokens, cost_lamports: '40000000' }] };
  const b2 = batch(2, 1200, [trade(1200, 1, { virtualSol: 34 })], account);
  state.applyBatch(b2);
  const orders = strategy.onBatch(state, b2);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'sell');
  assert.equal(String(orders[0].token_amount), tokens);
});

test('entrypoint speaks the replay protocol on stdin/stdout', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const input = [
    JSON.stringify(hello()),
    JSON.stringify(batch(1, 1000, [])),
    JSON.stringify({ type: 'done', seq: 2, reason: 'end_of_data', account: { cash_lamports: '10000000000', positions: [] } }),
    '',
  ].join('\n');
  const run = spawnSync('node', [`${root}main.ts`], { input, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), { type: 'reply', seq: 1, orders: [] });
});
