// Animated paper-trading deck with an explicitly labeled hosted demo fallback;
// canvases animate continuously via requestAnimationFrame.
'use strict';
const $ = (id) => document.getElementById(id);
window.DECK_DEMO_FALLBACK = window.DECK_DEMO_FALLBACK || document.documentElement?.dataset.deckDemoFallback === 'true';
const fmt$ = (n, d = 0) => (n == null ? '—' : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: Math.max(2, d) })}`);
const cls = (n) => (n >= 0 ? 'pos' : 'neg');
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
const ago = (ts) => { const s = (Date.now() - ts) / 1000; return s < 60 ? `${s | 0}s` : s < 3600 ? `${(s / 60) | 0}m` : `${(s / 3600) | 0}h`; };

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let motionPaused = sessionStorage.getItem('motionPaused') === 'true';
const isStill = () => motionPaused || reducedMotion.matches;
let visualTime = 0, lastSync = 0, refreshVersion = 0;
function updateMotion() {
  document.body.classList.toggle('motion-paused', isStill());
  $('motionToggle').textContent = reducedMotion.matches ? 'Reduced motion' : motionPaused ? 'Resume motion' : 'Pause motion';
  $('motionToggle').setAttribute('aria-pressed', String(isStill()));
  $('motionToggle').disabled = reducedMotion.matches;
  drawSlow();
}

function setText(id, value) {
  const el = $(id);
  if (el.textContent === String(value)) return;
  if (el.textContent !== '—' && !isStill()) {
    el.classList.remove('value-tick');
    void el.offsetWidth;
    el.classList.add('value-tick');
  }
  el.textContent = value;
}

const utc = (ts) => new Date(ts).toISOString().slice(11, 19);

let TOKEN = sessionStorage.getItem('apiToken') || '';
let tokenRequest;
const api = async (path, opts = {}, retried = false) => {
  const { headers: extraHeaders, ...rest } = opts;
  const r = await fetch(path, { ...rest, signal: AbortSignal.timeout(10_000),
    headers: { ...extraHeaders, ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) } });
  if (r.status === 401 && !retried) {
    tokenRequest ??= Promise.resolve().then(() => {
      const token = prompt('Enter the configured API token to connect this deck.');
      if (token) { TOKEN = token; sessionStorage.setItem('apiToken', TOKEN); }
      return token;
    });
    if (await tokenRequest) return api(path, opts, true);
  }
  if (!r.ok) {
    const error = new Error(r.status === 401 ? 'API token required · reload to reconnect' : `API unavailable (${r.status})`);
    error.status = r.status;
    throw error;
  }
  return r.json();
};

const ctx2d = (id) => {
  const c = $(id);
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = c.clientWidth || c.parentElement.clientWidth - 20;
  const h = c.clientHeight || c.height;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
  }
  const x = c.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.globalAlpha = 1; x.shadowBlur = 0; x.lineWidth = 1;
  x.textAlign = 'left'; x.lineCap = 'butt'; x.font = '10px monospace'; x.setLineDash([]);
  return { x, w, h };
};

const STATE = { snap: null, halted: false, strats: [], decisions: [], candles: {}, marketAt: {}, publicMarkets: {}, scanner: {}, sym: 'BTCUSDT', whales: 0, pools: 0, gold: [], book: null, bookAt: 0 };
const MARKET_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT', 'AVAXUSDT', 'LINKUSDT'];
let demoMode = false;
let marketRequest = null, marketRequestedAt = 0, marketFailed = false;
let scannerFetchedAt = 0;
const marketPrices = () => demoMode
  ? Object.fromEntries(MARKET_SYMBOLS.map((symbol) => [symbol, STATE.publicMarkets[symbol]?.price ?? null]))
  : STATE.snap?.prices || {};
const publicMarketCached = (symbol) => {
  if (!demoMode) return false;
  const feed = STATE.publicMarkets[symbol];
  return !!feed?.price && (marketFailed || feed.failed || Date.now() - (feed.lastFetch ?? 0) > 90_000);
};

async function refreshPublicMarkets() {
  if (marketRequest) return marketRequest;
  if (Date.now() - marketRequestedAt < 30_000) return;
  marketRequestedAt = Date.now();
  marketRequest = (async () => {
    try {
      const response = await fetch('/api/market', { signal: AbortSignal.timeout(25_000) });
      if (!response.ok) throw new Error('Market unavailable');
      const { markets } = await response.json();
      if (!markets || !Object.keys(markets).length) throw new Error('Market unavailable');
      if (!demoMode) return;
      for (const symbol of MARKET_SYMBOLS) {
        const feed = markets[symbol];
        if (Number.isFinite(feed?.price) && feed.price > 0 && feed.candles?.length > 1 && Number.isFinite(feed.lastFetch)) {
          STATE.publicMarkets[symbol] = { ...feed, failed: false };
          STATE.candles[symbol] = feed.candles;
          STATE.marketAt[symbol] = feed.lastFetch;
        } else if (STATE.publicMarkets[symbol]) STATE.publicMarkets[symbol].failed = true;
      }
      marketFailed = false;
    } catch {
      marketFailed = true;
    } finally {
      marketRequest = null;
      if (demoMode) { renderStatic(); drawSlow(); }
    }
  })();
  return marketRequest;
}


function scannerSymbols() {
  const live = Object.keys(STATE.snap?.prices || {});
  return live.length ? live : MARKET_SYMBOLS;
}

function scannerCandles(symbol) {
  return demoMode ? STATE.publicMarkets[symbol]?.candles || [] : STATE.scanner[symbol] || STATE.candles[symbol] || [];
}

async function refreshMarketScanner() {
  if (demoMode || Date.now() - scannerFetchedAt < 25_000) return;
  scannerFetchedAt = Date.now();
  const symbols = scannerSymbols();
  await Promise.allSettled(symbols.map(async (symbol) => {
    if ((STATE.candles[symbol] || []).length > 1) {
      STATE.scanner[symbol] = STATE.candles[symbol];
      return;
    }
    const feed = await api(`/api/engine/candles?symbol=${symbol}`);
    if (feed?.candles?.length > 1) {
      STATE.scanner[symbol] = feed.candles;
      STATE.marketAt[symbol] = Number.isFinite(feed.lastFetch) && feed.lastFetch > 0 ? feed.lastFetch : 0;
    }
  }));
}

function loadDemo() {
  const now = Date.now(), phase = now / 12000;
  const symbols = MARKET_SYMBOLS;
  const bases = [96700, 3420, 186, 1.94, .32, .87];
  const names = ['ema_cross', 'rsi_reversion', 'bollinger_reversion', 'breakout', 'macd_momentum', 'atr_trend'];
  STATE.candles = Object.fromEntries(Object.entries(STATE.publicMarkets).map(([symbol, feed]) => [symbol, feed.candles]));
  STATE.marketAt = Object.fromEntries(Object.entries(STATE.publicMarkets).map(([symbol, feed]) => [symbol, feed.lastFetch]));
  if (!symbols.includes(STATE.sym)) STATE.sym = symbols[0];
  STATE.strats = names.map((name) => ({ name, enabled: true }));
  STATE.decisions = Array.from({ length: 36 }, (_, i) => ({ ts: now - i * 1700, strategy: names[i % names.length],
    symbol: symbols[i % symbols.length], action: i % 7 === 0 ? 'buy' : 'hold', confidence: .62 + (i % 7) * .04,
    reason: 'Generated demonstration event · not an engine decision' }));
  const equityCurve = Array.from({ length: 100 }, (_, i) => ({ ts: now - (99 - i) * 60000, equityUsd: 10000 + i * 3.2 + Math.sin(i / 7 + phase) * 24 }));
  const equityUsd = equityCurve.at(-1).equityUsd;
  STATE.snap = { ts: now, killed: false, equityUsd, cashUsd: equityUsd - 600, realizedUsd: equityUsd - 10012, unrealizedUsd: 12, prices: {}, equityCurve,
    positions: symbols.slice(0, 2).map((symbol, i) => ({ symbol, strategy: names[i], entryPrice: bases[i] * .98, markPrice: bases[i], sizeUsd: 300, unrealizedUsd: 6 })),
    stats: Object.fromEntries(names.map((name, i) => [name, { pnl: 35 + i * 7, trades: 12 + i, wins: 8 + i }])) };
  STATE.whales = 18; STATE.pools = 7; STATE.gold = [];
}

// ---------- data ----------
async function refresh() {
  const version = ++refreshVersion;
  const symbol = STATE.sym;
  try {
  const [snap, strats, decisions, candles, whales, pools, gold] = await Promise.all([
    api('/api/engine/snapshot'),
    api('/api/engine/strategies'),
    api('/api/engine/decisions?limit=120'),
    api(`/api/engine/candles?symbol=${symbol}`),
    api('/api/whales?limit=30'),
    api('/api/pools?limit=30'),
    api('/api/gold'),
  ]);
  if (version !== refreshVersion) return;
  if (demoMode) {
    STATE.snap = null; STATE.candles = {}; STATE.marketAt = {}; STATE.scanner = {}; bookLevels = null; mcPaths.length = 0;
  }
  demoMode = false;
  $('demoBanner').hidden = true;
  STATE.halted = snap?.halted === true;
  if (snap?.empty || STATE.halted) STATE.snap = null;
  else if (snap) STATE.snap = snap;
  STATE.strats = strats || STATE.strats;
  STATE.decisions = decisions || STATE.decisions;
  if (candles?.candles?.length) {
    STATE.candles[symbol] = candles.candles;
    STATE.marketAt[symbol] = Number.isFinite(candles.lastFetch) && candles.lastFetch > 0 ? candles.lastFetch : 0;
  }
  STATE.whales = whales?.available === false ? null : whales?.count ?? 0;
  STATE.pools = pools?.available === false ? null : pools?.count ?? 0;
  STATE.gold = gold?.assets || [];
  lastSync = Date.now();
  document.body.classList.toggle('data-stale', STATE.halted);
  $('connection').textContent = STATE.halted ? 'HALTED' : snap?.killed ? 'STOPPED' : snap?.empty ? 'WARMING UP' : 'CONNECTED';
  $('lastSync').textContent = STATE.halted ? 'ENGINE HALTED · LAST RECEIVED PORTFOLIO MAY BE STALE' : `LAST SYNC ${utc(lastSync)} UTC`;
  const progress = document.querySelector('.sync-progress');
  progress.getAnimations().forEach((a) => { a.currentTime = 0; });
  await refreshMarketScanner();
  renderStatic();
  drawSlow();
  } catch (err) {
    if (version !== refreshVersion) return;
    if (window.DECK_DEMO_FALLBACK && !STATE.halted && err.status !== 401 && err.status !== 403) {
      demoMode = true;
      loadDemo();
      document.body.classList.remove('data-stale');
      $('demoBanner').hidden = false;
      $('connection').textContent = 'DEMO';
      $('lastSync').textContent = 'DEMO PORTFOLIO & TRADES · MARKET REFRESH ~30s';
      renderStatic(); drawSlow();
      await refreshPublicMarkets();
      return;
    }
    document.body.classList.add('data-stale');
    $('connection').textContent = 'RECONNECTING';
    $('wireMsg').textContent = `${err.message} · retrying every 12 seconds · ${lastSync ? 'showing last received data' : 'waiting for engine'}`;
  }
}

function selectMarket(symbol) {
  if (STATE.sym === symbol) return;
  STATE.sym = symbol;
  mcPaths.length = 0;
  renderStatic(); drawSlow();
  refresh();
}

const marketQuote = (symbol) => demoMode && STATE.publicMarkets[symbol]?.quote || symbol.match(/(USDT|USD)$/)?.[0] || '';
function renderMarkets() {
  const prices = marketPrices();
  const symbols = Object.keys(prices);
  if ($('marketRail').dataset.symbols !== symbols.join(',')) {
    $('marketRail').dataset.symbols = symbols.join(',');
    $('marketRail').replaceChildren(...symbols.map((symbol) => {
      const button = document.createElement('button');
      button.className = 'market-quote';
      button.dataset.symbol = symbol;
      button.innerHTML = '<b></b><small></small><strong></strong><span class="quote-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
      button.querySelector('b').textContent = symbol.replace(/USDT$|USD$/, '');
      button.querySelector('small').textContent = marketQuote(symbol);
      button.onclick = () => selectMarket(symbol);
      return button;
    }));
    $('symTabs').replaceChildren(...symbols.map((symbol) => {
      const button = document.createElement('button');
      button.textContent = symbol;
      button.dataset.symbol = symbol;
      button.onclick = () => selectMarket(symbol);
      return button;
    }));
  }
  document.querySelectorAll('[data-symbol]').forEach((button) => {
    const symbol = button.dataset.symbol;
    button.classList.toggle('on', symbol === STATE.sym);
    button.setAttribute('aria-pressed', String(symbol === STATE.sym));
    const displaySymbol = symbol.replace(/USDT$|USD$/, '') + marketQuote(symbol);
    if (button.classList.contains('market-quote')) {
      const feed = STATE.publicMarkets[symbol];
      const cached = publicMarketCached(symbol);
      button.classList.toggle('stale', cached);
      button.querySelector('small').textContent = `${marketQuote(symbol)}${cached ? ' · cached' : ''}`;
      button.title = demoMode
        ? `${feed?.source || 'Waiting for market'} · ${marketQuote(symbol)}${cached && feed?.lastFetch ? ` · cached ${ago(feed.lastFetch)} ago` : ''}`
        : symbol;
      const value = fmt$(prices[symbol], prices[symbol] < 1 ? 4 : 2);
      const strong = button.querySelector('strong');
      if (strong.textContent !== value && strong.textContent && !isStill()) {
        strong.animate([{ background: '#57dcff30' }, { background: 'transparent' }], { duration: 700 });
      }
      strong.textContent = value;
      button.setAttribute('aria-label', `${displaySymbol}, ${value}${cached ? ', cached market data' : ''}, select market`);
    } else button.textContent = displaySymbol;
  });
}

// ---------- static-ish DOM (per refresh) ----------
function renderStatic() {
  const s = STATE.snap;
  if (!s || STATE.halted) {
    for (const id of ['sNav', 'sPnl', 'sWin', 'sOpen', 'bigNav', 'bigPrice', 'stTickets', 'stWin', 'stEdge', 'stDD', 'openTickets', 'tapeRsi', 'tapeChg', 'biasTxt', 'invTxt']) {
      $(id).textContent = '—';
      $(id).classList.remove('pos', 'neg', 'up', 'dn');
    }
    for (const id of ['biasUp', 'biasDn', 'invB', 'invS']) $(id).style.width = '0%';
    $('running').textContent = STATE.halted ? 'HALTED' : 'WARMING UP';
    $('running').className = `right ${STATE.halted ? 'neg' : ''}`;
    $('bigDelta').textContent = STATE.halted ? 'Portfolio unavailable while the engine is halted' : 'Waiting for the first portfolio snapshot';
    $('bigPriceSub').textContent = STATE.halted ? 'Last received market data may be stale' : 'Waiting for market data';
    $('wireMsg').textContent = STATE.halted ? 'ENGINE HALTED · ledger unavailable · repair the ledger and restart the engine' : 'ENGINE CONNECTED · waiting for first snapshot · checking every 12 seconds';
    $('kill').disabled = true;
    $('kill').textContent = window.DECK_DEMO_FALLBACK ? 'Hosted · read only' : STATE.halted ? 'Engine halted' : 'Awaiting engine';
    delete $('marketRail').dataset.symbols;
    $('symTabs').replaceChildren();
    $('rotLegend').textContent = '';
    const waiting = `<div class="empty-state">${STATE.halted ? 'Engine halted · ledger recovery required' : 'Waiting for the first engine snapshot…'}</div>`;
    for (const id of ['marketRail', 'cortexList', 'indChips', 'modelRows', 'kellyBox', 'thoughts', 'trace', 'orderBook', 'scannerRows', 'indicatorMatrix', 'volumeProfile', 'correlationMatrix', 'regimeRows', 'marketBreadth']) $(id).innerHTML = waiting;
    return;
  }
  const hasDayBaseline = Number.isFinite(s.dayStartEquityUsd) && s.dayStartEquityUsd > 0;
  const dayPnl = hasDayBaseline ? s.equityUsd - s.dayStartEquityUsd : s.realizedUsd + s.unrealizedUsd;
  const pnlLabel = hasDayBaseline ? 'DAY PNL' : 'TOTAL PNL';
  const stats = Object.values(s.stats || {});
  const trades = stats.reduce((a, v) => a + v.trades, 0);
  const wins = stats.reduce((a, v) => a + v.wins, 0);
  setText('sNav', fmt$(s.equityUsd));
  $('sNav').classList.toggle('pos', dayPnl >= 0); $('sNav').classList.toggle('neg', dayPnl < 0);
  $('sPnlLabel').textContent = pnlLabel;
  setText('sPnl', fmt$(dayPnl, 2));
  $('sPnl').classList.toggle('pos', dayPnl >= 0); $('sPnl').classList.toggle('neg', dayPnl < 0);
  $('sWin').textContent = trades ? `${((wins / trades) * 100).toFixed(0)}%` : '—';
  setText('sOpen', s.positions.length);
  setText('bigNav', fmt$(s.equityUsd));
  $('bigNav').classList.toggle('up', dayPnl >= 0);
  $('bigDelta').innerHTML = `<span class="${cls(dayPnl)}">${dayPnl >= 0 ? '▲' : '▼'} ${fmt$(Math.abs(dayPnl), 2)} ${hasDayBaseline ? 'today' : 'total'}</span> · cash ${fmt$(s.cashUsd)}`;
  const stopped = s.killed;
  $('running').textContent = demoMode ? 'DEMO' : stopped ? 'STOPPED' : 'RUNNING';
  $('running').className = `right ${stopped ? 'neg' : 'pos'}`;
  $('stTickets').textContent = trades;
  $('stWin').textContent = trades ? `${((wins / trades) * 100).toFixed(0)}%` : '—';
  $('stEdge').textContent = trades ? fmt$(s.realizedUsd / trades, 2) : '—';
  const eq = s.equityCurve.map((p) => p.equityUsd);
  let peak = -Infinity, dd = 0;
  for (const v of eq) { peak = Math.max(peak, v); dd = Math.max(dd, peak - v); }
  $('stDD').textContent = fmt$(dd, 2);
  $('openTickets').textContent = `${s.positions.length} open`;
  $('kill').classList.toggle('killed', !!stopped);
  $('kill').textContent = demoMode ? 'Demo · read only' : window.DECK_DEMO_FALLBACK ? 'Hosted · read only' : stopped ? 'Engine stopped' : 'Stop engine';
  $('kill').disabled = demoMode || !!window.DECK_DEMO_FALLBACK || !!stopped;
  $('tapeSym').textContent = STATE.sym.replace(/USDT$|USD$/, '') + marketQuote(STATE.sym);

  const cd = STATE.candles[STATE.sym];
  const fetchedAt = STATE.marketAt[STATE.sym];
  const publicFeed = STATE.publicMarkets[STATE.sym];
  const cached = demoMode
    ? publicMarketCached(STATE.sym)
    : fetchedAt > 0 && Date.now() - fetchedAt > 5 * 60_000;
  if (demoMode) $('demoBanner').textContent = `${publicFeed ? cached ? 'CACHED MARKET DATA' : 'LIVE MARKET DATA' : marketFailed ? 'MARKET DATA UNAVAILABLE' : 'WAITING FOR MARKET DATA'} · DEMO PORTFOLIO & TRADES · READ ONLY`;
  if (cd?.length > 1) {
    const chg = ((cd[cd.length - 1].c - cd[0].c) / cd[0].c) * 100;
    $('tapeChg').innerHTML = `<span class="${cls(chg)}">${chg >= 0 ? '▲' : '▼'} ${chg.toFixed(2)}%</span>`;
    const lp = cd[cd.length - 1].c;
    const bp = $('bigPrice');
    setText('bigPrice', fmt$(lp, lp < 1 ? 4 : 2));
    bp.classList.toggle('up', chg >= 0); bp.classList.toggle('dn', chg < 0);
    const freshness = fetchedAt ? `${cached ? 'CACHED · ' : ''}${demoMode ? `${publicFeed?.source?.toUpperCase() || 'MARKET'} · ${marketQuote(STATE.sym)} · 1m · ` : ''}last market fetch ${utc(fetchedAt)} UTC` : 'FETCH TIME UNKNOWN';
    $('bigPriceSub').innerHTML = `<span class="${cls(chg)}">${chg >= 0 ? '▲' : '▼'} ${Math.abs(chg).toFixed(2)}%</span> · <span class="${cached ? 'amb' : 'dim'}">${freshness}</span>`;
    const fair = vwapN(cd);
    const dpm = STATE.decisions.filter((d) => Date.now() - d.ts < 60_000).length;
    $('wireMsg').textContent = `SIX AGENTS LIVE · ${dpm} DECISIONS/MIN` +
      (fair ? ` · MODEL FAIR ${fmt$(fair, 0)} VS MARKET ${fmt$(lp, 0)} · EDGE ${((fair - lp) / fair * 100).toFixed(2)}%` : '') +
      ` · OPEN ${s.positions.length} TICKETS · ${s.killed ? 'ENGINE KILLED' : 'ENGINE ONLINE'}`;
  } else {
    $('bigPrice').textContent = '—';
    $('bigPriceSub').textContent = demoMode && marketFailed ? 'Market data unavailable · retrying; no generated prices' : 'Loading market…';
    $('tapeChg').textContent = '';
    $('orderBook').replaceChildren();
  }
  renderMarkets();

  $('cortexList').innerHTML = s.positions.map((p) => {
    const pc = ((p.markPrice - p.entryPrice) / p.entryPrice) * 100;
    return `<div class="crow"><span>${esc(p.strategy)}·${esc(p.symbol.replace('USDT', ''))}</span>
      <span class="${cls(pc)}">${pc.toFixed(2)}%</span><span>${fmt$(p.unrealizedUsd, 2)}</span></div>`;
  }).join('') || '<div class="empty-state">No open tickets. Waiting for an entry.</div>';

  renderIndicators(s);
  renderMarketScanner();

  renderFeed('thoughts', 40, (d) =>
    `<span class="t">${utc(d.ts)}</span>
     <b style="color:${stageColor(d)}">${esc(d.strategy)}</b> ${esc(d.action.toUpperCase())} ${esc(d.symbol.replace('USDT', ''))}
     <span class="dim">${(d.confidence * 100) | 0}%</span>${executionDetails(d)}${d.vetoed ? ` <span class="amb">VETO ${esc(d.vetoed)}</span>` : ''}`);

  renderFeed('trace', 50, (d) =>
    `<span class="tm">${utc(d.ts)}</span>
     <span style="color:${stageColor(d)}">■</span> ${esc(d.strategy)} → ${esc(d.action)}${d.vetoed ? ' (veto)' : ''} — ${esc(d.reason)}${executionDetails(d)}`);

  $('rotLegend').innerHTML = STATE.strats.map((s, i) =>
    `<span><i style="background:${STRAT_COLORS[i % STRAT_COLORS.length]}"></i>${esc(s.name)}${s.enabled ? '' : ' (off)'}</span>`).join('');

  const last = STATE.decisions[0];
  const wire = last
    ? `${last.strategy} ${last.action} ${last.symbol} @${(last.confidence * 100) | 0}%`
    : s.killed ? 'engine stopped' : 'scanning for signals';
  $('wireMsg').textContent = `LIVE WIRE — ${wire} · whale signals ${STATE.whales ?? 'unavailable'} · new pools ${STATE.pools ?? 'unavailable'}`;
  if (demoMode) $('wireMsg').textContent = `${publicFeed ? 'PUBLIC EXCHANGE MARKET DATA' : 'WAITING FOR PUBLIC MARKET DATA'} · portfolio, positions and decisions are simulated · no live engine connected`;
  if (cached) $('wireMsg').textContent = `CACHED QUOTES · ${$('wireMsg').textContent}`;
}

function executionDetails(d) {
  const out = [];
  if (Number.isFinite(d.price)) out.push(`<span class="dim">@ ${fmt$(d.price, d.price < 1 ? 4 : 2)}</span>`);
  if (Number.isFinite(d.usd)) out.push(`<span class="dim">size ${fmt$(d.usd, 2)}</span>`);
  if (Number.isFinite(d.pnlUsd)) out.push(`<span class="${cls(d.pnlUsd)}">PNL ${fmt$(d.pnlUsd, 2)}</span>`);
  return out.length ? ` ${out.join(' ')}` : '';
}

function renderFeed(id, limit, template) {
  const container = $(id);
  const rows = STATE.decisions.slice(0, limit);
  if (!rows.length) {
    container.innerHTML = '<div class="empty-state">Listening for the next engine decision…</div>';
    return;
  }
  const existing = new Map([...container.children].map((el) => [el.dataset.key, el]));
  const scroll = container.scrollTop;
  const children = rows.map((decision) => {
    const key = JSON.stringify(decision);
    if (existing.has(key)) return existing.get(key);
    const row = document.createElement('div');
    row.dataset.key = key;
    row.innerHTML = template(decision);
    if (!isStill()) {
      row.className = 'feed-arrival';
      row.addEventListener('animationend', () => row.classList.remove('feed-arrival'), { once: true });
    }
    return row;
  });
  if (children.some((el, i) => el !== container.children[i]) || children.length !== container.children.length) {
    container.replaceChildren(...children);
    container.scrollTop = scroll;
  }
}

const STRAT_COLORS = ['#00e8a0', '#2fd8ff', '#ff4ff0', '#ffc23d', '#8f6bff', '#ff7a2f', '#ff3860', '#6bff8f', '#4f8fff', '#e8e84f', '#ff8fd0', '#4fffe8'];
function stageColor(d) {
  if (d.vetoed) return '#ff3860';
  if (d.action === 'sell') return '#8f6bff';
  return '#00e8a0';
}

// ---------- charts (drawn each frame or per refresh) ----------
function drawNavChart() {
  const { x, w, h } = ctx2d('navChart');
  const eq = STATE.snap?.equityCurve;
  x.clearRect(0, 0, w, h);
  if (STATE.halted) { x.fillStyle = '#ff3860'; x.fillText('ENGINE HALTED · portfolio unavailable', 8, h / 2); return; }
  if (!eq || eq.length < 2) { x.fillStyle = '#4d5f80'; x.fillText('collecting equity ticks…', 8, h / 2); return; }
  const start = STATE.snap.equityUsd - STATE.snap.realizedUsd - STATE.snap.unrealizedUsd || 10000;
  const ys = eq.map((p) => p.equityUsd).concat([start]);
  const lo = Math.min(...ys), hi = Math.max(...ys), span = hi - lo || 1;
  const px = (i) => (i / (eq.length - 1)) * (w - 4) + 2;
  const py = (v) => h - 4 - ((v - lo) / span) * (h - 8);
  x.strokeStyle = '#16203a'; x.beginPath(); x.moveTo(0, py(start)); x.lineTo(w, py(start)); x.stroke();
  const up = eq[eq.length - 1].equityUsd >= start;
  const g = x.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, up ? 'rgba(0,232,160,.35)' : 'rgba(255,56,96,.35)');
  g.addColorStop(1, 'transparent');
  x.beginPath(); x.moveTo(px(0), h);
  eq.forEach((p, i) => x.lineTo(px(i), py(p.equityUsd)));
  x.lineTo(px(eq.length - 1), h); x.closePath(); x.fillStyle = g; x.fill();
  x.beginPath();
  eq.forEach((p, i) => (i ? x.lineTo(px(i), py(p.equityUsd)) : x.moveTo(px(i), py(p.equityUsd))));
  x.strokeStyle = up ? '#00e8a0' : '#ff3860'; x.lineWidth = 1.4; x.stroke();
  // volume-style bars under
  x.fillStyle = 'rgba(47,216,255,.15)';
  eq.slice(-60).forEach((p, i) => { const bw = w / 60; x.fillRect(i * bw, h - Math.abs(p.equityUsd - start) / span * h * .4, bw * .6, Math.abs(p.equityUsd - start) / span * h * .4); });
}

function drawTape() {
  const { x, w, h } = ctx2d('tapeChart');
  x.clearRect(0, 0, w, h);
  const cs = (STATE.candles[STATE.sym] || []).slice(-90);
  if (cs.length < 5) { x.fillStyle = '#4d5f80'; x.fillText('loading tape…', 8, h / 2); return; }
  const hi = Math.max(...cs.map((c) => c.h)), lo = Math.min(...cs.map((c) => c.l));
  const span = hi - lo || 1;
  const px = (i) => (i / cs.length) * w;
  const py = (v) => h - 4 - ((v - lo) / span) * (h - 30);
  // liquidity heat: faint density blobs behind candles (visual depth field)
  const t = visualTime / 1000;
  for (let i = 0; i < 14; i++) {
    const bx = ((i * 37 + (t * 8) % w) % w);
    const by = h * (.25 + .5 * Math.abs(Math.sin(i * 2.7 + t * .2)));
    const br = 30 + 40 * Math.abs(Math.sin(i * 1.3));
    const g = x.createRadialGradient(bx, by, 0, bx, by, br);
    g.addColorStop(0, i % 3 ? 'rgba(143,107,255,.05)' : 'rgba(255,79,240,.045)');
    g.addColorStop(1, 'transparent');
    x.fillStyle = g; x.fillRect(bx - br, by - br, br * 2, br * 2);
  }
  // resting-order dots (limit order markers)
  x.fillStyle = 'rgba(255,194,61,.5)';
  for (let i = 0; i < 18; i++) {
    const rx = (i * 53) % w;
    const ry = py(lo + span * ((i * 0.13 + Math.sin(t + i) * .02 + .5) % 1));
    x.fillRect(rx, ry, 2, 2);
  }
  // volume bars
  const vmax = Math.max(...cs.map((c) => c.v)) || 1;
  cs.forEach((c, i) => {
    x.fillStyle = c.c >= c.o ? 'rgba(0,232,160,.12)' : 'rgba(255,56,96,.12)';
    x.fillRect(px(i), h - 24, w / cs.length * .7, (c.v / vmax) * 20);
  });
  // candles
  cs.forEach((c, i) => {
    const up = c.c >= c.o;
    const col = up ? '#00e8a0' : '#ff3860';
    x.strokeStyle = col; x.fillStyle = up ? 'rgba(0,232,160,.25)' : 'rgba(255,56,96,.3)';
    const cx = px(i) + (w / cs.length) / 2;
    x.beginPath(); x.moveTo(cx, py(c.h)); x.lineTo(cx, py(c.l)); x.stroke();
    const bodyW = Math.max(2, w / cs.length * .55);
    x.fillRect(cx - bodyW / 2, Math.min(py(c.o), py(c.c)), bodyW, Math.max(1, Math.abs(py(c.o) - py(c.c))));
  });
  // VWAP + 1σ/2σ bands (value area)
  let pv = 0, vv = 0, pv2 = 0;
  const vwap = [];
  const sd = [];
  cs.forEach((c) => {
    const tp = (c.h + c.l + c.c) / 3;
    pv += tp * c.v; vv += c.v; pv2 += tp * tp * c.v;
    const vw = pv / vv;
    vwap.push(vw);
    sd.push(Math.sqrt(Math.max(0, pv2 / vv - vw * vw)));
  });
  x.strokeStyle = 'rgba(47,216,255,.25)'; x.lineWidth = .8;
  for (const m of [1, 2]) {
    x.beginPath();
    vwap.forEach((vw, i) => { const y = py(vw + sd[i] * m); i ? x.lineTo(px(i), y) : x.moveTo(px(i), y); });
    x.stroke();
    x.beginPath();
    vwap.forEach((vw, i) => { const y = py(vw - sd[i] * m); i ? x.lineTo(px(i), y) : x.moveTo(px(i), y); });
    x.stroke();
  }
  x.strokeStyle = '#2fd8ff'; x.lineWidth = 1; x.beginPath();
  vwap.forEach((vw, i) => (i ? x.lineTo(px(i), py(vw)) : x.moveTo(px(i), py(vw))));
  x.stroke();
  x.lineWidth = 1;
  // last price tag
  const last = cs[cs.length - 1];
  x.fillStyle = '#ffc23d'; x.font = '11px monospace';
  x.fillText(fmt$(last.c, 2), w - 90, py(last.c) - 4);
}

let bookT = 0, bookLevels = null, bookSymbol = '';
function drawBook(now) {
  if (now - bookT < 700) return;
  bookT = now;
  const cs = STATE.candles[STATE.sym];
  if (!cs?.length) return;
  const p = cs[cs.length - 1].c;
  const step = p * 0.0004;
  const mk = (dir) => {
    let cum = 0;
    return Array.from({ length: 9 }, (_, i) => {
      const size = (Math.random() * 8 + 1) * (dir === 'bid' ? 1.2 : 1);
      cum += size;
      return { price: p + step * (dir === 'ask' ? i + 1 : -(i + 1)), size, cum };
    });
  };
  if (!isStill() || !bookLevels || bookSymbol !== STATE.sym) {
    bookLevels = { asks: mk('ask').reverse(), bids: mk('bid') };
    bookSymbol = STATE.sym;
  }
  const { asks, bids } = bookLevels;
  asks.forEach((level, i) => { level.price = p + step * (asks.length - i); });
  bids.forEach((level, i) => { level.price = p - step * (i + 1); });
  const maxCum = Math.max(asks[0].cum, bids[bids.length - 1].cum);
  if ($('orderBook').querySelectorAll('.lvl').length !== 18) {
    $('orderBook').innerHTML = '<div class="hdr"><span>DEPTH SIM</span><span>SIZE</span></div>' +
      ['ask', 'bid'].map((side) => `${side === 'bid' ? '<div class="mid"></div>' : ''}` +
        Array.from({ length: 9 }, () => `<div class="lvl ${side}"><span></span><span></span><i></i></div>`).join('')).join('');
  }
  [...asks, ...bids].forEach((level, i) => {
    const row = $('orderBook').querySelectorAll('.lvl')[i];
    row.children[0].textContent = level.price.toFixed(2);
    row.children[1].textContent = level.size.toFixed(1);
    row.children[2].style.transform = `scaleX(${level.cum / maxCum})`;
  });
  $('orderBook').querySelector('.mid').textContent = fmt$(p, 2);
}

// ---------- brain: interactive 3D system graph ----------
const AGENTS = [
  { name: 'SPOTTER', color: '#2fd8ff', desc: 'market feed' },
  { name: 'KELLY', color: '#8f6bff', desc: 'sizing' },
  { name: 'PRIOR', color: '#ffc23d', desc: 'context' },
  { name: 'TAKER', color: '#4f8fff', desc: 'executor' },
  { name: 'EDGE', color: '#ff4ff0', desc: 'strategies' },
  { name: 'CLOSER', color: '#ff3860', desc: 'exits' },
];
let selectedAgent = null;
function selectAgent(name) {
  const agent = AGENTS.find((a) => a.name === name);
  if (!agent) return;
  selectedAgent = selectedAgent === name ? null : name;
  document.querySelectorAll('[data-agent]').forEach((button) => {
    const on = button.dataset.agent === selectedAgent;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  });
  $('agentDetail').textContent = selectedAgent ? `VISUAL FOCUS · ${agent.name} / ${agent.desc}` : 'SELECT AN AGENT TO ISOLATE ITS NEURAL PATHWAYS';
  drawBrain(visualTime);
}
const NODES = [];
const SEGS = [];    // 3D dendrite segments: {a,b,w,c}
const EDGES = [];   // long axon links for sparks
const sparks = [];
const dendrites = [];

const _r = (a, b) => a + Math.random() * (b - a);
const _norm = (x, y, z) => { const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };

// recursive 3D dendrite tree growing from a neuron body outward
function growTree(root, dir, len, depth, color) {
  if (depth <= 0 || SEGS.length > 1400) return;
  let [px, py, pz] = root, [dx, dy, dz] = dir;
  const chain = 2 + depth;
  for (let s = 0; s < chain; s++) {
    const nx = px + dx * len, ny = py + dy * len, nz = pz + dz * len;
    SEGS.push({ a: [px, py, pz], b: [nx, ny, nz], w: depth * .55 + .4, c: color });
    if (depth > 1 && Math.random() < .55) {         // fork: spawn 2 child branches
      for (let k = 0; k < 2; k++)
        growTree([nx, ny, nz], _norm(dx + _r(-1, 1), dy + _r(-.6, 1), dz + _r(-1, 1)), len * .58, depth - 1, color);
      return;
    }
    px = nx; py = ny; pz = nz;
    [dx, dy, dz] = _norm(dx + _r(-.4, .4), dy + _r(-.4, .4), dz + _r(-.4, .4));
    len *= .94;
  }
}

(function buildBrain() {
  AGENTS.forEach((a, i) => {
    const th = (i / AGENTS.length) * Math.PI * 2;
    const p = [Math.cos(th) * .62, _r(-.12, .12), Math.sin(th) * .62];
    NODES.push({ t: 'agent', label: a.name, desc: a.desc, color: a.color, r: 15, p });
    // dendrite tree radiating outward + a few filaments toward core
    const out = _norm(p[0], p[1] + .3, p[2]);
    for (let b = 0; b < 4; b++)
      growTree(p, _norm(out[0] + _r(-.7, .7), out[1] + _r(-.5, .9), out[2] + _r(-.7, .7)), .12, 4, a.color);
    growTree(p, _norm(-p[0], -p[1], -p[2]), .14, 3, a.color);   // axon toward core
  });
  NODES.push({ t: 'core', label: 'BOOK', color: '#f2f6ff', r: 26, p: [0, 0, 0] });
  const SN = 19;
  for (let i = 0; i < SN; i++) {          // strategies embedded between trees
    const y = 1 - (i / (SN - 1)) * 2, rr = Math.sqrt(1 - y * y), th = i * 2.39996;
    NODES.push({ t: 'strat', idx: i, color: STRAT_COLORS[i % STRAT_COLORS.length], r: 4, p: [Math.cos(th) * rr * _r(.9, 1.05), y * .85, Math.sin(th) * rr * _r(.9, 1.05)] });
  }
  ['BTC', 'ETH', 'SOL', 'DOGE', 'AVAX', 'LINK'].forEach((s, j) => {
    const th = (j / 6) * Math.PI * 2 + .8;
    NODES.push({ t: 'sym', label: s, color: '#ffc23d', r: 6, p: [Math.cos(th) * 1.3, _r(-.1, .35), Math.sin(th) * 1.3] });
  });
  for (let i = 0; i < 90; i++) {          // ambient dust
    const y = 1 - 2 * Math.random(), rr = Math.sqrt(Math.max(0, 1 - y * y)), th = Math.random() * Math.PI * 2, rad = _r(.8, 1.6);
    NODES.push({ t: 'dust', r: .6 + Math.random() * 1.1, p: [Math.cos(th) * rr * rad, y * rad, Math.sin(th) * rr * rad] });
  }
  const ai = (k) => 7 + k, si = (j) => 7 + SN + j;
  for (let i = 0; i < 6; i++) { EDGES.push([i, 6]); EDGES.push([i, (i + 1) % 6]); }
  for (let k = 0; k < SN; k++) EDGES.push([si(k % 6), ai(k)]);
  for (let i = 0; i < 26; i++) {          // ambient 2D dendrite wash behind
    const pts = [];
    let x0 = _r(.05, .95), y0 = _r(.1, .9), ang = _r(0, Math.PI * 2);
    for (let s = 0; s < 9; s++) {
      pts.push([x0, y0]); ang += _r(-.9, .9);
      x0 += Math.cos(ang) * _r(.02, .07); y0 += Math.sin(ang) * _r(.02, .07);
    }
    dendrites.push({ pts, c: STRAT_COLORS[i % STRAT_COLORS.length], a: _r(.03, .1), ph: _r(0, 6) });
  }
})();

// interaction: drag to rotate, wheel to zoom
const rot = { x: -.3, y: 0, vx: 0, vy: .005, zoom: 1, drag: false };
const brainEl = document.getElementById('brain');
brainEl.addEventListener('pointerdown', (e) => { rot.drag = true; brainEl.setPointerCapture(e.pointerId); });
window.addEventListener('pointermove', (e) => {
  if (!rot.drag) return;
  rot.vy = e.movementX * .006; rot.vx = e.movementY * .006;
  rot.y += rot.vy; rot.x += rot.vx;
});
const endDrag = () => { rot.drag = false; if (isStill()) rot.vx = rot.vy = 0; };
window.addEventListener('pointerup', endDrag);
brainEl.addEventListener('pointercancel', endDrag);
brainEl.addEventListener('lostpointercapture', endDrag);
brainEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  rot.zoom = Math.min(2.4, Math.max(.5, rot.zoom - e.deltaY * .0012));
}, { passive: false });
function resetBrain() { Object.assign(rot, { x: -.3, y: 0, vx: 0, vy: .005, zoom: 1 }); drawBrain(visualTime); }
$('resetBrain').onclick = resetBrain;
brainEl.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-', '0'].includes(e.key)) return;
  e.preventDefault();
  if (e.key === '0') return resetBrain();
  if (e.key === 'ArrowLeft') rot.y -= .12;
  if (e.key === 'ArrowRight') rot.y += .12;
  if (e.key === 'ArrowUp') rot.x -= .12;
  if (e.key === 'ArrowDown') rot.x += .12;
  if (e.key === '+' || e.key === '=') rot.zoom = Math.min(2.4, rot.zoom + .1);
  if (e.key === '-') rot.zoom = Math.max(.5, rot.zoom - .1);
  drawBrain(visualTime);
});

function drawBrain(now) {
  const { x, w, h } = ctx2d('brain');
  x.clearRect(0, 0, w, h);
  const t = now / 1000;
  for (const d of dendrites) {           // ambient field
    x.strokeStyle = d.c;
    x.globalAlpha = d.a + Math.sin(t * 1.5 + d.ph) * .04;
    x.lineWidth = .7;
    x.beginPath();
    d.pts.forEach(([px, py], i) => (i ? x.lineTo(px * w, py * h) : x.moveTo(px * w, py * h)));
    x.stroke();
  }
  x.globalAlpha = 1;
  if (!rot.drag && !isStill()) { rot.y += rot.vy; rot.x += rot.vx; rot.vy = .003 + (rot.vy - .003) * .93; rot.vx *= .93; }
  rot.x = Math.max(-1.3, Math.min(1.3, rot.x));
  const cy_ = Math.cos(rot.y), sy_ = Math.sin(rot.y), cx_ = Math.cos(rot.x), sx_ = Math.sin(rot.x);
  const R = Math.min(w, h) * .29 * rot.zoom, CX = w / 2, CY = h / 2 - 10, D = 3;
  // Orbital reference frame stays separate from the live decision data.
  for (let ring = 0; ring < 3; ring++) {
    x.save(); x.translate(CX, CY); x.rotate((ring - 1) * .5);
    x.strokeStyle = ring === 1 ? '#57dcff30' : '#8f6bff25';
    x.lineWidth = .7; x.setLineDash(ring === 1 ? [2, 10] : []);
    x.lineDashOffset = -t * 8;
    x.beginPath(); x.ellipse(0, 0, R * (1.5 + ring * .1), R * (.6 + ring * .3), 0, 0, Math.PI * 2); x.stroke();
    x.setLineDash([]); x.strokeStyle = '#57dcff88';
    x.beginPath(); x.ellipse(0, 0, R * (1.5 + ring * .1), R * (.6 + ring * .3), 0, t * .2 + ring * 2, t * .2 + ring * 2 + .2); x.stroke();
    x.restore();
  }
  const proj = (p) => {
    const x1 = p[0] * cy_ + p[2] * sy_, z1 = -p[0] * sy_ + p[2] * cy_;
    const y1 = p[1] * cx_ - z1 * sx_, z2 = p[1] * sx_ + z1 * cx_;
    const s = D / (D - z2);
    return { X: CX + x1 * s * R, Y: CY + y1 * s * R, s, z: z2 };
  };
  const P = NODES.map((n) => ({ n, ...proj(n.p) }));
  const recent = STATE.decisions.filter((d) => Date.now() - d.ts < 60_000).length;
  // dendrite segments, depth-shaded, round caps
  x.lineCap = 'round';
  const focusedColor = AGENTS.find((a) => a.name === selectedAgent)?.color;
  for (const sg of SEGS) {
    const A = proj(sg.a), B = proj(sg.b);
    const depth = Math.max(0, 1 - ((A.z + B.z) / 2) / 1.7);
    const flicker = .85 + .15 * Math.sin(t * 3 + A.X * .05);
    x.strokeStyle = sg.c;
    x.globalAlpha = (.12 + depth * .5) * flicker * (focusedColor && sg.c !== focusedColor ? .12 : 1);
    x.lineWidth = Math.max(.4, sg.w * A.s);
    x.beginPath(); x.moveTo(A.X, A.Y); x.lineTo(B.X, B.Y); x.stroke();
  }
  x.globalAlpha = 1;
  // axon links carrying sparks
  x.lineWidth = .8;
  for (const [a, b] of EDGES) {
    const A = P[a], B = P[b];
    const depth = Math.max(0, 1 - ((A.z + B.z) / 2) / 1.7);
    x.strokeStyle = NODES[a].color || '#2fd8ff';
    x.globalAlpha = (.06 + depth * .22) * (selectedAgent && NODES[a].label !== selectedAgent && NODES[b].label !== selectedAgent ? .08 : 1);
    x.beginPath(); x.moveTo(A.X, A.Y);
    x.quadraticCurveTo(CX, CY - 30, B.X, B.Y); x.stroke();
  }
  x.globalAlpha = 1;
  // sparks travel dendrite paths
  if (!isStill() && Math.random() < .14 + recent * .05 && sparks.length < 60) {
    if (Math.random() < .7 && SEGS.length) {
      const sg = SEGS[(Math.random() * SEGS.length) | 0];
      sparks.push({ seg: sg, p: 0, c: sg.c });
    } else {
      const e = EDGES[(Math.random() * EDGES.length) | 0];
      sparks.push({ a: e[0], b: e[1], p: 0, c: NODES[e[0]].color || '#2fd8ff' });
    }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i]; if (!isStill()) s.p += .03;
    if (s.p >= 1) { sparks.splice(i, 1); continue; }
    if (focusedColor && s.c !== focusedColor) continue;
    let q;
    if (s.seg) {
      const { a, b } = s.seg;
      q = proj([a[0] + (b[0] - a[0]) * s.p, a[1] + (b[1] - a[1]) * s.p, a[2] + (b[2] - a[2]) * s.p]);
    } else {
      const pa = NODES[s.a].p, pb = NODES[s.b].p;
      q = proj([pa[0] + (pb[0] - pa[0]) * s.p, pa[1] + (pb[1] - pa[1]) * s.p, pa[2] + (pb[2] - pa[2]) * s.p]);
    }
    x.fillStyle = s.c; x.shadowColor = s.c; x.shadowBlur = 14;
    x.beginPath(); x.arc(q.X, q.Y, 2.6 * q.s, 0, 7); x.fill();
    x.shadowBlur = 0;
  }
  // nodes far to near
  const sorted = [...P].sort((a, b) => b.z - a.z);
  for (const nd of sorted) {
    const n = nd.n;
    const depth = Math.max(.12, 1 - nd.z / 1.8);
    if (n.t === 'dust') {
      x.fillStyle = `rgba(120,150,210,${.16 * depth * (.7 + .3 * Math.sin(t + nd.X))})`;
      x.beginPath(); x.arc(nd.X, nd.Y, n.r * nd.s, 0, 7); x.fill();
      continue;
    }
    const hot = n.t === 'agent'
      ? (n.label === 'EDGE' || n.label === 'TAKER' ? Math.min(1, .35 + recent / 5) : .45 + .3 * Math.sin(t * 2 + nd.X))
      : n.t === 'strat' ? .5 : .6;
    const sz = n.r * nd.s * (n.label === selectedAgent ? 1.4 : 1);
    // glow halo
    const g = x.createRadialGradient(nd.X, nd.Y, 0, nd.X, nd.Y, sz * 3);
    g.addColorStop(0, n.color); g.addColorStop(1, 'transparent');
    x.globalAlpha = (.22 + hot * .4) * depth;
    x.fillStyle = g; x.beginPath(); x.arc(nd.X, nd.Y, sz * 3, 0, 7); x.fill();
    x.globalAlpha = 1;
    // neuron body
    if (n.t === 'agent' || n.t === 'core') {
      const bg = x.createRadialGradient(nd.X - sz * .3, nd.Y - sz * .3, sz * .1, nd.X, nd.Y, sz);
      bg.addColorStop(0, '#ffffff'); bg.addColorStop(1, n.color);
      x.fillStyle = bg;
      x.beginPath(); x.arc(nd.X, nd.Y, sz, 0, 7); x.fill();
      x.fillStyle = '#091422';
      x.beginPath(); x.arc(nd.X, nd.Y, sz * .72, 0, Math.PI * 2); x.fill();
      x.strokeStyle = n.color; x.lineWidth = 1;
      x.beginPath(); x.arc(nd.X, nd.Y, sz * 1.35, t * .4, t * .4 + Math.PI * 1.5); x.stroke();
      x.fillStyle = n.color;
      x.beginPath(); x.arc(nd.X, nd.Y, sz * .22, 0, Math.PI * 2); x.fill();
    } else {
      x.fillStyle = n.color;
      x.beginPath(); x.arc(nd.X, nd.Y, Math.max(1, sz), 0, 7); x.fill();
    }
    // Agent names remain in the focus controls; only the selected label enters the dense graph.
    if (n.label && nd.s > .75 && (n.t === 'sym' || n.label === selectedAgent)) {
      x.fillStyle = n.color; x.font = `${n.t === 'agent' ? 11 : 10}px monospace`; x.textAlign = 'center';
      x.fillText(n.label, nd.X, nd.Y + sz + 13);
      if (n.desc) { x.fillStyle = '#4d5f80'; x.font = '8px monospace'; x.fillText(n.desc, nd.X, nd.Y + sz + 23); }
    }
  }
  // core halo pulse
  const c = P[6], pulse = .8 + Math.sin(t * 2.4) * .2;
  const g2 = x.createRadialGradient(c.X, c.Y, 0, c.X, c.Y, 60 * pulse * c.s);
  g2.addColorStop(0, 'rgba(242,246,255,.55)'); g2.addColorStop(.4, 'rgba(143,107,255,.22)'); g2.addColorStop(1, 'transparent');
  x.fillStyle = g2; x.beginPath(); x.arc(c.X, c.Y, 60 * pulse * c.s, 0, 7); x.fill();
  x.fillStyle = '#e8f4ff'; x.font = '10px monospace'; x.textAlign = 'center';
  x.fillText(STATE.snap && !STATE.halted ? `NAV ${fmt$(STATE.snap.equityUsd, 0)}` : 'NAV —', c.X, c.Y + 40 * c.s);
  const meta = STATE.halted ? 'ENGINE HALTED / LAST RECEIVED NETWORK STATE' : `${AGENTS.length} AGENTS / ${STATE.strats.length} STRATEGIES / ${recent} DECISIONS/MIN`;
  if ($('brainMeta').textContent !== meta) $('brainMeta').textContent = meta;
}

// ---------- cortex: layered input net ----------
const CORTEX_L = ['TAPE', 'BOOK', 'ORACLE', 'FLOW', 'VOL', 'CHAIN'];
const CORTEX_R = ['H1', 'H2', 'H3', 'H4'];
function drawCortex(now) {
  const { x, w, h } = ctx2d('cortex');
  x.clearRect(0, 0, w, h);
  const t = now / 1000;
  const Lx = w * .16, Rx = w * .84;
  const L = CORTEX_L.map((n, i) => ({ n, X: Lx, Y: 16 + i * ((h - 32) / (CORTEX_L.length - 1)), c: STRAT_COLORS[i] }));
  const R = CORTEX_R.map((n, i) => ({ n, X: Rx, Y: 24 + i * ((h - 48) / (CORTEX_R.length - 1)), c: '#8f6bff' }));
  x.lineWidth = .7;
  L.forEach((l, i) => R.forEach((r, j) => {
    const ph = Math.sin(t * 1.8 + i + j * .7) * 10;
    x.strokeStyle = l.c;
    x.globalAlpha = .1 + .12 * Math.abs(Math.sin(t + i * j));
    x.beginPath(); x.moveTo(l.X + 6, l.Y);
    x.bezierCurveTo(l.X + w * .3, l.Y + ph, r.X - w * .3, r.Y - ph, r.X - 6, r.Y); x.stroke();
  }));
  x.globalAlpha = 1;
  for (const n of [...L, ...R]) {
    const pul = .8 + .35 * Math.sin(t * 3 + n.Y);
    x.fillStyle = n.c; x.shadowColor = n.c; x.shadowBlur = 8;
    x.beginPath(); x.arc(n.X, n.Y, 5 * pul, 0, 7); x.fill();
    x.shadowBlur = 0;
    x.strokeStyle = n.c; x.globalAlpha = .4;
    x.beginPath(); x.arc(n.X, n.Y, 8 * pul, 0, 7); x.stroke();
    x.globalAlpha = 1;
    x.fillStyle = '#4d5f80'; x.font = '7.5px monospace'; x.textAlign = 'center';
    x.fillText(n.n, n.X, n.Y + 18);
  }
  x.fillStyle = '#4d5f80'; x.font = '8px monospace'; x.textAlign = 'left';
  x.fillText('INPUT', Lx - 18, 9); x.fillText('HIDDEN', Rx - 24, 9);
}

// ---------- calcium imaging: momentum scatter + per-symbol sparklines ----------
function drawCalcium(now) {
  const { x, w, h } = ctx2d('calcium');
  x.clearRect(0, 0, w, h);
  const syms = Object.keys(marketPrices());
  if (!syms.length) return;
  const half = w * .55;
  for (let i = 0; i < 90; i++) {
    const sym = syms[i % syms.length];
    const cd = STATE.candles[sym] || [];
    const chg = cd.length > 2 ? ((cd[cd.length - 1].c - cd[0].c) / cd[0].c) * 100 : 0;
    const px = 8 + (((i * 37) % 100) / 100) * (half - 16);
    const py = h / 2 - Math.tanh(chg * 3) * h * .3 + Math.sin(i * 13.7) * h * .22;
    const glow = .25 + .5 * Math.abs(Math.sin(now / 900 + i));
    x.fillStyle = STRAT_COLORS[i % STRAT_COLORS.length];
    x.globalAlpha = glow * .85;
    x.beginPath(); x.arc(px, Math.max(4, Math.min(h - 4, py)), 2.4, 0, 7); x.fill();
  }
  x.globalAlpha = 1;
  x.strokeStyle = '#16203a';
  x.beginPath(); x.moveTo(half, 4); x.lineTo(half, h - 4); x.stroke();
  syms.forEach((sym, r) => {
    const cd = (STATE.candles[sym] || []).slice(-30);
    if (cd.length < 2) return;
    const lo = Math.min(...cd.map((c) => c.l)), hi = Math.max(...cd.map((c) => c.h));
    const y0 = 14 + r * ((h - 24) / syms.length);
    const chg = ((cd[cd.length - 1].c - cd[0].c) / cd[0].c) * 100;
    x.strokeStyle = chg >= 0 ? '#00e8a0' : '#ff3860'; x.lineWidth = 1; x.beginPath();
    cd.forEach((c, i) => {
      const px = half + 8 + (i / (cd.length - 1)) * (w - half - 62);
      const py = y0 + 8 - ((c.c - lo) / (hi - lo || 1)) * 8;
      i ? x.lineTo(px, py) : x.moveTo(px, py);
    });
    x.stroke();
    x.fillStyle = '#4d5f80'; x.font = '8px monospace';
    x.fillText(sym.replace('USDT', ''), w - 48, y0 + 4);
    x.fillStyle = chg >= 0 ? '#00e8a0' : '#ff3860';
    x.fillText(`${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`, w - 48, y0 + 13);
  });
}

// ---------- synaptic weights ----------
function drawWeights() {
  const { x, w, h } = ctx2d('weights');
  x.clearRect(0, 0, w, h);
  if (STATE.halted) { x.fillStyle = '#ff3860'; x.fillText('ENGINE HALTED · weights unavailable', 8, h / 2, w - 16); return; }
  const n = STATE.strats.length || 12;
  const cols = 12;
  const cell = Math.min((w - 10) / cols, 14);
  STATE.strats.forEach((s, i) => {
    const st = STATE.snap?.stats?.[s.name];
    const pnl = st?.pnl ?? 0;
    const inten = Math.min(1, Math.abs(pnl) / 50 + (st?.trades ? .25 : 0));
    x.fillStyle = !s.enabled ? 'rgba(77,95,128,.3)'
      : pnl >= 0 ? `rgba(0,232,160,${.15 + inten * .8})` : `rgba(255,56,96,${.15 + inten * .8})`;
    const cx = 8 + (i % cols) * (cell + 2), cy = 6 + ((i / cols) | 0) * (cell + 2);
    x.fillRect(cx, cy, cell, cell);
    x.strokeStyle = '#16203a'; x.strokeRect(cx, cy, cell, cell);
  });
  x.fillStyle = '#4d5f80'; x.font = '8px monospace';
  x.fillText('brighter = more pnl-weight', 8, h - 4);
}

// ---------- signal rotation: orbit diagram + activity bars ----------
function drawRotation() {
  const { x, w, h } = ctx2d('rotation');
  x.clearRect(0, 0, w, h);
  if (STATE.halted) { x.fillStyle = '#ff3860'; x.fillText('ENGINE HALTED · contributions unavailable', 8, h / 2); return; }
  const strats = STATE.strats;
  if (!strats.length) return;
  const ow = Math.min(w * .34, 190), ox = ow / 2 + 6, oy = h / 2;
  const t = visualTime / 1000;
  for (let ring = 1; ring <= 3; ring++) {           // orbit rings
    x.strokeStyle = '#16203a'; x.globalAlpha = .9;
    x.beginPath(); x.ellipse(ox, oy, ow * .45 * ring / 3, h * .42 * ring / 3, .4, 0, 7); x.stroke();
  }
  x.globalAlpha = 1;
  x.fillStyle = '#ff4ff0';
  x.beginPath(); x.arc(ox, oy, 4, 0, 7); x.fill();
  strats.forEach((s, i) => {                       // orbiting strategy comets
    const c = STRAT_COLORS[i % STRAT_COLORS.length];
    const act = STATE.decisions.filter((d) => d.strategy === s.name).length;
    const ring = 1 + (i % 3);
    const ang = t * (.25 + Math.min(1, act / 12) * .9) * (i % 2 ? 1 : -1) + i * 2.4;
    const rx = ow * .45 * ring / 3, ry = h * .42 * ring / 3;
    const px = ox + Math.cos(ang) * rx, py = oy + Math.sin(ang) * ry;
    x.strokeStyle = c; x.globalAlpha = .35; x.lineWidth = 1.2;
    x.beginPath();
    for (let k = 0; k < 9; k++) {
      const a2 = ang - k * .07 * (i % 2 ? 1 : -1);
      const tx = ox + Math.cos(a2) * rx, ty = oy + Math.sin(a2) * ry;
      k ? x.lineTo(tx, ty) : x.moveTo(tx, ty);
    }
    x.stroke(); x.globalAlpha = 1;
    x.fillStyle = c; x.shadowColor = c; x.shadowBlur = 6;
    x.beginPath(); x.arc(px, py, 3.2, 0, 7); x.fill(); x.shadowBlur = 0;
  });
  // activity bars on the right
  const bx = ow + 12, bw = w - bx - 52, rowH = h / strats.length;
  strats.forEach((s, i) => {
    const y = i * rowH;
    const st = STATE.snap?.stats?.[s.name] || { pnl: 0, trades: 0 };
    const act = STATE.decisions.filter((d) => d.strategy === s.name).length;
    const c = STRAT_COLORS[i % STRAT_COLORS.length];
    x.fillStyle = c; x.globalAlpha = s.enabled ? .8 : .2;
    x.fillRect(bx, y + 2, Math.min(1, act / 12) * bw, Math.max(3, rowH - 5));
    x.globalAlpha = 1;
    x.fillStyle = '#cfe0f5'; x.font = '8.5px monospace';
    x.fillText(s.name, bx + 2, y + rowH - 4);
    x.fillStyle = st.pnl >= 0 ? '#00e8a0' : '#ff3860';
    x.textAlign = 'right'; x.fillText(fmt$(st.pnl, 0), w - 4, y + rowH - 4); x.textAlign = 'left';
  });
}

// ---------- indicators ----------
const cls2 = (v) => (v >= 0 ? 'pos' : 'neg');
function emaN(a, p) {
  if (a.length < p) return null;
  const k = 2 / (p + 1);
  let e = a.slice(0, p).reduce((x, y) => x + y, 0) / p;
  for (let i = p; i < a.length; i++) e = a[i] * k + e * (1 - k);
  return e;
}
function rsiN(a, p = 14) {
  if (a.length < p + 1) return null;
  let g = 0, l = 0;
  for (let i = a.length - p; i < a.length; i++) { const d = a[i] - a[i - 1]; if (d > 0) g += d; else l -= d; }
  return 100 - 100 / (1 + g / (l || 1e-9));
}
function bollPctB(a, p = 20, m = 2) {
  if (a.length < p) return null;
  const s = a.slice(-p), mean = s.reduce((x, y) => x + y, 0) / p;
  const sd = Math.sqrt(s.reduce((x, y) => x + (y - mean) ** 2, 0) / p);
  const band = sd * m || 1e-9;
  return (a[a.length - 1] - (mean - band)) / (2 * band);
}
function zsc(a, p = 50) {
  if (a.length < p) return null;
  const s = a.slice(-p), mean = s.reduce((x, y) => x + y, 0) / p;
  const sd = Math.sqrt(s.reduce((x, y) => x + (y - mean) ** 2, 0) / p) || 1e-9;
  return (a[a.length - 1] - mean) / sd;
}
function atrP(cs, p = 14) {
  if (cs.length < p + 1) return null;
  let t = 0;
  for (let i = cs.length - p; i < cs.length; i++)
    t += Math.max(cs[i].h - cs[i].l, Math.abs(cs[i].h - cs[i - 1].c), Math.abs(cs[i].l - cs[i - 1].c));
  return (t / p / cs[cs.length - 1].c) * 100;
}
function vwapN(cs, n = 90) {
  const s = cs.slice(-n); let pv = 0, v = 0;
  for (const c of s) { pv += c.c * c.v; v += c.v; }
  return v ? pv / v : null;
}
function stochK(cs, p = 14) {
  if (cs.length < p) return null;
  const s = cs.slice(-p), lo = Math.min(...s.map((c) => c.l)), hi = Math.max(...s.map((c) => c.h));
  return ((cs[cs.length - 1].c - lo) / (hi - lo || 1e-9)) * 100;
}

function chip(name, val, tone) {
  return `<div class="chip"><span class="dim">${name}</span><b class="${tone || ''}">${val}</b></div>`;
}

function renderIndicators(s) {
  const cs = STATE.candles[STATE.sym] || [];
  const cl = cs.map((c) => c.c);
  if (cl.length < 30) {
    $('indChips').innerHTML = '<div class="empty-state">Collecting market indicators…</div>';
    $('modelRows').innerHTML = '<div class="empty-state">Waiting for market candles…</div>';
    $('kellyBox').innerHTML = '<div class="empty-state">Waiting for market candles…</div>';
    $('tapeRsi').textContent = '';
    $('biasUp').style.width = '0%';
    $('biasDn').style.width = '0%';
    $('biasTxt').textContent = '—';
    return;
  }
  const last = cl[cl.length - 1];
  const rsi = rsiN(cl), pb = bollPctB(cl), z = zsc(cl), atr = atrP(cs);
  const macd = emaN(cl, 12) - emaN(cl, 26);
  const stoch = stochK(cs);
  const vsma = cs.slice(-20).reduce((a, c) => a + c.v, 0) / Math.min(20, cs.length) || 1e-9;
  const volR = cs[cs.length - 1].v / vsma;
  const fvwap = vwapN(cs);
  const e9 = emaN(cl, 9), e21 = emaN(cl, 21);

  $('tapeRsi').innerHTML = rsi != null
    ? `<span class="${rsi > 70 ? 'neg' : rsi < 30 ? 'pos' : 'amb'}">RSI ${rsi.toFixed(0)}</span>` : '';

  const tone = (v, lo, hi) => (v > hi ? 'neg' : v < lo ? 'pos' : 'amb');
  $('indChips').innerHTML = [
    chip('RSI14', rsi?.toFixed(0), tone(rsi, 30, 70)),
    chip('STOCH', stoch?.toFixed(0), tone(stoch, 20, 80)),
    chip('MACD', macd?.toFixed(1), cls2(macd)),
    chip('%B', pb?.toFixed(2), tone(pb, .2, .8)),
    chip('Z50', z?.toFixed(2), tone(z, -1.5, 1.5)),
    chip('ATR%', atr?.toFixed(2), atr > 1 ? 'neg' : 'amb'),
    chip('VOL×', volR.toFixed(2), volR > 2 ? 'neg' : 'dim'),
    chip('EMA9>21', e9 > e21 ? 'BULL' : 'BEAR', e9 > e21 ? 'pos' : 'neg'),
    chip('ΔVWAP', fvwap ? `${(((last - fvwap) / fvwap) * 100).toFixed(2)}%` : '—', cls2(last - fvwap)),
  ].join('');

  // directional bias: fraction of up candles in last 50
  const win = cl.slice(-50);
  const ups = win.filter((v, i) => i && v > win[i - 1]).length / (win.length - 1 || 1);
  $('biasUp').style.width = `${ups * 100}%`; $('biasDn').style.width = `${(1 - ups) * 100}%`;
  $('biasTxt').textContent = `${(ups * 100).toFixed(0)}% up / ${((1 - ups) * 100).toFixed(0)}% dn`;

  // matched inventory: buy vs sell pressure from decisions + tape volume split
  const ds = STATE.decisions || [];
  const buys = ds.filter((d) => d.action === 'buy').length;
  const sells = ds.filter((d) => d.action === 'sell').length;
  const tot = buys + sells || 1;
  $('invB').style.width = `${(buys / tot) * 100}%`; $('invS').style.width = `${(sells / tot) * 100}%`;
  $('invTxt').textContent = `${buys} buy / ${sells} sell`;

  // model: fair vs market
  const edge = fvwap ? (fvwap - last) / fvwap * 100 : null;
  $('modelRows').innerHTML = [
    ['FAIR (VWAP)', fvwap ? fmt$(fvwap, 0) : '—', ''],
    ['MARKET', fmt$(last, 0), ''],
    ['EDGE', edge != null ? `${edge >= 0 ? '+' : ''}${edge.toFixed(2)}%` : '—', cls2(edge)],
    ['SPREAD σ', atr != null ? `${(atr / 4).toFixed(2)}%` : '—', 'amb'],
    ['Z-SCORE', z?.toFixed(2), tone(z, -1.5, 1.5)],
  ].map(([l, v, c]) => `<div class="mrow"><label>${l}</label><span class="${c}">${v}</span></div>`).join('');

  // Rolling Kelly from recorded closes; aggregate net PnL cannot recover win/loss payoffs.
  const closePnls = (STATE.decisions || []).map((d) => d.pnlUsd).filter((pnl) => Number.isFinite(pnl) && pnl !== 0);
  const winPnls = closePnls.filter((pnl) => pnl > 0);
  const lossPnls = closePnls.filter((pnl) => pnl < 0).map((pnl) => -pnl);
  const winRate = closePnls.length ? winPnls.length / closePnls.length : 0;
  const avgWin = winPnls.length ? winPnls.reduce((a, v) => a + v, 0) / winPnls.length : 0;
  const avgLoss = lossPnls.length ? lossPnls.reduce((a, v) => a + v, 0) / lossPnls.length : 0;
  const payoff = avgLoss > 0 ? avgWin / avgLoss : 0;
  const kf = winPnls.length && lossPnls.length ? Math.max(0, Math.min(.25, winRate - (1 - winRate) / payoff)) : 0;
  $('kellyBox').innerHTML = `
    <div class="krow"><label>KELLY f*</label><span>${(kf * 100).toFixed(1)}% (cap 25%)</span></div>
    <div class="krow"><label>STAKE</label><span>${fmt$(kf * s.equityUsd, 0)}</span></div>
    <div class="krow"><label>EXPOSURE</label><span>${((1 - s.cashUsd / s.equityUsd) * 100).toFixed(0)}% of book</span></div>
    <div class="kbar"><i style="width:${(kf / .25) * 100}%"></i></div>`;
}


function returnsPct(cl, bars) {
  if (cl.length <= bars) return null;
  const from = cl[cl.length - 1 - bars];
  return from ? ((cl[cl.length - 1] - from) / from) * 100 : null;
}

function cciN(cs, p = 20) {
  if (cs.length < p) return null;
  const tp = cs.map((c) => (c.h + c.l + c.c) / 3);
  const s = tp.slice(-p);
  const mean = s.reduce((a, v) => a + v, 0) / p;
  const dev = s.reduce((a, v) => a + Math.abs(v - mean), 0) / p;
  return dev ? (tp[tp.length - 1] - mean) / (.015 * dev) : null;
}

function williamsN(cs, p = 14) {
  if (cs.length < p) return null;
  const s = cs.slice(-p), hi = Math.max(...s.map((c) => c.h)), lo = Math.min(...s.map((c) => c.l));
  return -100 * (hi - cs[cs.length - 1].c) / (hi - lo || 1e-9);
}

function mfiN(cs, p = 14) {
  if (cs.length < p + 1) return null;
  let pos = 0, neg = 0;
  for (let i = cs.length - p; i < cs.length; i++) {
    const now = (cs[i].h + cs[i].l + cs[i].c) / 3;
    const before = (cs[i - 1].h + cs[i - 1].l + cs[i - 1].c) / 3;
    const flow = now * cs[i].v;
    if (now >= before) pos += flow; else neg += flow;
  }
  return neg ? 100 - 100 / (1 + pos / neg) : 100;
}

function realizedVolPct(cl, p = 30) {
  if (cl.length < p + 1) return null;
  const rets = [];
  for (let i = cl.length - p; i < cl.length; i++) rets.push((cl[i] - cl[i - 1]) / (cl[i - 1] || 1e-9));
  const mean = rets.reduce((a, v) => a + v, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, v) => a + (v - mean) ** 2, 0) / rets.length);
  return sd * Math.sqrt(p) * 100;
}

function efficiencyRatio(cl, p = 20) {
  if (cl.length < p + 1) return null;
  const s = cl.slice(-p - 1);
  let travel = 0;
  for (let i = 1; i < s.length; i++) travel += Math.abs(s[i] - s[i - 1]);
  return Math.abs(s[s.length - 1] - s[0]) / (travel || 1e-9);
}

function volumeTrend(cs) {
  if (cs.length < 20) return null;
  const vols = cs.map((c) => c.v);
  const short = emaN(vols, 5), long = emaN(vols, 20);
  return long ? short / long : null;
}

function rangePosition(cs, p = 20) {
  if (cs.length < p) return null;
  const s = cs.slice(-p), hi = Math.max(...s.map((c) => c.h)), lo = Math.min(...s.map((c) => c.l));
  return (cs[cs.length - 1].c - lo) / (hi - lo || 1e-9);
}

function marketMetrics(cs) {
  const cl = (cs || []).map((c) => c.c);
  if (cl.length < 30 || !cs?.length) return null;
  const last = cl[cl.length - 1];
  const rsi = rsiN(cl), pb = bollPctB(cl), z = zsc(cl), atr = atrP(cs);
  const macd = emaN(cl, 12) - emaN(cl, 26);
  const stoch = stochK(cs);
  const vsma = cs.slice(-20).reduce((a, c) => a + c.v, 0) / Math.min(20, cs.length) || 1e-9;
  const fvwap = vwapN(cs);
  const e9 = emaN(cl, 9), e21 = emaN(cl, 21), e50 = emaN(cl, 50);
  return {
    last, rsi, pb, z, atr, macd, stoch, fvwap, e9, e21, e50,
    volR: cs[cs.length - 1].v / vsma,
    roc5: returnsPct(cl, 5), roc15: returnsPct(cl, 15), roc60: returnsPct(cl, 60),
    cci: cciN(cs), willr: williamsN(cs), mfi: mfiN(cs), rvol: realizedVolPct(cl),
    er: efficiencyRatio(cl), vtrend: volumeTrend(cs), rangePos: rangePosition(cs),
  };
}

function volumeProfile(cs, bins = 10) {
  if (!cs || cs.length < 20) return [];
  const sample = cs.slice(-90);
  const hi = Math.max(...sample.map((c) => c.h)), lo = Math.min(...sample.map((c) => c.l));
  const width = (hi - lo) / bins || 1e-9;
  const rows = Array.from({ length: bins }, (_, i) => ({ label: hi - width * i, volume: 0 }));
  for (const c of sample) rows[Math.min(bins - 1, Math.max(0, Math.floor((hi - c.c) / width)))].volume += c.v;
  const max = Math.max(...rows.map((r) => r.volume), 1e-9);
  return rows.map((r) => ({ ...r, pct: r.volume / max }));
}

function returnSeries(cs, n = 60) {
  const cl = (cs || []).map((c) => c.c).slice(-n - 1);
  const out = [];
  for (let i = 1; i < cl.length; i++) out.push((cl[i] - cl[i - 1]) / (cl[i - 1] || 1e-9));
  return out;
}

function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 10) return null;
  const x = a.slice(-n), y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n, my = y.reduce((s, v) => s + v, 0) / n;
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; xy += dx * dy; xx += dx * dx; yy += dy * dy; }
  return xx && yy ? xy / Math.sqrt(xx * yy) : null;
}

function fmtPct(v, digits = 1) { return v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`; }
function renderVolumeProfile(cs) {
  const rows = volumeProfile(cs);
  $('volumeProfile').innerHTML = rows.length ? rows.map((r) => `<div class="vrow"><span>${fmt$(r.label, r.label < 1 ? 4 : 0)}</span><div class="vbar"><i style="width:${(r.pct * 100).toFixed(0)}%"></i></div><span>${(r.pct * 100).toFixed(0)}%</span></div>`).join('')
    : '<div class="empty-state">Collecting real volume profile…</div>';
}

