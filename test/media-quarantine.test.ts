/**
 * Regression coverage for GitHub #469: quarantined media must not be downloadable.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';

vi.mock('../src/middleware/auth', () => ({
  requireAuth: () => {
    return async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      c.set('userId', '@admin:example.com');
      c.set('deviceId', 'ADMINDEVICE');
      await next();
    };
  },
}));

vi.mock('../src/middleware/federation-auth', () => ({
  requireFederationAuth: () => {
    return async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      c.set('federationOrigin', 'remote.example.com');
      await next();
    };
  },
  optionalFederationAuth: () => {
    return async (_c: unknown, next: () => Promise<void>) => {
      await next();
    };
  },
}));

import mediaApp, { isMediaQuarantined } from '../src/api/media';
import federationApp from '../src/api/federation';
import adminApp from '../src/api/admin';

const SERVER = 'example.com';
const MEDIA_ID = 'quarantine-media-1';
const ADMIN = '@admin:example.com';

type MediaRow = {
  media_id: string;
  content_type: string;
  filename: string | null;
  quarantined: number;
};

type UserRow = {
  user_id: string;
  localpart: string;
  display_name: string | null;
  avatar_url: string | null;
  is_guest: number;
  is_deactivated: number;
  admin: number;
  created_at: number;
};

function createDb(opts: { media?: MediaRow[]; users?: UserRow[] } = {}) {
  const media = opts.media ? opts.media.map((row) => ({ ...row })) : [];
  const users = opts.users ? [...opts.users] : [];

  return {
    media,
    users,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes('SELECT content_type, filename, quarantined FROM media WHERE media_id = ?')) {
                const mediaId = args[0] as string;
                const row = media.find((r) => r.media_id === mediaId);
                if (!row) return null;
                return {
                  content_type: row.content_type,
                  filename: row.filename,
                  quarantined: row.quarantined,
                } as T;
              }

              if (sql.includes('FROM users WHERE user_id = ?')) {
                const userId = args[0] as string;
                return (users.find((u) => u.user_id === userId) ?? null) as T;
              }

              return null;
            },
            async run() {
              if (sql.includes('UPDATE media SET quarantined = 1')) {
                const mediaId = args[0] as string;
                const row = media.find((r) => r.media_id === mediaId);
                if (row) row.quarantined = 1;
                return { success: true, meta: { changes: row ? 1 : 0, last_row_id: 0 } };
              }
              return { success: true, meta: { changes: 0, last_row_id: 0 } };
            },
            async all<T>() {
              return { results: [] as T[] };
            },
          };
        },
      };
    },
  };
}

function createBucket(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    store,
    async get(key: string) {
      const body = store.get(key);
      return body === undefined ? null : { body };
    },
    async put() {
      return;
    },
  };
}

function envFor(db: ReturnType<typeof createDb>, media: ReturnType<typeof createBucket>): Env {
  return {
    DB: db as unknown as D1Database,
    MEDIA: media as unknown as R2Bucket,
    SERVER_NAME: SERVER,
    SERVER_VERSION: 'test',
  } as unknown as Env;
}

function seedMedia(quarantined: number): {
  db: ReturnType<typeof createDb>;
  media: ReturnType<typeof createBucket>;
  env: Env;
} {
  const db = createDb({
    media: [
      {
        media_id: MEDIA_ID,
        content_type: 'image/png',
        filename: 'shot.png',
        quarantined,
      },
    ],
    users: [
      {
        user_id: ADMIN,
        localpart: 'admin',
        display_name: 'Admin',
        avatar_url: null,
        is_guest: 0,
        is_deactivated: 0,
        admin: 1,
        created_at: 1,
      },
    ],
  });
  const media = createBucket({
    [MEDIA_ID]: 'IMAGEDATA',
    [`thumb_${MEDIA_ID}_96x96_scale`]: 'THUMBJPEG',
  });
  return { db, media, env: envFor(db, media) };
}

async function readJson(res: Response): Promise<unknown> {
  return res.json();
}

const DOWNLOAD_PATHS = [
  `/_matrix/media/v3/download/${SERVER}/${MEDIA_ID}`,
  `/_matrix/media/v3/download/${SERVER}/${MEDIA_ID}/shot.png`,
  `/_matrix/client/v1/media/download/${SERVER}/${MEDIA_ID}`,
  `/_matrix/client/v1/media/download/${SERVER}/${MEDIA_ID}/shot.png`,
];

const THUMBNAIL_PATHS = [
  `/_matrix/media/v3/thumbnail/${SERVER}/${MEDIA_ID}?width=96&height=96&method=scale`,
  `/_matrix/client/v1/media/thumbnail/${SERVER}/${MEDIA_ID}?width=96&height=96&method=scale`,
];

describe('isMediaQuarantined', () => {
  it('treats only quarantined = 1 as blocked', () => {
    expect(isMediaQuarantined({ quarantined: 1 })).toBe(true);
    expect(isMediaQuarantined({ quarantined: 0 })).toBe(false);
    expect(isMediaQuarantined({ quarantined: null })).toBe(false);
    expect(isMediaQuarantined(null)).toBe(false);
  });
});

describe('quarantined media download and thumbnail refusal', () => {
  it('serves non-quarantined media on local download and thumbnail routes', async () => {
    const { env } = seedMedia(0);

    for (const path of DOWNLOAD_PATHS) {
      const res = await mediaApp.request(`http://localhost${path}`, {}, env);
      expect(res.status, path).toBe(200);
      expect(await res.text()).toBe('IMAGEDATA');
    }

    for (const path of THUMBNAIL_PATHS) {
      const res = await mediaApp.request(`http://localhost${path}`, {}, env);
      expect(res.status, path).toBe(200);
      expect(await res.text()).toBe('THUMBJPEG');
    }
  });

  it('refuses quarantined media on every local download and thumbnail route', async () => {
    const { env } = seedMedia(1);

    for (const path of [...DOWNLOAD_PATHS, ...THUMBNAIL_PATHS]) {
      const res = await mediaApp.request(`http://localhost${path}`, {}, env);
      expect(res.status, path).toBe(404);
      expect(await readJson(res)).toEqual({
        errcode: 'M_NOT_FOUND',
        error: 'Media not found',
      });
    }
  });

  it('refuses quarantined media on federation download and thumbnail routes', async () => {
    const { env } = seedMedia(1);

    const download = await federationApp.request(
      `http://localhost/_matrix/federation/v1/media/download/${MEDIA_ID}`,
      {},
      env
    );
    expect(download.status).toBe(404);
    expect(await readJson(download)).toEqual({
      errcode: 'M_NOT_FOUND',
      error: 'Media not found',
    });

    const thumbnail = await federationApp.request(
      `http://localhost/_matrix/federation/v1/media/thumbnail/${MEDIA_ID}?width=96&height=96&method=scale`,
      {},
      env
    );
    expect(thumbnail.status).toBe(404);
    expect(await readJson(thumbnail)).toEqual({
      errcode: 'M_NOT_FOUND',
      error: 'Media not found',
    });
  });

  it('serves non-quarantined media over federation', async () => {
    const { env } = seedMedia(0);

    const download = await federationApp.request(
      `http://localhost/_matrix/federation/v1/media/download/${MEDIA_ID}`,
      {},
      env
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('IMAGEDATA');

    const thumbnail = await federationApp.request(
      `http://localhost/_matrix/federation/v1/media/thumbnail/${MEDIA_ID}?width=96&height=96&method=scale`,
      {},
      env
    );
    expect(thumbnail.status).toBe(200);
    expect(await thumbnail.text()).toBe('THUMBJPEG');
  });

  it('admin quarantine sets the flag and subsequent downloads return not found', async () => {
    const { db, env } = seedMedia(0);

    const before = await mediaApp.request(
      `http://localhost/_matrix/media/v3/download/${SERVER}/${MEDIA_ID}`,
      {},
      env
    );
    expect(before.status).toBe(200);

    const quarantine = await adminApp.request(
      `http://localhost/admin/api/media/${MEDIA_ID}/quarantine`,
      { method: 'POST' },
      env
    );
    expect(quarantine.status).toBe(200);
    expect(await readJson(quarantine)).toEqual({ success: true });
    expect(db.media[0].quarantined).toBe(1);

    const afterDownload = await mediaApp.request(
      `http://localhost/_matrix/media/v3/download/${SERVER}/${MEDIA_ID}`,
      {},
      env
    );
    expect(afterDownload.status).toBe(404);
    expect(await readJson(afterDownload)).toEqual({
      errcode: 'M_NOT_FOUND',
      error: 'Media not found',
    });

    const afterThumb = await mediaApp.request(
      `http://localhost/_matrix/media/v3/thumbnail/${SERVER}/${MEDIA_ID}`,
      {},
      env
    );
    expect(afterThumb.status).toBe(404);
    expect(await readJson(afterThumb)).toEqual({
      errcode: 'M_NOT_FOUND',
      error: 'Media not found',
    });
  });
});
