import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { loadConfig, type Config } from "../src/config.ts";
import { openDatabase } from "../src/db/index.ts";
import { SessionCache } from "../src/fastmail/session-cache.ts";
import type { ProxyRuntime } from "../src/mcp/runtime.ts";
import { Metrics } from "../src/metrics.ts";
import { createApp } from "../src/app.tsx";
import { startFakeJmap, type FakeJmap } from "./fake-jmap.ts";

/** A 32-byte master key fixed across a test run. */
export const TEST_MASTER_KEY = randomBytes(32).toString("base64");

export function testConfig(): Config {
  return loadConfig({
    PUBLIC_URL: "http://localhost:3000",
    MASTER_KEY: TEST_MASTER_KEY,
    DATA_DIR: "/tmp/fastmail-mcp-test",
  } as unknown as NodeJS.ProcessEnv);
}

export interface TestApp {
  db: Database;
  config: Config;
  sessionCache: SessionCache;
  runtime: ProxyRuntime;
  metrics: Metrics;
  jmap: FakeJmap;
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
  close(): Promise<void>;
}

export async function bootTestApp(): Promise<TestApp> {
  const config = testConfig();
  const db = openDatabase(":memory:");
  const metrics = new Metrics();
  const jmap = startFakeJmap();
  const sessionCache = new SessionCache(config.sessionTtlMs, (ms) => metrics.recordSpawn(ms));
  const runtime: ProxyRuntime = { sessionCache, masterKey: config.masterKey };
  const app = createApp({ config, db, runtime, metrics });
  const server = Bun.serve({ port: 0, fetch: app.fetch, idleTimeout: 30 });
  return {
    db,
    config,
    sessionCache,
    runtime,
    metrics,
    jmap,
    server,
    baseUrl: `http://localhost:${server.port}`,
    close: async () => {
      server.stop(true);
      jmap.stop();
      db.close();
    },
  };
}

/** Insert a user directly (bypassing the WebAuthn ceremony) for test setup. */
export function createTestUser(db: Database, displayName: string): number {
  const res = db
    .query("INSERT INTO users (display_name, user_handle) VALUES (?, ?)")
    .run(displayName, randomBytes(16));
  return Number(res.lastInsertRowid);
}