function renderIndicatorMatrix(cs) {
  const m = marketMetrics(cs);
  $('matrixSym').textContent = STATE.sym;
  if (!m) {
    $('indicatorMatrix').innerHTML = '<div class="empty-state">Collecting market indicators…</div>';
    renderVolumeProfile(cs);
    return;
  }
  const tone = (v, lo, hi) => (v > hi ? 'neg' : v < lo ? 'pos' : 'amb');
  const rows = [
    ['RSI14', m.rsi?.toFixed(0), tone(m.rsi, 30, 70)], ['STOCH', m.stoch?.toFixed(0), tone(m.stoch, 20, 80)],
    ['MACD', m.macd?.toFixed(1), cls2(m.macd)], ['%B', m.pb?.toFixed(2), tone(m.pb, .2, .8)],
    ['CCI20', m.cci?.toFixed(0), tone(m.cci, -100, 100)], ['WILL %R', m.willr?.toFixed(0), tone(m.willr, -80, -20)],
    ['MFI14', m.mfi?.toFixed(0), tone(m.mfi, 30, 70)], ['ATR%', m.atr?.toFixed(2), m.atr > 1 ? 'neg' : 'amb'],
    ['VOL×', m.volR.toFixed(2), m.volR > 2 ? 'neg' : 'dim'], ['VOL TREND', m.vtrend?.toFixed(2), m.vtrend > 1.2 ? 'pos' : 'dim'],
    ['ROC 5M', fmtPct(m.roc5), cls2(m.roc5)], ['ROC 15M', fmtPct(m.roc15), cls2(m.roc15)],
    ['ROC 60M', fmtPct(m.roc60), cls2(m.roc60)], ['REALIZED σ', m.rvol == null ? '—' : `${m.rvol.toFixed(2)}%`, m.rvol > 2 ? 'neg' : 'amb'],
    ['EMA9/21', m.e9 > m.e21 ? 'BULL' : 'BEAR', m.e9 > m.e21 ? 'pos' : 'neg'], ['EMA50 DIST', m.e50 ? `${(((m.last - m.e50) / m.e50) * 100).toFixed(2)}%` : '—', cls2(m.last - m.e50)],
    ['ΔVWAP', m.fvwap ? `${(((m.last - m.fvwap) / m.fvwap) * 100).toFixed(2)}%` : '—', cls2(m.last - m.fvwap)], ['RANGE POS', m.rangePos == null ? '—' : `${(m.rangePos * 100).toFixed(0)}%`, m.rangePos > .8 ? 'neg' : m.rangePos < .2 ? 'pos' : 'amb'],
    ['EFFICIENCY', m.er == null ? '—' : m.er.toFixed(2), m.er > .5 ? 'pos' : 'dim'], ['Z50', m.z?.toFixed(2), tone(m.z, -1.5, 1.5)],
  ];
  $('indicatorMatrix').innerHTML = rows.map(([label, value, toneClass]) => `<div class="irow"><label>${label}</label><b class="${toneClass || ''}">${value ?? '—'}</b></div>`).join('');
  renderVolumeProfile(cs);
}

