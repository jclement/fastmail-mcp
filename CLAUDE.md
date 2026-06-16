# CLAUDE.md

Guidance for working in this repo. Read this before making changes.

## What this is

A self-hosted, single-container **multi-user** service that fronts a user's
**Fastmail** account (mail, calendar, contacts) over an authenticated remote MCP
endpoint. It adds passkey auth (people), OAuth 2.1 + API tokens (agents),
per-user Fastmail API tokens (encrypted at rest), an audit log, and a public
anonymous status page. Runtime is **Bun + TypeScript + Hono**; UI is
**server-rendered Hono JSX + HTMX + Tailwind v4**; state is **bun:sqlite**.

It was forked from an Azure DevOps MCP wrapper; the auth/OAuth/audit/status
skeleton is shared, but the backend is entirely different (see below).

## Commands

`mise run dev` (hot reload), `mise run test` (`bun test`), `mise run typecheck`
(`tsc --noEmit`), `mise run build`, `mise run docker:build`. Direct: `bun test`,
`bun test test/isolation.integration.test.ts`. **Run `bunx tsc --noEmit` and
`bun test` before committing.** Dev needs `MASTER_KEY` set (or it uses a
throwaway key and warns — `mise run dev` sets `ALLOW_DEV_MASTER_KEY=1`).

## The core difference from a proxy wrapper

Fastmail has **no upstream MCP server**. It speaks **JMAP over HTTPS**,
authenticated with a bearer **API token** (session at
`https://api.fastmail.com/jmap/session`). So unlike a stdio-child proxy, the MCP
tools are implemented **in-process** in `src/fastmail/` and call JMAP directly.
There is no child process, no supervisor, no npm updater. A **session cache**
(`src/fastmail/session-cache.ts`) keeps each connection's JMAP session metadata +
a few reference lists warm; it is the lightweight stand-in for a process pool.

**A user's token must never be reachable by another user** — this is the
invariant the whole design protects. Routing, auth, and the proxy keep
`test/isolation.integration.test.ts` green.

## Architecture (`src/`)

- `server.ts` — boot: config → migrate DB → `SessionCache` → `Bun.serve` →
  SIGTERM (flush metrics, close db). `app.tsx` — Hono wiring, middleware order,
  `/mcp` endpoint.
- `config.ts` — env parsing incl. `MASTER_KEY`, `FASTMAIL_BASE_URL`, session
  cache TTLs. `crypto.ts` — AES-256-GCM seal/open for tokens (`sealSecret`/`openSecret`).
- `auth/` — `webauthn.ts` (multi-user passkeys), `sessions.ts`, `tokens.ts`
  (static + OAuth bearer; `AuthPrincipal.userId` is the tenant), `middleware.ts`,
  `scope.ts` (optional per-credential `TokenScope`: a connection allowlist + a
  per-capability read/write/none mode. `null` = unrestricted; it can only ever
  *narrow* access, never widen `caps_filter` or the tenant boundary. Read vs
  write is derived from each tool's `readOnlyHint`).
- `oauth/` — hand-rolled OAuth 2.1 AS; clients global, consent + grants per-user.
  The scope chosen at consent is stored on the consent row, threaded onto the
  auth code, and copied to the grant (survives refresh).
- `connections/store.ts` — connections CRUD; token seal/open; **every query
  scoped to `user_id`**. A connection is `{slug, label, base_url, token,
  caps_filter}`.
- `fastmail/` — the backend:
  - `jmap.ts` — JMAP client: `getSession`, `jmapRequest`, `responseFor`,
    `accountIdFor`, capability urns.
  - `session-cache.ts` — per-connection cached session + reference cache;
    lazy/fingerprint/reap, fingerprint = `connection.updated_at`.
  - `tools/{email,calendar,contacts,masked-email}.ts` — capability-grouped tool
    defs + handlers; `tools/registry.ts` resolves names→groups and gates by
    capability; `tools/types.ts` has `ToolContext`/`ToolGroup`.
- `mcp/` — `proxy.ts` (per-user `Server`, namespacing `<slug>__<tool>`, the
  tenant-isolation chokepoint in `tools/call`, capability gating), `respond.ts`,
  `runtime.ts` (`{ sessionCache, masterKey }`).
- `web/` — `layout.tsx`, `origin.ts`, `routes/*.tsx`. All scoped to
  `c.var.session!.user_id`.
- `db/` — `index.ts` (open + numbered migrations + settings KV),
  `migrations/0001_init.sql`.

## Conventions

- **Tenant scoping is non-negotiable.** Any new query touching user data takes a
  `userId` and filters by it. Any new MCP capability must resolve connections
  only via the authenticated `userId`.
- **Token hygiene:** never log or persist a plaintext token; decrypt only at
  JMAP-request time.
- **Capability gating:** a tool group is advertised only if the token's JMAP
  session has its capability urn AND it isn't excluded by the connection's
  `caps_filter`. Re-check both in `tools/call`, not just `tools/list`.
- **Schema changes** are new numbered migrations in `src/db/migrations/` — never
  edit an applied one. Simple config goes in the `settings` KV.
- **UI:** Hono JSX SSR + HTMX (vendored in `public/vendor/`, no CDN). If you
  change Tailwind classes, rebuild CSS (`bunx @tailwindcss/cli -i styles/app.css
  -o public/app.css`) — `public/app.css` is a gitignored build artifact.
- **Imports:** ESM with explicit `.ts`/`.tsx` extensions; JSX files are `.tsx`.
- **Tests:** `bun:test`. Use `test/helpers.ts` (`bootTestApp`, `createTestUser`)
  and `test/fake-jmap.ts` (an HTTP JMAP stand-in that echoes the bearer token) so
  no real account/token is needed. A connection's `base_url` is the injection
  seam — tests point it at the fake server. Keep it that way.

## JMAP coupling

All knowledge of how to talk to Fastmail lives in `src/fastmail/`. JMAP method
names, object shapes (Email/Mailbox/CalendarEvent/Contact), and capability urns
can drift between Fastmail's data models — change them only in the tool handlers
and `jmap.ts`. Calendar and contacts JMAP support is newer than mail; the runtime
capability gate means missing capabilities simply hide their tools rather than
erroring.

## Gotchas

- Env vars are read at boot; `bun --watch` reloads code but not env — restart
  `mise run dev` to change them.
- Losing `MASTER_KEY` makes all stored tokens unrecoverable. Rotating it requires
  re-encrypting every `connections` row.
- Registration is open by design (no admin). The network boundary is the
  perimeter; don't add an admin concept without a reason.
- Write tools are real: `email_send`, `email_delete` (permanent), and the
  calendar/contacts mutators act on the live account. Audit + clear error
  messages matter.
