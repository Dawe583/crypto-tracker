// Engine loop: refresh candles -> exits first -> strategy eval -> risk veto ->
// paper fill -> ledger -> snapshot. One decision unit per cycle, hold when late.
import { logger } from '../logger.js';
import { config } from '../config.js';
import { DEFAULT_CLOSED_BARS, refreshSymbol, validClosedBars, type Feed, type fetchSymbol } from './market.js';
import { managedSize, MANAGED_SLIPPAGE_BPS, positionExit, slippedPrice } from './execution.js';
import { PaperPortfolio } from './portfolio.js';
import { RiskEngine } from './risk.js';
import { ledgerAppend, ledgerResumeLatestCheckpoint, type LedgerRecord } from './ledger.js';
import { loadStrategies } from '../strategies/registry.js';
import { getGoldSnapshot, listSignals } from '../store.js';
import { engineState } from './state.js';
import { watchedAddresses } from '../wallets.js';
import type { DecisionRecord, Fill, StrategyContext, TradeIntent } from './types.js';

export type EngineCheckpoint = {
  portfolio: ReturnType<PaperPortfolio['checkpoint']>;
  risk: ReturnType<RiskEngine['checkpoint']>;
  stats: [string, { pnl: number; trades: number; wins: number }][];
  lastSignalBars?: [string, number][];
  signalFingerprints?: [string, string][];
};