function renderMarketScanner() {
  const symbols = scannerSymbols();
  const rows = symbols.map((symbol) => {
    const cs = scannerCandles(symbol);
    const m = marketMetrics(cs);
    return m ? { symbol, cs, m } : null;
  });
  const ready = rows.filter(Boolean);
  const bull = ready.filter(({ m }) => m.e9 > m.e21).length;
  const momentum = ready.filter(({ m }) => (m.roc15 ?? 0) > 0).length;
  const volume = ready.filter(({ m }) => m.volR > 1.2).length;
  $('marketBreadth').innerHTML = [
    ['TREND BULL', `${bull}/${symbols.length}`], ['15M POSITIVE', `${momentum}/${symbols.length}`],
    ['HIGH VOLUME', `${volume}/${symbols.length}`], ['DATA READY', `${ready.length}/${symbols.length}`],
  ].map(([l, v]) => `<div>${l}<b>${v}</b></div>`).join('');
  $('scannerRows').innerHTML = ready.length ? `<div class="srow shead"><b>MKT</b><span>5M</span><span>15M</span><span>RSI</span><span>MACD</span><span>ATR%</span><span>VOL×</span></div>` + ready.map(({ symbol, m }) => `<div class="srow">
    <b>${esc(symbol.replace(/USDT$|USD$/, ''))}</b><span class="${cls2(m.roc5)}">${fmtPct(m.roc5)}</span><span class="${cls2(m.roc15)}">${fmtPct(m.roc15)}</span>
    <span class="${m.rsi > 70 ? 'neg' : m.rsi < 30 ? 'pos' : ''}">${m.rsi?.toFixed(0) ?? '—'}</span><span class="${cls2(m.macd)}">${m.macd?.toFixed(1) ?? '—'}</span>
    <span>${m.atr?.toFixed(2) ?? '—'}</span><span>${m.volR.toFixed(2)}</span></div>`).join('')
    : '<div class="empty-state">Collecting real candles for market scanner…</div>';
  renderIndicatorMatrix(scannerCandles(STATE.sym));
  renderCorrelationMatrix(ready);
  renderRegimeRows(scannerCandles(STATE.sym));
}

