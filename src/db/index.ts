import { readdirSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

/** The few database operations the app needs. Both Postgres and embedded PGlite implement it. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Which database this is, for the instance page. */
  readonly kind: "Postgres" | "Embedded";
  /** Runs fn in one transaction. Rolls back if fn throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Runs a script with many statements and no parameters. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

class PostgresDb implements Db {
  readonly kind = "Postgres" as const;
  constructor(private pool: pg.Pool) {}
  async query<T>(sql: string, params: unknown[] = []) {
    return (await this.pool.query(sql, params)).rows as T[];
  }
  async exec(sql: string) {
    await this.pool.query(sql);
  }
  async tx<T>(fn: (q: Queryable) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const out = await fn({
        query: async <R>(sql: string, params: unknown[] = []) =>
          (await client.query(sql, params)).rows as R[],
      });
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }
  close() {
    return this.pool.end();
  }
}

class EmbeddedDb implements Db {
  readonly kind = "Embedded" as const;
  /** PGlite runs one query at a time; a queue keeps transactions from interleaving. */
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private lite: PGlite) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }
  query<T>(sql: string, params: unknown[] = []) {
    return this.serial(async () => (await this.lite.query<T>(sql, params)).rows);
  }
  exec(sql: string) {
    return this.serial(async () => {
      await this.lite.exec(sql);
    });
  }
  tx<T>(fn: (q: Queryable) => Promise<T>) {
    return this.serial(() =>
      this.lite.transaction(async (t) =>
        fn({ query: async <R>(sql: string, params: unknown[] = []) => (await t.query<R>(sql, params)).rows }),
      ),
    );
  }
  close() {
    return this.lite.close();
  }
}

export async function openDb(opts: { databaseUrl?: string; dataDir?: string; inMemory?: boolean }): Promise<Db> {
  let db: Db;
  if (opts.databaseUrl) {
    db = new PostgresDb(new pg.Pool({ connectionString: opts.databaseUrl }));
  } else if (opts.inMemory) {
    db = new EmbeddedDb(await PGlite.create());
  } else {
    const dir = join(opts.dataDir ?? "./data", "pg");
    mkdirSync(dir, { recursive: true });
    db = new EmbeddedDb(await PGlite.create(dir));
  }
  await migrate(db);
  return db;
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export async function migrate(db: Db) {
  await db.exec(
    "create table if not exists schema_migration (name text primary key, applied_at timestamptz not null default now())",
  );
  const done = new Set((await db.query<{ name: string }>("select name from schema_migration")).map((r) => r.name));
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    await db.exec(`begin;\n${sql}\ninsert into schema_migration (name) values ('${file}');\ncommit;`);
  }
}
