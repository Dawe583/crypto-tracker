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

export async function runWalkforward(symbols: string[] = config.engine.symbols, interval = '15m') {
  const strats = loadStrategies().filter((s) => TOP.includes(s.strategy.name));
  const candleMap: Record<string, any[]> = {};
  for (const sym of symbols) candleMap[sym] = (await refreshSymbol(sym, interval))?.candles ?? [];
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
      pass: bestParams ? halfResults[JSON.stringify(bestParams)] > 0 : false,
    });
  }
  const file = `data/walkfwd-${interval}.json`;
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), interval, symbols, results: rows }, null, 2));
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const iv = process.argv[2] ?? '15m';
  const rows = await runWalkforward(undefined, iv);
  console.log(`${'STRATEGY'.padEnd(20)} ${'IN$'.padStart(9)} ${'OUT$'.padStart(9)}  PASS`);
  for (const r of rows)
    console.log(`${r.strategy.padEnd(20)} ${r.bestInSample.toFixed(2).padStart(9)} ${r.outOfSample.toFixed(2).padStart(9)}  ${r.pass ? 'yes' : 'NO'}`);
}