function renderCorrelationMatrix(ready) {
  if (ready.length < 2) {
    $('correlationMatrix').innerHTML = '<div class="empty-state">Waiting for multiple real market series…</div>';
    return;
  }
  const shown = ready.slice(0, 6);
  const labels = shown.map(({ symbol }) => symbol.replace(/USDT$|USD$/, ''));
  const series = shown.map(({ cs }) => returnSeries(cs));
  $('correlationMatrix').innerHTML = `<div class="crow head" style="grid-template-columns:42px repeat(${labels.length},minmax(34px,1fr))"><span></span>${labels.map((l) => `<span class="head">${esc(l)}</span>`).join('')}</div>` +
    labels.map((row, i) => `<div class="crow" style="grid-template-columns:42px repeat(${labels.length},minmax(34px,1fr))"><span class="head">${esc(row)}</span>${labels.map((_, j) => {
      const c = i === j ? 1 : pearson(series[i], series[j]);
      const klass = c == null ? '' : c > .65 ? 'hot' : c < -.2 ? 'cold' : '';
      return `<span class="${klass}">${c == null ? '—' : c.toFixed(2)}</span>`;
    }).join('')}</div>`).join('');
}

function renderRegimeRows(cs) {
  const m = marketMetrics(cs);
  if (!m) {
    $('regimeRows').innerHTML = '<div class="empty-state">Waiting for real regime data…</div>';
    return;
  }
  const trend = m.e9 > m.e21 ? 'TRENDING UP' : 'TRENDING DOWN';
  const volatility = m.atr > 1 ? 'HIGH VOLATILITY' : m.atr > .45 ? 'NORMAL VOLATILITY' : 'COMPRESSED VOLATILITY';
  const flow = m.mfi > 60 ? 'MONEY INFLOW' : m.mfi < 40 ? 'MONEY OUTFLOW' : 'BALANCED FLOW';
  const volume = m.vtrend > 1.2 ? 'VOLUME EXPANDING' : m.vtrend < .8 ? 'VOLUME CONTRACTING' : 'VOLUME STABLE';
  const regime = m.er > .5 && m.atr < 1 ? 'CLEAN TREND' : m.er < .25 && m.atr < .6 ? 'CHOP / RANGE' : 'TRANSITIONAL';
  $('regimeRows').innerHTML = [
    ['PRIMARY REGIME', regime, m.er > .5 ? 'pos' : 'amb'], ['TREND', trend, m.e9 > m.e21 ? 'pos' : 'neg'],
    ['VOLATILITY', volatility, m.atr > 1 ? 'neg' : 'amb'], ['MONEY FLOW', flow, m.mfi > 60 ? 'pos' : m.mfi < 40 ? 'neg' : 'amb'],
    ['VOLUME', volume, m.vtrend > 1.2 ? 'pos' : 'dim'],
  ].map(([l, v, c]) => `<div class="rrow"><label>${l}</label><b class="${c}">${v}</b></div>`).join('');
}

