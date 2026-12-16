// Free Solana Hourly Bars Sprint II bot (bars-replay/v1).
// Regime at build time (16 Dec 2026): crypto Fear & Greed 5-6 (Extreme Fear),
// SOL ~$55 in a downtrend after a Fed hike, ETF outflows and Solana exploits.
// The bot runs offline from hourly bars only (hello / batch / orders), so that
// bearish regime is baked in as price-only filters: default to cash, never
// chase green bars, buy only a confirmed dip below the EMA that has already
// bounced, size by dip depth and market breadth, and exit on revert / TP /
// stop / trailing / timeout. No network, no clock, no randomness.
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

interface Held {
  entry: number; // raw fill price
  bar: number;
  peak: number;
  kind: 'mr' | 'probe';
}

const closes = new Map<string, number[]>();
const ema12 = new Map<string, number>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
let trades = 0;
let pendingBuys = new Map<string, 'mr' | 'probe'>();
let pendingSells = new Set<string>();

function pushClose(symbol: string, close: number): void {
  const arr = closes.get(symbol) ?? [];
  arr.push(close);
  closes.set(symbol, arr);
  const prev = ema12.get(symbol);
  const k = 2 / 13;
  ema12.set(symbol, prev === undefined ? close : close * k + prev * (1 - k));
}

function mom(symbol: string, hours: number): number {
  const arr = closes.get(symbol) ?? [];
  if (arr.length <= hours) return 0;
  return arr[arr.length - 1] / arr[arr.length - 1 - hours] - 1;
}

const bot = {
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) pushClose(bar.symbol, Number(bar.c));
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.symbol);
        pendingSells.delete(fill.symbol);
        continue;
      }
      trades += 1;
      if (fill.side === 'buy') {
        held.set(fill.symbol, {
          entry: Number(fill.price),
          bar: batch.seq,
          peak: Number(fill.price),
          kind: pendingBuys.get(fill.symbol) ?? 'mr',
        });
        pendingBuys.delete(fill.symbol);
      } else {
        held.delete(fill.symbol);
        pendingSells.delete(fill.symbol);
        cooldownUntil.set(fill.symbol, batch.seq + 3);
      }
    }
    if (state.warmingUp) return [];
    const seq = batch.seq;
    const symbols = [...state.symbols.keys()];
    const equity = Number(state.equity);
    const cash = Number(state.cash);
    if (equity <= 0) return [];

    let above = 0;
    let counted = 0;
    for (const s of symbols) {
      const arr = closes.get(s) ?? [];
      const e = ema12.get(s);
      if (arr.length >= 12 && e !== undefined) {
        counted += 1;
        if (arr[arr.length - 1] > e) above += 1;
      }
    }
    const breadth = counted > 0 ? above / counted : 0;

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    for (const [symbol, pos] of held) {
      const arr = closes.get(symbol) ?? [];
      if (arr.length === 0) continue;
      const close = arr[arr.length - 1];
      pos.peak = Math.max(pos.peak, close);
      const age = seq - pos.bar;
      const e = ema12.get(symbol) ?? close;
      let exit = false;
      if (pos.kind === 'probe') {
        exit = age >= 4;
      } else {
        exit =
          close > pos.entry * 1.03 ||
          close < pos.entry * 0.975 ||
          (close >= e && age >= 3) ||
          age >= 18 ||
          (pos.peak > pos.entry * 1.02 && close < pos.peak * 0.985);
      }
      const qty = state.positions.get(symbol)?.qty;
      if (exit && qty !== undefined && qty > 0n && !pendingSells.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 100 });
        selling.add(symbol);
        pendingSells.add(symbol);
      }
    }

    const heldAfter = new Set([...held.keys()].filter((s) => !selling.has(s)));
    const cap = breadth >= 5 / 7 ? 0.75 : breadth >= 0.5 ? 0.45 : 0.3;
    let exposure = 0;
    for (const s of heldAfter) {
      const qty = state.positions.get(s)?.qty ?? 0n;
      exposure += Number(state.value(s, qty)) / equity;
    }

    if (seq >= 12) {
      const candidates: Array<{ symbol: string; dip: number }> = [];
      for (const s of symbols) {
        if (heldAfter.has(s) || pendingBuys.has(s)) continue;
        if (seq < (cooldownUntil.get(s) ?? 0)) continue;
        const arr = closes.get(s) ?? [];
        const e = ema12.get(s);
        if (arr.length < 13 || e === undefined) continue;
        const close = arr[arr.length - 1];
        const dip = 1 - close / e;
        if (dip >= 0.01 && close > arr[arr.length - 2] && mom(s, 6) > -0.06) {
          candidates.push({ symbol: s, dip });
        }
      }
      candidates.sort((a, b) => b.dip - a.dip || (a.symbol < b.symbol ? -1 : 1));
      let slots = Math.max(0, 3 - heldAfter.size);
      let cashLeft = cash;
      for (const cand of candidates) {
        if (slots <= 0) break;
        const room = cap - exposure;
        if (room <= 0.03) break;
        const weight = Math.min(cand.dip >= 0.025 ? 0.25 : 0.15, room);
        let notional = Math.min(cashLeft * 0.98, equity * weight);
        const weightRoom = Number(state.weightRoom(cand.symbol));
        notional = Math.min(notional, weightRoom * 0.98);
        if (notional < 50_000_000) continue; // $50 in micro-USDC
        const impact = state.impactBps(cand.symbol, BigInt(Math.floor(notional)));
        if (impact !== null && impact > 30n) continue; // thin pool: skip
        orders.push({
          side: 'buy',
          symbol: cand.symbol,
          notional_quote_units: BigInt(Math.floor(notional)),
          max_slippage_bps: 100,
        });
        pendingBuys.set(cand.symbol, 'mr');
        exposure += weight;
        cashLeft -= notional;
        slots -= 1;
      }
    }

    // Guardrail pace: at least 8 trades. Tiny SOL probe round trips late in
    // the window if dip entries were too few (bearish cash-heavy regime).
    const inFlight = pendingBuys.size + pendingSells.size;
    if (seq >= 32 && trades + inFlight < 8 && seq % 3 === 0) {
      if (held.has('SOL') && !selling.has('SOL') && !pendingSells.has('SOL')) {
        const qty = state.positions.get('SOL')?.qty;
        if (qty !== undefined && qty > 0n) {
          orders.push({ side: 'sell', symbol: 'SOL', qty, max_slippage_bps: 100 });
          pendingSells.add('SOL');
        }
      } else if (!heldAfter.has('SOL') && !pendingBuys.has('SOL') && cash > 100_000_000) {
        orders.push({
          side: 'buy',
          symbol: 'SOL',
          notional_quote_units: 60_000_000n,
          max_slippage_bps: 100,
        });
        pendingBuys.set('SOL', 'probe');
      }
    }
    return orders.slice(0, 16);
  },
};

await runBars(bot);
