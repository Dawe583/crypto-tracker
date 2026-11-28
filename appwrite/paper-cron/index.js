export async function runPaperCron(env, fetchImpl = fetch) {
  const url = env.PAPER_ENGINE_CRON_URL;
  const token = env.PAPER_ENGINE_CRON_SECRET;
  if (!/^https:\/\/[a-zA-Z0-9.-]+\/api\/cron\/paper-engine$/.test(url || '')) throw new Error('invalid paper engine cron URL');
  if (!token) throw new Error('paper engine cron secret missing');
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(55_000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`paper engine cron failed ${response.status}: ${body.slice(0, 200)}`);
  return { status: response.status, body };
}

export default async ({ res }) => res.json(await runPaperCron(process.env));
