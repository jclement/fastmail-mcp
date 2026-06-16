import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { openSecret, secretLast4, sealSecret } from "../crypto.ts";

/** The fixed default JMAP session endpoint for Fastmail accounts. */
export const DEFAULT_BASE_URL = "https://api.fastmail.com/jmap/session";

/** Capability groups a connection can advertise (subject to the token's scopes). */
export const CAP_GROUPS = ["email", "calendar", "contacts", "masked_email"] as const;
export type CapGroup = (typeof CAP_GROUPS)[number];

/** Public view of a connection — never includes token material. */
export interface ConnectionRow {
  id: string;
  user_id: number;
  slug: string;
  label: string;
  base_url: string;
  token_last4: string | null;
  caps_filter: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

interface SecretRow extends ConnectionRow {
  token_ciphertext: Uint8Array;
  token_nonce: Uint8Array;
  token_tag: Uint8Array;
}

const PUBLIC_COLS =
  "id, user_id, slug, label, base_url, token_last4, caps_filter, created_at, updated_at, last_used_at";

export function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

export interface NewConnection {
  slug?: string;
  label?: string;
  baseUrl?: string | null;
  token: string;
  capsFilter?: string | null;
}

export class ConnectionError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/**
 * Validate and normalize a JMAP session URL. We require https:// so a token is
 * never sent in clear text — with a localhost exception so the test fake (and
 * local self-hosted JMAP servers) can run over http.
 */
function normalizeBaseUrl(raw: string | null | undefined): string {
  const value = raw?.trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConnectionError("INVALID_BASE_URL", `Base URL is not a valid URL: ${value}`);
  }
  const isLocalhost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !isLocalhost) {
    throw new ConnectionError("INVALID_BASE_URL", "Base URL must be https:// (except on localhost).");
  }
  return url.toString();
}

/** Validate the optional capability allowlist; returns a normalized comma list or null. */
function normalizeCapsFilter(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const parts = value
    .toLowerCase()
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const p of parts) {
    if (!(CAP_GROUPS as readonly string[]).includes(p)) {
      throw new ConnectionError("INVALID_CAPS_FILTER", `Unknown capability '${p}'. Use: ${CAP_GROUPS.join(", ")}.`);
    }
  }
  return parts.length ? [...new Set(parts)].join(",") : null;
}

export function createConnection(db: Database, key: Buffer, userId: number, input: NewConnection): ConnectionRow {
  const token = input.token.trim();
  if (!token) throw new ConnectionError("INVALID_TOKEN", "A Fastmail API token is required.");
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const capsFilter = normalizeCapsFilter(input.capsFilter);
  const label = input.label?.trim() || "Fastmail";
  const slug = slugify(input.slug?.trim() || label);
  if (!slug) throw new ConnectionError("INVALID_SLUG", "Could not derive a slug — provide one explicitly.");

  const exists = db
    .query<{ id: string }, [number, string]>("SELECT id FROM connections WHERE user_id = ? AND slug = ?")
    .get(userId, slug);
  if (exists) throw new ConnectionError("DUPLICATE_SLUG", `You already have a connection named '${slug}'.`);

  const sealed = sealSecret(key, token);
  const id = randomBytes(12).toString("base64url");
  db.query(
    `INSERT INTO connections (id, user_id, slug, label, base_url, token_ciphertext, token_nonce, token_tag, token_last4, caps_filter)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, userId, slug, label, baseUrl, sealed.ciphertext, sealed.nonce, sealed.tag, secretLast4(token), capsFilter);
  return getConnection(db, userId, id)!;
}

export function listConnections(db: Database, userId: number): ConnectionRow[] {
  return db
    .query<ConnectionRow, [number]>(`SELECT ${PUBLIC_COLS} FROM connections WHERE user_id = ? ORDER BY created_at`)
    .all(userId);
}

/** Fetch one connection, scoped to the owning user. */
export function getConnection(db: Database, userId: number, id: string): ConnectionRow | null {
  return db
    .query<ConnectionRow, [string, number]>(`SELECT ${PUBLIC_COLS} FROM connections WHERE id = ? AND user_id = ?`)
    .get(id, userId);
}

export function getConnectionBySlug(db: Database, userId: number, slug: string): ConnectionRow | null {
  return db
    .query<ConnectionRow, [string, number]>(`SELECT ${PUBLIC_COLS} FROM connections WHERE slug = ? AND user_id = ?`)
    .get(slug, userId);
}

/** Decrypt the API token for a connection. Caller must already have scoped to the user. */
export function openConnectionToken(db: Database, key: Buffer, userId: number, id: string): string | null {
  const row = db
    .query<SecretRow, [string, number]>("SELECT * FROM connections WHERE id = ? AND user_id = ?")
    .get(id, userId);
  if (!row) return null;
  return openSecret(key, {
    ciphertext: Buffer.from(row.token_ciphertext),
    nonce: Buffer.from(row.token_nonce),
    tag: Buffer.from(row.token_tag),
  });
}

/** Rotate the token; bumps updated_at so the session cache re-fetches. */
export function updateConnectionToken(db: Database, key: Buffer, userId: number, id: string, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) throw new ConnectionError("INVALID_TOKEN", "A Fastmail API token is required.");
  const sealed = sealSecret(key, trimmed);
  const res = db
    .query(
      "UPDATE connections SET token_ciphertext = ?, token_nonce = ?, token_tag = ?, token_last4 = ?, updated_at = unixepoch() WHERE id = ? AND user_id = ?",
    )
    .run(sealed.ciphertext, sealed.nonce, sealed.tag, secretLast4(trimmed), id, userId);
  return res.changes > 0;
}

export function deleteConnection(db: Database, userId: number, id: string): boolean {
  return db.query("DELETE FROM connections WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}

export function touchConnection(db: Database, id: string) {
  db.query("UPDATE connections SET last_used_at = unixepoch() WHERE id = ?").run(id);
}

/** The capability groups allowed for a connection (filter ∩ all groups). null filter = all. */
export function allowedGroups(conn: ConnectionRow): Set<CapGroup> {
  if (!conn.caps_filter) return new Set(CAP_GROUPS);
  const allowed = new Set(conn.caps_filter.split(",") as CapGroup[]);
  return new Set(CAP_GROUPS.filter((g) => allowed.has(g)));
}
