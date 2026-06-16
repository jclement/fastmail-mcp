/**
 * Per-credential capability scope. A scope is an OPTIONAL restriction attached
 * to a bearer credential (a static API key or an OAuth grant). It can only ever
 * *narrow* what the credential reaches — it composes by intersection with the
 * user-level tenant isolation and the connection's `caps_filter`, and never
 * widens them.
 *
 * A `null` scope means "unrestricted" (full access). Every legacy token and any
 * credential created without a scope is unrestricted, so behaviour is unchanged
 * unless a scope is explicitly set.
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { CAP_GROUPS, type CapGroup } from "../connections/store.ts";

/** Access mode for a capability group: full read+write, read-only, or hidden. */
export type Mode = "rw" | "r" | "none";

const MODES: readonly Mode[] = ["rw", "r", "none"];

export interface TokenScope {
  v: 1;
  /** Connection ids the credential may reach, or "*" for all of the user's. */
  connections: "*" | string[];
  /** Mode per capability group. All CAP_GROUPS are present. */
  modes: Record<CapGroup, Mode>;
}

function isMode(v: unknown): v is Mode {
  return typeof v === "string" && (MODES as readonly string[]).includes(v);
}

/** Fill any missing groups with "rw" so the record is always complete. */
function completeModes(partial: Partial<Record<CapGroup, Mode>>): Record<CapGroup, Mode> {
  const modes = {} as Record<CapGroup, Mode>;
  for (const g of CAP_GROUPS) modes[g] = isMode(partial[g]) ? (partial[g] as Mode) : "rw";
  return modes;
}

/** Parse a stored scope JSON. `null`/empty/invalid all mean "unrestricted". */
export function parseScope(json: string | null | undefined): TokenScope | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Partial<TokenScope>;
    const connections =
      raw.connections === "*" || raw.connections === undefined
        ? "*"
        : Array.isArray(raw.connections)
          ? raw.connections.filter((c): c is string => typeof c === "string")
          : "*";
    return { v: 1, connections, modes: completeModes(raw.modes ?? {}) };
  } catch {
    return null;
  }
}

export function serializeScope(scope: TokenScope): string {
  return JSON.stringify(scope);
}

/** Build a scope from UI/form input (missing groups default to "rw"). */
export function scopeFromForm(
  connections: "*" | string[],
  modes: Partial<Record<CapGroup, Mode>>,
): TokenScope {
  return { v: 1, connections, modes: completeModes(modes) };
}

/** A scope that restricts nothing — equivalent to no scope at all (store NULL). */
export function isUnrestricted(scope: TokenScope): boolean {
  return scope.connections === "*" && CAP_GROUPS.every((g) => scope.modes[g] === "rw");
}

/**
 * Build a scope from a posted HTML form, shared by the API-key and OAuth consent
 * screens. Convention: a checkbox `conn_<id>` per connection (selecting all, or
 * none being rendered, means "*"), and a `mode_<group>` select of rw|r|none.
 * Returns null when the result restricts nothing (so we store NULL = full access).
 */
export function parseScopeForm(
  body: Record<string, unknown>,
  allConnIds: string[],
): TokenScope | null {
  const selected = allConnIds.filter((id) => body[`conn_${id}`] != null && body[`conn_${id}`] !== "");
  const connections: "*" | string[] = selected.length === allConnIds.length ? "*" : selected;
  const modes: Partial<Record<CapGroup, Mode>> = {};
  for (const g of CAP_GROUPS) {
    const v = body[`mode_${g}`];
    if (isMode(v)) modes[g] = v;
  }
  const scope = scopeFromForm(connections, modes);
  return isUnrestricted(scope) ? null : scope;
}

/** A short human summary of a scope for the UI ("full access" when null). */
export function describeScope(scope: TokenScope | null): string {
  if (!scope) return "full access";
  const conns = scope.connections === "*" ? "all connections" : `${scope.connections.length} connection(s)`;
  const narrowed = CAP_GROUPS.filter((g) => scope.modes[g] !== "rw").map((g) => `${g} ${scope.modes[g]}`);
  return narrowed.length ? `${conns}; ${narrowed.join(", ")}` : conns;
}

/** Whether a credential with this scope may reach a connection. null = yes. */
export function connectionAllowed(scope: TokenScope | null, connId: string): boolean {
  if (!scope) return true;
  return scope.connections === "*" || scope.connections.includes(connId);
}

/** The mode a scope grants for a capability group. null scope = "rw". */
export function modeFor(scope: TokenScope | null, group: CapGroup): Mode {
  if (!scope) return "rw";
  return scope.modes[group] ?? "rw";
}

/** A tool is read-only iff it carries the READ_ONLY annotation. */
export function isReadOnlyTool(tool: Tool): boolean {
  return tool.annotations?.readOnlyHint === true;
}

/** Whether a scope permits calling a specific tool within a group. */
export function toolAllowed(scope: TokenScope | null, group: CapGroup, tool: Tool): boolean {
  const mode = modeFor(scope, group);
  if (mode === "none") return false;
  if (mode === "r") return isReadOnlyTool(tool);
  return true;
}
