import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { CapGroup } from "../../connections/store.ts";
import { jmapRequest, type MethodCall, type MethodResponse, type SessionInfo } from "../jmap.ts";
import type { SessionCache } from "../session-cache.ts";

/** Everything a tool handler needs to talk JMAP for one connection. */
export interface ToolContext {
  session: SessionInfo;
  token: string;
  connId: string;
  cache: SessionCache;
  /** POST a JMAP method batch using this connection's apiUrl + token. */
  request(using: string[], methodCalls: MethodCall[]): Promise<MethodResponse[]>;
}

export function makeContext(opts: {
  session: SessionInfo;
  token: string;
  connId: string;
  cache: SessionCache;
  fetchImpl?: typeof fetch;
}): ToolContext {
  const { session, token, connId, cache } = opts;
  return {
    session,
    token,
    connId,
    cache,
    request: (using, methodCalls) => jmapRequest(session.apiUrl, token, using, methodCalls, opts.fetchImpl ?? fetch),
  };
}

/**
 * A group of capability-gated tools. The proxy advertises a group's tools only
 * when `capability` is present in the token's session and the group is allowed
 * by the connection's optional filter.
 */
export interface ToolGroup {
  group: CapGroup;
  /** JMAP capability urn that must be reachable for this group to be offered. */
  capability: string;
  tools: Tool[];
  call(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

/** Mark which tools mutate (for clearer audit + the destructive ones). */
export const READ_ONLY = { readOnlyHint: true } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true } as const;
