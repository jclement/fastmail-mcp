import type { Database } from "bun:sqlite";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { AuthPrincipal } from "../auth/tokens.ts";
import {
  allowedGroups,
  getConnectionBySlug,
  listConnections,
  openConnectionToken,
  touchConnection,
  type ConnectionRow,
} from "../connections/store.ts";
import type { SessionCache } from "../fastmail/session-cache.ts";
import type { SessionInfo } from "../fastmail/jmap.ts";
import { advertisedGroups, groupForTool } from "../fastmail/tools/registry.ts";
import { makeContext } from "../fastmail/tools/types.ts";
import { connectionAllowed, modeFor, toolAllowed } from "../auth/scope.ts";
import { fail, ok } from "./respond.ts";
import { logger } from "../log.ts";

const log = logger("proxy");

/** Tool namespace separator: `<slug>__<tool>`. */
const SEP = "__";

export const SERVER_INSTRUCTIONS = `Fastmail MCP (multi-tenant).

This server exposes your Fastmail account(s) over JMAP. Each connection is one
Fastmail API token; the tools available for it depend on what that token can
reach — mail, calendar, contacts, and/or masked email. Tools are namespaced by connection slug
as "<slug>__<tool>" (e.g. "<slug>__email_search"). Call list_connections first to
see your connections and their detected capabilities, then call the namespaced
tools. You only ever see your own connections — tokens never cross between users.`;

export interface ProxyDeps {
  db: Database;
  sessionCache: SessionCache;
  masterKey: Buffer;
  principal: AuthPrincipal;
  /** Audit/metrics hook: connection slug (null for native tools), tool name, args, result, duration. */
  onCall?: (connection: string | null, tool: string, args: Record<string, unknown>, result: CallToolResult, ms: number) => void;
}

function splitName(qualified: string): { slug: string; name: string } | null {
  const i = qualified.indexOf(SEP);
  if (i <= 0) return null;
  return { slug: qualified.slice(0, i), name: qualified.slice(i + SEP.length) };
}

/**
 * Build a per-user MCP server. The server is bound to exactly one user —
 * `deps.principal.userId` — and every connection lookup is scoped to that user,
 * so there is no path from this server to another user's connection or token.
 */