// ---------- membrane: execution band ----------
function drawMembrane() {
  const { x, w, h } = ctx2d('membrane');
  x.clearRect(0, 0, w, h);
  const cs = (STATE.candles[STATE.sym] || []).slice(-60);
  if (cs.length < 10) { x.fillStyle = '#4d5f80'; x.fillText('waiting…', 8, h / 2); return; }
  const cl = cs.map((c) => c.c);
  const mean = cl.reduce((a, b) => a + b, 0) / cl.length;
  const sd = Math.sqrt(cl.reduce((a, v) => a + (v - mean) ** 2, 0) / cl.length) || 1e-9;
  const lo = Math.min(...cl, mean - sd * 2), hi = Math.max(...cl, mean + sd * 2);
  const py = (v) => h - 4 - ((v - lo) / (hi - lo || 1)) * (h - 8);
  const px = (i) => (i / (cl.length - 1)) * w;
  // band
  x.fillStyle = 'rgba(143,107,255,.10)';
  x.fillRect(0, py(mean + sd), w, py(mean - sd) - py(mean + sd));
  x.strokeStyle = 'rgba(143,107,255,.5)'; x.setLineDash([2, 3]);
  [mean + sd, mean - sd].forEach((v) => { x.beginPath(); x.moveTo(0, py(v)); x.lineTo(w, py(v)); x.stroke(); });
  x.setLineDash([]);
  x.strokeStyle = '#4d5f80'; x.beginPath(); x.moveTo(0, py(mean)); x.lineTo(w, py(mean)); x.stroke();
  // price line
  const grad = x.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'rgba(47,216,255,.2)'); grad.addColorStop(1, '#2fd8ff');
  x.strokeStyle = grad; x.lineWidth = 1.2; x.beginPath();
  cl.forEach((v, i) => (i ? x.lineTo(px(i), py(v)) : x.moveTo(px(i), py(v))));
  x.stroke(); x.lineWidth = 1;
  const last = cl[cl.length - 1];
  const inside = Math.abs(last - mean) <= sd;
  x.fillStyle = inside ? '#00e8a0' : '#ff3860';
  x.beginPath(); x.arc(px(cl.length - 1), py(last), 3, 0, 7); x.fill();
  x.font = '8px monospace'; x.fillStyle = '#4d5f80';
  x.fillText(inside ? 'INSIDE BAND — maker regime' : 'OUTSIDE BAND — taker regime', 4, 10);
}

