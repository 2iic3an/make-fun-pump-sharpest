// Pump.fun paper sprint bot (paper money only, house replay).
//
// Idea: most new bonding curves die quietly; the ones that pay are the ones
// where real SOL keeps arriving from several distinct buyers shortly after
// creation, pushing the curve price up steadily instead of in one spike.
// So this bot only buys a confirmed dip in a live curve and gets out fast:
//
//   entry  - curve is young but proven: real reserve already holds several
//            SOL from at least a handful of distinct buyers, and the price
//            has just dipped a few percent versus ~a minute ago while flow
//            is still balanced-or-buying. Buying the dip in a live curve
//            beat chasing green candles in local replay grading (fees and
//            the 2-slot latency eat momentum entries).
//   sizing - small fixed stake, always inside the 1%-of-reserve order cap,
//            at most 5 open positions (the harness cap), cash kept in reserve
//            so a string of losers cannot force a stop.
//   exit   - take profit on a strong pop, trailing stop once a trade is
//            comfortably green, hard stop on a sharp drop, and a time stop:
//            a curve that stops trading is sold, not held hoping. Everything
//            is also sold well before any plausible end of the window once it
//            has been held long enough, because the replay flattens leftovers
//            at whatever price is left.
//
// Guardrails in the brief: at least 20 distinct mints round-tripped at
// >= 0.01 SOL and max drawdown <= 50%. Small stakes + hard stops keep
// drawdown tiny; the entry filter is loose enough that dozens of coins
// qualify over 6 hours, and a late "quota" mode relaxes the filter if the
// distinct-mint count is still short after many slots.
//
// Deterministic: no clock, no randomness; only batch slots and events.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (this variant: sharpest / selective) ----
const STAKE = LAMPORTS_PER_SOL / 25n; // 0.04 SOL per trade: fees make big stakes -EV
const MIN_BUY = LAMPORTS_PER_SOL / 50n; // 0.02 SOL floor (round-trip bar is 0.01)
const MIN_RESERVE_SOL = 8; // real SOL already in the curve
const MAX_RESERVE_SOL = 85; // late curves: upside mostly gone, dump risk high
const MAX_AGE_SLOTS = 4500; // ~30 min after creation
const MIN_TRADES = 15;
const MIN_BUYERS = 8;
const MOMENTUM_LOOKBACK = 150; // slots (~1 min)
const MIN_MOMENTUM = 0.82; // dip band: price 0.82x..0.97x of ~1 min ago
const MAX_MOMENTUM = 0.97; // above this it is not a dip any more
const MIN_FLOW = 0.5; // buys' share of recent SOL flow
const TAKE_PROFIT = 1.6; // sell all at +60% versus entry price
const TRAIL_ARM = 1.25; // trailing stop arms at +25%
const TRAIL_GIVEBACK = 0.88; // sell if price falls to 88% of the peak
const STOP_LOSS = 0.82; // hard stop at -18%
const MAX_HOLD_SLOTS = 4500; // ~30 min time stop
const STALE_SLOTS = 600; // no trades for ~4 min while held -> exit
const PEAK_FLOOR = 0.72; // skip if price already far below its peak
const MAX_TRADES = 42; // stop opening new coins past this: protect the PnL
const QUOTA_MINTS = 26; // aim above the 20-mint guardrail
const QUOTA_AFTER_SLOTS = 40000; // relax entries if quota unmet by then

interface Track {
  created: number;
  trades: number;
  buyers: Set<string>;
  // decaying flow counters (SOL), halved every ~150 slots of inactivity gap
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  // price samples: [slot, price] kept sparse
  samples: Array<[number, number]>;
  lastTradeSlot: number;
  peak: number;
}

