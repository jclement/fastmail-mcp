import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../src/db/index.ts";
import {
  ConnectionError,
  allowedGroups,
  createConnection,
  deleteConnection,
  getConnection,
  getConnectionBySlug,
  listConnections,
  openConnectionToken,
  updateConnectionToken,
} from "../src/connections/store.ts";
import { createTestUser } from "./helpers.ts";

let db: Database;
const key = randomBytes(32);

beforeEach(() => {
  db = openDatabase(":memory:");
});
afterEach(() => db.close());

describe("connections store", () => {
  test("creates and lists a connection, scoped to its user", () => {
    const a = createTestUser(db, "A");
    const b = createTestUser(db, "B");
    createConnection(db, key, a, { label: "Personal", token: "TOKEN-A-1234" });
    expect(listConnections(db, a).length).toBe(1);
    expect(listConnections(db, b).length).toBe(0);
    expect(listConnections(db, a)[0]!.slug).toBe("personal");
    expect(listConnections(db, a)[0]!.token_last4).toBe("1234");
  });

  test("derives a slug from the label and rejects duplicates per user", () => {
    const a = createTestUser(db, "A");
    createConnection(db, key, a, { label: "Work Mail", token: "x" });
    expect(listConnections(db, a)[0]!.slug).toBe("work-mail");
    expect(() => createConnection(db, key, a, { label: "Work Mail", token: "y" })).toThrow(ConnectionError);
  });

  test("defaults the base URL to Fastmail and rejects non-https endpoints", () => {
    const a = createTestUser(db, "A");
    const conn = createConnection(db, key, a, { label: "FM", token: "x" });
    expect(conn.base_url).toContain("api.fastmail.com");
    expect(() => createConnection(db, key, a, { label: "Insecure", token: "x", baseUrl: "http://evil.example/jmap" })).toThrow(
      ConnectionError,
    );
    // localhost over http is allowed (for the test fake / self-hosted JMAP)
    expect(() =>
      createConnection(db, key, a, { label: "Local", token: "x", baseUrl: "http://localhost:9/jmap/session" }),
    ).not.toThrow();
  });

  test("validates the capability filter", () => {
    const a = createTestUser(db, "A");
    expect(() => createConnection(db, key, a, { label: "Bad", token: "x", capsFilter: "email,bogus" })).toThrow(
      ConnectionError,
    );
    const conn = createConnection(db, key, a, { label: "Mail only", token: "x", capsFilter: "email" });
    expect(conn.caps_filter).toBe("email");
    expect([...allowedGroups(conn)]).toEqual(["email"]);
  });

  test("a null filter allows all groups", () => {
    const a = createTestUser(db, "A");
    const conn = createConnection(db, key, a, { label: "All", token: "x" });
    expect([...allowedGroups(conn)].sort()).toEqual(["calendar", "contacts", "email", "masked_email"]);
  });

  test("same slug allowed across different users", () => {
    const a = createTestUser(db, "A");
    const b = createTestUser(db, "B");
    createConnection(db, key, a, { slug: "shared", label: "S", token: "x" });
    expect(() => createConnection(db, key, b, { slug: "shared", label: "S", token: "y" })).not.toThrow();
  });

  test("token decrypts only for the owning user", () => {
    const a = createTestUser(db, "A");
    const b = createTestUser(db, "B");
    const conn = createConnection(db, key, a, { slug: "fm", label: "FM", token: "super-secret-token" });
    expect(openConnectionToken(db, key, a, conn.id)).toBe("super-secret-token");
    // another user cannot resolve it — the row is filtered by user_id
    expect(openConnectionToken(db, key, b, conn.id)).toBeNull();
    expect(getConnection(db, b, conn.id)).toBeNull();
    expect(getConnectionBySlug(db, b, "fm")).toBeNull();
  });

  test("rotating the token bumps updated_at and re-encrypts", async () => {
    const a = createTestUser(db, "A");
    const conn = createConnection(db, key, a, { slug: "fm", label: "FM", token: "old" });
    const before = getConnection(db, a, conn.id)!.updated_at;
    await Bun.sleep(1100); // unixepoch has second resolution
    expect(updateConnectionToken(db, key, a, conn.id, "new-token")).toBe(true);
    expect(openConnectionToken(db, key, a, conn.id)).toBe("new-token");
    expect(getConnection(db, a, conn.id)!.updated_at).toBeGreaterThan(before);
  });

  test("delete is scoped to the user", () => {
    const a = createTestUser(db, "A");
    const b = createTestUser(db, "B");
    const conn = createConnection(db, key, a, { slug: "fm", label: "FM", token: "x" });
    expect(deleteConnection(db, b, conn.id)).toBe(false); // wrong user can't delete
    expect(deleteConnection(db, a, conn.id)).toBe(true);
    expect(listConnections(db, a).length).toBe(0);
  });
});
