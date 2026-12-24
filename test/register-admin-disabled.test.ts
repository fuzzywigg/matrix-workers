/**
 * Regression for #471: admin registration disable must block POST /register.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';

vi.mock('../src/middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/auth')>();
  return {
    ...actual,
    requireAuth: () => {
      return async (
        c: { set: (k: string, v: unknown) => void },
        next: () => Promise<void>
      ) => {
        c.set('userId', '@admin:example.com');
        c.set('deviceId', 'ADMINDEV');
        await next();
      };
    },
  };
});

vi.mock('../src/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/crypto')>();
  return {
    ...actual,
    hashPassword: vi.fn(async (password: string) => `mockok:${password}`),
    hashToken: vi.fn(async (token: string) => `hash:${token}`),
  };
});

import login from '../src/api/login';
import admin from '../src/api/admin';

const SERVER = 'example.com';
const ADMIN = `@admin:${SERVER}`;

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

function mockKv() {
  const data: Record<string, string> = {};
  return {
    get: async (key: string, type?: string) => {
      const raw = data[key];
      if (raw == null) return null;
      if (type === 'json') return JSON.parse(raw);
      return raw;
    },
    put: async (key: string, value: string) => {
      data[key] = value;
    },
    delete: async (key: string) => {
      delete data[key];
    },
  } as unknown as KVNamespace;
}

function createAdminDO(registrationEnabled = true) {
  let config = { registration_enabled: registrationEnabled, updated_at: 0 };
  return {
    get config() {
      return config;
    },
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = typeof input === 'string' || input instanceof URL ? new Request(String(input), init) : input;
      const url = new URL(req.url);
      if (url.pathname !== '/config') {
        return new Response('not found', { status: 404 });
      }
      if (req.method === 'PUT') {
        const body = await req.json() as { registration_enabled?: boolean };
        if (typeof body.registration_enabled === 'boolean') {
          config = { registration_enabled: body.registration_enabled, updated_at: Date.now() };
        }
        return Response.json(config);
      }
      return Response.json(config);
    },
  };
}

function createDb() {
  const users = new Map<string, UserRow>();
  users.set(ADMIN, {
    user_id: ADMIN,
    localpart: 'admin',
    display_name: 'admin',
    avatar_url: null,
    password_hash: 'mockok:admin',
    is_guest: 0,
    is_deactivated: 0,
    admin: 1,
    created_at: 1,
  });

  return {
    users,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('FROM users WHERE user_id = ?')) {
                const user = users.get(args[0] as string);
                if (!user) return null;
                return {
                  user_id: user.user_id,
                  localpart: user.localpart,
                  display_name: user.display_name,
                  avatar_url: user.avatar_url,
                  is_guest: user.is_guest,
                  is_deactivated: user.is_deactivated,
                  admin: user.admin,
                  created_at: user.created_at,
                } as T;
              }
              if (sql.includes('FROM users WHERE localpart = ?')) {
                const user = [...users.values()].find((u) => u.localpart === args[0]);
                return (user ?? null) as T;
              }
              return null;
            },
            async run() {
              if (sql.includes('INSERT INTO users')) {
                const [userId, localpart, passwordHash, isGuest] = args as [
                  string,
                  string,
                  string | null,
                  number,
                ];
                users.set(userId, {
                  user_id: userId,
                  localpart,
                  display_name: localpart,
                  avatar_url: null,
                  password_hash: passwordHash,
                  is_guest: isGuest,
                  is_deactivated: 0,
                  admin: 0,
                  created_at: Date.now(),
                });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes('INSERT INTO devices') || sql.includes('INSERT INTO access_tokens')) {
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes('INSERT INTO admin_audit_log')) {
                return { success: true, meta: { changes: 1 } };
              }
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };
}

function envFor(
  db: ReturnType<typeof createDb>,
  adminDO: ReturnType<typeof createAdminDO>
): Env {
  return {
    DB: db as unknown as D1Database,
    SERVER_NAME: SERVER,
    SESSIONS: mockKv(),
    ADMIN: {
      idFromName: () => 'global',
      get: () => adminDO,
    },
  } as unknown as Env;
}

async function register(
  env: Env,
  body: Record<string, unknown>,
  path = '/_matrix/client/v3/register'
) {
  const res = await login.request(
    `http://localhost${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env
  );
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('POST /register respects admin registration_enabled (#471)', () => {
  it('rejects user registration with M_FORBIDDEN when registration is disabled', async () => {
    const db = createDb();
    const adminDO = createAdminDO(false);
    const env = envFor(db, adminDO);

    const res = await register(env, {
      username: 'newbie',
      password: 'Password1',
      auth: { type: 'm.login.dummy' },
    });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      errcode: 'M_FORBIDDEN',
      error: 'Registration is disabled',
    });
    expect(db.users.has(`@newbie:${SERVER}`)).toBe(false);

    const get = await admin.request(
      'http://localhost/admin/api/registration',
      { headers: { Authorization: 'Bearer admin-token' } },
      env
    );
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ enabled: false });
  });

  it('rejects guest registration when registration is disabled', async () => {
    const db = createDb();
    const env = envFor(db, createAdminDO(false));

    const res = await register(env, { device_id: 'GUESTDEV' }, '/_matrix/client/v3/register?kind=guest');

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errcode: 'M_FORBIDDEN' });
    expect([...db.users.values()].some((u) => u.is_guest === 1)).toBe(false);
  });

  it('allows registration after the admin flag is re-enabled', async () => {
    const db = createDb();
    const adminDO = createAdminDO(false);
    const env = envFor(db, adminDO);

    const blocked = await register(env, {
      username: 'newbie',
      password: 'Password1',
      auth: { type: 'm.login.dummy' },
    });
    expect(blocked.status).toBe(403);

    const put = await admin.request(
      'http://localhost/admin/api/registration',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token',
        },
        body: JSON.stringify({ enabled: true }),
      },
      env
    );
    expect(put.status).toBe(200);

    const get = await admin.request(
      'http://localhost/admin/api/registration',
      { headers: { Authorization: 'Bearer admin-token' } },
      env
    );
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ enabled: true });

    const allowed = await register(env, {
      username: 'newbie',
      password: 'Password1',
      auth: { type: 'm.login.dummy' },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body.user_id).toBe(`@newbie:${SERVER}`);
    expect(db.users.has(`@newbie:${SERVER}`)).toBe(true);
  });

  it('keeps the default enabled register flow when admin config is unset', async () => {
    const db = createDb();
    const env = envFor(db, createAdminDO(true));

    const res = await register(env, {
      username: 'newbie',
      password: 'Password1',
      auth: { type: 'm.login.dummy' },
    });

    expect(res.status).toBe(200);
    expect(res.body.user_id).toBe(`@newbie:${SERVER}`);
  });
});
