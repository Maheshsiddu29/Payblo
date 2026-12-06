import type { Pool } from "pg";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type ApiDeps, buildApp } from "./app.ts";
import {
  type ChainConfig,
  loadChainConfig,
  loadConfig,
  loadHcsConfig,
  loadPayoutConfig,
  loadPersistenceConfig,
} from "./config.ts";
import { createHcsTransport } from "./chain/hcs.ts";
import { createPool, runMigrations } from "./db.ts";
import { createVerifiedClient } from "./dex/client.ts";
import {
  type ChainDeps,
  type PayoutDeps,
  OBSERVE_INTERVAL_MS,
  PUBLISH_INTERVAL_MS,
  RECONCILE_INTERVAL_MS,
  buildHandlers,
  enqueueObservation,
  enqueuePublish,
  enqueueReconciliationTick,
} from "./handlers.ts";
import { createCashfreeClient, createCashfreeSimulator } from "./providers/cashfree.ts";
import { recoverOnStart, startWorker } from "./worker.ts";

/**
 * Opens a chain client for the configured vault, or reports there is none.
 *
 * The chain id is read from the endpoint rather than trusted from
 * configuration, so an RPC URL pointing at the wrong network is refused here
 * instead of producing an orders projection built from another chain's logs.
 *
 * Inputs: none. Reads CHAIN_RPC_URL, CHAIN_ID, VAULT_ADDRESS,
 * VAULT_START_BLOCK and CHAIN_CONFIRMATIONS from the environment.
 *
 * Returns:
 *   The chain dependencies, or null when no vault is configured.
 *
 * Errors:
 *   Error - If some chain settings are present but any is missing or invalid.
 *   ProtocolError INVALID_POLICY - If the endpoint serves another chain.
 */
async function openChain(): Promise<ChainDeps | null> {
  const config = loadChainConfig();
  if (config === null) return null;
  const client = await createVerifiedClient(config.rpcUrl, config.chainId);
  return { client, config };
}

/**
 * Opens EX04's payout dependencies, or reports there is none.
 *
 * Inputs:
 *   chainConfig - The vault's chain settings, already read for /readyz.
 *   Reused here rather than reloaded, so both reflect the same read of the
 *   environment. Reads COORDINATOR_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY,
 *   CASHFREE_MODE and, in sandbox mode, CASHFREE_BASE_URL,
 *   CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET from the environment.
 *
 * Returns:
 *   payout - The handlers' dependencies.
 *   webhookSecret - The secret sandbox webhooks are signed with, or null in
 *   simulator mode, which has no webhooks.
 *   Null when EX04 is not configured.
 *
 * Errors:
 *   Error - If some payout settings are present but any is missing or
 *   invalid, or if they are set without a vault configured at all: EX04 has
 *   nothing to relay against without one.
 */
