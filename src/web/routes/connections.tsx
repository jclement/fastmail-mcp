import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import { Layout, Card, ago } from "../layout.tsx";
import type { AuthEnv } from "../../auth/middleware.ts";
import type { ProxyRuntime } from "../../mcp/runtime.ts";
import {
  ConnectionError,
  allowedGroups,
  createConnection,
  deleteConnection,
  getConnection,
  listConnections,
  openConnectionToken,
  type ConnectionRow,
} from "../../connections/store.ts";
import { advertisedGroups } from "../../fastmail/tools/registry.ts";
import { recordAdmin } from "../../audit.ts";

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function ConnectionTable(props: { connections: ConnectionRow[] }) {
  if (props.connections.length === 0) {
    return <p class="text-sm text-text-muted">No connections yet. Add a Fastmail API token above.</p>;
  }
  return (
    <table class="w-full text-sm">
      <thead>
        <tr class="border-b border-base-700 text-left text-text-muted">
          <th class="py-2 pr-4 font-medium">Slug</th>
          <th class="py-2 pr-4 font-medium">Label</th>
          <th class="py-2 pr-4 font-medium">Endpoint</th>
          <th class="py-2 pr-4 font-medium">Token</th>
          <th class="py-2 pr-4 font-medium">Capabilities</th>
          <th class="py-2 pr-4 font-medium">Last used</th>
          <th class="py-2"></th>
        </tr>
      </thead>
      <tbody>
        {props.connections.map((conn) => (
          <tr class="border-b border-base-800">
            <td class="py-2 pr-4 font-mono">{conn.slug}</td>
            <td class="py-2 pr-4">{conn.label}</td>
            <td class="py-2 pr-4 text-text-muted">{host(conn.base_url)}</td>
            <td class="py-2 pr-4 font-mono text-text-muted">…{conn.token_last4 ?? "????"}</td>
            <td class="py-2 pr-4 text-text-muted">{conn.caps_filter ?? "auto"}</td>
            <td class="py-2 pr-4 text-text-muted">{ago(conn.last_used_at)}</td>
            <td class="py-2 text-right whitespace-nowrap">
              <button
                hx-post={`/app/connections/${conn.id}/test`}
                hx-target={`#test-${conn.id}`}
                hx-swap="innerHTML"
                class="mr-3 text-sm text-accent hover:underline"
              >
                Test
              </button>
              <button
                hx-delete={`/app/connections/${conn.id}`}
                hx-confirm={`Delete connection '${conn.slug}'? Its stored token is erased and its cached session dropped.`}
                hx-target="#connection-list"
                class="text-sm text-danger hover:underline"
              >
                Delete
              </button>
              <div id={`test-${conn.id}`} class="mt-1 text-xs text-text-muted"></div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ConnectionsPage(props: { connections: ConnectionRow[] }) {
  return (
    <Layout title="Connections" activeNav="/app/connections">
      <div class="space-y-6">
        <h1 class="text-xl font-semibold">Fastmail connections</h1>
        <Card title="Add connection">
          <form
            hx-post="/app/connections"
            hx-target="#connection-list"
            hx-swap="innerHTML"
            hx-on--after-request="if(event.detail.successful) this.reset()"
            class="grid grid-cols-1 gap-3 sm:grid-cols-2"
          >
            <input name="label" placeholder="Label (e.g. Personal)" class="rounded-md border border-base-600 bg-base-800 px-3 py-2 text-sm focus:border-accent focus:outline-none" />
            <input name="slug" placeholder="Slug (optional, defaults to label)" class="rounded-md border border-base-600 bg-base-800 px-3 py-2 text-sm focus:border-accent focus:outline-none" />
            <input name="token" required type="password" placeholder="Fastmail API token" class="rounded-md border border-base-600 bg-base-800 px-3 py-2 text-sm focus:border-accent focus:outline-none sm:col-span-2" />
            <input name="baseUrl" placeholder="JMAP session URL (optional, defaults to Fastmail)" class="rounded-md border border-base-600 bg-base-800 px-3 py-2 text-sm focus:border-accent focus:outline-none sm:col-span-2" />
            <input name="capsFilter" placeholder="Capability filter (optional: email,calendar,contacts)" class="rounded-md border border-base-600 bg-base-800 px-3 py-2 text-sm focus:border-accent focus:outline-none sm:col-span-2" />
            <div class="sm:col-span-2">
              <button type="submit" class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover">Add connection</button>
            </div>
          </form>
          <p class="mt-3 text-xs text-text-muted">
            Create a token at Fastmail → Settings → Privacy &amp; Security → API tokens, with the Mail / Calendars /
            Contacts scopes you want. It is encrypted at rest with the server master key and never shown again. Tools
            appear to agents as <span class="font-mono">&lt;slug&gt;__&lt;tool&gt;</span>, auto-selected from the token's scopes.
          </p>
        </Card>
        <Card title="Your connections">
          <div id="connection-list">
            <ConnectionTable connections={props.connections} />
          </div>
        </Card>
      </div>
    </Layout>
  );
}

export function connectionsRouter(db: Database, runtime: ProxyRuntime): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const key = runtime.masterKey;

  app.get("/", (c) => {
    const userId = c.var.session!.user_id;
    return c.html(<ConnectionsPage connections={listConnections(db, userId)} />);
  });

  app.post("/", async (c) => {
    const userId = c.var.session!.user_id;
    const body = await c.req.parseBody();
    try {
      const conn = createConnection(db, key, userId, {
        label: String(body.label ?? ""),
        slug: String(body.slug ?? ""),
        token: String(body.token ?? ""),
        baseUrl: String(body.baseUrl ?? "") || null,
        capsFilter: String(body.capsFilter ?? "") || null,
      });
      recordAdmin(db, userId, "connection.create", { target: `${conn.slug} (${conn.label})` });
    } catch (err) {
      if (err instanceof ConnectionError) {
        return c.html(
          <>
            <p class="mb-3 text-sm text-danger">{err.message}</p>
            <ConnectionTable connections={listConnections(db, userId)} />
          </>,
        );
      }
      throw err;
    }
    return c.html(<ConnectionTable connections={listConnections(db, userId)} />);
  });

  app.post("/:id/test", async (c) => {
    const userId = c.var.session!.user_id;
    const id = c.req.param("id");
    const conn = getConnection(db, userId, id);
    if (!conn) return c.html(<span class="text-danger">Not found.</span>);
    try {
      const token = openConnectionToken(db, key, userId, id)!;
      const session = await runtime.sessionCache.acquire(conn.id, String(conn.updated_at), conn.base_url, token);
      const groups = advertisedGroups(session, allowedGroups(conn)).map((g) => g.group);
      const who = session.username ? ` as ${session.username}` : "";
      return c.html(
        <span class="text-success">
          OK{who} — {groups.length ? groups.join(", ") : "no capabilities detected"}.
        </span>,
      );
    } catch (err) {
      return c.html(<span class="text-danger">Failed: {err instanceof Error ? err.message : String(err)}</span>);
    }
  });

  app.delete("/:id", async (c) => {
    const userId = c.var.session!.user_id;
    const id = c.req.param("id");
    const conn = getConnection(db, userId, id);
    if (conn && deleteConnection(db, userId, id)) {
      runtime.sessionCache.invalidate(id);
      recordAdmin(db, userId, "connection.delete", { target: `${conn.slug} (${conn.label})` });
    }
    return c.html(<ConnectionTable connections={listConnections(db, userId)} />);
  });

  return app;
}
