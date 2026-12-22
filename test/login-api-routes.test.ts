/**
 * TOKENMAXX HEAVY deepen after #131 — login/register leftovers (with push/account-data).
 * After #124 (devices). Prefer login leftovers over devices/relations/federation/sync/voip.
 * Tests-only — no product inventing.
 * Exercises login flows, lockout, refresh rotation, register/guest, logout, whoami,
 * get_token, falsy device/display fields, SQL bind contracts, and grant isolation
 * via Hono app.request().
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';
import { hashToken, verifyPassword } from '../src/utils/crypto';

vi.mock('../src/middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/auth')>();
  return {
    ...actual,
    requireAuth: () => {
      return async (
        c: { set: (k: string, v: unknown) => void },
        next: () => Promise<void>
      ) => {
        c.set('userId', '@alice:example.com');
        c.set('deviceId', 'DEVICE');
        await next();
      };
    },
  };
});

vi.mock('../src/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/crypto')>();
  return {
    ...actual,
    // Avoid 100k-iter PBKDF2 in login/register loops; product paths still call these.
    verifyPassword: vi.fn(async (password: string, storedHash: string) => {
      return storedHash === `mockok:${password}`;
    }),
    hashPassword: vi.fn(async (password: string) => `mockok:${password}`),
  };
});

import login from '../src/api/login';

const SERVER = 'example.com';
const USER = `@alice:${SERVER}`;
const BOB = `@bob:${SERVER}`;
const DEVICE = 'DEVICE';

type KvPut = { key: string; value: string; options?: { expirationTtl?: number } };

function mockKv(data: Record<string, string> = {}) {
  const puts: KvPut[] = [];
  const deletes: string[] = [];
  const kv = {
    data,
    puts,
    deletes,
    get: async (key: string, type?: string) => {
      const raw = data[key];
      if (raw == null) return null;
      if (type === 'json') return JSON.parse(raw);
      return raw;
    },
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      data[key] = value;
      puts.push({ key, value, options });
    },
    delete: async (key: string) => {
      deletes.push(key);
      delete data[key];
      return undefined;
    },
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  };
  return kv as unknown as KVNamespace & {
    data: Record<string, string>;
    puts: KvPut[];
    deletes: string[];
  };
}

type UserRow = {
  user_id: string;
  localpart: string;
  display_name: string | null;
  avatar_url: string | null;
  password_hash: string | null;
  is_guest: number;
  is_deactivated: number;
  admin: number;
  created_at: number;
};

type DeviceRow = {
  user_id: string;
  device_id: string;
  display_name: string | null;
  created_at: number;
};

type TokenRow = {
  token_id: string;
  token_hash: string;
  user_id: string;
  device_id: string | null;
  created_at: number;
};

type SqlCall = { sql: string; args: unknown[] };

function userRow(
  partial: Partial<UserRow> & Pick<UserRow, 'user_id' | 'localpart'>
): UserRow {
  return {
    display_name: partial.display_name ?? partial.localpart,
    avatar_url: partial.avatar_url ?? null,
    password_hash: partial.password_hash ?? null,
    is_guest: partial.is_guest ?? 0,
    is_deactivated: partial.is_deactivated ?? 0,
    admin: partial.admin ?? 0,
    created_at: partial.created_at ?? 1_700_000_000_000,
    user_id: partial.user_id,
    localpart: partial.localpart,
  };
}

function createLoginDb(opts: {
  users?: Map<string, UserRow>;
  usersByLocalpart?: Map<string, UserRow>;
  devices?: DeviceRow[];
  tokens?: TokenRow[];
} = {}) {
  const users = opts.users ?? new Map<string, UserRow>();
  const usersByLocalpart =
    opts.usersByLocalpart ??
    new Map<string, UserRow>(
      [...users.values()].map((u) => [u.localpart, u] as [string, UserRow])
    );
  const devices = opts.devices ?? [];
  const tokens = opts.tokens ?? [];
  const inserts: SqlCall[] = [];
  const deletes: SqlCall[] = [];

  // Keep localpart index in sync when seeding via Map only
  for (const u of users.values()) {
    if (!usersByLocalpart.has(u.localpart)) {
      usersByLocalpart.set(u.localpart, u);
    }
  }

  const db = {
    users,
    usersByLocalpart,
    devices,
    tokens,
    inserts,
    deletes,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('SELECT password_hash FROM users')) {
                const userId = args[0] as string;
                const u = users.get(userId);
                return (u ? { password_hash: u.password_hash } : null) as T;
              }

              if (
                sql.includes('FROM users WHERE user_id = ?') &&
                sql.includes('SELECT user_id, localpart')
              ) {
                const userId = args[0] as string;
                const u = users.get(userId);
                if (!u) return null;
                return {
                  user_id: u.user_id,
                  localpart: u.localpart,
                  display_name: u.display_name,
                  avatar_url: u.avatar_url,
                  is_guest: u.is_guest,
                  is_deactivated: u.is_deactivated,
                  admin: u.admin,
                  created_at: u.created_at,
                } as T;
              }

              if (
                sql.includes('FROM users WHERE localpart = ?') &&
                sql.includes('SELECT user_id, localpart')
              ) {
                const localpart = args[0] as string;
                const u = usersByLocalpart.get(localpart);
                if (!u) return null;
                return {
                  user_id: u.user_id,
                  localpart: u.localpart,
                  display_name: u.display_name,
                  avatar_url: u.avatar_url,
                  is_guest: u.is_guest,
                  is_deactivated: u.is_deactivated,
                  admin: u.admin,
                  created_at: u.created_at,
                } as T;
              }

              return null;
            },

            async run() {
              if (sql.includes('INSERT INTO users')) {
                inserts.push({ sql, args });
                const [userId, localpart, passwordHash, isGuest] = args as [
                  string,
                  string,
                  string | null,
                  number,
                ];
                const row = userRow({
                  user_id: userId,
                  localpart,
                  password_hash: passwordHash,
                  is_guest: isGuest,
                });
                users.set(userId, row);
                usersByLocalpart.set(localpart, row);
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('INSERT INTO devices')) {
                inserts.push({ sql, args });
                const [userId, deviceId, displayName] = args as [
                  string,
                  string,
                  string | null,
                ];
                devices.push({
                  user_id: userId,
                  device_id: deviceId,
                  display_name: displayName,
                  created_at: Date.now(),
                });
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('INSERT INTO access_tokens')) {
                inserts.push({ sql, args });
                const [tokenId, tokenHash, userId, deviceId] = args as [
                  string,
                  string,
                  string,
                  string | null,
                ];
                tokens.push({
                  token_id: tokenId,
                  token_hash: tokenHash,
                  user_id: userId,
                  device_id: deviceId,
                  created_at: Date.now(),
                });
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('DELETE FROM access_tokens WHERE token_hash = ?')) {
                deletes.push({ sql, args });
                const hash = args[0] as string;
                for (let i = tokens.length - 1; i >= 0; i--) {
                  if (tokens[i].token_hash === hash) tokens.splice(i, 1);
                }
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('DELETE FROM access_tokens WHERE user_id = ?')) {
                deletes.push({ sql, args });
                const userId = args[0] as string;
                for (let i = tokens.length - 1; i >= 0; i--) {
                  if (tokens[i].user_id === userId) tokens.splice(i, 1);
                }
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('DELETE FROM access_tokens WHERE token_id = ?')) {
                deletes.push({ sql, args });
                const tokenId = args[0] as string;
                for (let i = tokens.length - 1; i >= 0; i--) {
                  if (tokens[i].token_id === tokenId) tokens.splice(i, 1);
                }
                return { success: true, meta: { changes: 1 } };
              }

              throw new Error(`Unhandled SQL in login test stub: ${sql.slice(0, 140)}`);
            },
          };
        },
      };
    },
  };

  return db;
}

type LoginDb = ReturnType<typeof createLoginDb>;

function envFor(
  db: LoginDb,
  sessions?: ReturnType<typeof mockKv>
): Env & { _sessions: ReturnType<typeof mockKv> } {
  const SESSIONS = sessions ?? mockKv();
  return {
    DB: db as unknown as D1Database,
    SERVER_NAME: SERVER,
    SESSIONS,
    _sessions: SESSIONS,
  } as unknown as Env & { _sessions: ReturnType<typeof mockKv> };
}

async function request(
  env: Env,
  path: string,
  init: RequestInit = {}
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await login.request(`http://localhost${path}`, init, env);
  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body, headers: res.headers };
}

function jsonInit(method: string, body?: unknown, token = 'test-token'): RequestInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

function seedAlice(password = 'secret123'): UserRow {
  return userRow({
    user_id: USER,
    localpart: 'alice',
    password_hash: `mockok:${password}`,
  });
}

function passwordLoginBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: 'alice' },
    password: 'secret123',
    device_id: DEVICE,
    initial_device_display_name: 'Test Device',
    ...overrides,
  };
}

describe('login GET /login', () => {
  it('lists password and token flows', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/login');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      flows: [
        { type: 'm.login.password' },
        { type: 'm.login.token' },
      ],
    });
  });

  it('does not advertise m.login.dummy', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/login');
    const flows = (res.body as { flows: { type: string }[] }).flows;
    expect(flows.map((f) => f.type)).not.toContain('m.login.dummy');
  });
});

describe('login POST /login — JSON and type validation', () => {
  it('rejects non-JSON body with M_BAD_JSON', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_BAD_JSON' });
  });

  it('rejects unknown login type with M_UNRECOGNIZED', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.sso' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errcode: 'M_UNRECOGNIZED',
      error: expect.stringContaining('Unknown login type'),
    });
  });

  it('rejects password login missing identifier or password', async () => {
    const env = envFor(createLoginDb());
    const a = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.password', password: 'x' }, '')
    );
    expect(a.status).toBe(400);
    expect(a.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });

    const b = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        { type: 'm.login.password', identifier: { type: 'm.id.user', user: 'alice' } },
        ''
      )
    );
    expect(b.status).toBe(400);
    expect(b.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects unknown identifier type for password login', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.password',
          identifier: { type: 'm.id.thirdparty', medium: 'email', address: 'a@b.c' },
          password: 'secret123',
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errcode: 'M_UNRECOGNIZED',
      error: expect.stringContaining('Unknown identifier type'),
    });
  });
});

describe('login POST /login — password flow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts localpart identifier and returns tokens + expires_in_ms', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.user_id).toBe(USER);
    expect(body.device_id).toBe(DEVICE);
    expect(body.home_server).toBe(SERVER);
    expect(typeof body.access_token).toBe('string');
    expect(String(body.access_token)).toMatch(/^syt_/);
    expect(typeof body.refresh_token).toBe('string');
    expect(String(body.refresh_token)).toMatch(/^syr_/);
    expect(body.expires_in_ms).toBe(60 * 60 * 1000);
    expect(db.devices).toHaveLength(1);
    expect(db.devices[0]).toMatchObject({
      user_id: USER,
      device_id: DEVICE,
      display_name: 'Test Device',
    });
    expect(db.tokens).toHaveLength(1);
    expect(env._sessions.puts.some((p) => p.key.startsWith('refresh:'))).toBe(true);
    expect(
      env._sessions.puts.find((p) => p.key.startsWith('refresh:'))?.options?.expirationTtl
    ).toBe(7 * 24 * 60 * 60);
  });

  it('accepts full MXID identifier and generates device_id when omitted', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        passwordLoginBody({
          identifier: { type: 'm.id.user', user: USER },
          device_id: undefined,
        }),
        ''
      )
    );
    expect(res.status).toBe(200);
    const body = res.body as { user_id: string; device_id: string };
    expect(body.user_id).toBe(USER);
    expect(body.device_id).toBeTruthy();
    expect(body.device_id).not.toBe(DEVICE);
    expect(db.devices[0].device_id).toBe(body.device_id);
  });

  it('rejects unknown user (no password hash) with M_FORBIDDEN', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      errcode: 'M_FORBIDDEN',
      error: 'Invalid username or password',
    });
  });

  it('rejects wrong password and increments lockout attempts', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const sessions = mockKv();
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'wrong-pass' }), '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
    const lockout = JSON.parse(sessions.data[`lockout:${USER}`]);
    expect(lockout).toEqual({ attempts: 1 });
    expect(sessions.puts[0].options?.expirationTtl).toBe(3600);
  });

  it('locks account after 5 failed attempts with M_LIMIT_EXCEEDED', async () => {
    const now = 1_700_000_100_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({ attempts: 4 }),
    });
    const env = envFor(db, sessions);

    const fail = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'nope' }), '')
    );
    expect(fail.status).toBe(403);
    const stored = JSON.parse(sessions.data[`lockout:${USER}`]);
    expect(stored.attempts).toBe(5);
    expect(stored.lockedUntil).toBe(now + 15 * 60 * 1000);

    const locked = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(locked.status).toBe(429);
    expect(locked.body).toMatchObject({
      errcode: 'M_LIMIT_EXCEEDED',
      error: expect.stringContaining('Too many failed login attempts'),
      retry_after_ms: expect.any(Number),
    });
    expect((locked.body as { retry_after_ms: number }).retry_after_ms).toBeGreaterThan(0);
  });

  it('clears lockout counter on successful password login', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({ attempts: 2 }),
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(200);
    expect(sessions.data[`lockout:${USER}`]).toBeUndefined();
    expect(sessions.deletes).toContain(`lockout:${USER}`);
  });

  it('allows login after lockout window expires', async () => {
    const now = 1_700_000_200_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({
        attempts: 5,
        lockedUntil: now - 1,
      }),
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(200);
    expect(sessions.deletes).toContain(`lockout:${USER}`);
  });

  it('rejects deactivated users with M_USER_DEACTIVATED', async () => {
    const db = createLoginDb({
      users: new Map([
        [
          USER,
          userRow({
            user_id: USER,
            localpart: 'alice',
            password_hash: 'mockok:secret123',
            is_deactivated: 1,
          }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_USER_DEACTIVATED' });
  });

  it('rejects when password verifies but user row is missing', async () => {
    // Password hash lookup succeeds via a synthetic first() path, but getUserById fails.
    // Simulate by seeding only password via a user that we remove after hash check —
    // instead: put hash in a user then wipe users map before getUserById by using
    // a custom db that returns hash once then null for profile select.
    const inserts: SqlCall[] = [];
    const deletes: SqlCall[] = [];
    let hashCalls = 0;
    const customDb = {
      users: new Map(),
      usersByLocalpart: new Map(),
      devices: [] as DeviceRow[],
      tokens: [] as TokenRow[],
      inserts,
      deletes,
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first<T>() {
                if (sql.includes('SELECT password_hash FROM users')) {
                  hashCalls += 1;
                  return { password_hash: 'mockok:secret123' } as T;
                }
                if (sql.includes('FROM users WHERE user_id = ?')) {
                  return null;
                }
                return null;
              },
              async run() {
                inserts.push({ sql, args });
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    };
    const env = envFor(customDb as unknown as LoginDb);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      errcode: 'M_FORBIDDEN',
      error: 'Invalid username or password',
    });
    expect(hashCalls).toBe(1);
  });
});

describe('login POST /login — token flow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects missing token with M_MISSING_PARAM', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects unknown login token with M_FORBIDDEN', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: 'nope' }, '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      errcode: 'M_FORBIDDEN',
      error: 'Invalid or expired login token',
    });
  });

  it('rejects expired login token, deletes it, and returns M_FORBIDDEN', async () => {
    const now = 1_700_000_300_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const rawToken = 'expired-login-token';
    const tokenHash = await hashToken(rawToken);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: now - 1,
      }),
    });
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: rawToken, device_id: DEVICE }, '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      errcode: 'M_FORBIDDEN',
      error: 'Login token has expired',
    });
    expect(sessions.deletes).toContain(`login_token:${tokenHash}`);
    expect(db.tokens).toHaveLength(0);
  });

  it('consumes one-time login token and issues session tokens', async () => {
    const now = 1_700_000_400_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const rawToken = 'valid-login-token';
    const tokenHash = await hashToken(rawToken);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: now + 60_000,
      }),
    });
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.token',
          token: rawToken,
          device_id: DEVICE,
          initial_device_display_name: 'QR Device',
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      user_id: USER,
      device_id: DEVICE,
      home_server: SERVER,
      expires_in_ms: 3_600_000,
    });
    expect(sessions.deletes).toContain(`login_token:${tokenHash}`);
    expect(sessions.data[`login_token:${tokenHash}`]).toBeUndefined();
    expect(db.devices[0].display_name).toBe('QR Device');

    // Token is one-time: second use fails
    const again = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: rawToken, device_id: DEVICE }, '')
    );
    expect(again.status).toBe(403);
  });
});

describe('login POST /login — dummy flow', () => {
  it('rejects m.login.dummy as an unknown login type', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.dummy' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errcode: 'M_UNRECOGNIZED',
      error: expect.stringContaining('Unknown login type'),
    });
  });

  it('rejects unknown identifier type on dummy login', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.phone', country: 'US', phone: '1' },
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });

  it('does not issue tokens for dummy login with localpart', async () => {
    const db = createLoginDb({
      users: new Map([
        [
          USER,
          userRow({
            user_id: USER,
            localpart: 'alice',
            password_hash: null,
          }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: 'alice' },
          device_id: DEVICE,
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
    expect(res.body).not.toHaveProperty('access_token');
    expect(res.body).not.toHaveProperty('refresh_token');
  });

  it('does not issue tokens for dummy login with full MXID identifier', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: USER },
          device_id: DEVICE,
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
    expect(res.body).not.toHaveProperty('access_token');
  });

  it('rejects dummy login for unknown user', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: 'ghost' },
          device_id: DEVICE,
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });
});

describe('login POST /logout and /logout/all', () => {
  it('logout deletes the current access token by hash', async () => {
    const token = 'syt_current_session';
    const tokenHash = await hashToken(token);
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
      tokens: [
        {
          token_id: 'tid1',
          token_hash: tokenHash,
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
        {
          token_id: 'tid2',
          token_hash: 'otherhash',
          user_id: USER,
          device_id: 'OTHER',
          created_at: 1,
        },
      ],
    });
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect(db.tokens.map((t) => t.token_id)).toEqual(['tid2']);
    expect(db.deletes[0].args).toEqual([tokenHash]);
  });

  it('logout with no extractable token still returns empty object', async () => {
    // requireAuth is mocked to always pass; extractAccessToken returns null without Bearer
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect(db.deletes).toHaveLength(0);
  });

  it('logout/all deletes every token for the authenticated user', async () => {
    const db = createLoginDb({
      tokens: [
        {
          token_id: 'a',
          token_hash: 'h1',
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
        {
          token_id: 'b',
          token_hash: 'h2',
          user_id: USER,
          device_id: 'D2',
          created_at: 1,
        },
        {
          token_id: 'c',
          token_hash: 'h3',
          user_id: BOB,
          device_id: 'D3',
          created_at: 1,
        },
      ],
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/logout/all',
      jsonInit('POST', {})
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect(db.tokens).toEqual([
      {
        token_id: 'c',
        token_hash: 'h3',
        user_id: BOB,
        device_id: 'D3',
        created_at: 1,
      },
    ]);
  });
});

describe('login POST /refresh', () => {
  it('rejects non-JSON body with M_BAD_JSON', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_BAD_JSON' });
  });

  it('rejects missing refresh_token with M_MISSING_PARAM', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', {}, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects unknown refresh token with M_UNKNOWN_TOKEN', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: 'syr_missing' }, '')
    );
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      errcode: 'M_UNKNOWN_TOKEN',
      error: 'Invalid or expired refresh token',
    });
  });

  it('rotates refresh token: deletes old, issues new access+refresh pair', async () => {
    const oldRefresh = 'syr_old_refresh_token';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: DEVICE,
        accessTokenId: 'old-access-id',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        {
          token_id: 'old-access-id',
          token_hash: 'oldhash',
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(res.status).toBe(200);
    const body = res.body as {
      access_token: string;
      refresh_token: string;
      expires_in_ms: number;
    };
    expect(body.access_token).toMatch(/^syt_/);
    expect(body.refresh_token).toMatch(/^syr_/);
    expect(body.refresh_token).not.toBe(oldRefresh);
    expect(body.expires_in_ms).toBe(3_600_000);

    // Old refresh deleted; old access deleted; new access inserted; new refresh stored
    expect(sessions.deletes).toContain(`refresh:${oldHash}`);
    expect(sessions.data[`refresh:${oldHash}`]).toBeUndefined();
    expect(db.tokens.find((t) => t.token_id === 'old-access-id')).toBeUndefined();
    expect(db.tokens).toHaveLength(1);
    expect(db.tokens[0].user_id).toBe(USER);
    expect(db.tokens[0].device_id).toBe(DEVICE);

    const newRefreshHash = await hashToken(body.refresh_token);
    const stored = JSON.parse(sessions.data[`refresh:${newRefreshHash}`]);
    expect(stored).toMatchObject({
      userId: USER,
      deviceId: DEVICE,
      accessTokenId: db.tokens[0].token_id,
    });
    expect(
      sessions.puts.find((p) => p.key === `refresh:${newRefreshHash}`)?.options
        ?.expirationTtl
    ).toBe(7 * 24 * 60 * 60);

    // Rotated: old refresh cannot be reused
    const reuse = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(reuse.status).toBe(401);
  });

  it('stores refresh data with null deviceId when original had null', async () => {
    const oldRefresh = 'syr_null_device';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: null,
        accessTokenId: 'aid',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        {
          token_id: 'aid',
          token_hash: 'h',
          user_id: USER,
          device_id: null,
          created_at: 1,
        },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(res.status).toBe(200);
    expect(db.tokens[0].device_id).toBeNull();
  });
});

describe('login GET /register/available', () => {
  it('requires username query param', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/register/available');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects invalid localpart characters', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register/available?username=Alice'
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errcode: 'M_INVALID_USERNAME',
      error: expect.stringContaining('invalid characters'),
    });
  });

  it('rejects empty username after query present as empty string', async () => {
    const env = envFor(createLoginDb());
    // username= is present but empty → missingParam path via !username
    const res = await request(env, '/_matrix/client/v3/register/available?username=');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('returns M_USER_IN_USE when localpart exists', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register/available?username=alice'
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_USER_IN_USE' });
  });

  it('returns available:true for unused valid localpart', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register/available?username=carol'
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true });
  });

  it('accepts localparts with allowed special characters', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register/available?username=a.b_c=d/e-1'
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true });
  });
});

describe('login POST /register', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects non-JSON body with M_BAD_JSON', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_BAD_JSON' });
  });

  it('rejects invalid registration kind', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=admin',
      jsonInit(
        'POST',
        { username: 'x', password: 'Password1', auth: { type: 'm.login.dummy' } },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errcode: 'M_INVALID_PARAM',
      error: expect.stringContaining('Invalid registration kind'),
    });
  });

  it('returns UIA dummy challenge when auth is missing', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit('POST', { username: 'carol', password: 'Password1' }, '')
    );
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      flows: [{ stages: ['m.login.dummy'] }],
      params: {},
      session: expect.any(String),
    });
  });

  it('returns UIA challenge when auth type is not m.login.dummy', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'carol',
          password: 'Password1',
          auth: { type: 'm.login.password' },
        },
        ''
      )
    );
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      flows: [{ stages: ['m.login.dummy'] }],
      session: expect.any(String),
    });
  });

  it('requires username after UIA dummy auth', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        { password: 'Password1', auth: { type: 'm.login.dummy' } },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects invalid username characters after UIA', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'BadUser',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });
  });

  it('requires password after UIA', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        { username: 'carol', auth: { type: 'm.login.dummy' } },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects weak passwords with M_WEAK_PASSWORD', async () => {
    const env = envFor(createLoginDb());
    const short = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'carol',
          password: 'short1',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(short.status).toBe(400);
    expect(short.body).toMatchObject({
      errcode: 'M_WEAK_PASSWORD',
      error: expect.stringContaining('at least 8'),
    });

    const noLetter = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'carol',
          password: '12345678',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(noLetter.status).toBe(400);
    expect(noLetter.body).toMatchObject({
      errcode: 'M_WEAK_PASSWORD',
      error: expect.stringContaining('letter'),
    });

    const noNumber = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'carol',
          password: 'onlyletters',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(noNumber.status).toBe(400);
    expect(noNumber.body).toMatchObject({
      errcode: 'M_WEAK_PASSWORD',
      error: expect.stringContaining('number or special'),
    });
  });

  it('rejects registration when user id already exists', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'alice',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_USER_IN_USE' });
  });

  it('registers user, hashes password, and returns login tokens', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'carol',
          password: 'Password1',
          device_id: 'DEV1',
          initial_device_display_name: 'Phone',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.user_id).toBe(`@carol:${SERVER}`);
    expect(body.device_id).toBe('DEV1');
    expect(body.home_server).toBe(SERVER);
    expect(body.access_token).toMatch(/^syt_/);
    expect(body.refresh_token).toMatch(/^syr_/);
    expect(body.expires_in_ms).toBe(3_600_000);

    const stored = db.users.get(`@carol:${SERVER}`);
    expect(stored?.password_hash).toBe('mockok:Password1');
    expect(stored?.is_guest).toBe(0);
    expect(db.devices[0]).toMatchObject({
      user_id: `@carol:${SERVER}`,
      device_id: 'DEV1',
      display_name: 'Phone',
    });
    expect(env._sessions.puts.some((p) => p.key.startsWith('refresh:'))).toBe(true);
  });

  it('honor inhibit_login and skips token issuance', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'dave',
          password: 'Password1',
          inhibit_login: true,
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user_id: `@dave:${SERVER}`,
      home_server: SERVER,
    });
    expect(db.tokens).toHaveLength(0);
    expect(db.devices).toHaveLength(0);
    expect(env._sessions.puts).toHaveLength(0);
  });

  it('registers guest with opaque localpart and null password', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit('POST', { device_id: 'GUESTDEV' }, '')
    );
    expect(res.status).toBe(200);
    const body = res.body as {
      user_id: string;
      device_id: string;
      access_token: string;
    };
    expect(body.user_id).toMatch(new RegExp(`^@[^:]+:${SERVER}$`));
    expect(body.user_id).not.toBe(`@guest:${SERVER}`);
    expect(body.device_id).toBe('GUESTDEV');
    expect(body.access_token).toMatch(/^syt_/);

    const stored = db.users.get(body.user_id);
    expect(stored?.is_guest).toBe(1);
    expect(stored?.password_hash).toBeNull();
  });

  it('defaults kind to user when query omitted', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'erin',
          password: 'Password1!',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect(db.users.get(`@erin:${SERVER}`)?.is_guest).toBe(0);
  });

  it('generates device_id when omitted on full registration', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'frank',
          password: 'Password9',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    const body = res.body as { device_id: string };
    expect(body.device_id).toBeTruthy();
    expect(db.devices[0].device_id).toBe(body.device_id);
  });
});

describe('login POST /v1/login/get_token', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stores hashed login token in SESSIONS with 2-minute TTL', async () => {
    const now = 1_700_000_500_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const sessions = mockKv();
    const env = envFor(createLoginDb(), sessions);
    const res = await request(
      env,
      '/_matrix/client/v1/login/get_token',
      jsonInit('POST', {})
    );
    expect(res.status).toBe(200);
    const body = res.body as { login_token: string; expires_in_ms: number };
    expect(body.expires_in_ms).toBe(120_000);
    expect(typeof body.login_token).toBe('string');
    expect(body.login_token.length).toBeGreaterThan(20);
    expect(body.login_token).not.toMatch(/[+/=]/);

    const tokenHash = await hashToken(body.login_token);
    const key = `login_token:${tokenHash}`;
    expect(sessions.data[key]).toBeTruthy();
    const stored = JSON.parse(sessions.data[key]);
    expect(stored).toEqual({
      user_id: USER,
      expires_at: now + 120_000,
    });
    expect(sessions.puts[0].options?.expirationTtl).toBe(120);
  });

  it('produces a token that can be redeemed via m.login.token', async () => {
    const now = 1_700_000_600_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const sessions = mockKv();
    const env = envFor(db, sessions);

    const issued = await request(
      env,
      '/_matrix/client/v1/login/get_token',
      jsonInit('POST', {})
    );
    const loginToken = (issued.body as { login_token: string }).login_token;

    const redeemed = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        { type: 'm.login.token', token: loginToken, device_id: 'FROMQR' },
        ''
      )
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({
      user_id: USER,
      device_id: 'FROMQR',
    });
  });
});

describe('login GET /account/whoami', () => {
  it('returns user_id, device_id, and is_guest for existing user', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/account/whoami');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user_id: USER,
      device_id: DEVICE,
      is_guest: false,
    });
  });

  it('returns is_guest true for guest accounts', async () => {
    const db = createLoginDb({
      users: new Map([
        [
          USER,
          userRow({
            user_id: USER,
            localpart: 'alice',
            is_guest: 1,
            password_hash: null,
          }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/account/whoami');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user_id: USER,
      device_id: DEVICE,
      is_guest: true,
    });
  });

  it('returns M_UNKNOWN_TOKEN when user row is missing', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/account/whoami');
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ errcode: 'M_UNKNOWN_TOKEN' });
  });
});

describe('login TOKENMAXX integration leftovers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('password login stores refresh payload matching access token id', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(200);
    const body = res.body as { refresh_token: string; access_token: string };
    const refreshHash = await hashToken(body.refresh_token);
    const stored = JSON.parse(env._sessions.data[`refresh:${refreshHash}`]);
    expect(stored.accessTokenId).toBe(db.tokens[0].token_id);
    expect(stored.userId).toBe(USER);
    expect(stored.deviceId).toBe(DEVICE);
    expect(typeof stored.createdAt).toBe('number');
  });

  it('failed attempts accumulate across requests until lock threshold', async () => {
    const now = 1_700_000_700_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    const sessions = mockKv();
    const env = envFor(db, sessions);

    for (let i = 1; i <= 4; i++) {
      const res = await request(
        env,
        '/_matrix/client/v3/login',
        jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
      );
      expect(res.status).toBe(403);
      expect(JSON.parse(sessions.data[`lockout:${USER}`]).attempts).toBe(i);
      expect(JSON.parse(sessions.data[`lockout:${USER}`]).lockedUntil).toBeUndefined();
    }

    const fifth = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
    );
    expect(fifth.status).toBe(403);
    expect(JSON.parse(sessions.data[`lockout:${USER}`])).toEqual({
      attempts: 5,
      lockedUntil: now + 15 * 60 * 1000,
    });
  });

  it('guest registration does not require UIA auth object', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit('POST', {}, '')
    );
    expect(res.status).toBe(200);
    expect((res.body as { access_token: string }).access_token).toBeTruthy();
  });

  it('register with kind=user explicitly still requires UIA', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=user',
      jsonInit('POST', { username: 'gina', password: 'Password1' }, '')
    );
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      flows: [{ stages: ['m.login.dummy'] }],
    });
  });

  it('logout uses query access_token when Authorization header absent', async () => {
    const token = 'syt_query_token';
    const tokenHash = await hashToken(token);
    const db = createLoginDb({
      tokens: [
        {
          token_id: 'q1',
          token_hash: tokenHash,
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
      ],
    });
    const env = envFor(db);
    const res = await request(
      env,
      `/_matrix/client/v3/logout?access_token=${encodeURIComponent(token)}`,
      { method: 'POST' }
    );
    expect(res.status).toBe(200);
    expect(db.tokens).toHaveLength(0);
  });
});


describe('login TOKENMAXX edge leftovers after #101', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects omitted login type as M_UNRECOGNIZED', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { identifier: { type: 'm.id.user', user: 'alice' }, password: 'x' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });

  it('rejects empty-string password as M_MISSING_PARAM', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: '' }), '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('token login rejects deactivated user after consuming token', async () => {
    const raw = 'mlt_deact';
    const tokenHash = await hashToken(raw);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: Date.now() + 60_000,
      }),
    });
    const db = createLoginDb({
      users: new Map([
        [
          USER,
          userRow({
            user_id: USER,
            localpart: 'alice',
            password_hash: 'mockok:secret123',
            is_deactivated: 1,
          }),
        ],
      ]),
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: raw, device_id: DEVICE }, '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_USER_DEACTIVATED' });
    expect(sessions.data[`login_token:${tokenHash}`]).toBeUndefined();
    expect(sessions.deletes).toContain(`login_token:${tokenHash}`);
  });

  it('dummy login rejects deactivated user', async () => {
    const db = createLoginDb({
      users: new Map([
        [
          USER,
          userRow({
            user_id: USER,
            localpart: 'alice',
            password_hash: null,
            is_deactivated: 1,
          }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: 'alice' },
          device_id: DEVICE,
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });

  it('token login rejects when user missing after redeem', async () => {
    const raw = 'mlt_nouser';
    const tokenHash = await hashToken(raw);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: '@ghost:example.com',
        expires_at: Date.now() + 60_000,
      }),
    });
    const env = envFor(createLoginDb(), sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: raw }, '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
    expect(sessions.deletes).toContain(`login_token:${tokenHash}`);
  });

  it('re-arms lockout after window expires on next failure', async () => {
    const t0 = 1_700_000_800_000;
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({
        attempts: 5,
        lockedUntil: t0 - 1,
      }),
    });
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db, sessions);

    const fail = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
    );
    expect(fail.status).toBe(403);
    const locked = JSON.parse(sessions.data[`lockout:${USER}`]);
    expect(locked.attempts).toBe(6);
    expect(locked.lockedUntil).toBe(t0 + 15 * 60 * 1000);

    const blocked = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
    );
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      errcode: 'M_LIMIT_EXCEEDED',
      retry_after_ms: locked.lockedUntil - t0,
    });
  });

  it('returns exact retry_after_ms from frozen clock', async () => {
    const now = 1_700_000_900_000;
    const lockedUntil = now + 42_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({ attempts: 5, lockedUntil }),
    });
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }), sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
    );
    expect(res.status).toBe(429);
    expect((res.body as { retry_after_ms: number }).retry_after_ms).toBe(42_000);
  });

  it('looks up foreign full MXID as-is without formatUserId', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        passwordLoginBody({
          identifier: { type: 'm.id.user', user: '@alice:other.com' },
        }),
        ''
      )
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
  });

  it('rejects empty refresh_token', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: '' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('guest register hashes provided password and skips strength', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit('POST', { password: 'x', device_id: 'G1' }, '')
    );
    expect(res.status).toBe(200);
    const body = res.body as { user_id: string };
    expect(db.users.get(body.user_id)?.password_hash).toBe('mockok:x');
    expect(db.users.get(body.user_id)?.is_guest).toBe(1);
  });

  it('guest register with inhibit_login returns no tokens', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit('POST', { inhibit_login: true }, '')
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ home_server: SERVER });
    expect((res.body as { access_token?: string }).access_token).toBeUndefined();
    expect(db.tokens).toHaveLength(0);
    expect(db.devices).toHaveLength(0);
    expect(env._sessions.puts).toHaveLength(0);
  });

  it('register rejects empty-string username/password after UIA', async () => {
    const env = envFor(createLoginDb());
    const a = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        { username: '', password: 'Password1', auth: { type: 'm.login.dummy' } },
        ''
      )
    );
    expect(a.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });

    const b = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        { username: 'zoe', password: '', auth: { type: 'm.login.dummy' } },
        ''
      )
    );
    expect(b.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('register rejects password longer than 1000 chars', async () => {
    const env = envFor(createLoginDb());
    const pw = `Aa1${'y'.repeat(998)}`;
    expect(pw.length).toBe(1001);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        { username: 'longpw', password: pw, auth: { type: 'm.login.dummy' } },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errcode: 'M_WEAK_PASSWORD',
      error: expect.stringMatching(/1000/),
    });
  });

  it('inhibit_login: 0 is falsy so tokens are issued', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'issued',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: 0,
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { access_token: string }).access_token).toBeTruthy();
    expect((res.body as { refresh_token: string }).refresh_token).toBeTruthy();
  });

  it('register/available rejects 256-char and illegal charset localparts', async () => {
    const env = envFor(createLoginDb());
    const long = 'a'.repeat(256);
    const a = await request(env, `/_matrix/client/v3/register/available?username=${long}`);
    expect(a.status).toBe(400);
    expect(a.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });

    const b = await request(env, '/_matrix/client/v3/register/available?username=bad name');
    expect(b.status).toBe(400);
    expect(b.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });
  });

  it('get_token issues distinct tokens with 120000 expires_in_ms', async () => {
    const sessions = mockKv();
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }), sessions);
    const a = await request(env, '/_matrix/client/v1/login/get_token', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    const b = await request(env, '/_matrix/client/v1/login/get_token', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const ta = (a.body as { login_token: string; expires_in_ms: number }).login_token;
    const tb = (b.body as { login_token: string }).login_token;
    expect(ta).not.toBe(tb);
    expect((a.body as { expires_in_ms: number }).expires_in_ms).toBe(120000);
    expect(Object.keys(sessions.data).filter((k) => k.startsWith('login_token:'))).toHaveLength(2);
  });
});

describe('login TOKENMAXX edge leftovers after #124 devices', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---------- password login: identifier / body edges ----------

  it('password login treats user starting with @ as full MXID even if malformed', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        passwordLoginBody({
          identifier: { type: 'm.id.user', user: '@@alice:example.com' },
        }),
        ''
      )
    );
    // startsWith('@') → lookup as-is → no hash → forbidden
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
  });

  it('password login with missing identifier.user currently throws (500)', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.password',
          identifier: { type: 'm.id.user' },
          password: 'secret123',
        },
        ''
      )
    );
    // Product gap: identifier.user.startsWith without null-check
    expect(res.status).toBe(500);
  });

  it('rejects null password as missing param (falsy)', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: null }), '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects empty-string identifier localpart path via missing password hash', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        passwordLoginBody({
          identifier: { type: 'm.id.user', user: '' },
        }),
        ''
      )
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
  });

  it('treats device_id empty string as falsy and generates a new device id', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ device_id: '' }), '')
    );
    expect(res.status).toBe(200);
    const body = res.body as { device_id: string };
    expect(body.device_id).toBeTruthy();
    expect(body.device_id).not.toBe('');
    expect(db.devices[0].device_id).toBe(body.device_id);
  });

  it('treats device_id null as falsy and generates a device id', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ device_id: null }), '')
    );
    expect(res.status).toBe(200);
    expect((res.body as { device_id: string }).device_id).toBeTruthy();
  });

  it('passes through initial_device_display_name null to createDevice', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ initial_device_display_name: null }), '')
    );
    expect(res.status).toBe(200);
    expect(db.devices[0].display_name).toBeNull();
  });

  it('stores empty-string initial_device_display_name as-is', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ initial_device_display_name: '' }), '')
    );
    expect(res.status).toBe(200);
    expect(db.devices[0].display_name).toBe('');
  });

  it('stores unicode and long initial_device_display_name', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const name = `📱 ${'x'.repeat(200)}`;
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ initial_device_display_name: name }), '')
    );
    expect(res.status).toBe(200);
    expect(db.devices[0].display_name).toBe(name);
  });

  it('ignores extra top-level login fields', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        passwordLoginBody({
          extra_field: 'nope',
          refresh_token: 'should-ignore',
          user: 'not-an-identifier',
        }),
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { user_id: string }).user_id).toBe(USER);
  });

  it('rejects array JSON body as unrecognized login type', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });

  it('rejects string JSON body as unrecognized login type', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '"m.login.password"',
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });

  it('password login with null password_hash user is forbidden', async () => {
    const db = createLoginDb({
      users: new Map([
        [
          USER,
          userRow({
            user_id: USER,
            localpart: 'alice',
            password_hash: null,
          }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
  });

  it('password login SQL bind order for device and access token inserts', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ device_id: 'SQLDEV' }), '')
    );
    expect(res.status).toBe(200);
    const deviceIns = db.inserts.find((i) => i.sql.includes('INSERT INTO devices'));
    expect(deviceIns?.args[0]).toBe(USER);
    expect(deviceIns?.args[1]).toBe('SQLDEV');
    expect(deviceIns?.args[2]).toBe('Test Device');
    const tokenIns = db.inserts.find((i) => i.sql.includes('INSERT INTO access_tokens'));
    expect(tokenIns?.args[2]).toBe(USER);
    expect(tokenIns?.args[3]).toBe('SQLDEV');
    expect(typeof tokenIns?.args[0]).toBe('string');
    expect(typeof tokenIns?.args[1]).toBe('string');
  });

  it('two password logins with different device_ids create two sessions', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const a = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ device_id: 'A1' }), '')
    );
    const b = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ device_id: 'B2' }), '')
    );
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(db.devices.map((d) => d.device_id).sort()).toEqual(['A1', 'B2']);
    expect(db.tokens).toHaveLength(2);
    expect(
      Object.keys(env._sessions.data).filter((k) => k.startsWith('refresh:'))
    ).toHaveLength(2);
  });

  // ---------- lockout isolation ----------

  it('lockout does not block m.login.token for the same user', async () => {
    const raw = 'mlt_lock_bypass';
    const tokenHash = await hashToken(raw);
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({
        attempts: 5,
        lockedUntil: Date.now() + 60_000,
      }),
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: Date.now() + 60_000,
      }),
    });
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: raw, device_id: DEVICE }, '')
    );
    expect(res.status).toBe(200);
    expect((res.body as { user_id: string }).user_id).toBe(USER);
  });

  it('m.login.dummy is rejected even when the account is locked out', async () => {
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({
        attempts: 5,
        lockedUntil: Date.now() + 60_000,
      }),
    });
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: 'alice' },
          device_id: DEVICE,
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
    expect(res.body).not.toHaveProperty('access_token');
  });

  it('lockout is keyed by resolved full MXID not localpart', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const sessions = mockKv();
    const env = envFor(db, sessions);
    await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
    );
    expect(sessions.data[`lockout:${USER}`]).toBeDefined();
    expect(sessions.data['lockout:alice']).toBeUndefined();
  });

  it('failed password attempt logs warn only when locking at threshold', async () => {
    const now = 1_700_001_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const sessions = mockKv({
      [`lockout:${USER}`]: JSON.stringify({ attempts: 4 }),
    });
    const env = envFor(db, sessions);
    await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
    );
    expect(warn).toHaveBeenCalled();
    const hit = warn.mock.calls.some(
      (c) => typeof c[0] === 'string' && String(c[0]).includes('[login]') && String(c[0]).includes(USER)
    );
    expect(hit).toBe(true);
  });

  it('attempts 1-4 do not set lockedUntil', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const sessions = mockKv();
    const env = envFor(db, sessions);
    for (let i = 1; i <= 4; i++) {
      await request(
        env,
        '/_matrix/client/v3/login',
        jsonInit('POST', passwordLoginBody({ password: 'bad' }), '')
      );
      const lock = JSON.parse(sessions.data[`lockout:${USER}`]);
      expect(lock.attempts).toBe(i);
      expect(lock.lockedUntil).toBeUndefined();
    }
  });

  it('successful login does not touch lockout key when none exists', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const sessions = mockKv();
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect(res.status).toBe(200);
    expect(sessions.deletes.filter((k) => k.startsWith('lockout:'))).toHaveLength(0);
  });

  // ---------- token login edges ----------

  it('rejects empty-string login token as missing', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: '' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('rejects null login token as missing', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: null }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('expired token deletes only once and leaves other KV keys', async () => {
    const raw = 'mlt_exp_iso';
    const tokenHash = await hashToken(raw);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: Date.now() - 1,
      }),
      'refresh:other': JSON.stringify({ keep: true }),
    });
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }), sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: raw }, '')
    );
    expect(res.status).toBe(403);
    expect(sessions.data['refresh:other']).toBeDefined();
    expect(sessions.deletes.filter((k) => k === `login_token:${tokenHash}`)).toHaveLength(1);
  });

  it('token login stores refresh TTL of 7 days', async () => {
    const raw = 'mlt_ttl';
    const tokenHash = await hashToken(raw);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: Date.now() + 60_000,
      }),
    });
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }), sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: raw, device_id: 'TDEV' }, '')
    );
    expect(res.status).toBe(200);
    const refreshPut = sessions.puts.find((p) => p.key.startsWith('refresh:'));
    expect(refreshPut?.options?.expirationTtl).toBe(7 * 24 * 60 * 60);
  });

  it('token login with custom device_id and display name', async () => {
    const raw = 'mlt_dev';
    const tokenHash = await hashToken(raw);
    const sessions = mockKv({
      [`login_token:${tokenHash}`]: JSON.stringify({
        user_id: USER,
        expires_at: Date.now() + 60_000,
      }),
    });
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.token',
          token: raw,
          device_id: 'QR1',
          initial_device_display_name: 'Scan',
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect(db.devices[0]).toMatchObject({
      device_id: 'QR1',
      display_name: 'Scan',
    });
  });

  // ---------- dummy login edges ----------

  it('dummy login rejects null identifier as unknown login type', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.dummy', identifier: null }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
  });

  it('dummy login with empty-string device_id does not issue a session', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: 'alice' },
          device_id: '',
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
    expect(res.body).not.toHaveProperty('access_token');
  });

  it('dummy login is rejected without calling verifyPassword', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    vi.mocked(verifyPassword).mockClear();
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.dummy',
          identifier: { type: 'm.id.user', user: 'alice' },
          password: 'irrelevant',
          device_id: DEVICE,
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_UNRECOGNIZED' });
    expect(verifyPassword).not.toHaveBeenCalled();
  });

  // ---------- logout / logout.all ----------

  it('logout/all is idempotent when user has no tokens', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]), tokens: [] });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/logout/all',
      jsonInit('POST', {})
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect(db.deletes.some((d) => d.sql.includes('DELETE FROM access_tokens WHERE user_id'))).toBe(
      true
    );
  });

  it('logout/all only deletes tokens for authenticated user', async () => {
    const aliceHash = await hashToken('alice-tok');
    const bobHash = await hashToken('bob-tok');
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
      tokens: [
        {
          token_id: 'a1',
          token_hash: aliceHash,
          user_id: USER,
          device_id: 'D1',
          created_at: 1,
        },
        {
          token_id: 'b1',
          token_hash: bobHash,
          user_id: BOB,
          device_id: 'D2',
          created_at: 1,
        },
      ],
    });
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/logout/all', jsonInit('POST', {}));
    expect(res.status).toBe(200);
    expect(db.tokens).toHaveLength(1);
    expect(db.tokens[0].user_id).toBe(BOB);
  });

  it('logout with Authorization Bearer deletes matching hash only', async () => {
    const keep = await hashToken('keep-me');
    const drop = await hashToken('drop-me');
    const db = createLoginDb({
      tokens: [
        { token_id: 'k', token_hash: keep, user_id: USER, device_id: 'K', created_at: 1 },
        { token_id: 'd', token_hash: drop, user_id: USER, device_id: 'D', created_at: 1 },
      ],
    });
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer drop-me', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(db.tokens).toHaveLength(1);
    expect(db.tokens[0].token_id).toBe('k');
  });

  it('logout returns empty object even when token hash not in DB', async () => {
    const db = createLoginDb({ tokens: [] });
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ghost', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
  });

  // ---------- refresh edges ----------

  it('refresh rejects null refresh_token', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: null }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_MISSING_PARAM' });
  });

  it('refresh rejects whitespace-only token as unknown (truthy but absent)', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: '   ' }, '')
    );
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ errcode: 'M_UNKNOWN_TOKEN' });
  });

  it('refresh rotation is single-use: second call fails', async () => {
    const oldRefresh = 'syr_once';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: DEVICE,
        accessTokenId: 'tok-old',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        {
          token_id: 'tok-old',
          token_hash: 'h-old',
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
      ],
    });
    const env = envFor(db, sessions);
    const first = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(first.status).toBe(200);
    const second = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(second.status).toBe(401);
    expect(second.body).toMatchObject({ errcode: 'M_UNKNOWN_TOKEN' });
  });

  it('refresh preserves deviceId string through rotation', async () => {
    const oldRefresh = 'syr_dev';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: 'KEEPME',
        accessTokenId: 't1',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        { token_id: 't1', token_hash: 'h1', user_id: USER, device_id: 'KEEPME', created_at: 1 },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(res.status).toBe(200);
    expect(db.tokens[0].device_id).toBe('KEEPME');
    const newRefresh = (res.body as { refresh_token: string }).refresh_token;
    const newHash = await hashToken(newRefresh);
    const stored = JSON.parse(sessions.data[`refresh:${newHash}`]);
    expect(stored.deviceId).toBe('KEEPME');
    expect(stored.userId).toBe(USER);
  });

  it('refresh DELETE binds accessTokenId from KV payload', async () => {
    const oldRefresh = 'syr_bind';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: DEVICE,
        accessTokenId: 'exact-id-99',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        {
          token_id: 'exact-id-99',
          token_hash: 'hx',
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
        {
          token_id: 'other',
          token_hash: 'hy',
          user_id: USER,
          device_id: 'X',
          created_at: 1,
        },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(res.status).toBe(200);
    const del = db.deletes.find((d) => d.sql.includes('WHERE token_id'));
    expect(del?.args[0]).toBe('exact-id-99');
    expect(db.tokens.some((t) => t.token_id === 'other')).toBe(true);
    expect(db.tokens.some((t) => t.token_id === 'exact-id-99')).toBe(false);
  });

  it('refresh ignores extra body fields', async () => {
    const oldRefresh = 'syr_extra';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: DEVICE,
        accessTokenId: 'te',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        { token_id: 'te', token_hash: 'he', user_id: USER, device_id: DEVICE, created_at: 1 },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit(
        'POST',
        { refresh_token: oldRefresh, access_token: 'nope', device_id: 'HACK' },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { access_token: string }).access_token).toBeTruthy();
  });

  it('refresh response omits user_id and device_id', async () => {
    const oldRefresh = 'syr_shape';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: DEVICE,
        accessTokenId: 'ts',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      tokens: [
        { token_id: 'ts', token_hash: 'hs', user_id: USER, device_id: DEVICE, created_at: 1 },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body).toHaveProperty('access_token');
    expect(body).toHaveProperty('refresh_token');
    expect(body).toHaveProperty('expires_in_ms');
    expect(body).not.toHaveProperty('user_id');
    expect(body).not.toHaveProperty('device_id');
    expect(body).not.toHaveProperty('home_server');
  });

  // ---------- register/available ----------

  it('register/available accepts localparts with = _ . / - digits', async () => {
    const env = envFor(createLoginDb());
    for (const u of ['a.b', 'a_b', 'a-b', 'a=b', 'a/b', 'user9', '9start']) {
      const res = await request(
        env,
        `/_matrix/client/v3/register/available?username=${encodeURIComponent(u)}`
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ available: true });
    }
  });

  it('register/available rejects uppercase letters', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/register/available?username=Alice');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });
  });

  it('register/available rejects unicode localparts', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      `/_matrix/client/v3/register/available?username=${encodeURIComponent('alice☕')}`
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });
  });

  it('register/available accepts exactly 255-char localpart', async () => {
    const env = envFor(createLoginDb());
    const u = 'a'.repeat(255);
    const res = await request(env, `/_matrix/client/v3/register/available?username=${u}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true });
  });

  // ---------- register ----------

  it('register UIA challenge includes unique session each time', async () => {
    const env = envFor(createLoginDb());
    const a = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit('POST', { username: 'u1', password: 'Password1' }, '')
    );
    const b = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit('POST', { username: 'u1', password: 'Password1' }, '')
    );
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    const sa = (a.body as { session: string }).session;
    const sb = (b.body as { session: string }).session;
    expect(sa).toBeTruthy();
    expect(sb).toBeTruthy();
    expect(sa).not.toBe(sb);
  });

  it('register ignores auth.session value and still succeeds with dummy', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'sessuser',
          password: 'Password1',
          auth: { type: 'm.login.dummy', session: 'client-invented' },
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { user_id: string }).user_id).toBe('@sessuser:example.com');
  });

  it('register with custom device_id and display name', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'devy',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          device_id: 'REGDEV',
          initial_device_display_name: 'Reg Phone',
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { device_id: string }).device_id).toBe('REGDEV');
    expect(db.devices[0]).toMatchObject({
      device_id: 'REGDEV',
      display_name: 'Reg Phone',
    });
  });

  it('register SQL INSERT users binds is_guest=0 for normal users', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'normie',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    const ins = db.inserts.find((i) => i.sql.includes('INSERT INTO users'));
    expect(ins?.args[0]).toBe('@normie:example.com');
    expect(ins?.args[1]).toBe('normie');
    expect(ins?.args[2]).toBe('mockok:Password1');
    expect(ins?.args[3]).toBe(0);
  });

  it('guest register SQL INSERT users binds is_guest=1 and null hash when no password', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit('POST', { inhibit_login: true }, '')
    );
    const ins = db.inserts.find((i) => i.sql.includes('INSERT INTO users'));
    expect(ins?.args[2]).toBeNull();
    expect(ins?.args[3]).toBe(1);
    expect(String(ins?.args[1]).length).toBeGreaterThan(0);
  });

  it('guest register ignores provided username and uses opaque localpart', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit(
        'POST',
        { username: 'should-ignore', password: 'Password1', inhibit_login: true },
        ''
      )
    );
    expect(res.status).toBe(200);
    const uid = (res.body as { user_id: string }).user_id;
    expect(uid).not.toBe('@should-ignore:example.com');
    expect(uid.startsWith('@')).toBe(true);
    expect(uid.endsWith(':example.com')).toBe(true);
  });

  it('register rejects kind=Guest (case-sensitive)', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=Guest',
      jsonInit('POST', { username: 'x', password: 'Password1' }, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_PARAM' });
  });

  it('register rejects kind=admin', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=admin',
      jsonInit('POST', {}, '')
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_PARAM' });
  });

  it('register password strength: letter+digit accepted; letter+special accepted', async () => {
    const env = envFor(createLoginDb());
    const digit = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'pwdigit',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    expect(digit.status).toBe(200);

    const special = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'pwspecial',
          password: 'Password!',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    expect(special.status).toBe(200);
  });

  it('register password strength rejects letters-only and digits-only', async () => {
    const env = envFor(createLoginDb());
    const letters = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'pwlet',
          password: 'OnlyLetters',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(letters.status).toBe(400);
    expect(letters.body).toMatchObject({ errcode: 'M_WEAK_PASSWORD' });

    const digits = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'pwdig',
          password: '12345678',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(digits.status).toBe(400);
    expect(digits.body).toMatchObject({ errcode: 'M_WEAK_PASSWORD' });
  });

  it('register inhibit_login true string is truthy and skips tokens', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'inhibstr',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: 'yes',
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { access_token?: string }).access_token).toBeUndefined();
    expect(db.tokens).toHaveLength(0);
  });

  it('register inhibit_login false issues tokens', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'inhibfalse',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: false,
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { access_token: string }).access_token).toBeTruthy();
    expect(db.tokens).toHaveLength(1);
  });

  it('register stores refresh payload with matching accessTokenId', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'refreshy',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          device_id: 'RD',
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    const body = res.body as { refresh_token: string };
    const rh = await hashToken(body.refresh_token);
    const stored = JSON.parse(env._sessions.data[`refresh:${rh}`]);
    expect(stored.accessTokenId).toBe(db.tokens[0].token_id);
    expect(stored.deviceId).toBe('RD');
    expect(stored.userId).toBe('@refreshy:example.com');
  });

  it('register collision uses formatUserId on SERVER_NAME', async () => {
    const db = createLoginDb({
      users: new Map([
        [
          '@taken:example.com',
          userRow({ user_id: '@taken:example.com', localpart: 'taken', password_hash: 'x' }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'taken',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
        },
        ''
      )
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_USER_IN_USE' });
  });

  // ---------- get_token ----------

  it('get_token stores hashed key login_token: with expires_at ~ now+120s', async () => {
    const now = 1_700_002_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const sessions = mockKv();
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }), sessions);
    const res = await request(env, '/_matrix/client/v1/login/get_token', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(200);
    const put = sessions.puts.find((p) => p.key.startsWith('login_token:'));
    expect(put?.options?.expirationTtl).toBe(120);
    const payload = JSON.parse(put!.value);
    expect(payload.user_id).toBe(USER);
    expect(payload.expires_at).toBe(now + 120_000);
  });

  it('get_token login_token is URL-safe base64 (no + / =)', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    for (let i = 0; i < 5; i++) {
      const res = await request(env, '/_matrix/client/v1/login/get_token', {
        method: 'POST',
        headers: { Authorization: 'Bearer t' },
      });
      const tok = (res.body as { login_token: string }).login_token;
      expect(tok).not.toMatch(/[+/=]/);
      expect(tok.length).toBeGreaterThan(20);
    }
  });

  it('get_token does not require a JSON body', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(env, '/_matrix/client/v1/login/get_token', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(200);
    expect((res.body as { login_token: string }).login_token).toBeTruthy();
  });

  // ---------- whoami ----------

  it('whoami coerces DB is_guest=0 to boolean false via getUserById', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(env, '/_matrix/client/v3/account/whoami');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user_id: USER,
      device_id: DEVICE,
      is_guest: false,
    });
  });

  it('whoami returns device_id from auth middleware context', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(env, '/_matrix/client/v3/account/whoami', {
      method: 'GET',
      headers: { Authorization: 'Bearer anything' },
    });
    expect(res.status).toBe(200);
    expect((res.body as { device_id: string }).device_id).toBe(DEVICE);
  });

  it('whoami does not expose password_hash or admin fields', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const res = await request(env, '/_matrix/client/v3/account/whoami');
    const body = res.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('password_hash');
    expect(body).not.toHaveProperty('admin');
    expect(body).not.toHaveProperty('is_deactivated');
    expect(Object.keys(body).sort()).toEqual(['device_id', 'is_guest', 'user_id']);
  });

  // ---------- GET /login shape ----------

  it('GET /login returns exactly two flow types in order', async () => {
    const env = envFor(createLoginDb());
    const res = await request(env, '/_matrix/client/v3/login');
    expect(res.status).toBe(200);
    const flows = (res.body as { flows: { type: string }[] }).flows;
    expect(flows.map((f) => f.type)).toEqual([
      'm.login.password',
      'm.login.token',
    ]);
    for (const f of flows) {
      expect(Object.keys(f)).toEqual(['type']);
    }
  });

  // ---------- end-to-end lifecycles ----------

  it('lifecycle: register → login → refresh → logout', async () => {
    const db = createLoginDb();
    const sessions = mockKv();
    const env = envFor(db, sessions);

    const reg = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'cycle',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          device_id: 'C1',
        },
        ''
      )
    );
    expect(reg.status).toBe(200);
    const regBody = reg.body as { access_token: string; refresh_token: string };

    const login = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        {
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: 'cycle' },
          password: 'Password1',
          device_id: 'C2',
        },
        ''
      )
    );
    expect(login.status).toBe(200);
    const loginBody = login.body as { refresh_token: string; access_token: string };

    const refreshed = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: loginBody.refresh_token }, '')
    );
    expect(refreshed.status).toBe(200);
    const newAccess = (refreshed.body as { access_token: string }).access_token;

    const logout = await request(env, '/_matrix/client/v3/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${newAccess}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(logout.status).toBe(200);
    // original register refresh still present; login refresh consumed
    expect(sessions.data[`refresh:${await hashToken(regBody.refresh_token)}`]).toBeDefined();
  });

  it('lifecycle: get_token → redeem → token gone', async () => {
    const sessions = mockKv();
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db, sessions);

    const gt = await request(env, '/_matrix/client/v1/login/get_token', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    const loginToken = (gt.body as { login_token: string }).login_token;
    const th = await hashToken(loginToken);
    expect(sessions.data[`login_token:${th}`]).toBeDefined();

    const redeem = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: loginToken, device_id: 'R1' }, '')
    );
    expect(redeem.status).toBe(200);
    expect(sessions.data[`login_token:${th}`]).toBeUndefined();

    const again = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', { type: 'm.login.token', token: loginToken }, '')
    );
    expect(again.status).toBe(403);
  });

  it('errcode vocabulary for login validation paths', async () => {
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const cases: Array<{ body: unknown; errcode: string; status: number }> = [
      { body: { type: 'nope' }, errcode: 'M_UNRECOGNIZED', status: 400 },
      {
        body: { type: 'm.login.password', identifier: { type: 'm.id.user', user: 'a' } },
        errcode: 'M_MISSING_PARAM',
        status: 400,
      },
      {
        body: {
          type: 'm.login.password',
          identifier: { type: 'm.id.email', user: 'a' },
          password: 'x',
        },
        errcode: 'M_UNRECOGNIZED',
        status: 400,
      },
      { body: { type: 'm.login.token' }, errcode: 'M_MISSING_PARAM', status: 400 },
      { body: { type: 'm.login.dummy' }, errcode: 'M_UNRECOGNIZED', status: 400 },
    ];
    for (const c of cases) {
      const res = await request(
        env,
        '/_matrix/client/v3/login',
        jsonInit('POST', c.body, '')
      );
      expect(res.status).toBe(c.status);
      expect(res.body).toMatchObject({ errcode: c.errcode });
    }
  });

  it('password login home_server matches SERVER_NAME binding', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    expect((res.body as { home_server: string }).home_server).toBe(SERVER);
  });

  it('access_token and refresh_token prefixes are syt_ and syr_', async () => {
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody(), '')
    );
    const body = res.body as { access_token: string; refresh_token: string };
    expect(body.access_token.startsWith('syt_')).toBe(true);
    expect(body.refresh_token.startsWith('syr_')).toBe(true);
  });

  it('register available then register then available returns in-use', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const avail = await request(env, '/_matrix/client/v3/register/available?username=slot');
    expect(avail.body).toEqual({ available: true });
    const reg = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'slot',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    expect(reg.status).toBe(200);
    const again = await request(env, '/_matrix/client/v3/register/available?username=slot');
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ errcode: 'M_USER_IN_USE' });
  });
});


// =============================================================================
// TOKENMAXX HEAVY leftovers after #131 — login/register soft-cap deepen
// =============================================================================

describe('login/register leftovers after #131 — available + kind matrix', () => {
  it('available accepts unicode localparts rejected by charset as M_INVALID_USERNAME', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      `/_matrix/client/v3/register/available?username=${encodeURIComponent('alice🚀')}`
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });
  });

  it('available is case-sensitive: Alice ≠ alice occupancy', async () => {
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
    });
    // seedAlice localpart is alice — Alice should be invalid charset (uppercase)
    const env = envFor(db);
    const res = await request(env, '/_matrix/client/v3/register/available?username=Alice');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errcode: 'M_INVALID_USERNAME' });
  });

  it('register kind=user explicit with inhibit_login returns only user_id/home_server', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=user',
      jsonInit(
        'POST',
        {
          username: 'kinduser',
          password: 'Password1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    expect(res.status).toBe(200);
    expect(Object.keys(res.body as object).sort()).toEqual(['home_server', 'user_id']);
  });

  it('register guest ignores provided username and still issues opaque mxid', async () => {
    const db = createLoginDb();
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/register?kind=guest',
      jsonInit(
        'POST',
        { username: 'ignored', password: 'Password1', inhibit_login: true },
        ''
      )
    );
    expect(res.status).toBe(200);
    const uid = (res.body as { user_id: string }).user_id;
    expect(uid).toMatch(new RegExp(`^@[^:]+:${SERVER}$`));
    expect(uid).not.toBe(`@ignored:${SERVER}`);
    expect(db.users.get(uid)?.is_guest).toBe(1);
  });

  it('register password strength boundary: 8 chars letter+digit ok', async () => {
    const env = envFor(createLoginDb());
    const res = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit(
        'POST',
        {
          username: 'bound8',
          password: 'abcdefgh1',
          auth: { type: 'm.login.dummy' },
          inhibit_login: true,
        },
        ''
      )
    );
    expect(res.status).toBe(200);
  });

  it('register UIA session is 16-char opaque and unique', async () => {
    const env = envFor(createLoginDb());
    const a = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit('POST', { username: 'u', password: 'Password1' }, '')
    );
    const b = await request(
      env,
      '/_matrix/client/v3/register',
      jsonInit('POST', { username: 'u', password: 'Password1' }, '')
    );
    expect((a.body as { session: string }).session.length).toBeGreaterThanOrEqual(16);
    expect((a.body as { session: string }).session).not.toBe(
      (b.body as { session: string }).session
    );
  });
});

describe('login leftovers after #131 — refresh/logout/whoami binds', () => {
  it('refresh rotates and stores new refresh with 7d TTL', async () => {
    const oldRefresh = 'syr_rotate';
    const oldHash = await hashToken(oldRefresh);
    const sessions = mockKv({
      [`refresh:${oldHash}`]: JSON.stringify({
        userId: USER,
        deviceId: DEVICE,
        accessTokenId: 'tok-old',
        createdAt: 1,
      }),
    });
    const db = createLoginDb({
      users: new Map([[USER, seedAlice()]]),
      tokens: [
        {
          token_id: 'tok-old',
          token_hash: 'h-old',
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
      ],
    });
    const env = envFor(db, sessions);
    const res = await request(
      env,
      '/_matrix/client/v3/refresh',
      jsonInit('POST', { refresh_token: oldRefresh }, '')
    );
    expect(res.status).toBe(200);
    expect(sessions.deletes).toContain(`refresh:${oldHash}`);
    const put = sessions.puts.find((p) => p.key.startsWith('refresh:'));
    expect(put?.options?.expirationTtl).toBe(7 * 24 * 60 * 60);
    expect((res.body as { expires_in_ms: number }).expires_in_ms).toBe(3_600_000);
  });

  it('logout/all only deletes tokens for authenticated user', async () => {
    const db = createLoginDb({
      users: new Map([
        [USER, seedAlice()],
        [BOB, userRow({ user_id: BOB, localpart: 'bob', password_hash: 'mockok:x' })],
      ]),
      tokens: [
        {
          token_id: 'a',
          token_hash: 'ha',
          user_id: USER,
          device_id: DEVICE,
          created_at: 1,
        },
        {
          token_id: 'b',
          token_hash: 'hb',
          user_id: BOB,
          device_id: 'B',
          created_at: 1,
        },
      ],
    });
    const env = envFor(db);
    await request(env, '/_matrix/client/v3/logout/all', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(db.tokens.map((t) => t.token_id)).toEqual(['b']);
  });

  it('whoami is_guest false for normal user and true for guest', async () => {
    const normal = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }));
    const a = await request(normal, '/_matrix/client/v3/account/whoami');
    expect(a.body).toMatchObject({ user_id: USER, is_guest: false });

    const guestRow = userRow({
      user_id: USER,
      localpart: 'alice',
      password_hash: null,
      is_guest: 1,
    });
    const guest = envFor(createLoginDb({ users: new Map([[USER, guestRow]]) }));
    const b = await request(guest, '/_matrix/client/v3/account/whoami');
    expect(b.body).toMatchObject({ is_guest: true });
  });

  it('get_token stores login_token with TTL 120', async () => {
    const sessions = mockKv();
    const env = envFor(createLoginDb({ users: new Map([[USER, seedAlice()]]) }), sessions);
    const res = await request(env, '/_matrix/client/v1/login/get_token', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(200);
    expect((res.body as { expires_in_ms: number }).expires_in_ms).toBe(120_000);
    expect(sessions.puts[0].options?.expirationTtl).toBe(120);
    expect(sessions.puts[0].key.startsWith('login_token:')).toBe(true);
  });
});

describe('login leftovers after #131 — lockout + password identifier edges', () => {
  it('attempts 1..4 never set lockedUntil; 5th sets it', async () => {
    const sessions = mockKv();
    const db = createLoginDb({ users: new Map([[USER, seedAlice()]]) });
    const env = envFor(db, sessions);
    for (let i = 1; i <= 4; i++) {
      await request(
        env,
        '/_matrix/client/v3/login',
        jsonInit('POST', passwordLoginBody({ password: 'wrong' }), '')
      );
      const stored = JSON.parse(sessions.data[`lockout:${USER}`]);
      expect(stored.attempts).toBe(i);
      expect(stored.lockedUntil).toBeUndefined();
    }
    await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit('POST', passwordLoginBody({ password: 'wrong' }), '')
    );
    const locked = JSON.parse(sessions.data[`lockout:${USER}`]);
    expect(locked.attempts).toBe(5);
    expect(typeof locked.lockedUntil).toBe('number');
  });

  it('full MXID identifier does not rewrite server', async () => {
    const foreign = '@alice:other.org';
    const db = createLoginDb({
      users: new Map([
        [
          foreign,
          userRow({
            user_id: foreign,
            localpart: 'alice',
            password_hash: 'mockok:secret123',
          }),
        ],
      ]),
    });
    const env = envFor(db);
    const res = await request(
      env,
      '/_matrix/client/v3/login',
      jsonInit(
        'POST',
        passwordLoginBody({
          identifier: { type: 'm.id.user', user: foreign },
        }),
        ''
      )
    );
    expect(res.status).toBe(200);
    expect((res.body as { user_id: string }).user_id).toBe(foreign);
  });
});
