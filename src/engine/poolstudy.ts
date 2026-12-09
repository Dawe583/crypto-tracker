// Pool-edge feasibility study: scan recent factory events on Base, enrich each new
// pool with current DexScreener data, and measure the outcome distribution.
// Answers: "if we had bought every safety-passing new pool, what would happened?"
// `npm run poolstudy [hours]` — writes data/poolstudy.json.
import { writeFileSync } from 'node:fs';
import { parseAbiItem, getAddress, type Address } from 'viem';
import { CHAINS } from '../config.js';
import { evaluateToken, makeClient } from '../filter.js';
import { nonQuoteToken } from '../listener.js';

const poolAero = parseAbiItem('event PoolCreated(address indexed token0, address indexed token1, bool indexed stable, address pool, uint256)');
const poolV3 = parseAbiItem('event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)');
const BLOCKS_PER_SEC = 0.5;                       // base ~2s blocks
const CHUNK = 1_800n;

export async function runPoolStudy(hoursBack = 24) {
  const client = makeClient('base');
  const head = await client.getBlockNumber();
  const span = BigInt(Math.floor(hoursBack * 3600 * BLOCKS_PER_SEC));
  const from = head - span;
  const factories = CHAINS.base.factories;
  const events: { dex: string; kind: string; token: Address; pool: Address; block: bigint; ts?: number }[] = [];

  for (const f of factories) {
    const ev = f.kind === 'aero' ? poolAero : poolV3;
    for (let b = from; b < head; b += CHUNK) {
      const toBlock = b + CHUNK - 1n < head ? b + CHUNK - 1n : head;
      try {
        const logs = (await client.getLogs({ address: getAddress(f.address), event: ev as any, fromBlock: b, toBlock })) as any[];
        for (const l of logs) {
          const token = nonQuoteToken('base', l.args.token0 as Address, l.args.token1 as Address);
          if (token) events.push({ dex: f.name, kind: f.kind, token, pool: l.args.pool as Address, block: l.blockNumber });
        }
      } catch (err) {
        console.error(`scan error at block ${b}: ${String(err).slice(0, 80)}`);
        b -= CHUNK;                                    // retry same chunk
        await new Promise((r) => setTimeout(r, 5_000));
      }
    }
  }
  console.log(`found ${events.length} new pools in ${hoursBack}h`);

  // Enrich with DexScreener (free public API, no key)
  const rows: any[] = [];
  for (const e of events) {
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${e.token}`, { signal: AbortSignal.timeout(6_000) });
      if (!r.ok) { rows.push({ ...e, error: `dexscreener ${r.status}` }); continue; }
      const j: any = await r.json();
      const pair = (j.pairs ?? []).filter((p: any) => p.chainId === 'base').sort((a: any, b: any) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      const safety = await evaluateToken({ chain: 'base', token: e.token, client }).catch(() => null);
      rows.push({
        ...e,
        block: Number(e.block),
        symbol: pair?.baseToken?.symbol,
        priceUsd: pair?.priceUsd ? +pair.priceUsd : null,
        liquidityUsd: pair?.liquidity?.usd ?? 0,
        volume24h: pair?.volume?.h24 ?? 0,
        priceChangeH24: pair?.priceChange?.h24 ?? null,
        fdv: pair?.fdv ?? null,
        pairCreatedAt: pair?.pairCreatedAt ?? null,
        safety: safety ? { verdict: safety.verdict, reasons: safety.reasons.slice(0, 3) } : null,
      });
    } catch (err) {
      rows.push({ ...e, block: Number(e.block), error: String(err).slice(0, 80) });
    }
    await new Promise((r) => setTimeout(r, 250));           // dexscreener rate limit courtesy
  }

  const valid = rows.filter((r) => !r.error && r.liquidityUsd > 0);
  const passed = valid.filter((r) => r.safety?.verdict === 'PASS');
  const stats = {
    totalPools: events.length,
    withLiquidity: valid.length,
    safetyPass: passed.length,
    safetyRejected: valid.filter((r) => r.safety?.verdict === 'REJECT').length,
    avgH24Change: valid.length ? +(valid.reduce((a, r) => a + (r.priceChangeH24 ?? 0), 0) / valid.length).toFixed(2) : null,
    medianLiqUsd: valid.length ? valid.map((r) => r.liquidityUsd).sort((a, b) => a - b)[Math.floor(valid.length / 2)] : null,
    passAvgH24: passed.length ? +(passed.reduce((a, r) => a + (r.priceChangeH24 ?? 0), 0) / passed.length).toFixed(2) : null,
  };
  const out = { at: new Date().toISOString(), hoursBack, stats, rows };
  writeFileSync('data/poolstudy.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(stats, null, 2));
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runPoolStudy(Number(process.argv[2]) || 24);
}
