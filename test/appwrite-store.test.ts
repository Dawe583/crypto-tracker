import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAppwriteStoreFromTables } from '../src/engine/appwrite-store.js';
import { hashLedgerPayload } from '../src/engine/ledger.js';

function fixture() {
  const state = {
    slot: -1,
    seq: -1,
    hash: 'GENESIS',
    checkpoint: '',
    deck: '{}',
  };
  const ledger = new Map();
  const calls: string[] = [];
  const tables = {
    async createTransaction() { calls.push('tx'); return { $id: 'tx1' }; },
    async updateTransaction({ commit, rollback }: any) { calls.push(commit ? 'commit' : rollback ? 'rollback' : 'tx-update'); return {}; },
    async getRow({ tableId, rowId }: any) {
      assert.equal(tableId, 'state');
      assert.equal(rowId, 'singleton');
      return structuredClone(state);
    },
    async createRows({ rows }: any) {
      for (const data of rows) {
        const rowId = data.$id;
        if (ledger.has(rowId)) throw Object.assign(new Error('conflict'), { code: 409 });
        ledger.set(rowId, structuredClone(data));
      }
      return { rows };
    },
    async updateRow({ data }: any) { Object.assign(state, structuredClone(data)); return data; },
  };
  return { state, ledger, calls, tables: tables as any };
}

const record = (seq: number, prevHash: string, type: 'equity' | 'checkpoint' | 'fill', payload = '{}') => ({
  seq,
  ts: 1,
  type,
  prevHash,
  hash: hashLedgerPayload(prevHash, seq, type, payload),
  payload,
});

test('Appwrite paper store commits ledger and state in one transaction', async () => {
  const { state, ledger, calls, tables } = fixture();
  const store = createAppwriteStoreFromTables(tables);
  const head = await store.load();
  assert.equal(head.hash, 'GENESIS');
  const checkpoint = { portfolio: { cashUsd: 1, positions: [], realizedUsd: 0, feesUsd: 0 }, cooldowns: {}, daily: null };
  const deck = { snapshot: { cycleAt: new Date().toISOString() }, decisions: [] };
  const first = record(0, 'GENESIS', 'equity');
  assert.equal(await store.commit({
    p_slot: 1, p_seq: head.seq, p_hash: head.hash, p_checkpoint: checkpoint as any, p_deck: deck as any, p_records: [first],
  }), true);
  assert.equal(state.slot, 1);
  assert.equal(state.seq, 0);
  assert.equal(ledger.get('0').hash, first.hash);
  assert.deepEqual(calls, ['tx', 'commit']);
});

test('Appwrite paper store rejects a broken chain before writing', async () => {
  const { ledger, calls, tables } = fixture();
  const store = createAppwriteStoreFromTables(tables);
  const head = await store.load();
  const bad = { ...record(0, 'GENESIS', 'equity'), hash: 'bad' };
  await assert.rejects(store.commit({
    p_slot: 1, p_seq: head.seq, p_hash: head.hash, p_checkpoint: {} as any, p_deck: {} as any, p_records: [bad],
  }), /invalid paper ledger chain/);
  assert.equal(ledger.size, 0);
  assert.deepEqual(calls, ['tx', 'rollback']);
});

test('Appwrite paper store replaces abandoned transactions before they expire', async (t) => {
  const { calls, tables } = fixture();
  let txCount = 0;
  tables.createTransaction = async () => { calls.push('tx'); return { $id: `tx${++txCount}` }; };
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const store = createAppwriteStoreFromTables(tables);
  await store.load();
  now += 31_000;
  await store.load();
  assert.equal(txCount, 2);
  assert.deepEqual(calls, ['tx', 'rollback', 'tx']);
});

test('Appwrite paper store reads deck snapshots and decisions', async () => {
  const { state, tables } = fixture();
  const snapshot = { cycleAt: new Date().toISOString(), equityUsd: 1 };
  state.deck = JSON.stringify({ snapshot, decisions: [{ action: 'hold' }] });
  const store = createAppwriteStoreFromTables(tables);
  assert.deepEqual(await store.read('snapshot'), snapshot);
  assert.deepEqual(await store.read('decisions'), [{ action: 'hold' }]);
  assert.equal(await store.read('candles', 'BTCUSDT'), null);
});
