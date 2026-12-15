// Central configuration loaded from environment (.env via dotenv).
import 'dotenv/config';

const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const str = (v: string | undefined, d = ''): string => (v && v.trim() !== '' ? v.trim() : d);
const positiveNum = (v: string | undefined, d: number): number => {
  const n = num(v, d);
  return n > 0 ? n : d;
};
const positiveInt = (v: string | undefined, d: number): number => {
  const n = num(v, d);
  return Number.isSafeInteger(n) && n > 0 ? n : d;
};
const nonNegativeNum = (v: string | undefined, d: number): number => {
  const n = num(v, d);
  return n >= 0 ? n : d;
};
const fractionNum = (v: string | undefined, d: number): number => {
  const n = num(v, d);
  return n >= 0 && n <= 1 ? n : d;
};
const portNum = (v: string | undefined, d: number): number => {
  const n = num(v, d);
  return Number.isSafeInteger(n) && n >= 0 && n <= 65535 ? n : d;
};

export const CHAINS = {
  base: {
    id: 8453,
    key: 'base' as const,
    name: 'Base',
    httpRpc: str(process.env.BASE_RPC_HTTP, 'https://base.drpc.org'),
    wsRpc: str(process.env.BASE_RPC_WS),
    explorer: 'https://basescan.org',
    dexscreenerSlug: 'base',
    honeypotChainId: 8453,
    // Verify these addresses on basescan.org before relying on them.
    factories: [
      { name: 'UniswapV3', kind: 'v3' as const, address: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD' },
      { name: 'Aerodrome', kind: 'aero' as const, address: '0x420DD381b31aEf6683db6B902084cB0FFECe40Da' }, // Aerodrome V2 PoolFactory; verify on basescan before use
      // Uniswap V4 PoolManager singleton — the dominant launch venue on Base
      // (measured ~570 pool initializations/day vs ~6/day on the UniV3 factory).
      { name: 'UniswapV4', kind: 'v4' as const, address: '0x498581fF718922c3f8e6A244956aF099B2652b2b' },
    ],
  },
  ethereum: {
    id: 1,
    key: 'ethereum' as const,
    name: 'Ethereum',
    httpRpc: str(process.env.ETH_RPC_HTTP, 'https://eth.drpc.org'),
    wsRpc: str(process.env.ETH_RPC_WS),
    explorer: 'https://etherscan.io',
    dexscreenerSlug: 'ethereum',
    honeypotChainId: 1,
    factories: [
      { name: 'UniswapV3', kind: 'v3' as const, address: '0x1F98431c8aD98523631AE4a59f267346ea31F984' },
      { name: 'UniswapV2', kind: 'v2' as const, address: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f' },
    ],
  },
};

// Quote tokens used to decide which side of a new pool is the "new" token.
export const QUOTE_TOKENS: Record<number, string[]> = {
  8453: [
    '0x4200000000000000000000000000000000000006', // WETH
    '0x0000000000000000000000000000000000000000', // native ETH (Uniswap V4 currency0)
    '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC
    '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', // USDT
    '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', // DAI
    '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', // USDbC
  ],
  1: [
    '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
    '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
    '0xdAC17F958D2ee523a2206206994597C13D831ec7', // USDT
    '0x6B175474E89094C44Da98b954EedeAC495271d0F', // DAI
  ],
};

export const config = {
  whaleMinUsd: nonNegativeNum(process.env.WHALE_MIN_USD, 50_000),
  minLiquidityUsd: nonNegativeNum(process.env.MIN_LIQUIDITY_USD, 20_000),
  maxBuyTaxPct: nonNegativeNum(process.env.MAX_BUY_TAX_PCT, 10),
  maxSellTaxPct: nonNegativeNum(process.env.MAX_SELL_TAX_PCT, 10),
  basescanKey: str(process.env.BASESCAN_API_KEY),
  etherscanKey: str(process.env.ETHERSCAN_API_KEY),
  telegramToken: str(process.env.TELEGRAM_BOT_TOKEN),
  telegramChatId: str(process.env.TELEGRAM_CHAT_ID),
  webhookUrl: str(process.env.ALERT_WEBHOOK_URL),
  api: {
    enabled: str(process.env.API_ENABLED, 'true').toLowerCase() !== 'false',
    host: str(process.env.API_HOST, '127.0.0.1'),
    port: portNum(process.env.API_PORT, 8787),
    token: str(process.env.API_TOKEN),
    corsOrigins: str(process.env.API_CORS_ORIGINS)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  },
  gold: {
    spotUrl: str(process.env.GOLD_SPOT_URL, 'https://api.gold-api.com/price/XAU'),
    pollMs: positiveNum(process.env.GOLD_POLL_MS, 60_000),
    alertPct: nonNegativeNum(process.env.GOLD_ALERT_PCT, 0.5),
    majorPct: nonNegativeNum(process.env.GOLD_MAJOR_PCT, 1.5),
    basePaxg: str(process.env.BASE_PAXG_ADDRESS),
    baseXaut: str(process.env.BASE_XAUT_ADDRESS),
    minLiquidityUsd: num(process.env.GOLD_MIN_LIQUIDITY_USD, 20_000),
  },
  engine: {
    enabled: str(process.env.ENGINE_ENABLED, 'true').toLowerCase() !== 'false',
    startUsd: positiveNum(process.env.ENGINE_START_USD, 10_000),
    symbols: [...new Set(str(process.env.ENGINE_SYMBOLS, 'BTCUSDT,ETHUSDT,SOLUSDT,DOGEUSDT,AVAXUSDT,LINKUSDT').split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9]{2,20}$/.test(s)))],
    interval: str(process.env.ENGINE_INTERVAL, '1m'),
    pollMs: positiveNum(process.env.ENGINE_POLL_MS, 30_000),
    feePct: nonNegativeNum(process.env.ENGINE_FEE_PCT, 0.1),
    maxPositionUsd: positiveNum(process.env.ENGINE_MAX_POSITION_USD, 500),
    maxTotalUsd: positiveNum(process.env.ENGINE_MAX_TOTAL_USD, 3_000),
    maxOpenPositions: positiveInt(process.env.ENGINE_MAX_OPEN_POSITIONS, 8),
    dailyLossPct: positiveNum(process.env.ENGINE_DAILY_LOSS_PCT, 5),
    minConfidence: fractionNum(process.env.ENGINE_MIN_CONFIDENCE, 0.5),
    cooldownMin: positiveNum(process.env.ENGINE_COOLDOWN_MIN, 60),
  },
};
