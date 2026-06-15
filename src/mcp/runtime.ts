import type { SessionCache } from "../fastmail/session-cache.ts";

/** The live MCP machinery shared between the /mcp endpoint and the UI's connection tester. */
export interface ProxyRuntime {
  /** Caches JMAP session metadata + reference lists per connection. */
  sessionCache: SessionCache;
  masterKey: Buffer;
}