const tracks = new Map<string, Track>();
const entryPrice = new Map<string, number>();
const entrySlot = new Map<string, number>();
const peakPrice = new Map<string, number>();
const traded = new Set<string>(); // mints we have bought (distinct count)
const soldOnce = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();

    // ---- fold events into per-mint trackers ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tracks.has(e.mint)) {
          tracks.set(e.mint, {
            created: slot,
            trades: 0,
            buyers: new Set(),
            buyFlow: 0,
            sellFlow: 0,
            flowSlot: slot,
            samples: [],
            lastTradeSlot: slot,
            peak: 0,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let t = tracks.get(e.mint);
      if (!t) {
        // first seen mid-life (created before the window): age unknown,
        // treat creation as now but require the same momentum evidence.
        t = {
          created: slot,
          trades: 0,
          buyers: new Set(),
          buyFlow: 0,
          sellFlow: 0,
          flowSlot: slot,
          samples: [],
          lastTradeSlot: slot,
          peak: 0,
        };
        tracks.set(e.mint, t);
      }
      const gap = slot - t.flowSlot;
      if (gap > 0) {
        const decay = Math.pow(0.5, gap / 150);
        t.buyFlow *= decay;
        t.sellFlow *= decay;
        t.flowSlot = slot;
      }
      const sol = Number(BigInt(e.sol_amount)) / 1e9;
      if (e.is_buy) {
        t.buyFlow += sol;
        if (t.buyers.size < 64) t.buyers.add(e.user);
      } else {
        t.sellFlow += sol;
      }
      t.trades += 1;
      t.lastTradeSlot = slot;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > t.peak) t.peak = p;
      const last = t.samples[t.samples.length - 1];
      if (!last || slot - last[0] >= 25) {
        t.samples.push([slot, p]);
        if (t.samples.length > 240) t.samples.splice(0, t.samples.length - 240);
      } else {
        last[1] = p;
      }
    }

    // record entry price/slot from fills
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        traded.add(f.mint);
        const c = state.curves.get(f.mint);
        if (c) {
          const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          if (!entryPrice.has(f.mint)) {
            entryPrice.set(f.mint, p);
            entrySlot.set(f.mint, slot);
            peakPrice.set(f.mint, p);
          }
        }
      }
      if (f.side === 'sell' && f.status === 'filled') soldOnce.add(f.mint);
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: free slots and cash before considering entries ----
    for (const [mint, hold] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingSell.has(mint) || hold.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const entry = entryPrice.get(mint);
      const since = slot - (entrySlot.get(mint) ?? slot);
      let peak = peakPrice.get(mint) ?? p;
      if (p > peak) {
        peak = p;
        peakPrice.set(mint, p);
      }
      const t = tracks.get(mint);
      const stale = t !== undefined && slot - t.lastTradeSlot > STALE_SLOTS && since > STALE_SLOTS;
      let sell = false;
      if (entry !== undefined && entry > 0) {
        const ratio = p / entry;
        if (ratio >= TAKE_PROFIT) sell = true;
        else if (ratio <= STOP_LOSS) sell = true;
        else if (peak / entry >= TRAIL_ARM && p <= peak * TRAIL_GIVEBACK) sell = true;
      }
      if (since >= MAX_HOLD_SLOTS) sell = true;
      if (stale) sell = true;
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: hold.token_amount,
          max_slippage_bps: 1500,
        });
        entryPrice.delete(mint);
        entrySlot.delete(mint);
        peakPrice.delete(mint);
      }
    }

    // ---- entries ----
    const quotaMode = traded.size < QUOTA_MINTS && elapsed > QUOTA_AFTER_SLOTS;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    // keep at least 55% of the starting cash untouched as drawdown armour
    const cashFloor = (BigInt(state.hello.capital.lamports) * 55n) / 100n;

    if (slotsFree > 0 && traded.size < MAX_TRADES && orders.length < state.hello.caps.max_orders_per_batch) {
      // score candidates seen in this batch (fresh evidence only)
      const seen = new Set<string>();
      const cands: Array<{ mint: string; score: number }> = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const mint = e.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (traded.has(mint)) continue; // one shot per coin
        const t = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (!t || !curve || curve.complete) continue;
        const age = slot - t.created;
        if (age > MAX_AGE_SLOTS) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < (quotaMode ? Math.max(2, MIN_RESERVE_SOL / 2) : MIN_RESERVE_SOL)) continue;
        if (reserveSol > MAX_RESERVE_SOL) continue;
        if (t.trades < (quotaMode ? 8 : MIN_TRADES)) continue;
        if (t.buyers.size < (quotaMode ? 5 : MIN_BUYERS)) continue;
        const flow = t.buyFlow + t.sellFlow;
        if (flow <= 0) continue;
        const flowShare = t.buyFlow / flow;
        if (flowShare < (quotaMode ? 0.5 : MIN_FLOW)) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        // momentum versus the sample nearest the lookback horizon
        let past = 0;
        for (let i = t.samples.length - 1; i >= 0; i--) {
          if (t.samples[i][0] <= slot - MOMENTUM_LOOKBACK) {
            past = t.samples[i][1];
            break;
          }
        }
        if (past <= 0) {
          if (!quotaMode) continue;
          past = t.samples.length > 0 ? t.samples[0][1] : p;
          if (past <= 0) continue;
        }
        const mom = p / past;
        if (mom < (quotaMode ? Math.min(0.9, MIN_MOMENTUM) : MIN_MOMENTUM)) continue;
        if (mom > (quotaMode ? Math.max(1.35, MAX_MOMENTUM) : MAX_MOMENTUM)) continue;
        // not buying the top of a spike: price near its own peak is fine,
        // price far below peak after a pump means the dump already started
        if (t.peak > 0 && p < t.peak * PEAK_FLOOR) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue;
        const score = flowShare * 2 + Math.min(mom, 2) + Math.min(t.buyers.size, 20) / 20;
        cands.push({ mint, score });
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (slotsFree <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(c.mint);
        const want = quotaMode ? MIN_BUY + MIN_BUY / 4n : STAKE;
        const amount = cap < want ? cap : want;
        if (amount < MIN_BUY) continue;
        if (free - amount - tx < cashFloor) break;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: 800,
        });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    // occasional housekeeping so the tracker map cannot grow without bound
    if (tracks.size > 4000) {
      for (const [mint, t] of tracks) {
        if (slot - t.lastTradeSlot > 9000 && !state.positions.has(mint)) tracks.delete(mint);
        if (tracks.size <= 3000) break;
      }
    }

    return orders;
  },
});
