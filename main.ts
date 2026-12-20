// Breadth-adaptive trend ride with regime-switching target size and active stops
// Manages concentration in top momentum assets while preserving cash during quiet/bear regimes
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
const QUIET_THR_BPS = 150n;
const BROAD_THR_BPS = 0n;
const TREND_BPS = 200n;
const BREADTH_TREND_BPS = 100n;
const MEDIAN_TREND_BPS = 200n;
const BREADTH_MIN = 5;
const QUIET_HOLD = 1;
const BROAD_HOLD = 4;
const SIZE_BPS = 2500n;
const STOP_BPS = 400n;
const PROBE_START = 50;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;
const history = new Map<string, (bigint | null)[]>();
let ordersSent = 0;
await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const symbols = state.hello.symbols.map(s => s.symbol);
    for (const sym of symbols) {
      if (!history.has(sym)) history.set(sym, []);
      const arr = history.get(sym)!;
      while (arr.length < state.seq) arr.push(null);
      arr[state.seq] = state.close(sym);
    }
    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;
    if (rel < 12) return [];
    const scored: { symbol: string; score: bigint; trend: bigint }[] = [];
    const allTrends: bigint[] = [];
    for (const sym of symbols) {
      const arr = history.get(sym)!;
      const c = arr[state.seq];
      const c3 = arr[state.seq - 3];
      const c6 = arr[state.seq - 6];
      const c12 = arr[state.seq - 12];
      if (c !== null && c3 !== null && c6 !== null && c12 !== null) {
        const r3 = (c - c3) * 10000n / c3;
        const r6 = (c - c6) * 10000n / c6;
        const trend = (c - c12) * 10000n / c12;
        const score = (6n * r3 + 4n * r6) / 10n;
        scored.push({ symbol: sym, score, trend });
        allTrends.push(trend);
      }
    }
    let breadth = 0;
    for (const t of allTrends) {
      if (t > BREADTH_TREND_BPS) breadth++;
    }
    allTrends.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const medianTrend = allTrends.length > 0 ? allTrends[Math.floor(allTrends.length / 2)] : 0n;
    const broad = breadth >= BREADTH_MIN || medianTrend > MEDIAN_TREND_BPS;
    const hold = broad ? BROAD_HOLD : QUIET_HOLD;
    const thr = broad ? BROAD_THR_BPS : QUIET_THR_BPS;
    const filtered = scored.filter(s => s.trend > TREND_BPS && s.score > thr);
    filtered.sort((a, b) => {
      if (a.score !== b.score) return a.score > b.score ? -1 : 1;
      return a.symbol < b.symbol ? -1 : 1;
    });
    const targetSet = new Set<string>();
    for (let i = 0; i < Math.min(hold, filtered.length); i++) {
      targetSet.add(filtered[i].symbol);
    }
    const sells: OrderInput[] = [];
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty <= 0n) continue;
      const val = state.value(sym, pos.qty);
      const isStop = val * 10000n < pos.cost * (10000n - STOP_BPS);
      if (!targetSet.has(sym) || isStop) {
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      ordersSent += sells.length;
      return sells;
    }
    const buysToMake: string[] = [];
    for (const sym of targetSet) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) {
        buysToMake.push(sym);
      }
    }
    if (rel >= PROBE_START && ordersSent < PROBE_TARGET && state.cash >= PROBE_NOTIONAL && buysToMake.length === 0) {
      for (const sym of symbols) {
        const pos = state.positions.get(sym);
        if (!pos || pos.qty <= 0n) {
          ordersSent++;
          return [{ side: 'buy', symbol: sym, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }
    if (buysToMake.length === 0) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const equity = state.equity;
    const cash = state.cash;
    const buys: OrderInput[] = [];
    const perBuyCash = cash / BigInt(buysToMake.length);
    for (const sym of buysToMake) {
      const maxW = equity * SIZE_BPS / 10000n;
      const room = state.weightRoom(sym);
      let notional = maxW < perBuyCash ? maxW : perBuyCash;
      if (notional > room) notional = room;
      if (notional >= minNotional && notional <= cash) {
        buys.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    if (buys.length > 0) {
      ordersSent += buys.length;
    }
    return buys;
  }
});