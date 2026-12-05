import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";

/**
 * Binds the API and leaves the process running.
 *
 * Inputs: none. Reads HOST and PORT from the environment.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - If configuration is invalid or the address is already in use.
 *   The process exits with status 1 after the failure is logged.
 */
async function start(): Promise<void> {
  let app: ReturnType<typeof buildApp> | undefined;

  try {
    const config = loadConfig();
    app = buildApp({ logger: true });
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    if (app) {
      app.log.error(error);
    } else {
      console.error(error);
    }
    process.exit(1);
  }
}

void start();