// ---------- pricer: Monte-Carlo fan ----------
const mcPaths = [];
function drawPricer(now) {
  const { x, w, h } = ctx2d('pricer');
  x.clearRect(0, 0, w, h);
  const cd = STATE.candles[STATE.sym];
  if (!cd?.length) { x.fillStyle = '#4d5f80'; x.fillText('waiting for candles…', 8, h / 2); return; }
  const p0 = cd[cd.length - 1].c;
  const rets = cd.slice(-60).map((c, i, a) => (i ? (c.c - a[i - 1].c) / a[i - 1].c : 0)).slice(1);
  const vol = Math.sqrt(rets.reduce((a, r) => a + r * r, 0) / rets.length) || .001;
  const inputKey = `${STATE.sym}:${p0}:${vol}`;
  if (!mcPaths.length || mcPaths.inputKey !== inputKey || (!isStill() && now - (mcPaths.t || 0) > 5000)) {
    mcPaths.length = 0; mcPaths.t = now; mcPaths.inputKey = inputKey;
    for (let i = 0; i < 60; i++) {
      let v = p0; const path = [v];
      for (let s = 0; s < 40; s++) { v *= 1 + (Math.random() - .5) * 2 * vol * 1.4; path.push(v); }
      mcPaths.push(path);
    }
  }
  const all = mcPaths.flat();
  const lo = Math.min(...all), hi = Math.max(...all), span = hi - lo || 1;
  const px = (i) => (i / 40) * (w - 60);
  const py = (v) => h - 8 - ((v - lo) / span) * (h - 16);
  mcPaths.forEach((path) => {
    const end = path[path.length - 1];
    x.strokeStyle = end >= p0 ? 'rgba(0,232,160,.14)' : 'rgba(255,56,96,.14)';
    x.beginPath();
    path.forEach((v, i) => (i ? x.lineTo(px(i), py(v)) : x.moveTo(px(i), py(v))));
    x.stroke();
  });
  x.strokeStyle = '#ffc23d'; x.setLineDash([3, 3]);
  x.beginPath(); x.moveTo(0, py(p0)); x.lineTo(w, py(p0)); x.stroke(); x.setLineDash([]);
  // terminal distribution
  const term = mcPaths.map((p) => p[p.length - 1]);
  const bins = 12, counts = new Array(bins).fill(0);
  term.forEach((v) => counts[Math.min(bins - 1, Math.floor(((v - lo) / span) * bins))]++);
  const maxC = Math.max(...counts) || 1;
  counts.forEach((c, i) => {
    const y0 = h - 8 - ((i + 1) / bins) * (h - 16);
    x.fillStyle = 'rgba(47,216,255,.3)';
    x.fillRect(w - 50, y0, (c / maxC) * 44, (h - 16) / bins - 1);
  });
  x.fillStyle = '#4d5f80'; x.font = '8px monospace';
  x.fillText(`spot ${fmt$(p0, 0)} · σ/bar ${(vol * 100).toFixed(2)}% · 60 sims`, 4, 10);
}

