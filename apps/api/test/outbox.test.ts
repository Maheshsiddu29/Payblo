import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import type { Bytes32 } from "@payblo/shared";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import {
  ReceiptPayloadMismatchError,
  claimNextPendingReceipt,
  enqueueReceipt,
  markReceiptFailed,
  markReceiptPublished,
  payloadDigestOf,
} from "../src/chain/outbox.ts";

const testDatabaseUrl = (process.env.TEST_DATABASE_URL ?? "").trim();

/**
 * Builds a fresh receipt id so each test owns rows no other test can see.
 *
 * Inputs: none.
 *
 * Returns:
 *   A 32-byte hex id.
 *
 * Errors: None.
 */
function freshReceiptId(): Bytes32 {
  return `0x${randomBytes(32).toString("hex")}` as Bytes32;
}

describe(
  "outbox (EX02)",
  {
    skip:
      testDatabaseUrl === ""
        ? "TEST_DATABASE_URL is not set, so the outbox suite cannot run"
        : false,
  },
  () => {
    let pool: Pool;
    let schema: string;

    // A fresh schema per test, not per file: several tests here assert which
    // row is the oldest pending one or that none is left pending, and a row
    // another test in this file left PENDING would otherwise be claimed
    // first and make an unrelated test fail.
    beforeEach(async () => {
      schema = `payblo_outbox_${randomBytes(6).toString("hex")}`;
      const setup = createPool(testDatabaseUrl, 2);
      await setup.query(`CREATE SCHEMA ${schema}`);
      await setup.end();
      pool = createPool(testDatabaseUrl, 8, schema);
      await runMigrations(pool);
    });

    afterEach(async () => {
      await pool.end();
      const teardown = createPool(testDatabaseUrl, 2);
      await teardown.query(`DROP SCHEMA ${schema} CASCADE`);
      await teardown.end();
    });

    it("queues a new message and reports it was not already queued", async () => {
      const receiptId = freshReceiptId();
      const result = await enqueueReceipt(pool, "hcs-decisions", receiptId, {
        orderId: "0x01",
        mode: "DETERMINISTIC",
      });
      assert.equal(result.alreadyQueued, false);
      assert.ok(result.outboxId.length > 0);
    });

    it("returns the original row when the same receipt and payload are queued again", async () => {
      const receiptId = freshReceiptId();
      const payload = { orderId: "0x02", mode: "ABSTAINED" };
      const first = await enqueueReceipt(pool, "hcs-decisions", receiptId, payload);
      const second = await enqueueReceipt(pool, "hcs-decisions", receiptId, payload);
      assert.equal(second.alreadyQueued, true);
      assert.equal(second.outboxId, first.outboxId);
    });

    it("is insensitive to key order when deciding a payload repeats", async () => {
      const receiptId = freshReceiptId();
      const first = await enqueueReceipt(pool, "hcs-decisions", receiptId, { a: 1, b: 2 });
      const second = await enqueueReceipt(pool, "hcs-decisions", receiptId, { b: 2, a: 1 });
      assert.equal(second.alreadyQueued, true);
      assert.equal(second.outboxId, first.outboxId);
    });

    it("refuses a receipt id reused with a different payload", async () => {
      const receiptId = freshReceiptId();
      await enqueueReceipt(pool, "hcs-decisions", receiptId, { orderId: "0x03" });
      await assert.rejects(
        () => enqueueReceipt(pool, "hcs-decisions", receiptId, { orderId: "0x04" }),
        ReceiptPayloadMismatchError,
      );
    });

    it("computes the same digest regardless of key order, and a different one for different content", () => {
      const a = payloadDigestOf({ x: 1, y: 2 });
      const b = payloadDigestOf({ y: 2, x: 1 });
      const c = payloadDigestOf({ x: 1, y: 3 });
      assert.equal(a, b);
      assert.notEqual(a, c);
    });

    it("claims the oldest pending message and leaves none pending for a second claim", async () => {
      const first = await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: 1 });
      const second = await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: 2 });

      const claimed = new Set<string>();
      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.ok(message !== null);
        // Claiming does not change state, so the same row would be returned
        // again by a second claim inside the same transaction; mark it
        // published here to prove the caller, not this function, owns that.
        await markReceiptPublished(tx, message!.outboxId, "topic.0.1");
        claimed.add(message!.outboxId);
      });
      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.ok(message !== null);
        await markReceiptPublished(tx, message!.outboxId, "topic.0.2");
        claimed.add(message!.outboxId);
      });

      assert.equal(claimed.size, 2);
      assert.ok(claimed.has(first.outboxId));
      assert.ok(claimed.has(second.outboxId));

      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.equal(message, null);
      });
    });

    it("skips a row another transaction still holds, instead of waiting or doubling up", async () => {
      await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: "lock-a" });
      await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: "lock-b" });

      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        const held = await claimNextPendingReceipt(holder);
        assert.ok(held !== null);

        // A second transaction claiming at the same time must not see the row
        // the first one is still holding.
        const other = await withTransaction(pool, (tx) => claimNextPendingReceipt(tx));
        assert.ok(other !== null);
        assert.notEqual(other!.outboxId, held!.outboxId);

        await holder.query("ROLLBACK");
      } finally {
        holder.release();
      }
    });

    it("records a failure without changing state, so the row stays pending for a retry", async () => {
      const receiptId = freshReceiptId();
      await enqueueReceipt(pool, "hcs-decisions", receiptId, { seq: "retry-me" });

      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.ok(message !== null);
        assert.equal(message!.receiptId, receiptId);
        await markReceiptFailed(tx, message!.outboxId, "HCS transport is not configured");
      });

      // The row was not moved to FAILED, so it is still the one a fresh claim
      // picks up: state is the caller's decision, not this module's.
      const stillPending = await withTransaction(pool, (tx) => claimNextPendingReceipt(tx));
      assert.ok(stillPending !== null);
      assert.equal(stillPending!.receiptId, receiptId);
      assert.equal(stillPending!.attemptsMade, 1);
      assert.equal(stillPending!.lastError, "HCS transport is not configured");
    });
  },
);
