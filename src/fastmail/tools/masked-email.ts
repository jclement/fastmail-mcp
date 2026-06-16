import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { ok, fail } from "../../mcp/respond.ts";
import { URN, accountIdFor, responseFor } from "../jmap.ts";
import { DESTRUCTIVE, READ_ONLY, type ToolContext, type ToolGroup } from "./types.ts";

/**
 * Masked Email is Fastmail's vendor JMAP extension (capability
 * `https://www.fastmail.com/dev/maskedemail`). It supports only the standard
 * `MaskedEmail/get` and `MaskedEmail/set` methods — there is no `/query` — so
 * listing fetches everything with `ids: null` and filters client-side.
 *
 * `id`, `email`, `createdAt` and `lastMessageAt` are server-set. `state` is the
 * lifecycle: `pending` (auto-enables on first received message, auto-deletes
 * after 24h if unused), `enabled` (receives normally), `disabled` (mail goes
 * straight to trash) and `deleted` (mail is bounced). New addresses default to
 * `enabled` so they are usable immediately.
 */

// `emailPrefix` is create-only — Fastmail rejects it as a gettable property.
const MASKED_PROPS = [
  "id",
  "email",
  "state",
  "forDomain",
  "description",
  "url",
  "createdAt",
  "lastMessageAt",
  "createdBy",
];

const STATES = ["pending", "enabled", "disabled", "deleted"] as const;
type MaskedState = (typeof STATES)[number];

const tools: Tool[] = [
  {
    name: "masked_email_list",
    description:
      "List masked email addresses, newest first. Optionally filter by state (pending, enabled, disabled, deleted).",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", enum: STATES as unknown as string[], description: "Only return addresses in this state." },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "masked_email_get",
    description: "Get one masked email address in full by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: READ_ONLY,
  },
  {
    name: "masked_email_create",
    description:
      "Create a new masked email address. Returns the generated address. Defaults to the 'enabled' state so it works immediately; pass state 'pending' to create one that only activates when it first receives mail.",
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", description: "What this address is for (shown in the Fastmail UI)." },
        forDomain: {
          type: "string",
          description: "Origin of the site it's used for, e.g. 'https://example.com'. Helps Fastmail group addresses.",
        },
        emailPrefix: {
          type: "string",
          description: "Optional prefix for the generated address (max 64 chars, letters/digits/underscores only).",
        },
        state: { type: "string", enum: STATES as unknown as string[], description: "Initial state (default 'enabled')." },
      },
    },
  },
  {
    name: "masked_email_update",
    description: "Update a masked email by id: change its description, forDomain, or state (enabled/disabled/deleted).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        description: { type: "string" },
        forDomain: { type: "string" },
        state: {
          type: "string",
          enum: ["enabled", "disabled", "deleted"],
          description: "enabled = receive mail; disabled = mail to trash; deleted = bounce mail.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "masked_email_delete",
    description:
      "Deactivate a masked email by setting its state to 'deleted' (mail to it is bounced). Reversible: masked_email_update can re-enable it.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: DESTRUCTIVE,
  },
];

function isState(v: unknown): v is MaskedState {
  return typeof v === "string" && (STATES as readonly string[]).includes(v);
}

async function call(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const accountId = accountIdFor(ctx.session, URN.maskedEmail);
  const using = [URN.core, URN.maskedEmail];

  switch (name) {
    case "masked_email_list": {
      if (args.state !== undefined && !isState(args.state))
        return fail("INVALID_ARGS", `state must be one of: ${STATES.join(", ")}.`);
      const res = await ctx.request(using, [["MaskedEmail/get", { accountId, ids: null, properties: MASKED_PROPS }, "g"]]);
      let list = (responseFor(res, "g").list as Array<Record<string, unknown>>) ?? [];
      if (args.state) list = list.filter((m) => m.state === args.state);
      list.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
      return ok({ total: list.length, maskedEmails: list });
    }

    case "masked_email_get": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(using, [["MaskedEmail/get", { accountId, ids: [args.id], properties: MASKED_PROPS }, "g"]]);
      const list = (responseFor(res, "g").list as unknown[]) ?? [];
      if (!list.length) return fail("NOT_FOUND", `No masked email with id '${args.id}'.`);
      return ok(list[0]);
    }

    case "masked_email_create": {
      if (args.state !== undefined && !isState(args.state))
        return fail("INVALID_ARGS", `state must be one of: ${STATES.join(", ")}.`);
      // `createdBy` is server-set (from the API token's app name) — sending it is rejected.
      const obj: Record<string, unknown> = { state: isState(args.state) ? args.state : "enabled" };
      for (const k of ["description", "forDomain", "emailPrefix"] as const) {
        if (typeof args[k] === "string") obj[k] = args[k];
      }
      const res = await ctx.request(using, [["MaskedEmail/set", { accountId, create: { m: obj } }, "c"]]);
      const created = responseFor(res, "c");
      const made = (created.created as Record<string, Record<string, unknown>> | undefined)?.m;
      if (!made) return fail("CREATE_FAILED", JSON.stringify(created.notCreated ?? created));
      return ok({ id: made.id, email: made.email, state: made.state ?? obj.state });
    }

    case "masked_email_update": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const patch: Record<string, unknown> = {};
      for (const k of ["description", "forDomain"] as const) {
        if (typeof args[k] === "string") patch[k] = args[k];
      }
      if (args.state !== undefined) {
        if (!isState(args.state) || args.state === "pending")
          return fail("INVALID_ARGS", "state must be one of: enabled, disabled, deleted.");
        patch.state = args.state;
      }
      if (Object.keys(patch).length === 0) return fail("INVALID_ARGS", "Provide at least one of description, forDomain, state.");
      const res = await ctx.request(using, [["MaskedEmail/set", { accountId, update: { [args.id]: patch } }, "u"]]);
      const upd = responseFor(res, "u");
      if (upd.notUpdated && (upd.notUpdated as Record<string, unknown>)[args.id])
        return fail("UPDATE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, updated: Object.keys(patch) });
    }

    case "masked_email_delete": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(using, [["MaskedEmail/set", { accountId, update: { [args.id]: { state: "deleted" } } }, "u"]]);
      const upd = responseFor(res, "u");
      if (upd.notUpdated && (upd.notUpdated as Record<string, unknown>)[args.id])
        return fail("DELETE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, state: "deleted" });
    }
  }

  return fail("UNKNOWN_TOOL", `Masked email tool '${name}' is not implemented.`);
}

export const maskedEmailGroup: ToolGroup = { group: "masked_email", capability: URN.maskedEmail, tools, call };
