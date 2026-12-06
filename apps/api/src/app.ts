import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Address } from "@payblo/shared";
import { ProtocolError, amountToDecimalString } from "@payblo/shared";
import { RateLimiter, authenticate } from "./auth.ts";
import { peekCursor } from "./chain/observer.ts";
import type { ApiCaller, PersistenceConfig } from "./config.ts";
import { DatabaseError, checkSchemaCurrent } from "./db.ts";
import { IdempotencyConflictError, type IntentRequest, createIntent } from "./intents.ts";
import { countJobsByState } from "./jobs.ts";
import { countUnresolvedObservations, readOrderView } from "./orders.ts";

export type HealthResponse = {
  status: "ok";
};

/** What the persistent routes need. Absent when the API runs without a database. */
export type ApiDeps = {
  pool: Pool;
  config: PersistenceConfig;
  /**
   * Vault the chain observer is reading, for readiness reporting only.
   * Absent when no vault is configured, exactly as openChain reports in
   * server.ts.
   */
  chain?: { chainId: bigint; vaultAddress: Address };
};

/** A request body larger than this is rejected before it is parsed. */
const BODY_LIMIT_BYTES = 16 * 1024;

/**
 * Reports that this API process can serve HTTP.
 *
 * Inputs: none.
 *
 * Returns:
 *   status - "ok". This does not check a database or a chain.
 *
 * Errors: None.
 */
function healthz(): HealthResponse {
  return { status: "ok" };
}

/**
 * Turns an error into a status code and a safe body.
 *
 * A validation failure and an infrastructure failure never share a code: a
 * ProtocolError is the caller's to fix and carries its protocol code, while a
 * DatabaseError is ours and says nothing about the connection. Anything
 * unrecognized becomes a bare 500 so an internal message cannot leak.
 *
 * Inputs:
 *   error - Whatever the route threw.
 *
 * Returns:
 *   statusCode - HTTP status to send.
 *   body - Response body with a stable error code.
 *
 * Errors: None.
 */
function toErrorResponse(error: unknown): {
  statusCode: number;
  body: { error: string; message: string };
} {
  if (error instanceof ProtocolError) {
    return { statusCode: 422, body: { error: error.code, message: error.message } };
  }
  if (error instanceof IdempotencyConflictError) {
    return {
      statusCode: 409,
      body: { error: "IDEMPOTENCY_CONFLICT", message: error.message },
    };
  }
  if (error instanceof DatabaseError) {
    return {
      statusCode: 503,
      body: { error: "DATABASE_UNAVAILABLE", message: "The database is unavailable" },
    };
  }
  return {
    statusCode: 500,
    body: { error: "INTERNAL", message: "The request could not be completed" },
  };
}

/**
 * Authenticates a request and charges it against the owner's rate limit.
 *
 * Inputs:
 *   deps - Pool and settings for the persistent routes.
 *   limiter - Shared rate limiter for this process.
 *   request - Incoming request.
 *   reply - Reply used to send 401 or 429.
 *
 * Returns:
 *   The caller, or null when a response has already been sent.
 *
 * Errors: None.
 */
function admit(
  deps: ApiDeps,
  limiter: RateLimiter,
  request: FastifyRequest,
  reply: FastifyReply,
): ApiCaller | null {
  const caller = authenticate(deps.config, request.headers.authorization);
  if (caller === null) {
    void reply.code(401).send({ error: "UNAUTHORIZED", message: "A bearer token is required" });
    return null;
  }

  const decision = limiter.take(caller.ownerId, Date.now());
  if (!decision.allowed) {
    void reply
      .code(429)
      .header("retry-after", String(decision.retryAfterSeconds))
      .send({ error: "RATE_LIMITED", message: "Too many requests for this owner" });
    return null;
  }

  return caller;
}

/**
 * Builds the API without opening a port.
 *
 * Inputs:
 *   options.logger - When true, Fastify writes request logs.
 *   options.deps - Pool, settings, and optionally the vault being observed.
 *   When omitted, only GET /healthz and GET /readyz are registered and
 *   readiness reports that no database is configured. The persistent routes
 *   are not served at all, so they cannot answer with a fake success. When
 *   deps.chain is also given, a ready response includes the observer's last
 *   scanned block and when it last advanced, alongside the count of logs
 *   recorded to unresolved_observations, so a caller can see observer lag and
 *   unresolved reconciliation work without querying the database directly.
 *
 * Returns:
 *   A Fastify instance with the routes its dependencies allow.
 *
 * Errors: None.
 */
