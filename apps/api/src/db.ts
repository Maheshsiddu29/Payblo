import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import type { Pool, PoolClient } from "pg";

const { Pool: PgPool } = pg;

/** Where the ordered .sql files live, relative to this module. */
const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

/**
 * Advisory lock id for schema migration. Two API processes starting at the
 * same time must not apply the same file twice.
 */
const MIGRATION_LOCK_ID = 8_741_221;

/**
 * Raised when the database is unreachable or a statement fails.
 *
 * This is deliberately distinct from ProtocolError in packages/shared: a
 * protocol rejection means the request was invalid, while this means the
 * infrastructure did not answer. Callers must not convert one into the other.
 *
 * Inputs:
 *   message - What failed. Must not include a connection string or a secret.
 *   cause - The underlying driver error, kept for logs.
 *
 * Returns:
 *   An Error named DatabaseError.
 *
 * Errors: None.
 */
export class DatabaseError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "DatabaseError";
  }
}

/**
 * Opens a connection pool. No query is sent until the pool is first used.
 *
 * Inputs:
 *   databaseUrl - PostgreSQL connection string. Never logged.
 *   maxConnections - Upper bound on pooled connections. Defaults to 10.
 *   searchPath - Schema every connection uses. Omit for the server default.
 *   The test suite passes a schema of its own so a run cannot touch tables it
 *   did not create.
 *
 * Returns:
 *   A pool the caller must close with pool.end().
 *
 * Errors:
 *   Error - If searchPath is not a plain identifier. It is interpolated into a
 *   connection option rather than bound as a parameter, so it is checked here.
 */
export function createPool(
  databaseUrl: string,
  maxConnections = 10,
  searchPath?: string,
): Pool {
  if (searchPath !== undefined && !/^[a-z_][a-z0-9_]*$/.test(searchPath)) {
    throw new Error("searchPath must be a lowercase identifier");
  }
  return new PgPool({
    connectionString: databaseUrl,
    max: maxConnections,
    ...(searchPath === undefined ? {} : { options: `-c search_path=${searchPath}` }),
    // A stuck connection must not hold a worker forever.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

/**
 * Confirms the database answers a trivial query.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   true when the query succeeded.
 *
 * Errors:
 *   DatabaseError - If the database did not answer.
 */
export async function pingDatabase(pool: Pool): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (error) {
    throw new DatabaseError("Database did not answer", error);
  }
}

/**
 * Runs a callback inside one transaction and commits only if it returns.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   work - Receives a client bound to the open transaction. Every statement
 *   the callback runs must use that client, or it will not be in the
 *   transaction.
 *
 * Returns:
 *   Whatever the callback returned.
 *
 * Errors:
 *   DatabaseError - If a connection could not be acquired, or if the rollback
 *   itself failed. An error thrown by the callback is rolled back and
 *   re-thrown unchanged, so a ProtocolError stays a ProtocolError.
 */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw new DatabaseError("Could not acquire a database connection", error);
  }

  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      throw new DatabaseError("Rollback failed after an error", rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Lists the migration file names in the order they must be applied.
 *
 * Inputs: none. Reads the migrations directory beside this module.
 *
 * Returns:
 *   File names sorted by their numeric prefix.
 *
 * Errors:
 *   DatabaseError - If the migrations directory cannot be read.
 */
async function listMigrationFiles(): Promise<string[]> {
  try {
    const entries = await readdir(MIGRATIONS_DIR);
    return entries.filter((name) => name.endsWith(".sql")).sort();
  } catch (error) {
    throw new DatabaseError("Could not read the migrations directory", error);
  }
}

/**
 * Applies every migration that has not been recorded yet.
 *
 * Each file runs inside its own transaction together with the row that
 * records it, so a failure leaves neither a half-applied schema nor a
 * recorded migration. A session advisory lock serializes concurrent starts.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   The names of the migrations applied by this call. Empty when the schema
 *   was already current.
 *
 * Errors:
 *   DatabaseError - If the lock could not be taken or a migration failed. The
 *   failing file name is included; the SQL text is not.
 */
export async function runMigrations(pool: Pool): Promise<string[]> {
  const files = await listMigrationFiles();
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw new DatabaseError("Could not acquire a connection for migration", error);
  }

  const applied: string[] = [];
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       TEXT        PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);

    for (const name of files) {
      const existing = await client.query(
        "SELECT 1 FROM schema_migrations WHERE name = $1",
        [name],
      );
      if (existing.rowCount !== 0) {
        continue;
      }

      const sql = await readFile(join(MIGRATIONS_DIR, name), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new DatabaseError(`Migration ${name} failed`, error);
      }
    }
    return applied;
  } catch (error) {
    if (error instanceof DatabaseError) {
      throw error;
    }
    throw new DatabaseError("Migration could not run", error);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
    } catch {
      // The lock is released when the session ends, so a failure here cannot
      // strand the schema. Nothing to recover.
    }
    client.release();
  }
}

/**
 * Reports whether the schema is current, for the readiness probe.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   ready - True when the database answers and no migration is outstanding.
 *   pendingMigrations - Names still to apply.
 *
 * Errors:
 *   DatabaseError - If the database did not answer.
 */
export async function checkSchemaCurrent(
  pool: Pool,
): Promise<{ ready: boolean; pendingMigrations: string[] }> {
  const files = await listMigrationFiles();
  let appliedNames: string[];
  try {
    const result = await pool.query<{ name: string }>("SELECT name FROM schema_migrations");
    appliedNames = result.rows.map((row) => row.name);
  } catch (error) {
    throw new DatabaseError("Could not read applied migrations", error);
  }

  const pendingMigrations = files.filter((name) => !appliedNames.includes(name));
  return { ready: pendingMigrations.length === 0, pendingMigrations };
}

/**
 * Takes a transaction-scoped advisory lock for one owner.
 *
 * Daily spend is checked and then written in the same transaction. Without
 * this lock two concurrent requests could each read a spend total that leaves
 * room, and both commit, pushing the owner over the cap.
 *
 * Inputs:
 *   client - Client inside an open transaction.
 *   ownerId - Authenticated owner the lock applies to.
 *
 * Returns: nothing. The lock releases when the transaction ends.
 *
 * Errors:
 *   DatabaseError - If the lock could not be taken.
 */
export async function lockOwner(client: PoolClient, ownerId: string): Promise<void> {
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ownerId]);
  } catch (error) {
    throw new DatabaseError("Could not lock the owner for a spend check", error);
  }
}
