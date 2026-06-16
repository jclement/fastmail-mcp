/**
 * A tiny HTTP JMAP server used in tests in place of Fastmail's real endpoint.
 *
 * It serves the session resource and a JMAP API endpoint, implements just enough
 * of the Mail / Calendar / Contacts methods our handlers call, and — crucially —
 * **echoes back the bearer token it received** (as the subject of the message
 * returned by Email/get). The isolation tests use that to prove the JMAP request
 * a user's tool call produces carries *that user's* token and no other.
 *
 * Capabilities are token-driven so tests can exercise capability gating: a token
 * containing "no-calendar" yields a session without the calendars capability.
 */

const ALL_CAPS = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:submission",
  "urn:ietf:params:jmap:calendars",
  "urn:ietf:params:jmap:contacts",
  "https://www.fastmail.com/dev/maskedemail",
];

function bearer(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  return h.replace(/^Bearer\s+/i, "");
}

function sessionFor(token: string, origin: string) {
  let caps = ALL_CAPS;
  if (token.includes("no-calendar")) caps = caps.filter((c) => !c.endsWith(":calendars"));
  if (token.includes("no-masked")) caps = caps.filter((c) => c !== "https://www.fastmail.com/dev/maskedemail");
  const accountId = "acc1";
  const primaryAccounts: Record<string, string> = {};
  for (const c of caps) if (c !== "urn:ietf:params:jmap:core") primaryAccounts[c] = accountId;
  return {
    username: `user-${token.slice(-4)}@example.test`,
    apiUrl: `${origin}/jmap/api`,
    downloadUrl: `${origin}/jmap/download`,
    uploadUrl: `${origin}/jmap/upload`,
    capabilities: Object.fromEntries(caps.map((c) => [c, {}])),
    primaryAccounts,
    accounts: { [accountId]: { name: `user-${token.slice(-4)}@example.test`, isPersonal: true } },
    state: "0",
  };
}

