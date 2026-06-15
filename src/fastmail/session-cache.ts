import { getSession, type SessionInfo } from "./jmap.ts";
import { logger } from "../log.ts";

const log = logger("session-cache");

interface Entry {
  session: SessionInfo;
  fingerprint: string;
  lastUsed: number;
  fetchedAt: number;
  /** Per-connection reference cache (mailbox list, calendar list, …). */
  refs: Map<string, { value: unknown; at: number }>;
}

/**
 * A lightweight in-process replacement for a child-process supervisor: there is
 * no upstream server to spawn. Instead of a pool of stdio child processes, this caches the JMAP
 * **session metadata** (api URL + capabilities + account ids) per connection,
 * plus a small per-connection reference cache for rarely-changing lists. Entries
 * are keyed strictly by connection id (only obtainable via a `user_id`-scoped
 * query), so one user's session/token is never reachable from another's request.
 *
 * Sessions are fetched lazily, kept warm, re-fetched when the connection's
 * fingerprint changes (token rotation) or a TTL elapses, and reaped when idle.
 */
export class SessionCache {
  private entries = new Map<string, Entry>();
  private starting = new Map<string, Promise<SessionInfo>>();

  constructor(
    private ttlMs: number,
    private onFetch?: (ms: number) => void,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  /** Get (or fetch) the JMAP session for a connection. */
  async acquire(connId: string, fingerprint: string, baseUrl: string, token: string): Promise<SessionInfo> {
    const existing = this.entries.get(connId);
    const fresh = existing && Date.now() - existing.fetchedAt < this.ttlMs;
    if (existing && existing.fingerprint === fingerprint && fresh) {
      existing.lastUsed = Date.now();
      return existing.session;
    }
    // token rotated, fingerprint changed, or TTL elapsed — drop and re-fetch.
    if (existing) this.entries.delete(connId);

    const inFlight = this.starting.get(connId);
    if (inFlight) return inFlight;

    const startPromise = this.fetch(connId, fingerprint, baseUrl, token).finally(() => this.starting.delete(connId));
    this.starting.set(connId, startPromise);
    return startPromise;
  }

  private async fetch(connId: string, fingerprint: string, baseUrl: string, token: string): Promise<SessionInfo> {
    const startedAt = Date.now();
    const session = await getSession(baseUrl, token, this.fetchImpl);
    this.entries.set(connId, { session, fingerprint, lastUsed: Date.now(), fetchedAt: Date.now(), refs: new Map() });
    this.onFetch?.(Date.now() - startedAt);
    log.info(`fetched JMAP session for connection ${connId}`);
    return session;
  }

  /**
   * Get-or-load a reference value (e.g. the mailbox list) for a connection,
   * cached for `ttlMs`. Keeps frequently-read, rarely-changing lists snappy.
   */
  async ref<T>(connId: string, key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(connId);
    if (entry) {
      const hit = entry.refs.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    }
    const value = await loader();
    // re-read: the entry may have been replaced/reaped while loading
    this.entries.get(connId)?.refs.set(key, { value, at: Date.now() });
    return value;
  }

  /** Drop a connection's cached session + refs (on delete or token rotation). */
  invalidate(connId: string) {
    this.entries.delete(connId);
    log.info(`invalidated cached session for connection ${connId}`);
  }

  /** Drop sessions idle longer than `idleMs`. Called periodically. */
  reap(idleMs: number) {
    const cutoff = Date.now() - idleMs;
    for (const [connId, entry] of this.entries) {
      if (entry.lastUsed < cutoff) this.entries.delete(connId);
    }
  }

  get size() {
    return this.entries.size;
  }
}
