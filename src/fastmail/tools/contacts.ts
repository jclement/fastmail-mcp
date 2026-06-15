import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { ok, fail } from "../../mcp/respond.ts";
import { URN, accountIdFor, responseFor } from "../jmap.ts";
import { DESTRUCTIVE, READ_ONLY, type ToolContext, type ToolGroup } from "./types.ts";

const REF_TTL_MS = 60_000;

const CONTACT_PROPS = [
  "id",
  "firstName",
  "lastName",
  "nickname",
  "company",
  "department",
  "jobTitle",
  "emails",
  "phones",
  "addresses",
  "online",
  "notes",
  "birthday",
];

/** Build a JMAP Contact patch/object from tool args. */
function contactFrom(args: Record<string, unknown>): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const k of ["firstName", "lastName", "nickname", "company", "jobTitle", "notes"] as const) {
    if (typeof args[k] === "string") obj[k] = args[k];
  }
  if (Array.isArray(args.emails)) {
    obj.emails = args.emails
      .filter((e): e is string => typeof e === "string")
      .map((value) => ({ type: "other", value }));
  }
  if (Array.isArray(args.phones)) {
    obj.phones = args.phones
      .filter((p): p is string => typeof p === "string")
      .map((value) => ({ type: "other", value }));
  }
  return obj;
}

const tools: Tool[] = [
  {
    name: "contacts_search",
    description: "Search contacts by free text (name, email, company). Omit text to list recent contacts.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        limit: { type: "number", description: "Max results (default 50, max 200)." },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "contacts_get",
    description: "Get one contact in full by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: READ_ONLY,
  },
  {
    name: "contacts_list_groups",
    description: "List contact groups.",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "contacts_create",
    description: "Create a contact.",
    inputSchema: {
      type: "object",
      properties: {
        firstName: { type: "string" },
        lastName: { type: "string" },
        nickname: { type: "string" },
        company: { type: "string" },
        jobTitle: { type: "string" },
        emails: { type: "array", items: { type: "string" } },
        phones: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
      },
    },
  },
  {
    name: "contacts_update",
    description: "Update fields on a contact by id (only provided fields change; arrays replace).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        firstName: { type: "string" },
        lastName: { type: "string" },
        nickname: { type: "string" },
        company: { type: "string" },
        jobTitle: { type: "string" },
        emails: { type: "array", items: { type: "string" } },
        phones: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "contacts_delete",
    description: "Permanently delete a contact by id (cannot be undone).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: DESTRUCTIVE,
  },
];

async function call(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const accountId = accountIdFor(ctx.session, URN.contacts);

  switch (name) {
    case "contacts_search": {
      const filter = typeof args.text === "string" && args.text ? { text: args.text } : undefined;
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      const res = await ctx.request(
        [URN.core, URN.contacts],
        [
          ["Contact/query", { accountId, ...(filter ? { filter } : {}), limit }, "q"],
          [
            "Contact/get",
            { accountId, "#ids": { resultOf: "q", name: "Contact/query", path: "/ids" }, properties: CONTACT_PROPS },
            "g",
          ],
        ],
      );
      return ok({ total: responseFor(res, "q").total, contacts: responseFor(res, "g").list });
    }

    case "contacts_get": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(
        [URN.core, URN.contacts],
        [["Contact/get", { accountId, ids: [args.id], properties: CONTACT_PROPS }, "g"]],
      );
      const list = (responseFor(res, "g").list as unknown[]) ?? [];
      if (!list.length) return fail("NOT_FOUND", `No contact with id '${args.id}'.`);
      return ok(list[0]);
    }

    case "contacts_list_groups": {
      const groups = await ctx.cache.ref(ctx.connId, "contact_groups", REF_TTL_MS, async () => {
        const res = await ctx.request(
          [URN.core, URN.contacts],
          [["ContactGroup/get", { accountId, ids: null, properties: ["id", "name", "contactIds"] }, "g"]],
        );
        return (responseFor(res, "g").list as unknown[]) ?? [];
      });
      return ok(groups);
    }

    case "contacts_create": {
      const obj = contactFrom(args);
      if (Object.keys(obj).length === 0) return fail("INVALID_ARGS", "Provide at least one field.");
      const res = await ctx.request(
        [URN.core, URN.contacts],
        [["Contact/set", { accountId, create: { c: obj } }, "c"]],
      );
      const created = responseFor(res, "c");
      const made = (created.created as Record<string, { id: string }> | undefined)?.c;
      if (!made) return fail("CREATE_FAILED", JSON.stringify(created.notCreated ?? created));
      return ok({ id: made.id });
    }

    case "contacts_update": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const patch = contactFrom(args);
      if (Object.keys(patch).length === 0) return fail("INVALID_ARGS", "Provide at least one field to update.");
      const res = await ctx.request(
        [URN.core, URN.contacts],
        [["Contact/set", { accountId, update: { [args.id]: patch } }, "u"]],
      );
      const upd = responseFor(res, "u");
      if (upd.notUpdated && (upd.notUpdated as Record<string, unknown>)[args.id])
        return fail("UPDATE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, updated: Object.keys(patch) });
    }

    case "contacts_delete": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(
        [URN.core, URN.contacts],
        [["Contact/set", { accountId, destroy: [args.id] }, "d"]],
      );
      const del = responseFor(res, "d");
      if (!(del.destroyed as string[] | undefined)?.includes(args.id))
        return fail("DELETE_FAILED", JSON.stringify(del.notDestroyed ?? del));
      return ok({ id: args.id, deleted: true });
    }
  }

  return fail("UNKNOWN_TOOL", `Contacts tool '${name}' is not implemented.`);
}

export const contactsGroup: ToolGroup = { group: "contacts", capability: URN.contacts, tools, call };
