export type ApiConfig = {
  host: string;
  port: number;
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3001;
const MIN_PORT = 1;
const MAX_PORT = 65535;

/**
 * Reads the address the API should bind to.
 *
 * Inputs:
 *   env - Process environment. HOST and PORT are optional.
 *
 * Returns:
 *   host - Bind address. Defaults to 127.0.0.1.
 *   port - TCP port from 1 to 65535. Defaults to 3001.
 *
 * Errors:
 *   Error - If HOST is empty, or PORT is not an integer in range.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const host = (env.HOST ?? DEFAULT_HOST).trim();
  if (host.length === 0) {
    throw new Error("HOST must not be empty");
  }

  const portText = (env.PORT ?? String(DEFAULT_PORT)).trim();
  if (!/^[0-9]+$/.test(portText)) {
    throw new Error(`PORT must be an integer from ${MIN_PORT} to ${MAX_PORT}`);
  }

  const port = Number(portText);
  if (port < MIN_PORT || port > MAX_PORT) {
    throw new Error(`PORT must be an integer from ${MIN_PORT} to ${MAX_PORT}`);
  }

  return { host, port };
}
