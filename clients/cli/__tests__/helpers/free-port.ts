/**
 * A free loopback port for a test that runs the interactive OAuth flow.
 *
 * The runners' default callback port (6276) is fixed, so two test files using
 * it at once fail with EADDRINUSE (#3280). Port 0 is simpler and is enough for
 * one authorization; use this when the redirect URL has to be known up front or
 * stay the same across two, as a step-up needs.
 */
import { createServer, type AddressInfo } from "node:net";

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
