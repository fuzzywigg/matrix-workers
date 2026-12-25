/**
 * Room send/redact client transaction ID idempotency (issue #464).
 * Repeating PUT with the same user + txnId must return the original event_id
 * and must not append a second timeline event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env, PDU } from '../src/types';

vi.mock('../src/middleware/auth', () => ({
  requireAuth: () => {
    return async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      c.set('userId', authState.userId);
      c.set('deviceId', 'DEVICEA');
      await next();
    };
  },
}));

const authState = vi.hoisted(() => ({
  userId: '@alice:example.com' as string,
}));

const storeEvent = vi.fn();
const getStateEvent = vi.fn();
const getRoomEvents = vi.fn();
const getMembership = vi.fn();
const getEvent = vi.fn();
const notifyUsersOfEvent = vi.fn();

vi.mock('../src/services/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/database')>();
  return {
    ...actual,
    storeEvent: (...args: unknown[]) => storeEvent(...args),
    getStateEvent: (...args: unknown[]) => getStateEvent(...args),
    getRoomEvents: (...args: unknown[]) => getRoomEvents(...args),
    getMembership: (...args: unknown[]) => getMembership(...args),
    getEvent: (...args: unknown[]) => getEvent(...args),
    notifyUsersOfEvent: (...args: unknown[]) => notifyUsersOfEvent(...args),
  };
});

vi.mock('../src/services/room-cache', () => ({
  bumpRoomCacheGeneration: vi.fn(async () => undefined),
  invalidateRoomCache: vi.fn(async () => undefined),
}));

let eventSeq = 0;
const generateEventId = vi.fn(async () => {
  eventSeq += 1;
  return `$evt${eventSeq}:example.com`;
});

vi.mock('../src/utils/ids', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/ids')>();
  return {
    ...actual,
    generateEventId: (...args: unknown[]) => generateEventId(...args),
  };
});

import rooms from '../src/api/rooms';

const USER = '@alice:example.com';
const BOB = '@bob:example.com';
const ROOM = '!room:example.com';
const ROOM_ENC = encodeURIComponent(ROOM);
const EVENT = '$msg1:example.com';
const EVENT_ENC = encodeURIComponent(EVENT);
const NOW = 1_700_000_000_000;

type TxnRow = {
  user_id: string;
  txn_id: string;
  event_id: string | null;
  response: string | null;
};

function createTxnDb(opts: { failComplete?: boolean } = {}) {
  const rows = new Map<string, TxnRow>();
  const updates: Array<{ sql: string; args: unknown[] }> = [];

  const keyOf = (userId: string, txnId: string) => `${userId}\0${txnId}`;

  const db = {
    rows,
    updates,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('FROM transaction_ids') && sql.includes('SELECT')) {
                const [userId, txnId] = args as [string, string];
                const row = rows.get(keyOf(userId, txnId));
                if (!row) return null as T;
                return {
                  event_id: row.event_id,
                  response: row.response,
                } as T;
              }
              return null as T;
            },
            async run() {
              if (sql.includes('INSERT INTO transaction_ids')) {
                const userId = args[0] as string;
                const txnId = args[1] as string;
                const key = keyOf(userId, txnId);
                const existing = rows.get(key);
                const onConflictNothing =
                  sql.includes('ON CONFLICT') && sql.includes('DO NOTHING');
                if (opts.failComplete && sql.includes('DO UPDATE')) {
                  throw new Error('transaction complete failed');
                }
                if (existing && onConflictNothing) {
                  return { success: true, meta: { changes: 0 } };
                }
                const eventId =
                  args.length >= 3 ? ((args[2] as string | null) ?? existing?.event_id ?? null) : (existing?.event_id ?? null);
                const response =
                  args.length >= 4
                    ? ((args[3] as string | null) ?? existing?.response ?? null)
                    : (existing?.response ?? null);
                rows.set(key, {
                  user_id: userId,
                  txn_id: txnId,
                  event_id: eventId,
                  response,
                });
                return { success: true, meta: { changes: existing ? 0 : 1 } };
              }
              if (sql.includes('UPDATE transaction_ids')) {
                const eventId = args[0] as string | null;
                const response = args[1] as string | null;
                const userId = args[2] as string;
                const txnId = args[3] as string;
                const key = keyOf(userId, txnId);
                const existing = rows.get(key);
                if (existing) {
                  rows.set(key, {
                    ...existing,
                    event_id: eventId ?? existing.event_id,
                    response: response ?? existing.response,
                  });
                  return { success: true, meta: { changes: 1 } };
                }
                return { success: true, meta: { changes: 0 } };
              }
              if (sql.includes('DELETE FROM transaction_ids')) {
                const [userId, txnId] = args as [string, string];
                const deleted = rows.delete(keyOf(userId, txnId));
                return { success: true, meta: { changes: deleted ? 1 : 0 } };
              }
              if (sql.trimStart().startsWith('UPDATE')) {
                updates.push({ sql, args });
              }
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };

  return db;
}

type SqlDb = ReturnType<typeof createTxnDb>;

function mockKv() {
  return {
    get: async () => null,
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  } as unknown as KVNamespace;
}

function envFor(db: SqlDb): Env {
  return {
    DB: db as unknown as D1Database,
    CACHE: mockKv(),
    SERVER_NAME: 'example.com',
    ROOM_JOIN_WORKFLOW: {
      create: vi.fn(async () => ({ status: async () => ({ status: 'complete' }) })),
    },
    PUSH_NOTIFICATION_WORKFLOW: {
      create: vi.fn(async () => ({ id: 'push-1' })),
    },
  } as unknown as Env;
}

async function request(path: string, init: RequestInit, db: SqlDb) {
  const execCtx = {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  };
  const res = await rooms.request(`http://localhost${path}`, init, envFor(db), execCtx as never);
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body };
}

function jsonInit(body?: unknown): RequestInit {
  return {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-token',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

function pdu(overrides: Partial<PDU> & { type: string; event_id: string }): PDU {
  return {
    room_id: ROOM,
    sender: USER,
    content: {},
    origin_server_ts: NOW,
    depth: 1,
    auth_events: [],
    prev_events: [],
    ...overrides,
  };
}

beforeEach(() => {
  eventSeq = 0;
  authState.userId = USER;
  storeEvent.mockReset().mockResolvedValue(1);
  getRoomEvents.mockReset().mockResolvedValue({ events: [], end: 0 });
  getMembership.mockReset().mockResolvedValue({ membership: 'join', eventId: '$alice-join' });
  getEvent.mockReset();
  notifyUsersOfEvent.mockReset().mockResolvedValue(undefined);
  generateEventId.mockClear();
  getStateEvent.mockReset().mockImplementation(async (_db, _room, type: string) => {
    if (type === 'm.room.create') {
      return pdu({
        type: 'm.room.create',
        event_id: '$create',
        content: { creator: USER, room_version: '10' },
        state_key: '',
      });
    }
    if (type === 'm.room.power_levels') {
      return pdu({
        type: 'm.room.power_levels',
        event_id: '$pl',
        content: { users: { [USER]: 100 }, redact: 50, users_default: 0 },
        state_key: '',
      });
    }
    return null;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PUT /rooms/:roomId/send/:eventType/:txnId idempotency', () => {
  it('returns the original event_id when the same txnId is retried', async () => {
    const db = createTxnDb();
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/txn-dup`;
    const body = { msgtype: 'm.text', body: 'hello' };

    const first = await request(path, jsonInit(body), db);
    const second = await request(path, jsonInit(body), db);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual({ event_id: '$evt1:example.com' });
    expect(second.body).toEqual(first.body);
    expect(storeEvent).toHaveBeenCalledTimes(1);
  });

  it('creates distinct events for distinct txnIds', async () => {
    const db = createTxnDb();
    const first = await request(
      `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/txn-a`,
      jsonInit({ msgtype: 'm.text', body: 'one' }),
      db
    );
    const second = await request(
      `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/txn-b`,
      jsonInit({ msgtype: 'm.text', body: 'two' }),
      db
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual({ event_id: '$evt1:example.com' });
    expect(second.body).toEqual({ event_id: '$evt2:example.com' });
    expect(storeEvent).toHaveBeenCalledTimes(2);
  });

  it('does not create two timeline events for concurrent duplicate txnIds', async () => {
    const db = createTxnDb();
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/txn-race`;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    storeEvent.mockImplementation(async () => {
      entered += 1;
      if (entered === 1) {
        await held;
      }
      return 1;
    });

    const firstPromise = request(
      path,
      jsonInit({ msgtype: 'm.text', body: 'one' }),
      db
    );
    await vi.waitFor(() => {
      expect(entered).toBe(1);
    });
    const secondPromise = request(
      path,
      jsonInit({ msgtype: 'm.text', body: 'two' }),
      db
    );
    // Give the duplicate a chance to race the in-flight claim.
    await Promise.resolve();
    await Promise.resolve();
    release();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual(second.body);
    expect(storeEvent).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /rooms/:roomId/redact/:eventId/:txnId idempotency', () => {
  beforeEach(() => {
    getEvent.mockResolvedValue(
      pdu({
        type: 'm.room.message',
        event_id: EVENT,
        sender: USER,
        content: { body: 'mine', msgtype: 'm.text' },
      })
    );
  });

  it('returns the original event_id when the same txnId is retried', async () => {
    const db = createTxnDb();
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/redact/${EVENT_ENC}/txn-redact`;

    const first = await request(path, jsonInit({ reason: 'oops' }), db);
    const second = await request(path, jsonInit({ reason: 'oops' }), db);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual({ event_id: '$evt1:example.com' });
    expect(second.body).toEqual(first.body);
    expect(storeEvent).toHaveBeenCalledTimes(1);
    expect(db.updates.filter((u) => u.sql.includes('redacted_because'))).toHaveLength(1);
  });

  it('creates distinct redaction events for distinct txnIds', async () => {
    const db = createTxnDb();
    const first = await request(
      `/_matrix/client/v3/rooms/${ROOM_ENC}/redact/${EVENT_ENC}/txn-r1`,
      jsonInit({ reason: 'a' }),
      db
    );
    const second = await request(
      `/_matrix/client/v3/rooms/${ROOM_ENC}/redact/${EVENT_ENC}/txn-r2`,
      jsonInit({ reason: 'b' }),
      db
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual({ event_id: '$evt1:example.com' });
    expect(second.body).toEqual({ event_id: '$evt2:example.com' });
    expect(storeEvent).toHaveBeenCalledTimes(2);
  });

  it('does not create two redaction events for concurrent duplicate txnIds', async () => {
    const db = createTxnDb();
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/redact/${EVENT_ENC}/txn-redact-race`;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    storeEvent.mockImplementation(async () => {
      entered += 1;
      if (entered === 1) {
        await held;
      }
      return 1;
    });

    const firstPromise = request(path, jsonInit({ reason: 'race' }), db);
    await vi.waitFor(() => {
      expect(entered).toBe(1);
    });
    const secondPromise = request(path, jsonInit({ reason: 'race' }), db);
    await Promise.resolve();
    await Promise.resolve();
    release();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual(second.body);
    expect(storeEvent).toHaveBeenCalledTimes(1);
  });
});

describe('txnId scope', () => {
  it('does not reuse another user\'s txnId', async () => {
    const db = createTxnDb();
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/shared-txn`;

    const alice = await request(
      path,
      jsonInit({ msgtype: 'm.text', body: 'alice' }),
      db
    );
    authState.userId = BOB;
    getMembership.mockResolvedValue({ membership: 'join', eventId: '$bob-join' });
    const bob = await request(
      path,
      jsonInit({ msgtype: 'm.text', body: 'bob' }),
      db
    );

    expect(alice.status).toBe(200);
    expect(bob.status).toBe(200);
    expect(alice.body).not.toEqual(bob.body);
    expect(storeEvent).toHaveBeenCalledTimes(2);
  });

  it('does not treat a to-device txnId as a completed room send', async () => {
    const db = createTxnDb();
    db.rows.set(`${USER}\0shared-txn`, {
      user_id: USER,
      txn_id: 'shared-txn',
      event_id: null,
      response: '{}',
    });

    const res = await request(
      `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/shared-txn`,
      jsonInit({ msgtype: 'm.text', body: 'room message' }),
      db
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: '$evt1:example.com' });
    expect(storeEvent).toHaveBeenCalledTimes(1);
  });
});

describe('claim cleanup', () => {
  it('releases a send claim when event preparation fails so a retry can succeed', async () => {
    const db = createTxnDb();
    getStateEvent.mockRejectedValueOnce(new Error('state lookup failed'));
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/txn-prep`;
    const body = { msgtype: 'm.text', body: 'retry me' };

    const failed = await request(path, jsonInit(body), db);
    expect(failed.status).toBe(500);

    const retry = await request(path, jsonInit(body), db);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ event_id: expect.stringMatching(/^\$evt\d+:example\.com$/) });
    expect(storeEvent).toHaveBeenCalledTimes(1);
  });

  it('does not store a second send event if completing the transaction fails after storeEvent', async () => {
    const db = createTxnDb({ failComplete: true });
    const path = `/_matrix/client/v3/rooms/${ROOM_ENC}/send/m.room.message/txn-complete`;
    const body = { msgtype: 'm.text', body: 'once' };

    const first = await request(path, jsonInit(body), db);
    expect(first.status).toBe(500);
    expect(storeEvent).toHaveBeenCalledTimes(1);

    const retry = await request(path, jsonInit(body), db);
    expect(storeEvent).toHaveBeenCalledTimes(1);
    expect(retry.status).toBeGreaterThanOrEqual(500);
  });
});
