import type { Pool } from "pg";
import { type ApiDeps, buildApp } from "./app.ts";
import { loadConfig, loadPersistenceConfig } from "./config.ts";
import { createPool, runMigrations } from "./db.ts";
import type { JobHandler } from "./worker.ts";
import { recoverOnStart, startWorker } from "./worker.ts";

/**
 * Handlers this process knows how to run.
 *
 * It is deliberately empty. Every job kind reaches a chain or a payout
 * provider, and those clients are EX02 and EX04. A job with no handler is
 * recorded as failed with that reason rather than being silently dropped or
 * treated as done.
 */
const HANDLERS: Readonly<Record<string, JobHandler>> = {};

/**
 * Opens the database, applies migrations and reports what the API may serve.
 *
 * Inputs: none. Reads DATABASE_URL and the other persistence settings from
 * the environment.
 *
 * Returns:
 *   The dependencies for the persistent routes, or null when DATABASE_URL is
 *   not set. Null means the process serves liveness and readiness only.
 *
 * Errors:
 *   Error - If DATABASE_URL is set but another required setting is missing or
 *   invalid.
 *   DatabaseError - If the database is unreachable or a migration failed.
 */
async function openPersistence(): Promise<ApiDeps | null> {
  if ((process.env.DATABASE_URL ?? "").trim().length === 0) {
    return null;
  }

  const config = loadPersistenceConfig();
  const pool = createPool(config.databaseUrl);
  try {
    await runMigrations(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return { pool, config };
}

/**
 * Binds the API, starts the worker and leaves the process running.
 *
 * The API and the worker share one process and one pool, because EX06 deploys
 * a single always-on service. SIGTERM stops the worker before the server, so
 * a claimed job is not abandoned mid-flight when the platform recycles the
 * container.
 *
 * Inputs: none. Reads HOST, PORT and the persistence settings from the
 * environment.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - If configuration is invalid, a migration failed, or the address is
 *   already in use. The process exits with status 1 after the failure is
 *   logged. The connection string is never logged.
 */
async function start(): Promise<void> {
  let app: ReturnType<typeof buildApp> | undefined;
  let pool: Pool | undefined;
  let worker: { stop: () => Promise<void> } | undefined;

  try {
    const config = loadConfig();
    const deps = await openPersistence();
    pool = deps?.pool;

    app = buildApp({ logger: true, deps: deps ?? undefined });

    if (deps === null) {
      app.log.warn(
        "DATABASE_URL is not set. Serving /healthz and /readyz only; POST /intents and GET /orders/:id are not registered.",
      );
    } else {
      const recovered = await recoverOnStart(deps.pool);
      app.log.info(
        { returnedToPending: recovered.returnedToPending, quarantined: recovered.quarantined },
        "Recovered jobs stranded by a previous process",
      );
      worker = startWorker({ ...deps, handlers: HANDLERS }, 500, (tick) => {
        if (tick.outcome === "failed" || tick.outcome === "error") {
          app?.log.warn(tick, "Worker pass did not succeed");
        }
      });
    }

    await app.listen({ host: config.host, port: config.port });

    const shutdown = async (signal: string): Promise<void> => {
      app?.log.info({ signal }, "Shutting down");
      try {
        await worker?.stop();
        await app?.close();
        await pool?.end();
      } catch (error) {
        app?.log.error(error);
      }
      process.exit(0);
    };

    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
  } catch (error) {
    if (app) {
      app.log.error(error);
    } else {
      console.error(error);
    }
    try {
      await worker?.stop();
      await pool?.end();
    } catch {
      // Already failing. Nothing further to recover.
    }
    process.exit(1);
  }
}

void start();