export function createPaperEngine(options: {
  state: typeof engineState;
  append: (type: LedgerRecord['type'], data: unknown) => void;
  refresh: typeof fetchSymbol;
  signals: () => StrategyContext['signals'];
  strategies?: ReturnType<typeof loadStrategies>;
  checkpointObservations?: boolean;
}) {
  const { state } = options;
  const portfolio = new PaperPortfolio(config.engine.startUsd);
  const risk = new RiskEngine({
    maxPositionUsd: config.engine.maxPositionUsd,
    maxTotalUsd: config.engine.maxTotalUsd,
    maxOpenPositions: config.engine.maxOpenPositions,
    dailyLossPct: config.engine.dailyLossPct,
    minConfidence: config.engine.minConfidence,
    cooldownMin: config.engine.cooldownMin,
    startEquityUsd: config.engine.startUsd,
  });
  const strategies = options.strategies ?? loadStrategies();
  const equityCurve = [...(state.snapshot?.equityCurve ?? [])];
  const perStrategy = new Map<string, { pnl: number; trades: number; wins: number }>();
  const lastSignalBars = new Map<string, number>();
  const signalFingerprints = new Map<string, string>();
  let checkpointDirty = false;

  function checkpointState(): EngineCheckpoint {
    return { portfolio: portfolio.checkpoint(), risk: risk.checkpoint(), stats: [...perStrategy],
      lastSignalBars: [...lastSignalBars], signalFingerprints: [...signalFingerprints] };
  }

  function restore(checkpoint: EngineCheckpoint) {
    const validStats = Array.isArray(checkpoint?.stats) && checkpoint.stats.every((entry) => Array.isArray(entry)
      && typeof entry[0] === 'string' && entry[0] !== '' && entry[1]
      && Number.isFinite(entry[1].pnl)
      && Number.isSafeInteger(entry[1].trades) && entry[1].trades >= 0
      && Number.isSafeInteger(entry[1].wins) && entry[1].wins >= 0 && entry[1].wins <= entry[1].trades);
    const validBars = checkpoint?.lastSignalBars === undefined || (Array.isArray(checkpoint.lastSignalBars)
      && checkpoint.lastSignalBars.every((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && entry[0] !== ''
        && Number.isFinite(entry[1]) && entry[1] >= 0));
    const validFingerprints = checkpoint?.signalFingerprints === undefined || (Array.isArray(checkpoint.signalFingerprints)
      && checkpoint.signalFingerprints.every((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && entry[0] !== ''
        && typeof entry[1] === 'string' && entry[1] !== ''));
    if (!validStats || !validBars || !validFingerprints) throw new Error('invalid paper engine ledger checkpoint');
    portfolio.restoreCheckpoint(checkpoint.portfolio);
    risk.restoreCheckpoint(checkpoint.risk);
    for (const [name, stats] of checkpoint.stats) perStrategy.set(name, stats);
    for (const [key, bar] of checkpoint.lastSignalBars ?? []) lastSignalBars.set(key, bar);
    for (const [key, fingerprint] of checkpoint.signalFingerprints ?? []) signalFingerprints.set(key, fingerprint);
  }

  function append(type: LedgerRecord['type'], data: unknown) {
    try {
      options.append(type, data);
    } catch (err) {
      state.halted = true;
      throw err;
    }
  }

  function statFor(name: string) {
    let s = perStrategy.get(name);
    if (!s) { s = { pnl: 0, trades: 0, wins: 0 }; perStrategy.set(name, s); }
    return s;
  }

  function recordFill(fill: Fill) {
    if (fill.side === 'sell') {
      const pnl = fill.pnlUsd ?? 0;
      risk.recordClose(fill.strategy, pnl, fill.ts);
      const stats = statFor(fill.strategy);
      stats.pnl += pnl;
      stats.trades += 1;
      if (pnl > 0) stats.wins += 1;
    }
    append('fill', { ...fill, checkpoint: checkpointState() });
    checkpointDirty = false;
  }

  function checkExits(prices: Map<string, number>, now: number) {
    const stopped = new Set<string>();
    for (const p of [...portfolio.positions.values()]) {
      const px = prices.get(p.symbol);
      if (!px) continue;
      const priorPeak = p.trailing?.peak;
      const reason = positionExit(p, px, now);
      if (priorPeak !== p.trailing?.peak) checkpointDirty = true;
      if (!reason) continue;
      const price = slippedPrice(px, 'sell', MANAGED_SLIPPAGE_BPS);
      const fill = portfolio.close(p.strategy, p.symbol, price, config.engine.feePct, reason, now);
      if (fill) {
        stopped.add(`${p.strategy}|${p.symbol}`);
        recordFill(fill);
        const rec: DecisionRecord = { strategy: p.strategy, symbol: p.symbol, action: 'sell', confidence: 1, reason, price: fill.price, usd: fill.usd, pnlUsd: fill.pnlUsd, ts: now };
        append('decision', rec);
        state.decisions.unshift(rec);
        logger.info({ symbol: p.symbol, strategy: p.strategy, pnl: fill.pnlUsd }, 'position closed');
      }
    }
    return { stopped };
  }

  async function cycle() {
    if (state.halted) throw new Error('paper ledger unavailable; restart required');
    const symbols = config.engine.symbols;
    const marketSymbols = [...new Set([...symbols, ...Array.from(portfolio.positions.values(), (p) => p.symbol)])];
    const feeds = new Map<string, Feed>();
    for (const [symbol, feed] of await Promise.all(marketSymbols.map(async (symbol) => {
      const closedBars = Math.max(0, ...strategies.filter(({ strategy, enabled }) =>
        (enabled && symbols.includes(symbol)) || portfolio.positions.has(`${strategy.name}|${symbol}`))
        .map(({ strategy }) => strategy.closedBars ?? DEFAULT_CLOSED_BARS));
      return [symbol, await options.refresh(symbol, config.engine.interval, { closedBars })] as const;
    }))) {
      if (feed && Number.isFinite(feed.price) && feed.price > 0) feeds.set(symbol, feed);
    }
    if (state.halted || !feeds.size) return feeds;
    const prices = new Map([...feeds].map(([symbol, feed]) => [symbol, feed.price] as const));

    const now = Date.now();
    const marksFor = (positions: ReturnType<PaperPortfolio['checkpoint']>['positions']) => {
      const marks = new Map<string, number>();
      for (const symbol of new Set([...symbols, ...positions.map((p) => p.symbol)])) {
        const mark = prices.get(symbol) ?? state.snapshot?.prices[symbol];
        if (mark !== undefined) marks.set(symbol, mark);
      }
      for (const p of positions) {
        const priorMark = state.snapshot?.positions.find((previous) => previous.id === p.id)?.markPrice;
        if (!marks.has(p.symbol) && priorMark !== undefined) marks.set(p.symbol, priorMark);
      }
      return marks;
    };
    if (!risk.isKilled()) {
      const priorDay = risk.baselineDay;
      risk.rollDay(portfolio.equity(marksFor([...portfolio.positions.values()])), now);
      checkpointDirty ||= risk.baselineDay !== priorDay;
    }
    const { stopped } = checkExits(prices, now);
    const signals = options.signals();
    const signalFingerprint = JSON.stringify(signals);

    for (const { strategy, params, enabled } of strategies) {
      const held = [...portfolio.positions.values()].filter((p) => p.strategy === strategy.name).map((p) => p.symbol);
      for (const symbol of new Set(enabled ? [...symbols, ...held] : held)) {
        const feed = feeds.get(symbol);
        if (!feed || feed.candles.length < 30) continue;
        const key = `${strategy.name}|${symbol}`;
        const candles = validClosedBars(feed, config.engine.interval, strategy.closedBars ?? DEFAULT_CLOSED_BARS);
        if (!candles.length) continue;
        const bar = candles[candles.length - 1].t;
        const priorBar = lastSignalBars.get(key) ?? -Infinity;
        if (bar < priorBar || (bar === priorBar && signalFingerprints.get(key) === signalFingerprint)) continue;
        lastSignalBars.set(key, bar);
        signalFingerprints.set(key, signalFingerprint);
        checkpointDirty = true;
        let intents: TradeIntent[] = [];
        try {
          intents = strategy.evaluate({ symbol, candles, price: candles[candles.length - 1].c,
            positions: [...portfolio.positions.values()], signals, params });
        } catch (e) { logger.warn({ err: String(e), strategy: strategy.name, symbol }, 'strategy eval failed'); }
        for (const i of intents) {
          if (i.side === 'buy' && (!enabled || !symbols.includes(symbol) || stopped.has(key))) continue;
          const rec: DecisionRecord = { strategy: i.strategy, symbol, action: i.side, confidence: i.confidence, reason: i.reason, ts: now };
          if (i.side === 'sell') {
            const p = portfolio.positions.get(key);
            const price = slippedPrice(feed.price, 'sell', MANAGED_SLIPPAGE_BPS);
            const fill = portfolio.close(i.strategy, symbol, price, config.engine.feePct, i.reason, now);
            if (fill) {
              recordFill(fill);
              rec.price = fill.price;
              rec.usd = fill.usd;
              rec.pnlUsd = fill.pnlUsd;
            }
            rec.vetoed = fill ? undefined : 'no position to close';
            append('decision', rec);
            state.decisions.unshift(rec);
            continue;
          }
          const positions = [...portfolio.positions.values()];
          const exposure = positions.reduce((total, p) => {
            const mark = prices.get(p.symbol) ?? p.entryPrice;
            return total + (mark === p.entryPrice ? p.sizeUsd : p.qty * mark);
          }, 0);
          const equity = portfolio.equity(prices);
          const sizeUsd = i.management ? managedSize(i, equity, config.engine.feePct, MANAGED_SLIPPAGE_BPS,
            Math.min(config.engine.maxPositionUsd, config.engine.maxTotalUsd - exposure)) : i.sizeUsd;
          const veto = positions.some((p) => !prices.has(p.symbol))
            ? 'market price unavailable for an open position'
            : i.management && !((sizeUsd ?? 0) >= 5)
              ? 'managed size below minimum or invalid risk parameters'
              : risk.check({ ...i, sizeUsd }, positions, equity, exposure, now);
          if (veto) { rec.vetoed = veto; append('decision', rec); append('risk', rec); state.decisions.unshift(rec); continue; }
          const price = slippedPrice(feed.price, 'buy', MANAGED_SLIPPAGE_BPS);
          const fill = portfolio.open({ ...i, sizeUsd }, price, config.engine.feePct, now);
          if (fill) {
            recordFill(fill);
            rec.price = fill.price;
            rec.usd = fill.usd;
            append('decision', rec);
            state.decisions.unshift(rec);
            logger.info({ symbol, strategy: i.strategy, usd: fill.usd }, 'position opened');
          } else { rec.vetoed = 'insufficient cash or duplicate position'; append('decision', rec); state.decisions.unshift(rec); }
        }
      }
    }

    if (options.checkpointObservations && checkpointDirty) {
      append('checkpoint', { checkpoint: checkpointState() });
      checkpointDirty = false;
    }
    const positions = [...portfolio.positions.values()];
    const marks = marksFor(positions);
    const eq = portfolio.equity(marks);
    const unrealizedUsd = portfolio.unrealized(marks);
    if (positions.every((p) => prices.has(p.symbol))) {
      equityCurve.push({ ts: Date.now(), equityUsd: eq });
      if (equityCurve.length > 2000) equityCurve.shift();
      append('equity', { equityUsd: eq, cashUsd: portfolio.cashUsd, unrealizedUsd });
    }
    state.snapshot = {
      equityUsd: eq,
      cashUsd: portfolio.cashUsd,
      realizedUsd: portfolio.realizedUsd,
      unrealizedUsd,
      feesUsd: portfolio.feesUsd,
      dayStartEquityUsd: risk.baselineEquity,
      dayStart: risk.baselineDay,
      positions: positions.map((p) => {
        const markPrice = marks.get(p.symbol) ?? p.entryPrice;
        return { ...p, markPrice, unrealizedUsd: p.qty * markPrice - p.sizeUsd - (p.entryFeeUsd ?? 0) };
      }),
      stats: Object.fromEntries([...perStrategy.entries()]),
      equityCurve: equityCurve.slice(-500),
      killed: risk.killed,
      prices: Object.fromEntries(marks),
      cycleAt: new Date().toISOString(),
    };
    if (state.decisions.length > 300) state.decisions.length = 300;
    return feeds;
  }

  return { portfolio, risk, cycle, restore, checkpoint: checkpointState };
}

const watchedWallets = {
  base: new Set(watchedAddresses('base').map((address) => address.toLowerCase())),
  ethereum: new Set(watchedAddresses('ethereum').map((address) => address.toLowerCase())),
};

export function exchangeSymbolForBase(base: string, symbols = config.engine.symbols): string | undefined {
  const normalized = base.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return symbols.find((symbol) => symbol === normalized || symbol.replace(/(USDT|USDC|USD)$/, '') === normalized);
}

export function whaleSymbolCounts(whales: Array<{ token: { symbol: string } }>, symbols = config.engine.symbols): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const signal of whales) {
    const symbol = exchangeSymbolForBase(signal.token.symbol, symbols);
    if (symbol) counts[symbol] = Math.min((counts[symbol] ?? 0) + 1, 50);
  }
  return counts;
}

