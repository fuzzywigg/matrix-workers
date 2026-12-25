import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  acquireTransaction,
  checkTransactionIdempotency,
  claimTransaction,
  cleanupOldTransactions,
  getCompletedTransaction,
  getTransaction,
  releaseTransaction,
  storeTransaction,
  transactionResponseBody,
  withIdempotency,
} from '../src/services/transactions';

type TxnRow = { event_id: string | null; response: string | null };

/** Minimal D1 stand-in for transaction_ids SELECT / INSERT / DELETE paths. */
function createTxnDb(store = new Map<string, TxnRow>()) {
  return {
    store,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('SELECT')) {
                const [userId, txnId] = args as [string, string];
                const row = store.get(`${userId}:${txnId}`);
                return (row as T) ?? null;
              }
              return null;
            },
            async run() {
              if (sql.includes('INSERT')) {
                const [userId, txnId, eventId, response] = args as [
                  string,
                  string,
                  string | null,
                  string | null,
                ];
                const key = `${userId}:${txnId}`;
                const existing = store.get(key);
                store.set(key, {
                  event_id: eventId ?? existing?.event_id ?? null,
                  response: response ?? existing?.response ?? null,
                });
                return { meta: { changes: 1 } };
              }
              if (sql.includes('DELETE')) {
                const [cutoff] = args as [number];
                let changes = 0;
                for (const [key, row] of [...store.entries()]) {
                  const createdAt = (row as TxnRow & { created_at?: number }).created_at ?? 0;
                  if (createdAt < cutoff) {
                    store.delete(key);
                    changes++;
                  }
                }
                return { meta: { changes } };
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database & { store: Map<string, TxnRow> };
}

describe('checkTransactionIdempotency', () => {
  it('returns cached:false when txnId is missing', async () => {
    const db = createTxnDb();
    expect(await checkTransactionIdempotency(db, '@u:ex.com', undefined)).toEqual({
      cached: false,
    });
  });

  it('returns cached response JSON when a prior transaction exists', async () => {
    const db = createTxnDb();
    await storeTransaction(db, '@u:ex.com', 't1', '$ev', { event_id: '$ev' });
    expect(await checkTransactionIdempotency(db, '@u:ex.com', 't1')).toEqual({
      cached: true,
      response: { event_id: '$ev' },
    });
  });

  it('constructs { event_id } when only event_id was stored', async () => {
    const db = createTxnDb(
      new Map([['@u:ex.com:t2', { event_id: '$only', response: null }]])
    );
    expect(await checkTransactionIdempotency(db, '@u:ex.com', 't2')).toEqual({
      cached: true,
      response: { event_id: '$only' },
    });
  });

  it('returns empty object when the row has neither response nor event_id', async () => {
    const db = createTxnDb(
      new Map([['@u:ex.com:t3', { event_id: null, response: null }]])
    );
    expect(await checkTransactionIdempotency(db, '@u:ex.com', 't3')).toEqual({
      cached: true,
      response: {},
    });
  });

  it('returns cached:false when txnId is new', async () => {
    const db = createTxnDb();
    expect(await checkTransactionIdempotency(db, '@u:ex.com', 'fresh')).toEqual({
      cached: false,
    });
  });
});

describe('withIdempotency', () => {
  it('skips store when txnId is undefined and still returns the handler response', async () => {
    const db = createTxnDb();
    const handler = vi.fn(async () => ({ eventId: '$e', response: { event_id: '$e' } }));
    const wrapped = withIdempotency(handler);
    await expect(wrapped(db, '@u:ex.com', undefined)).resolves.toEqual({ event_id: '$e' });
    expect(handler).toHaveBeenCalledOnce();
    expect(db.store.size).toBe(0);
  });

  it('stores after the handler and returns the cached response on replay', async () => {
    const db = createTxnDb();
    const handler = vi.fn(async () => ({ eventId: '$e', response: { event_id: '$e' } }));
    const wrapped = withIdempotency(handler);

    expect(await wrapped(db, '@u:ex.com', 'txn-a')).toEqual({ event_id: '$e' });
    expect(await wrapped(db, '@u:ex.com', 'txn-a')).toEqual({ event_id: '$e' });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('re-runs the handler when a prior row has event_id but no response', async () => {
    // withIdempotency only short-circuits on existing.response
    const db = createTxnDb(
      new Map([['@u:ex.com:txn-b', { event_id: '$old', response: null }]])
    );
    const handler = vi.fn(async () => ({ eventId: '$new', response: { event_id: '$new' } }));
    const wrapped = withIdempotency(handler);
    expect(await wrapped(db, '@u:ex.com', 'txn-b')).toEqual({ event_id: '$new' });
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe('getTransaction / storeTransaction / cleanupOldTransactions', () => {
  it('round-trips eventId and response through getTransaction', async () => {
    const db = createTxnDb();
    await storeTransaction(db, '@u:ex.com', 't', '$ev', { ok: true });
    expect(await getTransaction(db, '@u:ex.com', 't')).toEqual({
      eventId: '$ev',
      response: { ok: true },
    });
    expect(await getTransaction(db, '@u:ex.com', 'missing')).toBeNull();
  });

  it('merges on conflict via COALESCE-like mock semantics', async () => {
    const db = createTxnDb();
    await storeTransaction(db, '@u:ex.com', 't', '$ev', undefined);
    await storeTransaction(db, '@u:ex.com', 't', undefined, { event_id: '$ev' });
    expect(await getTransaction(db, '@u:ex.com', 't')).toEqual({
      eventId: '$ev',
      response: { event_id: '$ev' },
    });
  });

  it('deletes rows older than the cutoff', async () => {
    const db = createTxnDb();
    const oldKey = '@u:ex.com:old';
    const newKey = '@u:ex.com:new';
    db.store.set(oldKey, { event_id: '$a', response: null, created_at: 1 } as TxnRow & {
      created_at: number;
    });
    db.store.set(newKey, {
      event_id: '$b',
      response: null,
      created_at: Date.now(),
    } as TxnRow & { created_at: number });

    const deleted = await cleanupOldTransactions(db, 60_000);
    expect(deleted).toBe(1);
    expect(db.store.has(oldKey)).toBe(false);
    expect(db.store.has(newKey)).toBe(true);
  });
});


describe('transactions TOKENMAXX edge paths after #54', () => {
  it('treats empty-string txnId as missing (falsy guard)', async () => {
    const db = createTxnDb();
    expect(await checkTransactionIdempotency(db, '@u:ex.com', '')).toEqual({ cached: false });
    const handler = vi.fn(async () => ({ eventId: '$e', response: { event_id: '$e' } }));
    const wrapped = withIdempotency(handler);
    await expect(wrapped(db, '@u:ex.com', '')).resolves.toEqual({ event_id: '$e' });
    expect(db.store.size).toBe(0);
  });

  it('stores null for falsy response values (0 / false) via truthy stringify guard', async () => {
    const db = createTxnDb();
    await storeTransaction(db, '@u:ex.com', 't0', '$ev', 0);
    await storeTransaction(db, '@u:ex.com', 'tf', '$ev', false);
    expect(await getTransaction(db, '@u:ex.com', 't0')).toEqual({
      eventId: '$ev',
      response: undefined,
    });
    expect(await getTransaction(db, '@u:ex.com', 'tf')).toEqual({
      eventId: '$ev',
      response: undefined,
    });
  });

  it('uses the default 24h retention cutoff when maxAgeMs is omitted', async () => {
    const db = createTxnDb();
    const oldKey = '@u:ex.com:ancient';
    const recentKey = '@u:ex.com:recent';
    db.store.set(oldKey, {
      event_id: '$a',
      response: null,
      created_at: Date.now() - 25 * 60 * 60 * 1000,
    } as TxnRow & { created_at: number });
    db.store.set(recentKey, {
      event_id: '$b',
      response: null,
      created_at: Date.now() - 60_000,
    } as TxnRow & { created_at: number });

    expect(await cleanupOldTransactions(db)).toBe(1);
    expect(db.store.has(oldKey)).toBe(false);
    expect(db.store.has(recentKey)).toBe(true);
  });
});


describe('transactions TOKENMAXX edge paths after #55', () => {
  it('stores null for empty-string response via truthy stringify guard', async () => {
    const db = createTxnDb();
    await storeTransaction(db, '@u:ex.com', 'tempty', '$ev', '');
    expect(await getTransaction(db, '@u:ex.com', 'tempty')).toEqual({
      eventId: '$ev',
      response: undefined,
    });
  });

  it('round-trips truthy array responses through JSON stringify/parse', async () => {
    const db = createTxnDb();
    await storeTransaction(db, '@u:ex.com', 'tarr', '$ev', []);
    expect(await getTransaction(db, '@u:ex.com', 'tarr')).toEqual({
      eventId: '$ev',
      response: [],
    });
  });
});

describe('transactions cleanup clock boundaries TOKENMAXX after #60', () => {
  const NOW = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it('keeps created_at === NOW - 24h (strict < cutoff) and deletes one ms older', async () => {
    const db = createTxnDb();
    const atCutoff = '@u:ex.com:at-cutoff';
    const older = '@u:ex.com:older';
    const newer = '@u:ex.com:newer';
    db.store.set(atCutoff, {
      event_id: '$eq',
      response: null,
      created_at: NOW - DAY_MS,
    } as TxnRow & { created_at: number });
    db.store.set(older, {
      event_id: '$old',
      response: null,
      created_at: NOW - DAY_MS - 1,
    } as TxnRow & { created_at: number });
    db.store.set(newer, {
      event_id: '$new',
      response: null,
      created_at: NOW - DAY_MS + 1,
    } as TxnRow & { created_at: number });

    expect(await cleanupOldTransactions(db)).toBe(1);
    expect(db.store.has(atCutoff)).toBe(true);
    expect(db.store.has(older)).toBe(false);
    expect(db.store.has(newer)).toBe(true);
  });

  it('pins custom maxAgeMs cutoff exactly', async () => {
    const db = createTxnDb();
    const maxAgeMs = 60_000;
    db.store.set('@u:ex.com:keep', {
      event_id: '$k',
      response: null,
      created_at: NOW - maxAgeMs,
    } as TxnRow & { created_at: number });
    db.store.set('@u:ex.com:drop', {
      event_id: '$d',
      response: null,
      created_at: NOW - maxAgeMs - 1,
    } as TxnRow & { created_at: number });

    expect(await cleanupOldTransactions(db, maxAgeMs)).toBe(1);
    expect(db.store.has('@u:ex.com:keep')).toBe(true);
    expect(db.store.has('@u:ex.com:drop')).toBe(false);
  });

  it('returns 0 when every row is at or after the cutoff', async () => {
    const db = createTxnDb();
    db.store.set('@u:ex.com:fresh', {
      event_id: '$f',
      response: null,
      created_at: NOW,
    } as TxnRow & { created_at: number });
    expect(await cleanupOldTransactions(db, DAY_MS)).toBe(0);
    expect(db.store.size).toBe(1);
  });
});

function createClaimDb() {
  const store = new Map<string, TxnRow>();
  return {
    store,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('SELECT')) {
                const [userId, txnId] = args as [string, string];
                const row = store.get(`${userId}:${txnId}`);
                return (row as T) ?? null;
              }
              return null;
            },
            async run() {
              if (sql.includes('INSERT INTO transaction_ids')) {
                const [userId, txnId] = args as [string, string];
                const key = `${userId}:${txnId}`;
                if (store.has(key) && sql.includes('DO NOTHING')) {
                  return { meta: { changes: 0 } };
                }
                const existing = store.get(key);
                store.set(key, {
                  event_id:
                    args.length >= 3
                      ? ((args[2] as string | null) ?? existing?.event_id ?? null)
                      : (existing?.event_id ?? null),
                  response:
                    args.length >= 4
                      ? ((args[3] as string | null) ?? existing?.response ?? null)
                      : (existing?.response ?? null),
                });
                return { meta: { changes: existing ? 0 : 1 } };
              }
              if (sql.includes('DELETE FROM transaction_ids')) {
                const [userId, txnId] = args as [string, string];
                const key = `${userId}:${txnId}`;
                const existing = store.get(key);
                if (existing && existing.event_id == null && existing.response == null) {
                  store.delete(key);
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database & { store: Map<string, TxnRow> };
}

describe('claimTransaction / acquireTransaction', () => {
  it('lets only the first claim win for the same user and txnId', async () => {
    const db = createClaimDb();
    expect(await claimTransaction(db, '@u:ex.com', 't1')).toBe(true);
    expect(await claimTransaction(db, '@u:ex.com', 't1')).toBe(false);
    expect(await getCompletedTransaction(db, '@u:ex.com', 't1')).toBeNull();
  });

  it('replays a completed transaction instead of claiming again', async () => {
    const db = createClaimDb();
    expect(await claimTransaction(db, '@u:ex.com', 't1')).toBe(true);
    await storeTransaction(db, '@u:ex.com', 't1', '$ev', { event_id: '$ev' });
    expect(await acquireTransaction(db, '@u:ex.com', 't1')).toEqual({
      status: 'replay',
      result: { eventId: '$ev', response: { event_id: '$ev' } },
    });
    expect(transactionResponseBody({ eventId: '$ev', response: { event_id: '$ev' } })).toEqual({
      event_id: '$ev',
    });
  });

  it('releases an in-flight claim so a retry can proceed', async () => {
    const db = createClaimDb();
    expect(await claimTransaction(db, '@u:ex.com', 't1')).toBe(true);
    await releaseTransaction(db, '@u:ex.com', 't1');
    expect(await getTransaction(db, '@u:ex.com', 't1')).toBeNull();
    expect(await claimTransaction(db, '@u:ex.com', 't1')).toBe(true);
  });
});
