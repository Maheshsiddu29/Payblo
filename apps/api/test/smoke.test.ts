import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";

/**
 * Confirms GET /healthz answers 200 with { status: "ok" }.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the status or body is wrong.
 */
async function healthRouteReturnsOk(): Promise<void> {
  const app = buildApp();

  try {
    const response = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: "ok" });
  } finally {
    await app.close();
  }
}

/**
 * Confirms an unknown path is a 404, not a successful empty payload.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the status is not 404.
 */
async function unknownRouteReturnsNotFound(): Promise<void> {
  const app = buildApp();

  try {
    const response = await app.inject({ method: "GET", url: "/orders" });
    assert.equal(response.statusCode, 404);
  } finally {
    await app.close();
  }
}

/**
 * Confirms HOST and PORT fall back when the environment does not set them.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the defaults are not 127.0.0.1:3001.
 */
function configDefaultsWhenUnset(): void {
  assert.deepEqual(loadConfig({}), { host: "127.0.0.1", port: 3001 });
}

/**
 * Confirms PORT must be an integer from 1 to 65535.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an invalid port is accepted.
 */
function configRejectsInvalidPort(): void {
  assert.throws(() => loadConfig({ PORT: "0" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "65536" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "abc" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "3001abc" }), /PORT/);
}

/**
 * Confirms a blank HOST is rejected.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a blank host is accepted.
 */
function configRejectsEmptyHost(): void {
  assert.throws(() => loadConfig({ HOST: "   " }), /HOST/);
}

test("GET /healthz returns 200 and status ok", healthRouteReturnsOk);
test("unknown routes return 404", unknownRouteReturnsNotFound);
test("loadConfig uses the default bind address", configDefaultsWhenUnset);
test("loadConfig rejects an invalid port", configRejectsInvalidPort);
test("loadConfig rejects an empty host", configRejectsEmptyHost);