// ---------- frame loop ----------
const visibleCanvases = new Set();
const visibility = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    entry.target.classList.toggle('offscreen', !entry.isIntersecting);
    if (entry.target.tagName !== 'CANVAS') continue;
    if (entry.isIntersecting) {
      visibleCanvases.add(entry.target.id);
      redrawCanvas(entry.target.id);
    }
    else visibleCanvases.delete(entry.target.id);
  }
}, { rootMargin: '40px' });
document.querySelectorAll('canvas, .panel, .market-rail, .topbar, .wire').forEach((el) => visibility.observe(el));
const drawVisible = (id, draw, now) => { if (visibleCanvases.has(id)) draw(now); };
let tapeT = 0, lastFrame = 0, slowT = 0, stillT = 0;
function frame(now) {
  requestAnimationFrame(frame);
  if (document.hidden) { lastFrame = now; return; }
  const delta = Math.min(now - lastFrame, 70);
  if (delta < 32) return;
  lastFrame = now;
  if (!isStill()) visualTime += delta;
  // Frozen canvases still accept direct interaction and fresh data.
  if (isStill() && !rot.drag && now - stillT < 1000) return;
  stillT = now;
  drawVisible('brain', drawBrain, visualTime);
  drawVisible('cortex', drawCortex, visualTime);
  drawVisible('calcium', drawCalcium, visualTime);
  if (!isStill() || !$('orderBook').children.length) {
    if (visibleCanvases.has('tapeChart')) drawBook(visualTime);
  }
  if (now - tapeT > 200) { tapeT = now; drawVisible('tapeChart', drawTape); }
  if (now - slowT > 100) { slowT = now; drawVisible('rotation', drawRotation); }
}