export function goldSpreadsBySymbol(
  quotes: Array<{ symbol: string; chain: 'base' | 'ethereum'; deviationPct: number; stale: boolean }>,
  symbols = config.engine.symbols,
): Record<string, number> {
  const spreads: Record<string, number> = {};
  for (const quote of quotes) {
    const symbol = exchangeSymbolForBase(quote.symbol, symbols);
    if (symbol && !quote.stale && (quote.chain === 'base' || spreads[symbol] === undefined)) spreads[symbol] = quote.deviationPct;
  }
  return spreads;
}

function monitorSignals() {
  const now = Date.now();
  const whales = listSignals('whale_buy', Infinity).filter((s) => {
    const wallet = s.whale?.wallet;
    const age = now - Date.parse(s.createdAt);
    return typeof wallet === 'string' && watchedWallets[s.chain].has(wallet.toLowerCase()) && age >= 0 && age < 4 * 3600_000;
  });
  const gold = getGoldSnapshot();
  const goldSpread = goldSpreadsBySymbol(gold.quotes);
  return { whaleBuys: Math.min(whales.length, 50), newPools: listSignals('new_pool', 50).length, goldSpread, whaleSymbols: whaleSymbolCounts(whales) };
}

const strategies = loadStrategies();
const local = createPaperEngine({
  state: engineState, append: ledgerAppend, signals: monitorSignals, strategies,
  checkpointObservations: true,
  refresh: (symbol, interval, options) => refreshSymbol(symbol, interval, { ...options, requireRecent: true }),
});
export const { portfolio, risk } = local;
let recovered = false;

export async function runEngineCycle() {
  if (engineState.halted) throw new Error('paper ledger unavailable; restart required');
  if (!recovered) {
    try {
      const previous = ledgerResumeLatestCheckpoint<{ checkpoint?: EngineCheckpoint }>();
      if (previous?.data.checkpoint) local.restore(previous.data.checkpoint);
      else if (previous?.type === 'checkpoint') throw new Error('invalid paper ledger checkpoint');
      else if (previous) logger.warn('legacy paper ledger fill has no checkpoint; starting a new simulated portfolio');
      recovered = true;
    } catch (err) {
      engineState.halted = true;
      throw err;
    }
  }
  await local.cycle();
}

export function startEngineLoop() {
  const enabled = strategies.filter((s) => s.enabled).map((s) => s.strategy.name);
  logger.info({ strategies: enabled, symbols: config.engine.symbols, interval: config.engine.interval }, 'trading engine starting');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runEngineCycle();
    } catch (e) {
      logger.error({ err: String(e) }, 'engine cycle failed');
    } finally {
      running = false;
    }
  };
  tick();
  return setInterval(tick, config.engine.pollMs);
}
