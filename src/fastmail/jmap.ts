/**
 * Minimal JMAP client for Fastmail. There is no upstream MCP server to proxy to:
 * Fastmail speaks JMAP over HTTPS, authenticated with `Authorization: Bearer
 * <token>`. We fetch the session resource once (cached per connection) to learn
 * the API URL and which capabilities the token can reach, then POST method
 * batches to the API URL. The token is passed only in the Authorization header
 * and never logged.
 */

export const URN = {
  core: "urn:ietf:params:jmap:core",
  mail: "urn:ietf:params:jmap:mail",
  submission: "urn:ietf:params:jmap:submission",
  calendars: "urn:ietf:params:jmap:calendars",
  contacts: "urn:ietf:params:jmap:contacts",
  // Fastmail's vendor extension; capability + MaskedEmail/{get,set}.
  maskedEmail: "https://www.fastmail.com/dev/maskedemail",
} as const;

export interface JmapAccount {
  name: string;
  isPersonal?: boolean;
  isReadOnly?: boolean;
  accountCapabilities?: Record<string, unknown>;
}

export interface SessionInfo {
  apiUrl: string;
  downloadUrl?: string;
  uploadUrl?: string;
  username?: string;
  /** Top-level capability urns advertised for this token. */
  capabilities: Set<string>;
  /** urn → primary accountId. */
  primaryAccounts: Record<string, string>;
  accounts: Record<string, JmapAccount>;
}

/** A method call tuple: [name, arguments, callId]. */
export type MethodCall = [string, Record<string, unknown>, string];
/** A method response tuple: [name, result, callId]. ("error" name on failure.) */
export type MethodResponse = [string, Record<string, unknown>, string];

export class JmapError extends Error {
  constructor(
    public code: string,
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/** Map an HTTP failure to a clear, non-secret error. */
async function httpError(res: Response, what: string): Promise<JmapError> {
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  if (res.status === 401 || res.status === 403) {
    return new JmapError(
      "TOKEN_REJECTED",
      `${what} was rejected (HTTP ${res.status}). The Fastmail API token is invalid, revoked, or missing the required scope.`,
      res.status,
    );
  }
  return new JmapError("JMAP_HTTP_ERROR", `${what} failed: HTTP ${res.status}${detail ? ` — ${detail}` : ""}`, res.status);
}

/** Fetch and parse the JMAP session resource for a token. */
export async function getSession(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch): Promise<SessionInfo> {
  let res: Response;
  try {
    res = await fetchImpl(baseUrl, { headers: authHeaders(token) });
  } catch (err) {
    throw new JmapError("JMAP_UNREACHABLE", `Could not reach JMAP session at ${baseUrl}: ${err instanceof Error ? err.message : err}`);
  }
  if (!res.ok) throw await httpError(res, "Fetching the JMAP session");

  const raw = (await res.json()) as {
    apiUrl?: string;
    downloadUrl?: string;
    uploadUrl?: string;
    username?: string;
    capabilities?: Record<string, unknown>;
    primaryAccounts?: Record<string, string>;
    accounts?: Record<string, JmapAccount>;
  };
  if (!raw.apiUrl) throw new JmapError("JMAP_BAD_SESSION", "JMAP session response did not include an apiUrl.");

  return {
    apiUrl: new URL(raw.apiUrl, baseUrl).toString(),
    downloadUrl: raw.downloadUrl,
    uploadUrl: raw.uploadUrl,
    username: raw.username,
    capabilities: new Set(Object.keys(raw.capabilities ?? {})),
    primaryAccounts: raw.primaryAccounts ?? {},
    accounts: raw.accounts ?? {},
  };
}

/** POST a JMAP method batch and return the method responses. */
export async function jmapRequest(
  apiUrl: string,
  token: string,
  using: string[],
  methodCalls: MethodCall[],
  fetchImpl: typeof fetch = fetch,
): Promise<MethodResponse[]> {
  let res: Response;
  try {
    res = await fetchImpl(apiUrl, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ using, methodCalls }),
    });
  } catch (err) {
    throw new JmapError("JMAP_UNREACHABLE", `Could not reach JMAP API at ${apiUrl}: ${err instanceof Error ? err.message : err}`);
  }
  if (!res.ok) throw await httpError(res, "The JMAP request");
  const body = (await res.json()) as { methodResponses?: MethodResponse[] };
  return body.methodResponses ?? [];
}

/** Find a method response by callId; throws a JmapError if the method returned an error. */
export function responseFor(responses: MethodResponse[], callId: string): Record<string, unknown> {
  const found = responses.find((r) => r[2] === callId);
  if (!found) throw new JmapError("JMAP_NO_RESPONSE", `No JMAP response for call '${callId}'.`);
  const [name, args] = found;
  if (name === "error") {
    const type = (args.type as string) ?? "unknown";
    const desc = (args.description as string) ?? "";
    throw new JmapError("JMAP_METHOD_ERROR", `JMAP method error '${type}'${desc ? `: ${desc}` : ""}`);
  }
  return args;
}

/** The accountId for a urn, or throw if the token can't reach it. */
export function accountIdFor(session: SessionInfo, urn: string): string {
  const id = session.primaryAccounts[urn];
  if (!id) throw new JmapError("CAPABILITY_UNAVAILABLE", `This token has no account for ${urn}.`);
  return id;
}