function openPayout(
  chainConfig: ChainConfig | null,
): { payout: PayoutDeps; webhookSecret: string | null } | null {
  const payoutConfig = loadPayoutConfig();
  if (payoutConfig === null) return null;
  if (chainConfig === null) {
    throw new Error(
      "COORDINATOR_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY or a Cashfree setting is set, but no vault is configured (CHAIN_RPC_URL, CHAIN_ID, VAULT_ADDRESS, VAULT_START_BLOCK)",
    );
  }
  const coordinatorAccount = privateKeyToAccount(payoutConfig.coordinatorPrivateKey);
  const transport = http(chainConfig.rpcUrl);
  const cashfreeClient =
    payoutConfig.cashfree === null
      ? createCashfreeSimulator()
      : createCashfreeClient(payoutConfig.cashfree, fetch);
  return {
    payout: {
      walletClient: createWalletClient({ account: coordinatorAccount, transport }),
      publicClient: createPublicClient({ transport }),
      attestorPrivateKey: payoutConfig.attestorPrivateKey,
      attestorAddress: privateKeyToAccount(payoutConfig.attestorPrivateKey).address,
      cashfreeClient,
      chainId: chainConfig.chainId,
      vaultAddress: chainConfig.vaultAddress,
    },
    webhookSecret: payoutConfig.cashfree === null ? null : payoutConfig.cashfree.clientSecret,
  };
}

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
  let observeTimer: NodeJS.Timeout | undefined;
  let reconcileTimer: NodeJS.Timeout | undefined;
  let publishTimer: NodeJS.Timeout | undefined;

  try {
    const config = loadConfig();
    const deps = await openPersistence();
    pool = deps?.pool;

    // Read synchronously here, ahead of openChain's RPC-verified client, so
    // /readyz can report the observed vault even before that connection is
    // confirmed. openPayout is synchronous too: it only builds accounts from
    // keys already in the environment, so it carries the same reasoning.
    const chainConfig = loadChainConfig();
    const opened = openPayout(chainConfig);
    const payout = opened === null ? null : opened.payout;
    app = buildApp({
      logger: true,
      deps:
        deps === null
          ? undefined
          : {
              ...deps,
              chain:
                chainConfig === null
                  ? undefined
                  : { chainId: chainConfig.chainId, vaultAddress: chainConfig.vaultAddress },
              payout:
                opened === null
                  ? undefined
                  : {
                      ...opened.payout,
                      provider: opened.payout.cashfreeClient.provider,
                      webhookSecret: opened.webhookSecret,
                    },
            },
    });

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
      const chain = await openChain();
      if (chain === null) {
        app.log.warn(
          "No vault configured. OBSERVE_ORDER has no handler, so observation jobs will fail rather than appear to succeed.",
        );
      } else {
        app.log.info(
          {
            chainId: chain.config.chainId.toString(),
            vaultAddress: chain.config.vaultAddress,
            startBlock: chain.config.startBlock.toString(),
          },
          "Observing vault logs",
        );
      }

      if (payout === null) {
        app.log.warn(
          "No payout provider configured. START_PAYOUT and RECONCILE_ATTEMPT have no handler, so those jobs will fail rather than appear to succeed.",
        );
      } else {
        app.log.info(
          {
            vaultAddress: payout.vaultAddress,
            attestorAddress: payout.attestorAddress,
            provider: payout.cashfreeClient.provider,
          },
          payout.cashfreeClient.provider === "cashfree-simulator"
            ? "Relaying payouts through the Cashfree SIMULATOR: no sandbox call is made and its evidence is labeled cashfree-simulator"
            : "Relaying payouts through the Cashfree sandbox",
        );
      }

      const hcsConfig = loadHcsConfig();
      const hcs = hcsConfig === null ? null : createHcsTransport(hcsConfig);
      if (hcsConfig === null) {
        app.log.warn(
          "No HCS operator or topic configured. PUBLISH_RECEIPT has no handler; outbox receipts stay PENDING until one is.",
        );
      } else {
        app.log.info({ topicId: hcsConfig.topicId }, "Publishing outbox receipts to HCS on Hedera testnet");
      }

      worker = startWorker({ ...deps, handlers: buildHandlers(chain, payout, hcs) }, 500, (tick) => {
        if (tick.outcome === "failed" || tick.outcome === "error") {
          app?.log.warn(tick, "Worker pass did not succeed");
        }
      });

      if (chain !== null) {
        // Observation is polling: an order reaches the vault's logs after the
        // intent was created, and its later events arrive later still, so
        // nothing per-order can trigger it. The ticker only queues a job; the
        // worker runs it, and the dedupe key keeps repeats to one job per
        // interval even across a restart or a second process.
        const chainDeps = chain;
        const pollPool = deps.pool;
        observeTimer = setInterval(() => {
          void enqueueObservation(pollPool, chainDeps.config, Date.now()).catch(
            (error: unknown) => {
              app?.log.warn({ error: String(error) }, "Could not queue an observation job");
            },
          );
        }, OBSERVE_INTERVAL_MS);
        // Do not hold the process open on this timer alone.
        observeTimer.unref();
      }

      if (payout !== null) {
        // Same reasoning as the observer's ticker: nothing pushes a Cashfree
        // status change here, so a scheduler has to ask.
        const pollPool = deps.pool;
        reconcileTimer = setInterval(() => {
          void enqueueReconciliationTick(pollPool, Date.now()).catch((error: unknown) => {
            app?.log.warn({ error: String(error) }, "Could not queue a reconciliation job");
          });
        }, RECONCILE_INTERVAL_MS);
        reconcileTimer.unref();
      }

      if (hcs !== null) {
        const pollPool = deps.pool;
        publishTimer = setInterval(() => {
          void enqueuePublish(pollPool, Date.now()).catch((error: unknown) => {
            app?.log.warn({ error: String(error) }, "Could not queue a publish job");
          });
        }, PUBLISH_INTERVAL_MS);
        publishTimer.unref();
      }
    }

    await app.listen({ host: config.host, port: config.port });

    const shutdown = async (signal: string): Promise<void> => {
      app?.log.info({ signal }, "Shutting down");
      try {
        // Stop queueing new work before draining, so the worker is not handed
        // a fresh job while it is finishing the one it holds.
        if (observeTimer !== undefined) clearInterval(observeTimer);
        if (reconcileTimer !== undefined) clearInterval(reconcileTimer);
        if (publishTimer !== undefined) clearInterval(publishTimer);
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