function drawSlow() {
  if (document.hidden) return;
  for (const id of visibleCanvases) redrawCanvas(id);
}

function redrawCanvas(id) {
  if (document.hidden) return;
  const draw = { navChart: drawNavChart, weights: drawWeights, rotation: drawRotation, pricer: drawPricer,
    membrane: drawMembrane, tapeChart: drawTape, brain: drawBrain, cortex: drawCortex, calcium: drawCalcium }[id];
  draw?.(visualTime);
  if (id === 'tapeChart') { bookT = -Infinity; drawBook(visualTime); }
}

setInterval(() => {
  const d = new Date();
  $('sClock').textContent = d.toISOString().slice(11, 19);
  $('syncLabel').textContent = lastSync ? `SYNC ${ago(lastSync)} AGO` : 'SYNC —';
}, 1000);

if (window.DECK_DEMO_FALLBACK) {
  $('kill').disabled = true;
  $('kill').textContent = 'Hosted · read only';
}
$('kill').onclick = async () => {
  if (demoMode || window.DECK_DEMO_FALLBACK || STATE.halted) return;
  if (!confirm('Stop the paper engine? New entries stay blocked until the server kill file is removed.')) return;
  $('kill').disabled = true;
  $('kill').textContent = 'Stopping…';
  try {
    const r = await api('/api/engine/kill', { method: 'POST' });
    if (r?.killed) {
      if (STATE.snap) STATE.snap.killed = true;
      await refresh();
    }
  } catch (err) {
    alert(`Engine stop failed: ${err.message}`);
  } finally {
    $('kill').disabled = !STATE.snap || !!STATE.snap.killed;
    $('kill').textContent = STATE.snap?.killed ? 'Engine stopped' : 'Stop engine';
  }
};

$('motionToggle').onclick = () => {
  motionPaused = !motionPaused;
  sessionStorage.setItem('motionPaused', String(motionPaused));
  updateMotion();
};
reducedMotion.addEventListener('change', updateMotion);
document.addEventListener('visibilitychange', () => document.body.classList.toggle('page-hidden', document.hidden));
window.addEventListener('resize', drawSlow);
$('pipeline').innerHTML = AGENTS.map((a, i) =>
  `<button class="pipe-node" data-agent="${a.name}" aria-pressed="false" aria-label="Focus ${a.name}: ${a.desc}" style="color:${a.color};--i:${i}"><b>${a.name}</b><span>${a.desc}</span></button>`).join('');
document.querySelectorAll('[data-agent]').forEach((button) => { button.onclick = () => selectAgent(button.dataset.agent); });
document.querySelectorAll('.panel').forEach((panel, i) => {
  const title = panel.querySelector('.ptitle');
  const name = panel.classList.contains('tape-panel') ? 'THE TAPE' : title.textContent.trim();
  const button = document.createElement('button');
  panel.id = `panel-${i}`;
  button.className = 'tool-button panel-toggle';
  button.textContent = 'Expand';
  button.setAttribute('aria-controls', panel.id);
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', `Expand ${name}`);
  button.onclick = () => {
    const expand = !panel.classList.contains('expanded');
    document.querySelectorAll('.panel.expanded').forEach((other) => {
      if (other !== panel) other.querySelector('.panel-toggle').click();
    });
    panel.classList.toggle('expanded', expand);
    button.textContent = expand ? 'Restore' : 'Expand';
    button.setAttribute('aria-expanded', String(expand));
    button.setAttribute('aria-label', `${expand ? 'Restore' : 'Expand'} ${name}`);
    requestAnimationFrame(() => {
      panel.scrollIntoView({ block: 'start', behavior: isStill() ? 'instant' : 'smooth' });
      drawSlow();
    });
  };
  title.append(button);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') document.querySelector('.panel.expanded .panel-toggle')?.click();
});
document.querySelectorAll('canvas:not(#brain)').forEach((canvas) => {
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', ({ navChart: 'Portfolio equity history', tapeChart: 'Selected market candlesticks and VWAP bands', membrane: 'Price execution band', weights: 'Strategy profit weights', rotation: 'Strategy activity and profit', cortex: 'Illustrative sensory network', calcium: 'Illustrative momentum scatter', pricer: 'Illustrative simulated price paths, not a forecast' })[canvas.id]);
});
updateMotion();
window.STATE = STATE;
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 12_000);
setInterval(() => { if (!isStill()) drawSlow(); }, 3_000);
requestAnimationFrame(frame);
