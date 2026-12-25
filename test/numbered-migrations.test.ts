/**
 * Fresh-DB numbered migration sequence for GitHub issue #470.
 *
 * The documented operator path must apply schema.sql plus numbered
 * migrations through 019_admin_audit_log.sql. A naive ls/sort loop fails
 * because leftover 017_room_memberships_unique.sql and 018 both ADD COLUMN
 * account_data.version.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT, 'migrations');
const LEFTOVER_DUPLICATE = '017_room_memberships_unique.sql';
const CANONICAL_018 = '018_room_memberships_unique.sql';
const AUDIT_LOG_019 = '019_admin_audit_log.sql';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function numberedMigrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^0.*\.sql$/.test(name))
    .sort();
}

function documentedMigrationFiles(args: string[] = []): string[] {
  const listed = execFileSync('bash', ['scripts/plan-numbered-migrations.sh', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return listed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^migrations\//, ''));
}

function openFreshDb(): { db: DatabaseSync; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tuwunel-migrations-'));
  tempDirs.push(dir);
  const path = join(dir, 'fresh.db');
  const db = new DatabaseSync(path);
  return { db, path };
}

function applySqlFile(db: DatabaseSync, relativePath: string): void {
  const sql = readFileSync(join(ROOT, relativePath), 'utf8');
  db.exec(sql);
}

function columnNames(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { name: string } | undefined;
  return row?.name === table;
}

describe('documented numbered D1 migrations (#470)', () => {
  it('lists every numbered migration except leftover 017_room_memberships_unique.sql', () => {
    const onDisk = numberedMigrationFiles();
    const documented = documentedMigrationFiles();

    expect(onDisk).toContain(LEFTOVER_DUPLICATE);
    expect(onDisk).toContain(CANONICAL_018);
    expect(onDisk).toContain(AUDIT_LOG_019);
    expect(documented).toEqual(onDisk.filter((name) => name !== LEFTOVER_DUPLICATE));
    expect(documented.at(-1)).toBe(AUDIT_LOG_019);
  });

  it('reproduces the naive ls/sort loop failure at 018', () => {
    const { db } = openFreshDb();
    applySqlFile(db, 'migrations/schema.sql');

    let failedAt: string | undefined;
    let failure: unknown;
    for (const name of numberedMigrationFiles()) {
      try {
        applySqlFile(db, `migrations/${name}`);
      } catch (err) {
        failedAt = name;
        failure = err;
        break;
      }
    }

    expect(failedAt).toBe(CANONICAL_018);
    expect(String(failure)).toMatch(/duplicate column name: version/i);
    expect(tableExists(db, 'admin_audit_log')).toBe(false);
    db.close();
  });

  it('applies schema.sql and the documented sequence through 019 on a fresh SQLite DB', () => {
    const { db } = openFreshDb();
    applySqlFile(db, 'migrations/schema.sql');

    for (const name of documentedMigrationFiles()) {
      applySqlFile(db, `migrations/${name}`);
    }

    expect(columnNames(db, 'account_data')).toContain('version');
    expect(tableExists(db, 'admin_audit_log')).toBe(true);
    expect(tableExists(db, 'events_fts')).toBe(true);
    db.close();
  });

  it('lets a database that already applied leftover 017 skip replay and still apply 019', () => {
    const { db } = openFreshDb();
    applySqlFile(db, 'migrations/schema.sql');

    for (const name of numberedMigrationFiles()) {
      if (name === CANONICAL_018 || name === AUDIT_LOG_019) {
        continue;
      }
      applySqlFile(db, `migrations/${name}`);
    }

    expect(columnNames(db, 'account_data')).toContain('version');
    expect(columnNames(db, 'server_keys')).toContain('private_key_jwk');
    expect(tableExists(db, 'admin_audit_log')).toBe(false);

    expect(() => applySqlFile(db, 'migrations/007_secure_server_keys.sql')).toThrow(
      /duplicate column name: private_key_jwk/i,
    );

    const remaining = documentedMigrationFiles(['--version-exists']);
    expect(remaining).toEqual([AUDIT_LOG_019]);
    for (const name of remaining) {
      applySqlFile(db, `migrations/${name}`);
    }

    expect(columnNames(db, 'account_data')).toContain('version');
    expect(tableExists(db, 'admin_audit_log')).toBe(true);
    db.close();
  });
});