export function createProxyServer(deps: ProxyDeps): Server {
  const { db, sessionCache, masterKey, principal } = deps;
  const userId = principal.userId;
  // Optional per-credential restriction; null = unrestricted. Only ever narrows.
  const scope = principal.scope ?? null;

  const server = new Server(
    { name: "fastmail-mcp", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  /** Resolve (and lazily fetch) the JMAP session for one of this user's connections. */
  async function sessionFor(conn: ConnectionRow): Promise<SessionInfo> {
    const token = openConnectionToken(db, masterKey, userId, conn.id);
    if (token == null) throw new Error(`Connection ${conn.slug} not found`);
    const session = await sessionCache.acquire(conn.id, String(conn.updated_at), conn.base_url, token);
    touchConnection(db, conn.id);
    return session;
  }

  /** A ToolContext for a connection (decrypts the token at call time). */
  function contextFor(conn: ConnectionRow, session: SessionInfo) {
    const token = openConnectionToken(db, masterKey, userId, conn.id);
    if (token == null) throw new Error(`Connection ${conn.slug} not found`);
    return makeContext({ session, token, connId: conn.id, cache: sessionCache });
  }

  const listConnectionsTool: Tool = {
    name: "list_connections",
    description:
      "List your configured Fastmail connections with their detected capabilities (mail/calendar/contacts/masked_email). Tools for each connection are exposed as '<slug>__<tool>'.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const conns = listConnections(db, userId);
    const tools: Tool[] = [listConnectionsTool];
    await Promise.all(
      conns.map(async (conn) => {
        // Scope can hide a whole connection from this credential.
        if (!connectionAllowed(scope, conn.id)) return;
        try {
          const session = await sessionFor(conn);
          const groups = advertisedGroups(session, allowedGroups(conn));
          for (const g of groups) {
            for (const t of g.tools) {
              // Scope further filters by group mode (none hides; read drops writes).
              if (!toolAllowed(scope, g.group, t)) continue;
              tools.push({
                ...t,
                name: `${conn.slug}${SEP}${t.name}`,
                description: `[${conn.label}] ${t.description ?? ""}`.trim(),
              });
            }
          }
        } catch (err) {
          // A broken connection (bad/revoked token) must not blank out the whole
          // list — surface it as a single non-callable marker instead.
          log.warn(`session fetch failed for connection ${conn.slug}: ${err instanceof Error ? err.message : err}`);
          tools.push({
            name: `${conn.slug}${SEP}connection_unavailable`,
            description: `[${conn.label}] This connection could not start (check its API token in the web UI).`,
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          });
        }
      }),
    );
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const fullName = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const started = Date.now();
    const elapsed = () => Date.now() - started;

    if (fullName === "list_connections") {
      const result = ok(
        listConnections(db, userId)
          .filter((c) => connectionAllowed(scope, c.id))
          .map((c) => ({
            slug: c.slug,
            label: c.label,
            // group:mode for each usable group (e.g. "email:r"); "none" groups omitted.
            capabilities: [...allowedGroups(c)]
              .map((g) => ({ g, mode: modeFor(scope, g) }))
              .filter((x) => x.mode !== "none")
              .map((x) => `${x.g}:${x.mode}`),
          })),
      );
      deps.onCall?.(null, fullName, args, result, elapsed());
      return result;
    }

    const parsed = splitName(fullName);
    if (!parsed) {
      const result = fail("INVALID_TOOL", `Tool '${fullName}' is not namespaced. Use '<slug>__<tool>'; call list_connections.`);
      deps.onCall?.(null, fullName, args, result, elapsed());
      return result;
    }
    // Tenant-isolation chokepoint: the slug is resolved ONLY among this user's
    // connections. A slug belonging to another user simply isn't found here.
    const conn = getConnectionBySlug(db, userId, parsed.slug);
    if (!conn) {
      const result = fail("UNKNOWN_CONNECTION", `No connection '${parsed.slug}'. Call list_connections to see yours.`);
      deps.onCall?.(parsed.slug, parsed.name, args, result, elapsed());
      return result;
    }
    // Scope check: this credential may not be allowed to reach this connection.
    if (!connectionAllowed(scope, conn.id)) {
      const result = fail("FORBIDDEN_CONNECTION", `This credential is not scoped to connection '${conn.slug}'.`);
      deps.onCall?.(conn.slug, parsed.name, args, result, elapsed());
      return result;
    }

    const grp = groupForTool(parsed.name);
    if (!grp) {
      const result = fail("UNKNOWN_TOOL", `Tool '${parsed.name}' is not a Fastmail tool.`);
      deps.onCall?.(conn.slug, parsed.name, args, result, elapsed());
      return result;
    }
    // Scope check: the group may be hidden or read-only for this credential.
    const toolDef = grp.tools.find((t) => t.name === parsed.name);
    if (toolDef && !toolAllowed(scope, grp.group, toolDef)) {
      const result =
        modeFor(scope, grp.group) === "none"
          ? fail("FORBIDDEN_CAPABILITY", `This credential is not scoped to ${grp.group} on '${conn.slug}'.`)
          : fail("READ_ONLY_TOKEN", `This credential has read-only ${grp.group} access; '${parsed.name}' is a write tool.`);
      deps.onCall?.(conn.slug, parsed.name, args, result, elapsed());
      return result;
    }

    try {
      const session = await sessionFor(conn);
      // Re-check the group is both permitted by the filter and reachable by the token.
      if (!advertisedGroups(session, allowedGroups(conn)).includes(grp)) {
        const result = fail(
          "CAPABILITY_UNAVAILABLE",
          `This connection cannot use '${parsed.name}' (token lacks the ${grp.group} capability, or it is filtered out).`,
        );
        deps.onCall?.(conn.slug, parsed.name, args, result, elapsed());
        return result;
      }
      const ctx = contextFor(conn, session);
      const result = await grp.call(ctx, parsed.name, args);
      deps.onCall?.(conn.slug, parsed.name, args, result, elapsed());
      return result;
    } catch (err) {
      const result = fail("UPSTREAM_ERROR", err instanceof Error ? err.message : String(err));
      deps.onCall?.(conn.slug, parsed.name, args, result, elapsed());
      return result;
    }
  });

  return server;
}
