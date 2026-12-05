import Fastify, { type FastifyInstance } from "fastify";

export type HealthResponse = {
  status: "ok";
};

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
 * Builds the API without opening a port.
 *
 * Inputs:
 *   options.logger - When true, Fastify writes request logs.
 *
 * Returns:
 *   A Fastify instance with GET /healthz registered.
 *
 * Errors: None.
 */
export function buildApp(
  options: { logger: boolean } = { logger: false },
): FastifyInstance {
  const app = Fastify({ logger: options.logger });
  app.get("/healthz", healthz);
  return app;
}
