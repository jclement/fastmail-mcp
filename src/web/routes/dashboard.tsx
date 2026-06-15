import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import type { Config } from "../../config.ts";
import { Layout, Card } from "../layout.tsx";
import type { AuthEnv } from "../../auth/middleware.ts";
import { listConnections } from "../../connections/store.ts";
import { listApiTokens } from "../../auth/tokens.ts";
import { listUserOAuthClients } from "../../oauth/router.ts";
import { getUser } from "../../auth/webauthn.ts";

function Stat(props: { label: string; value: string | number; href: string }) {
  return (
    <a href={props.href} class="rounded-lg border border-base-700 bg-base-900 p-5 hover:border-base-600">
      <div class="text-2xl font-semibold">{props.value}</div>
      <div class="text-sm text-text-muted">{props.label}</div>
    </a>
  );
}

export function dashboardRouter(db: Database, config: Config): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get("/", (c) => {
    const userId = c.var.session!.user_id;
    const user = getUser(db, userId);
    const conns = listConnections(db, userId);
    const tokens = listApiTokens(db, userId).filter((t) => !t.revoked_at);
    const clients = listUserOAuthClients(db, userId);
    return c.html(
      <Layout title="Dashboard" activeNav="/app" userName={user?.display_name}>
        <div class="space-y-6">
          <h1 class="text-xl font-semibold">Welcome{user ? `, ${user.display_name}` : ""}</h1>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Stat label="Connections" value={conns.length} href="/app/connections" />
            <Stat label="API tokens" value={tokens.length} href="/app/tokens" />
            <Stat label="Connected clients" value={clients.length} href="/app/clients" />
          </div>
          <Card title="MCP endpoint">
            <p class="text-sm text-text-muted">
              Point your MCP client at <span class="font-mono">{c.var.publicOrigin}/mcp</span>. Tools are namespaced
              <span class="font-mono"> &lt;slug&gt;__&lt;tool&gt;</span>; call <span class="font-mono">list_connections</span> to discover them.
            </p>
          </Card>
          <Card title="How it works">
            <p class="text-sm text-text-muted">
              Each connection is one Fastmail API token. The mail, calendar, and contacts tools are advertised
              automatically based on what that token's <span class="font-mono">JMAP</span> session can reach — no upstream
              server to manage. The token is encrypted at rest and used only to talk to Fastmail.
            </p>
          </Card>
        </div>
      </Layout>,
    );
  });

  return app;
}
