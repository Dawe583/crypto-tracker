import assert from 'node:assert/strict';
import test from 'node:test';
import { runPaperCron } from '../appwrite/paper-cron/index.js';

const env = {
  PAPER_ENGINE_CRON_URL: 'https://crypto.example/api/cron/paper-engine',
  PAPER_ENGINE_CRON_SECRET: 'secret-test',
};

test('Appwrite paper cron posts the bearer secret to the engine', async () => {
  const calls: unknown[] = [];
  const result = await runPaperCron(env, async (url: unknown, init: unknown) => {
    calls.push([url, init]);
    return new Response('{"committed":true}', { status: 200 });
  });
  assert.equal(result.status, 200);
  assert.equal((calls[0] as any)[1].method, 'POST');
  assert.equal((calls[0] as any)[1].headers.authorization, 'Bearer secret-test');
});

test('Appwrite paper cron rejects non-HTTPS or wrong cron URLs', async () => {
  await assert.rejects(() => runPaperCron({ ...env, PAPER_ENGINE_CRON_URL: 'http://crypto.example/api/cron/paper-engine' }), /invalid paper engine cron URL/);
  await assert.rejects(() => runPaperCron({ ...env, PAPER_ENGINE_CRON_URL: 'https://crypto.example/other' }), /invalid paper engine cron URL/);
});

test('Appwrite paper cron fails closed on engine errors', async () => {
  await assert.rejects(() => runPaperCron(env, async () => new Response('bad', { status: 500 })), /failed 500/);
});
