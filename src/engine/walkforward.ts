// Walk-forward validation: tune params on the first half of candles, verify on the second half.
// Anti-overfitting check — a config only counts if it holds out-of-sample.
// `npm run walkfwd [interval]` — writes data/walkfwd-<interval>.json.
import { writeFileSync } from 'node:fs';
import { loadStrategies } from '../strategies/registry.js';
import { refreshSymbol } from './market.js';
import { replayOne } from './backtest.js';
import { config } from '../config.js';

const GRIDS: Record<string, Record<string, number[]>> = {
  rsi_reversion: { oversold: [25, 30, 35], exitAt: [50, 55] },
  stoch_cross: { zone: [15, 20, 25] },
  ema_cross: { fast: [8, 12], slow: [34, 55] },
  zscore_reversion: { entryZ: [-2, -2.5] },
  obv_drift: { n: [15, 20, 30] },
  bollinger_reversion: { mult: [1.8, 2.5] },
  donchian: { n: [20, 50] },
  macd_bb_v1: { atrMult: [2, 2.5, 3], rewardR: [1.5, 2, 3] },
};

const TOP = Object.keys(GRIDS);

function* combos(grid: Record<string, number[]>): Generator<Record<string, number>> {
  const keys = Object.keys(grid);
  if (!keys.length) { yield {}; return; }
  const idx = keys.map(() => 0);
  for (;;) {
    const out: Record<string, number> = {};
    keys.forEach((k, i) => (out[k] = grid[k][idx[i]]));
    yield out;
    for (let i = keys.length - 1; i >= 0; i--) {
      if (++idx[i] < grid[keys[i]].length) break;
      idx[i] = 0;
      if (i === 0) return;
    }
  }
}

// Paginated Kraken OHLC for deep history (up to ~2000 bars). Kraken returns <=720
// candles per request forward from `since`; no API key needed.
const KRAKEN_PAIR: Record<string, string> = { BTC: 'XBTUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', XRP: 'XRPUSD', DOGE: 'DOGEUSD', ADA: 'ADAUSD', AVAX: 'AVAXUSD', LINK: 'LINKUSD', DOT: 'DOTUSD' };
const KRAKEN_MIN: Record<string, number> = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };

export async function fetchDeepCandles(symbol: string, interval: string, bars = 2000): Promise<any[]> {
  const mins = KRAKEN_MIN[interval];
  const base = symbol.replace(/USDT$|USD$/, '');
  const pair = KRAKEN_PAIR[base];
  if (!mins || !pair) return [];
  const stepMs = mins * 60_000;
  const out: any[] = [];
  let since = Math.floor((Date.now() - bars * stepMs) / 1000);
  for (let page = 0; page < Math.ceil(bars / 720) && out.length < bars; page++) {
    const r = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${mins}&since=${since}`, { signal: AbortSignal.timeout(8_000) });
    if (!r.ok) break;
    const j: any = await r.json();
    if (j.error?.length) break;
    const rows = Object.entries(j.result).find(([k]) => k !== 'last')?.[1] as any[] | undefined;
    if (!rows?.length) break;
    for (const k of rows) {
      const t = +k[0] * 1000;
      if (!out.length || t > out[out.length - 1].t) out.push({ t, o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[6] });
    }
    since = Math.floor(out[out.length - 1].t / 1000) + 1;
    if (rows.length < 2) break;
  }
  return out;
}

export async function runWalkforward(symbols: string[] = config.engine.symbols, interval = '15m', deep = false) {
  const strats = loadStrategies().filter((s) => TOP.includes(s.strategy.name));
  const candleMap: Record<string, any[]> = {};
  for (const sym of symbols)
    candleMap[sym] = deep ? await fetchDeepCandles(sym, interval) : ((await refreshSymbol(sym, interval))?.candles ?? []);
  const rows: any[] = [];
  for (const st of strats) {
    const halfResults: Record<string, number> = {};
    let bestParams: Record<string, number> | null = null;
    let bestIn = -Infinity;
    for (const params of combos(GRIDS[st.strategy.name])) {
      const merged = { ...st.params, ...params };
      let inSample = 0, outSample = 0;
      for (const sym of symbols) {
        const candles = candleMap[sym];
        if (candles.length < 120) continue;
        const mid = Math.floor(candles.length / 2);
        inSample += replayOne(st.strategy, merged, sym, candles.slice(0, mid)).pnlUsd;
        outSample += replayOne(st.strategy, merged, sym, candles.slice(mid)).pnlUsd;
      }
      halfResults[JSON.stringify(params)] = +outSample.toFixed(2);
      if (inSample > bestIn) { bestIn = inSample; bestParams = params; }
    }
    rows.push({
      strategy: st.strategy.name,
      bestInSample: +bestIn.toFixed(2),
      tunedParams: bestParams,
      outOfSample: bestParams ? halfResults[JSON.stringify(bestParams)] : 0,
      pass: bestParams ? halfResults[JSON.stringify(bestParams)] > 0 && bestIn > 0 : false,   // real validation: must profit in BOTH halves, not inverted noise
    });
  }
  const tag = deep ? `${interval}-deep` : interval;
  const file = `data/walkfwd-${tag}.json`;
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), interval, deep, symbols, results: rows }, null, 2));
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const iv = process.argv[2] ?? '15m';
  const deep = process.argv.includes('deep');
  const rows = await runWalkforward(undefined, iv, deep);
  console.log(`${'STRATEGY'.padEnd(20)} ${'IN$'.padStart(9)} ${'OUT$'.padStart(9)}  PASS`);
  for (const r of rows)
    console.log(`${r.strategy.padEnd(20)} ${r.bestInSample.toFixed(2).padStart(9)} ${r.outOfSample.toFixed(2).padStart(9)}  ${r.pass ? 'yes' : 'NO'}`);
}
