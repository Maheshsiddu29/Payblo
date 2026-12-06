import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderStatus } from "@payblo/shared";
import { ProviderError, createCashfreeClient } from "../src/providers/cashfree.ts";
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
