import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderStatus } from "@payblo/shared";
import { createHmac } from "node:crypto";
import {
  ProviderError,
  createCashfreeClient,
  providerRefHashFor,
  transferIdFor,
  verifyCashfreeWebhook,
} from "../src/providers/cashfree.ts";
import type { FetchLike } from "../src/providers/cashfree.ts";

const CONFIG = { baseUrl: "https://sandbox.cashfree.test", clientId: "client", clientSecret: "secret" };

/** A fake fetch that returns one fixed response and records what it was called with. */
function fakeFetch(response: { status: number; body: unknown }): { fetch: FetchLike; calls: unknown[] } {
  const calls: unknown[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { status: response.status, json: async () => response.body };
  };
  return { fetch, calls };
}

describe("createCashfreeClient.initiateTransfer", () => {
  it("sends the amount as a decimal rupee string and returns the provider's transfer id", async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: { cf_transfer_id: "cf123" } });
    const client = createCashfreeClient(CONFIG, fetch);

    const result = await client.initiateTransfer({
      transferId: "order-1:1",
      amountInrPaise: 123_456n,
      recipientVpa: "someone@upi",
    });

    assert.equal(result.providerEventId, "cf123");
    const call = calls[0] as { url: string; init: { method: string; body?: string } };
    assert.equal(call.url, "https://sandbox.cashfree.test/payout/transfers");
    assert.equal(call.init.method, "POST");
    const sentBody = JSON.parse(call.init.body ?? "{}") as Record<string, unknown>;
    assert.equal(sentBody.transfer_amount, "1234.56");
    assert.equal(sentBody.transfer_currency, "INR");
    assert.equal((sentBody.beneficiary_details as { vpa: string }).vpa, "someone@upi");
  });

  it("throws ProviderError when Cashfree answers with a non-2xx status", async () => {
    const { fetch } = fakeFetch({ status: 500, body: { message: "sandbox down" } });
    const client = createCashfreeClient(CONFIG, fetch);

    await assert.rejects(
      () => client.initiateTransfer({ transferId: "order-1:1", amountInrPaise: 100n, recipientVpa: "a@upi" }),
      ProviderError,
    );
  });

  it("throws ProviderError when the response is missing cf_transfer_id", async () => {
    const { fetch } = fakeFetch({ status: 200, body: {} });
    const client = createCashfreeClient(CONFIG, fetch);

    await assert.rejects(
      () => client.initiateTransfer({ transferId: "order-1:1", amountInrPaise: 100n, recipientVpa: "a@upi" }),
      ProviderError,
    );
  });

  it("throws ProviderError when the body is not JSON", async () => {
    const fetch: FetchLike = async () => ({
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
    });
    const client = createCashfreeClient(CONFIG, fetch);

    await assert.rejects(
      () => client.initiateTransfer({ transferId: "order-1:1", amountInrPaise: 100n, recipientVpa: "a@upi" }),
      ProviderError,
    );
  });
});

describe("createCashfreeClient.getTransferStatus", () => {
  for (const [rawStatus, expected] of [
    ["RECEIVED", ProviderStatus.PENDING],
    ["PENDING", ProviderStatus.PENDING],
    ["SUCCESS", ProviderStatus.SUCCESS],
    ["REJECTED", ProviderStatus.FINAL_FAILURE],
    ["REVERSED", ProviderStatus.FINAL_FAILURE],
    ["FAILED", ProviderStatus.FINAL_FAILURE],
  ] as const) {
    it(`maps Cashfree status ${rawStatus} onto ${expected}`, async () => {
      const { fetch } = fakeFetch({ status: 200, body: { cf_transfer_id: "cf999", status: rawStatus } });
      const client = createCashfreeClient(CONFIG, fetch);

      const result = await client.getTransferStatus("order-1:1");
      assert.equal(result.status, expected);
      assert.equal(result.providerEventId, "cf999");
    });
  }

  it("throws ProviderError on a status string this adapter does not recognize", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { cf_transfer_id: "cf999", status: "WEIRD" } });
    const client = createCashfreeClient(CONFIG, fetch);

    await assert.rejects(() => client.getTransferStatus("order-1:1"), ProviderError);
  });
});

describe("Cashfree ambiguity handling", () => {
  it("reads a 404 status as UNKNOWN, not as a failure", async () => {
    const { fetch } = fakeFetch({ status: 404, body: { message: "not found" } });
    const client = createCashfreeClient(CONFIG, fetch);
    const result = await client.getTransferStatus("pb_missing");
    assert.equal(result.status, ProviderStatus.UNKNOWN);
  });

  it("reads back an already-submitted transfer on 409 instead of submitting a new one", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, method: init.method });
      if (init.method === "POST") return { status: 409, json: async () => ({ message: "exists" }) };
      return { status: 200, json: async () => ({ cf_transfer_id: "cf-first", status: "PENDING" }) };
    };
    const client = createCashfreeClient(CONFIG, fetch);
    const result = await client.initiateTransfer({
      transferId: "pb_same",
      amountInrPaise: 100n,
      recipientVpa: "a@upi",
    });
    assert.equal(result.providerEventId, "cf-first");
    assert.deepEqual(
      calls.map((call) => call.method),
      ["POST", "GET"],
    );
  });
});

describe("transfer and reference ids", () => {
  const ORDER = `0x${"ab".repeat(32)}` as const;

  it("derives the same short transfer id for the same order and attempt", () => {
    const id = transferIdFor(ORDER, 1n);
    assert.equal(id, transferIdFor(ORDER, 1n));
    assert.match(id, /^pb_[0-9a-f]{32}$/);
  });

  it("derives a different transfer id for a different attempt", () => {
    assert.notEqual(transferIdFor(ORDER, 1n), transferIdFor(ORDER, 2n));
  });

  it("never lets simulator and sandbox references collide for the same transfer id", () => {
    const id = transferIdFor(ORDER, 1n);
    assert.notEqual(providerRefHashFor("cashfree", id), providerRefHashFor("cashfree-simulator", id));
  });
});

describe("verifyCashfreeWebhook", () => {
  const SECRET = "secret";
  const BODY = '{"data":{"transfer_id":"pb_1"}}';
  const TS = "1733450000000";
  const SIGNATURE = createHmac("sha256", SECRET).update(TS + BODY).digest("base64");

  it("accepts a signature over the exact timestamp and body", () => {
    assert.equal(verifyCashfreeWebhook(SECRET, BODY, TS, SIGNATURE), true);
  });

  it("rejects a changed body, a changed timestamp, a wrong secret and garbage", () => {
    assert.equal(verifyCashfreeWebhook(SECRET, `${BODY} `, TS, SIGNATURE), false);
    assert.equal(verifyCashfreeWebhook(SECRET, BODY, "1", SIGNATURE), false);
    assert.equal(verifyCashfreeWebhook("other", BODY, TS, SIGNATURE), false);
    assert.equal(verifyCashfreeWebhook(SECRET, BODY, TS, "not-base64!"), false);
  });
});