function methodResponse(name: string, args: Record<string, unknown>, callId: string, token: string): [string, Record<string, unknown>, string] {
  const r = (result: Record<string, unknown>): [string, Record<string, unknown>, string] => [name, result, callId];
  switch (name) {
    case "Mailbox/get":
      return r({
        list: [
          { id: "mb-inbox", name: "Inbox", role: "inbox", parentId: null, totalEmails: 3, unreadEmails: 1 },
          { id: "mb-drafts", name: "Drafts", role: "drafts", parentId: null },
          { id: "mb-sent", name: "Sent", role: "sent", parentId: null },
          { id: "mb-trash", name: "Trash", role: "trash", parentId: null },
          { id: "mb-archive", name: "Archive", role: "archive", parentId: null },
        ],
      });
    case "Email/query":
      return r({ ids: ["m1"], total: 1, position: 0 });
    case "Email/get":
      // subject carries the bearer token — the isolation assertion hook.
      return r({
        list: [
          {
            id: "m1",
            threadId: "t1",
            subject: token,
            from: [{ email: "sender@example.test" }],
            to: [{ email: "me@example.test" }],
            receivedAt: "2026-06-15T00:00:00Z",
            preview: "hello",
            keywords: { $seen: true },
            mailboxIds: { "mb-inbox": true },
            textBody: [{ partId: "b", type: "text/plain" }],
            bodyValues: { b: { value: "hello world" } },
          },
        ],
      });
    case "Thread/get":
      return r({ list: [{ id: "t1", emailIds: ["m1"] }] });
    case "Identity/get":
      return r({ list: [{ id: "id1", email: `user-${token.slice(-4)}@example.test`, name: "Test User" }] });
    case "Email/set": {
      const created: Record<string, unknown> = {};
      for (const k of Object.keys((args.create as Record<string, unknown>) ?? {})) created[k] = { id: `new-${k}` };
      const updated: Record<string, null> = {};
      for (const k of Object.keys((args.update as Record<string, unknown>) ?? {})) updated[k] = null;
      const destroyed = (args.destroy as string[]) ?? [];
      return r({ created, updated, destroyed });
    }
    case "EmailSubmission/set": {
      const created: Record<string, unknown> = {};
      for (const k of Object.keys((args.create as Record<string, unknown>) ?? {})) created[k] = { id: `sub-${k}` };
      return r({ created });
    }
    case "Calendar/get":
      return r({ list: [{ id: "cal1", name: "Personal", color: "#3366ff", isVisible: true }] });
    case "CalendarEvent/query":
      return r({ ids: ["ev1"], total: 1 });
    case "CalendarEvent/get":
      return r({ list: [{ id: "ev1", title: "Standup", start: "2026-06-16T09:00:00", duration: "PT30M", calendarIds: { cal1: true } }] });
    case "CalendarEvent/set": {
      const created: Record<string, unknown> = {};
      for (const k of Object.keys((args.create as Record<string, unknown>) ?? {})) created[k] = { id: `new-${k}` };
      const updated: Record<string, null> = {};
      for (const k of Object.keys((args.update as Record<string, unknown>) ?? {})) updated[k] = null;
      const destroyed = (args.destroy as string[]) ?? [];
      return r({ created, updated, destroyed });
    }
    case "Contact/query":
      return r({ ids: ["c1"], total: 1 });
    case "Contact/get":
      return r({ list: [{ id: "c1", firstName: "Ada", lastName: "Lovelace", emails: [{ type: "other", value: "ada@example.test" }] }] });
    case "Contact/set": {
      const created: Record<string, unknown> = {};
      for (const k of Object.keys((args.create as Record<string, unknown>) ?? {})) created[k] = { id: `new-${k}` };
      const updated: Record<string, null> = {};
      for (const k of Object.keys((args.update as Record<string, unknown>) ?? {})) updated[k] = null;
      const destroyed = (args.destroy as string[]) ?? [];
      return r({ created, updated, destroyed });
    }
    case "ContactGroup/get":
      return r({ list: [{ id: "grp1", name: "Friends", contactIds: ["c1"] }] });
    case "MaskedEmail/get": {
      const all = [
        {
          id: "me1",
          email: "masked1@fastmail.example",
          state: "enabled",
          forDomain: "https://example.com",
          description: "Example signup",
          url: null,
          createdAt: "2026-06-10T00:00:00Z",
          lastMessageAt: null,
          createdBy: "Fastmail MCP",
        },
      ];
      const ids = args.ids as string[] | null | undefined;
      const list = ids == null ? all : all.filter((m) => ids.includes(m.id));
      return r({ list });
    }
    case "MaskedEmail/set": {
      // Echo back server-set fields (id, email) for created objects.
      const created: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((args.create as Record<string, Record<string, unknown>>) ?? {})) {
        created[k] = { id: `me-${k}`, email: `masked-${k}@fastmail.example`, state: v.state ?? "enabled" };
      }
      const updated: Record<string, null> = {};
      for (const k of Object.keys((args.update as Record<string, unknown>) ?? {})) updated[k] = null;
      const destroyed = (args.destroy as string[]) ?? [];
      return r({ created, updated, destroyed });
    }
  }
  return ["error", { type: "unknownMethod" }, callId];
}

export interface FakeJmap {
  /** Base origin, e.g. http://localhost:1234 */
  origin: string;
  /** Session URL to use as a connection's base_url. */
  sessionUrl: string;
  stop(): void;
}

export function startFakeJmap(): FakeJmap {
  const server = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const token = bearer(req);
      if (!token) return new Response("unauthorized", { status: 401 });
      const origin = url.origin;

      if (req.method === "GET" && url.pathname === "/jmap/session") {
        return Response.json(sessionFor(token, origin));
      }
      if (req.method === "POST" && url.pathname === "/jmap/api") {
        const body = (await req.json()) as { methodCalls?: [string, Record<string, unknown>, string][] };
        const methodResponses = (body.methodCalls ?? []).map(([name, args, callId]) =>
          methodResponse(name, args ?? {}, callId, token),
        );
        return Response.json({ methodResponses, sessionState: "0" });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const origin = `http://localhost:${server.port}`;
  return {
    origin,
    sessionUrl: `${origin}/jmap/session`,
    stop: () => server.stop(true),
  };
}
