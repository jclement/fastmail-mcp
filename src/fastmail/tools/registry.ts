import type { CapGroup } from "../../connections/store.ts";
import type { SessionInfo } from "../jmap.ts";
import { emailGroup } from "./email.ts";
import { calendarGroup } from "./calendar.ts";
import { contactsGroup } from "./contacts.ts";
import { maskedEmailGroup } from "./masked-email.ts";
import type { ToolGroup } from "./types.ts";

/** All tool groups, in display order. */
export const TOOL_GROUPS: ToolGroup[] = [emailGroup, calendarGroup, contactsGroup, maskedEmailGroup];

const BY_GROUP = new Map<CapGroup, ToolGroup>(TOOL_GROUPS.map((g) => [g.group, g]));
/** Resolve a bare (un-namespaced) tool name to the group that owns it. */
const BY_TOOL = new Map<string, ToolGroup>(TOOL_GROUPS.flatMap((g) => g.tools.map((t) => [t.name, g])));

export function groupForTool(toolName: string): ToolGroup | undefined {
  return BY_TOOL.get(toolName);
}

export function group(name: CapGroup): ToolGroup | undefined {
  return BY_GROUP.get(name);
}

/** Is a group reachable for this token? (Its capability urn is in the session.) */
export function capabilityAvailable(session: SessionInfo, g: ToolGroup): boolean {
  return session.primaryAccounts[g.capability] !== undefined;
}

/**
 * The groups a connection should advertise: present in the token's session AND
 * permitted by the connection's optional filter. `allowed` is the connection's
 * allowlist (see `allowedGroups` in the store).
 */
export function advertisedGroups(session: SessionInfo, allowed: Set<CapGroup>): ToolGroup[] {
  return TOOL_GROUPS.filter((g) => allowed.has(g.group) && capabilityAvailable(session, g));
}
