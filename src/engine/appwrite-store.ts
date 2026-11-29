import { Client, TablesDB } from 'node-appwrite';
import { hashLedgerPayload, type LedgerRecord } from './ledger.js';
import type { EngineCheckpoint } from './loop.js';
import type { EngineSnapshot } from './state.js';
import type { DecisionRecord } from './types.js';
import type { Feed } from './market.js';

type PersistedRecord = Omit<LedgerRecord, 'data'> & { payload: string };
type Head = {
  slot: number;
  seq: number;
  hash: string;
  checkpoint: EngineCheckpoint | null;
  deck: { snapshot?: EngineSnapshot; decisions?: DecisionRecord[] };
};
type Commit = {
  p_slot: number;
  p_seq: number;
  p_hash: string;
  p_checkpoint: EngineCheckpoint;
  p_deck: { snapshot: EngineSnapshot; decisions: DecisionRecord[] };
  p_records: PersistedRecord[];
};

type Tables = Pick<TablesDB, 'createTransaction' | 'updateTransaction' | 'getRow' | 'createRows' | 'updateRow'>;

const parseJson = (value: unknown, name: string) => {
  if (typeof value !== 'string' || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`invalid Appwrite paper engine ${name}`);
  }
};

export function createAppwriteStoreFromTables(tables: Tables, databaseId = 'paper_engine') {
  const transactionReuseMs = 30_000;
  let transactionId: string | null = null;
  let transactionStartedAt = 0;

  async function rollback() {
    const id = transactionId;
    transactionId = null;
    if (id) await tables.updateTransaction({ transactionId: id, rollback: true }).catch(() => undefined);
  }

  async function transaction() {
    if (transactionId && Date.now() - transactionStartedAt > transactionReuseMs) await rollback();
    if (!transactionId) {
      const startedAt = Date.now();
      transactionId = (await tables.createTransaction({ ttl: 120 })).$id;
      transactionStartedAt = startedAt;
    }
    return transactionId;
  }

  return {
    async load(): Promise<Head> {
      const tx = await transaction();
      const row = await tables.getRow({ databaseId, tableId: 'state', rowId: 'singleton', transactionId: tx });
      return {
        slot: row.slot,
        seq: row.seq,
        hash: row.hash,
        checkpoint: parseJson(row.checkpoint, 'checkpoint'),
        deck: parseJson(row.deck, 'deck') ?? {},
      };
    },

    async commit(cycle: Commit) {
      const tx = transactionId;
      if (!tx) throw new Error('Appwrite paper engine transaction missing');
      let seq = cycle.p_seq;
      let hash = cycle.p_hash;
      for (const record of cycle.p_records) {
        if (record.seq !== seq + 1 || record.prevHash !== hash
            || record.hash !== hashLedgerPayload(record.prevHash, record.seq, record.type, record.payload)) {
          await rollback();
          throw new Error('invalid paper ledger chain');
        }
        seq = record.seq;
        hash = record.hash;
      }
      if (!cycle.p_records.length || !['equity', 'checkpoint'].includes(cycle.p_records.at(-1)!.type)) {
        await rollback();
        throw new Error('incomplete paper cycle');
      }
      try {
        await tables.createRows({
          databaseId,
          tableId: 'ledger',
          rows: cycle.p_records.map((record) => ({ $id: String(record.seq), ...record })),
          transactionId: tx,
        });
        await tables.updateRow({
          databaseId,
          tableId: 'state',
          rowId: 'singleton',
          data: {
            slot: cycle.p_slot,
            seq,
            hash,
            checkpoint: JSON.stringify(cycle.p_checkpoint),
            deck: JSON.stringify(cycle.p_deck),
          },
          transactionId: tx,
        });
        await tables.updateTransaction({ transactionId: tx, commit: true });
        transactionId = null;
        return true;
      } catch (err) {
        await rollback();
        if ((err as { code?: number }).code === 409) return false;
        throw err;
      }
    },

    async read(key: 'snapshot' | 'decisions' | 'candles', symbol: string | null = null): Promise<EngineSnapshot | DecisionRecord[] | Feed | null> {
      const row = await tables.getRow({ databaseId, tableId: 'state', rowId: 'singleton' });
      const deck = parseJson(row.deck, 'deck') ?? {};
      if (key === 'snapshot') return deck.snapshot ?? null;
      if (key === 'decisions') return deck.decisions ?? [];
      return deck.candles?.[symbol ?? ''] ?? null;
    },
  };
}

export function createAppwriteStore(env: NodeJS.ProcessEnv = process.env) {
  const endpoint = env.APPWRITE_ENDPOINT;
  const project = env.APPWRITE_PROJECT_ID;
  const key = env.APPWRITE_API_KEY;
  if (!endpoint || !project || !key) return null;
  const origin = new URL(endpoint);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/v1') {
    throw new Error('APPWRITE_ENDPOINT must be an HTTPS /v1 origin');
  }
  const client = new Client().setEndpoint(endpoint).setProject(project).setKey(key);
  return createAppwriteStoreFromTables(new TablesDB(client), env.APPWRITE_DATABASE_ID || 'paper_engine');
}
