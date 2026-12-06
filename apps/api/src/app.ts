import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import {
  type Address,
  type Bytes32,
  ProviderStatus,
  assertSignatureShape,
  quoteFromJson,
} from "@payblo/shared";
import { ProtocolError, amountToDecimalString } from "@payblo/shared";
import { RateLimiter, authenticate } from "./auth.ts";
import { peekCursor } from "./chain/observer.ts";
import { sendVaultCall } from "./chain/relay.ts";
import { buildAssignQuoteCall } from "./chain/vault.ts";
import type { ApiCaller, PersistenceConfig } from "./config.ts";
import { DatabaseError, checkSchemaCurrent } from "./db.ts";
import { IdempotencyConflictError, type IntentRequest, createIntent } from "./intents.ts";
import { JobKind, countJobsByState, enqueueJob } from "./jobs.ts";
import {
  countUnresolvedObservations,
  findAttemptByProviderRef,
  readOrderView,
  recordProviderEvent,
} from "./orders.ts";
import {
  type CashfreeClient,
  mapClaimedStatus,
  providerRefHashFor,
  verifyCashfreeWebhook,
} from "./providers/cashfree.ts";
import { DuplicateQuoteError, recordQuote } from "./quotes.ts";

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
  /**
   * What POST /quotes/assign and POST /webhooks/payout need: the
   * coordinator-bound clients that send an assignment and wait for its
   * receipt, the vault it targets, which provider is configured, and the
   * secret its webhooks are signed with (null in simulator mode, which has
   * no webhooks). Absent exactly when EX04's payout settings are not
   * configured.
   */
  payout?: {
    walletClient: WalletClient<Transport, Chain | undefined, Account>;
    publicClient: PublicClient;
    chainId: bigint;
    vaultAddress: Address;
    provider: CashfreeClient["provider"];
    webhookSecret: string | null;
  };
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
  if (error instanceof DuplicateQuoteError) {
    return {
      statusCode: 409,
      body: { error: "DUPLICATE_QUOTE", message: error.message },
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
        payoutProvider: deps.payout === undefined ? null : deps.payout.provider,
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
        // The vault requires msg.sender to be this address when the intent is
        // locked, so a client needs it to refuse locking from another wallet.
        ownerAddress: record.ownerAddress,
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

  app.post("/quotes/assign", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) {
      return reply;
    }
    if (deps.payout === undefined) {
      return reply
        .code(503)
        .send({ error: "PAYOUT_NOT_CONFIGURED", message: "No coordinator key is configured" });
    }

    const body = request.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return reply
        .code(400)
        .send({ error: "INVALID_BODY", message: "A JSON object is required" });
    }
    const { quote: quoteJson, signature: signatureJson } = body as {
      quote?: unknown;
      signature?: unknown;
    };
    if (typeof signatureJson !== "string") {
      return reply
        .code(400)
        .send({ error: "INVALID_BODY", message: "signature must be a string" });
    }

    try {
      assertSignatureShape(signatureJson);
      const signature = signatureJson as `0x${string}`;
      const quote = quoteFromJson(quoteJson as Parameters<typeof quoteFromJson>[0]);
      const domain = { chainId: deps.payout.chainId, verifyingContract: deps.payout.vaultAddress };

      // buildAssignQuoteCall verifies the signature recovers to quote.settler
      // before anything is sent, so a forged or mismatched signature never
      // reaches the chain or the quotes table.
      const call = await buildAssignQuoteCall(domain, quote, signature);
      const sent = await sendVaultCall(deps.payout.walletClient, deps.payout.publicClient, call);
      await recordQuote(deps.pool, domain, quote, signature);
      const { jobId } = await enqueueJob(deps.pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${quote.orderId}:${quote.attempt}`,
        orderId: quote.orderId,
        attemptNumber: quote.attempt,
      });

      return reply.code(201).send({
        orderId: quote.orderId,
        attempt: amountToDecimalString(quote.attempt),
        txHash: sent.txHash,
        startPayoutJobId: jobId,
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

  app.register(async (scope) => {
    // The signature covers the exact bytes Cashfree sent, so this route must
    // see them before any JSON parsing. The parser is scoped to this plugin;
    // every other route keeps Fastify's own JSON parser.
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => done(null, body),
    );

    scope.post("/webhooks/payout", async (request, reply) => {
      const payout = deps.payout;
      if (payout === undefined || payout.webhookSecret === null) {
        return reply
          .code(503)
          .send({ error: "WEBHOOK_NOT_CONFIGURED", message: "No sandbox webhook secret is configured" });
      }
      const rawBody = request.body;
      const timestamp = request.headers["x-webhook-timestamp"];
      const signature = request.headers["x-webhook-signature"];
      if (
        typeof rawBody !== "string" ||
        typeof timestamp !== "string" ||
        typeof signature !== "string" ||
        !verifyCashfreeWebhook(payout.webhookSecret, rawBody, timestamp, signature)
      ) {
        return reply
          .code(401)
          .send({ error: "INVALID_SIGNATURE", message: "The webhook signature did not verify" });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return reply.code(400).send({ error: "INVALID_BODY", message: "The body is not JSON" });
      }
      const envelope = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<
        string,
        unknown
      >;
      const data = (
        typeof envelope.data === "object" && envelope.data !== null ? envelope.data : envelope
      ) as Record<string, unknown>;
      const transferId = data.transfer_id;
      if (typeof transferId !== "string" || transferId.trim().length === 0) {
        return reply
          .code(400)
          .send({ error: "INVALID_BODY", message: "transfer_id is required" });
      }

      try {
        // Keyed on the digest of the exact body, so a redelivered webhook is
        // a no-op. The claimed status is recorded as evidence only: nothing
        // here settles or fails an order. RECONCILE_ATTEMPT reads the status
        // from the provider itself before anything is attested.
        const bodyDigest = `0x${createHash("sha256").update(rawBody, "utf8").digest("hex")}` as Bytes32;
        const providerRefHash = providerRefHashFor(payout.provider, transferId);
        await recordProviderEvent(deps.pool, {
          provider: payout.provider,
          providerEventId: `webhook:${bodyDigest}`,
          providerRefHash,
          providerStatus:
            typeof data.status === "string" ? mapClaimedStatus(data.status) : ProviderStatus.UNKNOWN,
          payloadDigest: bodyDigest,
        });
        const attempt = await findAttemptByProviderRef(deps.pool, providerRefHash);
        if (attempt !== null) {
          await enqueueJob(deps.pool, {
            kind: JobKind.RECONCILE_ATTEMPT,
            dedupeKey: `reconcile-webhook:${bodyDigest}`,
            orderId: attempt.orderId,
            attemptNumber: attempt.attempt,
          });
        }
        return reply.code(200).send({ received: true, reconcileQueued: attempt !== null });
      } catch (error) {
        const mapped = toErrorResponse(error);
        if (mapped.statusCode === 500) {
          request.log.error(error);
        }
        return reply.code(mapped.statusCode).send(mapped.body);
      }
    });
  });

  return app;
}