export function buildApp(
  options: { logger?: boolean; deps?: ApiDeps } = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: BODY_LIMIT_BYTES,
  });
  const deps = options.deps;

  app.get("/healthz", healthz);

  app.get("/readyz", async (_request, reply) => {
    if (deps === undefined) {
      return reply
        .code(503)
        .send({ status: "not_ready", reason: "No database is configured" });
    }
    try {
      const schema = await checkSchemaCurrent(deps.pool);
      if (!schema.ready) {
        return reply.code(503).send({
          status: "not_ready",
          reason: "Migrations are outstanding",
          pendingMigrations: schema.pendingMigrations,
        });
      }
      const unresolvedObservations = await countUnresolvedObservations(deps.pool);
      const cursor =
        deps.chain === undefined
          ? null
          : await peekCursor(deps.pool, deps.chain.chainId, deps.chain.vaultAddress);
      return reply.code(200).send({
        status: "ready",
        jobs: await countJobsByState(deps.pool),
        unresolvedObservations,
        observer:
          deps.chain === undefined
            ? null
            : {
                chainId: deps.chain.chainId.toString(),
                vaultAddress: deps.chain.vaultAddress,
                lastScannedBlock: cursor === null ? null : cursor.lastScannedBlock.toString(),
                lastAdvancedAt: cursor === null ? null : cursor.updatedAt.toISOString(),
              },
      });
    } catch {
      // The reason is deliberately generic. A probe must not publish the
      // database host or the driver's message.
      return reply
        .code(503)
        .send({ status: "not_ready", reason: "The database is unavailable" });
    }
  });

  if (deps === undefined) {
    return app;
  }

  const limiter = new RateLimiter(deps.config.rateLimitPerMinute);

  app.post("/intents", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) {
      return reply;
    }

    const body = request.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return reply
        .code(400)
        .send({ error: "INVALID_BODY", message: "A JSON object is required" });
    }

    try {
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      const { record, replayed } = await createIntent(
        deps.pool,
        deps.config,
        caller,
        body as IntentRequest,
        nowSeconds,
      );
      // A replay is 200 and a first write is 201, so a client can tell whether
      // its retry created anything without authorizing a second payout.
      return reply.code(replayed ? 200 : 201).send({
        intentId: record.intentId,
        orderId: record.orderId,
        state: record.state,
        recipientCommitment: record.recipientCommitment,
        settlementAsset: record.settlementAsset,
        maxDebitUsdc: amountToDecimalString(record.maxDebitUsdc),
        maxFeeUsdc: amountToDecimalString(record.maxFeeUsdc),
        minInrPaise: amountToDecimalString(record.minInrPaise),
        riskPreference: record.riskPreference,
        deadlineSeconds: amountToDecimalString(record.deadlineSeconds),
        replayed,
      });
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) {
        request.log.error(error);
      }
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  app.get("/orders/:id", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) {
      return reply;
    }

    const { id } = request.params as { id: string };
    try {
      const view = await readOrderView(deps.pool, id);
      // An order belonging to another owner is reported as missing rather than
      // forbidden, so the response does not confirm that the id exists.
      if (view === null || view.intent.ownerAddress !== caller.ownerAddress) {
        return reply.code(404).send({ error: "NOT_FOUND", message: "No such order" });
      }

      return reply.code(200).send({
        order:
          view.order === null
            ? null
            : {
                orderId: view.order.orderId,
                state: view.order.state,
                attempt: amountToDecimalString(view.order.attempt),
                settler: view.order.settlerAddress,
                providerRefHash: view.order.providerRefHash,
                providerStatus: view.order.providerStatus,
                terminalFailureVerified: view.order.terminalFailureVerified,
                chainId: amountToDecimalString(view.order.chainId),
                vault: view.order.vaultAddress,
                observedAt: view.order.observedAt,
              },
        intent: {
          intentId: view.intent.intentId,
          state: view.intent.state,
          recipientCommitment: view.intent.recipientCommitment,
          settlementAsset: view.intent.settlementAsset,
          maxDebitUsdc: amountToDecimalString(view.intent.maxDebitUsdc),
          maxFeeUsdc: amountToDecimalString(view.intent.maxFeeUsdc),
          minInrPaise: amountToDecimalString(view.intent.minInrPaise),
          riskPreference: view.intent.riskPreference,
          deadlineSeconds: amountToDecimalString(view.intent.deadlineSeconds),
        },
        attempts: view.attempts.map((attempt) => ({
          attempt: amountToDecimalString(attempt.attemptNumber),
          settler: attempt.settlerAddress,
          providerRefHash: attempt.providerRefHash,
          providerStatus: attempt.providerStatus,
          createdAt: attempt.createdAt,
        })),
        receipts: view.receipts.map((receipt) => ({
          chainId: amountToDecimalString(receipt.chainId),
          txHash: receipt.txHash,
          logIndex: receipt.logIndex,
          kind: receipt.kind,
          observedAt: receipt.observedAt,
        })),
      });
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) {
        request.log.error(error);
      }
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  return app;
}
