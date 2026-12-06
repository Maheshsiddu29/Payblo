import type { ApiCaller, PersistenceConfig } from "./config.ts";
import { tokenDigest } from "./config.ts";

/** Length of one rate-limit window, in milliseconds. */
const WINDOW_MS = 60_000;

/**
 * Identifies the caller behind an Authorization header.
 *
 * The presented token is hashed and looked up by digest, so no comparison is
 * made against a stored secret and the token is never held in memory beyond
 * this call.
 *
 * Inputs:
 *   config - Persistence settings holding the accepted token digests.
 *   header - Raw Authorization header, or undefined.
 *
 * Returns:
 *   The caller, or null when the header is missing, not a bearer token, or
 *   not a token this API accepts.
 *
 * Errors: None. An unknown token is a null result, not an exception, so the
 * route decides the status code.
 */
export function authenticate(
  config: PersistenceConfig,
  header: string | undefined,
): ApiCaller | null {
  if (header === undefined) {
    return null;
  }
  const match = /^Bearer (.+)$/.exec(header.trim());
  if (match === null) {
    return null;
  }
  const token = (match[1] ?? "").trim();
  if (token.length === 0) {
    return null;
  }
  return config.callersByTokenDigest.get(tokenDigest(token)) ?? null;
}

/**
 * Counts requests per owner inside a fixed window.
 *
 * This is deliberately in-process. EX06 runs one always-on API and worker, so
 * a shared counter would mean a second service, and AGENTS.md rules that out.
 * If the API is ever scaled to more than one instance, the limit becomes per
 * instance and has to move into the database.
 */
export class RateLimiter {
  readonly #limitPerMinute: number;
  readonly #windows = new Map<string, { windowStart: number; count: number }>();

  /**
   * Builds a limiter.
   *
   * Inputs:
   *   limitPerMinute - Requests allowed per owner per minute. Must be positive.
   *
   * Returns:
   *   A limiter with no recorded requests.
   *
   * Errors:
   *   Error - If the limit is not a positive integer.
   */
  constructor(limitPerMinute: number) {
    if (!Number.isInteger(limitPerMinute) || limitPerMinute <= 0) {
      throw new Error("Rate limit must be a positive integer");
    }
    this.#limitPerMinute = limitPerMinute;
  }

  /**
   * Records one request and reports whether it is allowed.
   *
   * Inputs:
   *   ownerId - Authenticated owner the request belongs to.
   *   nowMs - Current time in milliseconds.
   *
   * Returns:
   *   allowed - False when the owner has already used the window's budget.
   *   retryAfterSeconds - Whole seconds until the window resets. Zero when allowed.
   *
   * Errors: None.
   */
  take(ownerId: string, nowMs: number): { allowed: boolean; retryAfterSeconds: number } {
    this.#prune(nowMs);

    const window = this.#windows.get(ownerId);
    if (window === undefined || nowMs - window.windowStart >= WINDOW_MS) {
      this.#windows.set(ownerId, { windowStart: nowMs, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (window.count >= this.#limitPerMinute) {
      const elapsed = nowMs - window.windowStart;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000)),
      };
    }

    window.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Drops windows that have already expired.
   *
   * Without this the map would grow once per owner that ever called, which is
   * a slow leak in a long-running process.
   *
   * Inputs:
   *   nowMs - Current time in milliseconds.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  #prune(nowMs: number): void {
    for (const [ownerId, window] of this.#windows) {
      if (nowMs - window.windowStart >= WINDOW_MS) {
        this.#windows.delete(ownerId);
      }
    }
  }
}
