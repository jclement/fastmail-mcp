# Fastmail MCP (multi-user wrapper)

A self-hosted, single-container service that exposes your **Fastmail** account
(mail, calendar, contacts) to AI agents over an **authenticated remote MCP
endpoint**. It handles auth (passkeys for people, OAuth 2.1 / API tokens for
agents) and **per-user Fastmail API tokens**, and implements the tools directly
against Fastmail's [JMAP](https://jmap.io/) API.

It is **multi-user with no admin**: anyone who can reach it self-registers and
manages their own connections. A user's token is never reachable by another user.

## How it works

Fastmail speaks JMAP over HTTPS, authenticated with a bearer **API token**
(`Authorization: Bearer <token>`). The token's session resource
(`https://api.fastmail.com/jmap/session`) advertises which capabilities it can
reach — mail, calendars, contacts, masked email. There is **no upstream MCP
server to proxy to**, so this wrapper implements the tools in-process and:

- caches each connection's JMAP **session metadata** (api URL + capabilities +
  account ids) and a few reference lists (mailboxes, calendars) — a light
  session cache, not a pool of child processes;
- **advertises tool groups based on the token's scopes** — add a token with
  Mail / Calendars / Contacts access and exactly those tools light up;
- fronts agents with a single `/mcp` endpoint (Streamable HTTP + bearer auth)
  that, per request, builds a proxy bound to exactly one authenticated user;
- exposes tools **namespaced** per connection as `<slug>__<tool>`, and audits
  every call.

```
agent ──Bearer──▶ /mcp ──(user-scoped proxy)──▶ JMAP(userX token)
                                              └─▶ JMAP(userY token)
```

### The never-bleed guarantee

- Every bearer credential resolves to a `user_id`. The proxy is built per request
  and bound to that one user.
- `tools/list` only iterates that user's connections; `tools/call` re-validates
  the slug belongs to the user before routing (`src/mcp/proxy.ts`).
- Cached sessions are keyed by `connection_id`, which is only ever obtained via
  `WHERE user_id = ?`. There is no code path from one user's request to another
  user's connection or token.
- Tokens are encrypted at rest with AES-256-GCM under `MASTER_KEY`
  (`src/crypto.ts`), decrypted only in memory at JMAP-request time, never logged.
- `test/isolation.integration.test.ts` boots the app with two users and proves a
  user can't list or call another user's tools, even by guessing the slug, and
  that each user's JMAP requests carry *their own* token.

## Tools

Advertised per connection, gated by the token's capabilities:

- **email** — `email_list_mailboxes`, `email_search`, `email_get`,
  `email_get_thread`, `email_create_draft`, `email_send`, `email_move`,
  `email_set_flags`, `email_delete` (Trash or permanent).
- **calendar** — `calendar_list`, `calendar_search_events`, `calendar_get_event`,
  `calendar_create_event`, `calendar_update_event`, `calendar_delete_event`.
- **contacts** — `contacts_search`, `contacts_get`, `contacts_list_groups`,
  `contacts_create`, `contacts_update`, `contacts_delete`.
- **masked_email** — `masked_email_list`, `masked_email_get`,
  `masked_email_create`, `masked_email_update`, `masked_email_delete`. Gated on
  Fastmail's `https://www.fastmail.com/dev/maskedemail` capability.

## Live status wall

The root path `/` is a public, no-auth dashboard showing **aggregate, anonymous**
activity across all accounts: lifetime tool calls, calls/min, p50/p95 latency,
error rate, a 24-hour sparkline, cached JMAP sessions, and a live feed of recent
calls (generic tool names only — never users, mailboxes, slugs, args, or tokens).
It updates over SSE (`/status/stream`); `/status/json` is the snapshot.

Counters live in memory (`src/metrics.ts`), flush to the DB every 30s (lifetime
totals survive restarts), and push to connected browsers every few minutes.

## Quick start (dev)

```sh
bun install
mise run dev   # http://localhost:3000
```

`mise run dev` sets `ALLOW_DEV_MASTER_KEY=1`, which opts into a built-in
`"DEVELOPMENT"` key so locally stored tokens survive restarts. **Any deployment
without `MASTER_KEY` and without that explicit flag refuses to boot** — so a
misconfigured server can never silently encrypt real tokens with the public dev key.

Open `/register`, create a passkey, then add a connection on the Connections page
using a Fastmail API token (create one under Fastmail → Settings → Privacy &
Security → API tokens with the Mail / Calendars / Contacts scopes you want).
Create an API token on the Tokens page and point a client at it:

```sh
claude mcp add --transport http fastmail http://localhost:3000/mcp \
  --header "Authorization: Bearer <token>"
```

Ask the agent to call `list_connections`, then `<slug>__<tool>`.

### Scoping a credential

Both API tokens and OAuth-connected clients can be **scoped** to narrow what they
can do. When creating an API token (or approving an OAuth client on the consent
screen) you can restrict it to a subset of your connections and set a per-capability
mode of **Full**, **Read-only**, or **None** (email / calendar / contacts / masked
email). A scope only ever *narrows* access — it intersects with the connection's own
capability filter and never widens it. Leaving everything at the defaults grants full
access (unchanged behaviour). Read vs write is derived from each tool, so a read-only
mode advertises only the safe tools and rejects writes (`email_send`,
`masked_email_create`, etc.).

## Deploy

Single container. Put it behind a TLS-terminating proxy/tunnel that sets
`X-Forwarded-Proto`/`X-Forwarded-Host` (passkeys need a secure origin). Sample composes in [`deploy/`](deploy/):

- [`docker-compose.yml`](deploy/docker-compose.yml) — direct (publishes port 3000)
- [`docker-compose.cloudflared.yml`](deploy/docker-compose.cloudflared.yml) — behind a Cloudflare Tunnel
- [`docker-compose.gatecrash.yml`](deploy/docker-compose.gatecrash.yml) — behind a self-hosted [Gatecrash](https://github.com/jclement/gatecrash) tunnel

> **Open registration:** anyone who can reach the URL can create an account.
> Tokens stay isolated per user, but the **network boundary is your real
> perimeter** — front it with a VPN / private ingress / Cloudflare Access.

> **Back up `MASTER_KEY`.** Losing it makes every stored token unrecoverable.

> **Write access is real.** Mail tools can send and (if asked) permanently delete
> messages; calendar/contacts tools can create, update, and delete. Scope tokens
> accordingly.

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `MASTER_KEY` | (required) | 32-byte base64/hex key; encrypts tokens at rest. Required unless `ALLOW_DEV_MASTER_KEY=1` |
| `ALLOW_DEV_MASTER_KEY` | `0` | Local dev only: opt into the built-in insecure key when `MASTER_KEY` is unset |
| `PUBLIC_URL` | unset (derive from proxy) | Hard-pin the public origin/rpID |
| `PORT` | `3000` | Listen port |
| `FASTMAIL_BASE_URL` | `https://api.fastmail.com/jmap/session` | Default JMAP session endpoint offered when adding a connection |
| `SESSION_IDLE_MS` | `600000` | Drop an idle cached JMAP session after this |
| `SESSION_TTL_MS` | `1800000` | Re-fetch a cached JMAP session older than this |
| `AUTH_RESET` | `0` | Wipe all passkeys + sessions on boot |

## Development

```sh
mise run test        # bun test
mise run typecheck   # tsc --noEmit
mise run build       # CSS + bundle to dist/
mise run docker:build
```

Tests use `test/fake-jmap.ts` — a tiny HTTP JMAP server that stands in for
Fastmail's endpoint (it echoes the bearer token so isolation can be proven), so
no real account/token is needed.
