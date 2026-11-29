// Hold-and-churn bot for the cbBTC 1-minute scalp race.
//
// What the dev window taught (1,440 bars, graded locally against every baseline):
// active strategies bleed: the kit's ema-cross lost 91 USDC and rsi-bollinger 41,
// almost all of it fees, slippage and impact on a market that moves ~6 bps a minute,
// while simply holding cbBTC made +6.39 USDC. So this bot holds a core position
// like buy-and-hold, and adds the one thing buy-and-hold lacks: the race's bar of
// at least 20 filled trades. A small slice of the position (110 USDC) is sold and
// bought back on a fixed pace early in the window; each round trip costs about
// 15 bps of 110 USDC (~0.17 USDC), so the churn buys trade count at a known, small
// price and then stops, leaving the core to ride the window's drift untouched.
// A disaster stop sells the core if the price falls 8% under the entry fill,
// capping the drawdown far below the race's 25% guardrail; after a stop the churn
// runs buy-first so the trade count keeps growing while flat.
//
// Everything is a function of the bars, the fills and the batch sequence number:
// no clock, no randomness, no floats in any comparison that matters (prices are
// compared by cross-multiplied bigints), so the two graded runs match byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** max_slippage_bps for ordinary orders: far above any 1-minute gap in the data. */
const SLIP_BPS = 300;
/** The disaster stop must fill even in a crash, so its cap is wide. */
const STOP_SLIP_BPS = 2_000;
/** Sell the core when a close is 8% under the entry fill price. */
const STOP_DROP_BPS = 800n;
/** The churn slice: 110 USDC in quote units (USDC has 6 decimals). */
const CHURN_NOTIONAL = 110_000_000n;
/** The smallest buy the market takes, in quote units. */
const MIN_NOTIONAL = 100_000_000n;
/** Cash kept aside so a churn buy-back never strands on rounding. */
const CASH_BUFFER = 5_000_000n;
/** First churn sell at this batch, then one round trip every CHURN_PERIOD batches. */
const FIRST_CHURN = 20;
const CHURN_PERIOD = 11;
/** No new churn round trip starts after this batch: the pace has long met the bar. */
const LAST_CHURN_START = 232;

type CoreState = 'none' | 'pending' | 'in' | 'out';
type ChurnState = 'idle' | 'sell-sent' | 'buyback' | 'buy-sent' | 'sellback';

let core: CoreState = 'none';
let churn: ChurnState = 'idle';
let entryPrice: bigint | null = null;
/** Quantity the flat (buy-first) churn holds, from its buy fill. */
let churnQty = 0n;
let nextChurn = FIRST_CHURN;
let orderSeq = 0;

const cid = (tag: string): string => `${tag}${++orderSeq}`;

/** The asset quantity worth `value` quote units at `price` (the inverse of BarsState.value). */
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num = value * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

function foldFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.client_id.startsWith('core')) {
      if (f.status === 'filled' && f.side === 'buy') {
        core = 'in';
        entryPrice = BigInt(f.price);
      } else if (f.status === 'rejected' && f.side === 'buy') {
        core = 'none';
      } else if (f.status === 'filled' && f.side === 'sell') {
        core = 'out';
        entryPrice = null;
      } else if (f.status === 'rejected' && f.side === 'sell') {
        core = 'in'; // the stop did not fill; the position is still held
      }
    } else if (f.client_id.startsWith('cs')) {
      // A churn sell (out of the core position) has filled: buy the slice back now.
      if (f.status === 'filled') churn = 'buyback';
      else { churn = 'idle'; nextChurn = batch.seq + 4; }
    } else if (f.client_id.startsWith('cb')) {
      // A churn buy has filled: the round trip is complete.
      if (f.status === 'filled') { churn = 'idle'; nextChurn = batch.seq + CHURN_PERIOD; }
      else { churn = 'buyback'; }
    } else if (f.client_id.startsWith('fb')) {
      // A flat churn buy has filled: sell it back on the next batch.
      if (f.status === 'filled') { churnQty = BigInt(f.qty); churn = 'sellback'; }
      else { churn = 'idle'; nextChurn = batch.seq + 4; }
    } else if (f.client_id.startsWith('fs')) {
      if (f.status === 'filled') { churnQty = 0n; churn = 'idle'; nextChurn = batch.seq + CHURN_PERIOD; }
      else churn = 'sellback';
    }
  }
}

await runBars({
  onBatch(state, batch) {
    foldFills(state, batch);
    const orders: OrderInput[] = [];
    const close = state.close(SYMBOL);
    if (close === null) return orders;
    const pos = state.positions.get(SYMBOL);
    const held = pos?.qty ?? 0n;
    const seq = batch.seq;

    // Disaster stop: a close 8% under the entry fill ends the core for this window.
    if (core === 'in' && entryPrice !== null && held > 0n &&
        close * 10_000n <= entryPrice * (10_000n - STOP_DROP_BPS)) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: STOP_SLIP_BPS, client_id: cid('core-s') });
      core = 'pending'; // the fill fold flips it to 'out'; a rejection leaves 'in' via no fold match
      churn = 'idle';
      churnQty = 0n;
      return orders;
    }

    // Core entry: spend nearly all the cash on the first batch that has a bar.
    if (core === 'none') {
      const spend = state.cash - 10_000_000n;
      if (spend >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_BPS, client_id: cid('core-b') });
        core = 'pending';
      }
      return orders;
    }

    // Churn buy-back: the slice sold last batch is bought back at once.
    // (If the core was stopped out in between, the slice simply stays sold.)
    if (churn === 'buyback' && core !== 'in') {
      churn = 'idle';
      nextChurn = seq + CHURN_PERIOD;
    }
    if (churn === 'buyback') {
      let amt = CHURN_NOTIONAL;
      const room = state.cash - CASH_BUFFER;
      if (room < amt) amt = room;
      if (amt >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: SLIP_BPS, client_id: cid('cb') });
        churn = 'idle'; // the fill fold schedules the next round trip
      } else {
        churn = 'idle';
        nextChurn = seq + CHURN_PERIOD;
      }
      return orders;
    }

    // Flat churn sell-back: the slice bought while flat is sold one batch later.
    if (churn === 'sellback' && churnQty > 0n) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: churnQty, max_slippage_bps: SLIP_BPS, client_id: cid('fs') });
      churn = 'idle'; // the fill fold schedules the next round trip
      return orders;
    }

    // Start a churn round trip on pace, early in the window only.
    if (churn === 'idle' && seq >= nextChurn && seq <= LAST_CHURN_START) {
      if (core === 'in' && held > 0n) {
        const q = qtyForValue(state, CHURN_NOTIONAL, close);
        if (q > 0n && q < held) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: SLIP_BPS, client_id: cid('cs') });
          churn = 'sell-sent';
        } else {
          nextChurn = seq + CHURN_PERIOD;
        }
      } else if (core === 'out' && state.cash >= MIN_NOTIONAL + CASH_BUFFER) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CHURN_NOTIONAL, max_slippage_bps: SLIP_BPS, client_id: cid('fb') });
        churn = 'buy-sent';
      }
    }
    return orders;
  },
});
