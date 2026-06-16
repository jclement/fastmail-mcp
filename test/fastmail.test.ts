import { describe, expect, test, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { bootTestApp, createTestUser, type TestApp } from "./helpers.ts";
import { createConnection } from "../src/connections/store.ts";
import { createApiToken } from "../src/auth/tokens.ts";
import { scopeFromForm, type TokenScope } from "../src/auth/scope.ts";

let app: TestApp;
afterEach(async () => {
  await app?.close();
});

function jsonOf(result: CallToolResult): any {
  const block = result.content.find((c) => c.type === "text");
  return block && block.type === "text" ? JSON.parse(block.text) : null;
}

async function clientFor(userId: number, scope?: TokenScope | null): Promise<Client> {
  const token = createApiToken(app.db, userId, "cli", scope).token;
  const client = new Client({ name: "t", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

describe("Fastmail tools", () => {
  test("advertises mail, calendar and contacts tools for a full-scope token", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok-full", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("fm__email_list_mailboxes");
    expect(names).toContain("fm__email_send");
    expect(names).toContain("fm__calendar_create_event");
    expect(names).toContain("fm__contacts_create");
    expect(names).toContain("fm__masked_email_create");
    await client.close();
  });

  test("hides masked email tools when the token's session lacks the capability", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok-no-masked", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("fm__email_"))).toBe(true);
    expect(names.some((n) => n.startsWith("fm__masked_email_"))).toBe(false);
    await client.close();
  });

  test("masked email list/create/update/delete round-trip", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u);

    const list = (await client.callTool({ name: "fm__masked_email_list" })) as CallToolResult;
    expect(jsonOf(list).maskedEmails.length).toBe(1);

    const created = (await client.callTool({
      name: "fm__masked_email_create",
      arguments: { description: "Newsletter", forDomain: "https://shop.example" },
    })) as CallToolResult;
    expect(created.isError).toBeFalsy();
    expect(jsonOf(created).email).toContain("@");
    expect(jsonOf(created).state).toBe("enabled");

    const upd = (await client.callTool({
      name: "fm__masked_email_update",
      arguments: { id: "me1", state: "disabled" },
    })) as CallToolResult;
    expect(upd.isError).toBeFalsy();

    const del = (await client.callTool({ name: "fm__masked_email_delete", arguments: { id: "me1" } })) as CallToolResult;
    expect(jsonOf(del).state).toBe("deleted");

    // pending is not a valid update target
    const bad = (await client.callTool({
      name: "fm__masked_email_update",
      arguments: { id: "me1", state: "pending" },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);

    await client.close();
  });

  test("hides calendar tools when the token's session lacks the capability", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    // the fake JMAP server omits the calendars capability for tokens containing "no-calendar"
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok-no-calendar", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("fm__email_"))).toBe(true);
    expect(names.some((n) => n.startsWith("fm__calendar_"))).toBe(false);
    await client.close();
  });

  test("a capability filter restricts the advertised groups", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok", baseUrl: app.jmap.sessionUrl, capsFilter: "email" });
    const client = await clientFor(u);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("fm__email_"))).toBe(true);
    expect(names.some((n) => n.startsWith("fm__calendar_"))).toBe(false);
    expect(names.some((n) => n.startsWith("fm__contacts_"))).toBe(false);
    // and a filtered-out tool refuses to run even if called directly
    const res = (await client.callTool({ name: "fm__calendar_list" })) as CallToolResult;
    expect(res.isError).toBe(true);
    await client.close();
  });

  test("email_search returns messages; calendar_create_event and contacts_create succeed", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u);

    const search = (await client.callTool({ name: "fm__email_search", arguments: { mailbox: "inbox" } })) as CallToolResult;
    expect(jsonOf(search).messages.length).toBe(1);

    const ev = (await client.callTool({
      name: "fm__calendar_create_event",
      arguments: { title: "Sync", start: "2026-07-01T10:00:00" },
    })) as CallToolResult;
    expect(ev.isError).toBeFalsy();
    expect(jsonOf(ev).id).toBeTruthy();

    const contact = (await client.callTool({
      name: "fm__contacts_create",
      arguments: { firstName: "Grace", emails: ["grace@example.test"] },
    })) as CallToolResult;
    expect(contact.isError).toBeFalsy();
    expect(jsonOf(contact).id).toBeTruthy();

    await client.close();
  });
});

describe("per-API-key scopes", () => {
  test("a read-only email scope advertises read tools and refuses writes", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u, scopeFromForm("*", { email: "r" }));

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("fm__email_search");
    expect(names).toContain("fm__email_get");
    expect(names).not.toContain("fm__email_send");
    expect(names).not.toContain("fm__email_delete");

    // direct call to a write tool is rejected even though it isn't advertised
    const send = (await client.callTool({
      name: "fm__email_send",
      arguments: { to: ["x@example.test"], subject: "hi", text: "yo" },
    })) as CallToolResult;
    expect(send.isError).toBe(true);
    expect((send.content[0] as any).text).toContain("READ_ONLY_TOKEN");

    // read tools still work
    const search = (await client.callTool({ name: "fm__email_search", arguments: { mailbox: "inbox" } })) as CallToolResult;
    expect(search.isError).toBeFalsy();
    await client.close();
  });

  test("a 'none' mode hides a whole capability group", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u, scopeFromForm("*", { masked_email: "none", calendar: "none" }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("fm__masked_email_"))).toBe(false);
    expect(names.some((n) => n.startsWith("fm__calendar_"))).toBe(false);
    expect(names.some((n) => n.startsWith("fm__email_"))).toBe(true);
    await client.close();
  });

  test("a connection allowlist hides and blocks other connections", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    const a = createConnection(app.db, app.config.masterKey, u, { slug: "alpha", label: "A", token: "tok-a", baseUrl: app.jmap.sessionUrl });
    createConnection(app.db, app.config.masterKey, u, { slug: "beta", label: "B", token: "tok-b", baseUrl: app.jmap.sessionUrl });
    // scope to connection alpha only
    const client = await clientFor(u, scopeFromForm([a.id], {}));

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("alpha__"))).toBe(true);
    expect(names.some((n) => n.startsWith("beta__"))).toBe(false);

    // list_connections shows only alpha, with rw modes
    const lc = (await client.callTool({ name: "list_connections" })) as CallToolResult;
    const conns = jsonOf(lc);
    expect(conns.map((c: any) => c.slug)).toEqual(["alpha"]);
    expect(conns[0].capabilities).toContain("email:rw");

    // direct call into beta is rejected
    const res = (await client.callTool({ name: "beta__email_search", arguments: {} })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toContain("FORBIDDEN_CONNECTION");
    await client.close();
  });

  test("an unscoped key keeps full access (null scope)", async () => {
    app = await bootTestApp();
    const u = createTestUser(app.db, "U");
    createConnection(app.db, app.config.masterKey, u, { slug: "fm", label: "FM", token: "tok", baseUrl: app.jmap.sessionUrl });
    const client = await clientFor(u); // no scope
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("fm__email_send");
    expect(names).toContain("fm__masked_email_create");
    await client.close();
  });
});
