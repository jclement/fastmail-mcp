import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { ok, fail } from "../../mcp/respond.ts";
import { URN, accountIdFor, responseFor, type MethodCall } from "../jmap.ts";
import { DESTRUCTIVE, READ_ONLY, type ToolContext, type ToolGroup } from "./types.ts";

const REF_TTL_MS = 60_000;

interface Mailbox {
  id: string;
  name: string;
  role: string | null;
  parentId: string | null;
  totalEmails?: number;
  unreadEmails?: number;
}

const MAILBOX_PROPS = ["id", "name", "role", "parentId", "totalEmails", "unreadEmails"];

const EMAIL_LIST_PROPS = [
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "from",
  "to",
  "subject",
  "receivedAt",
  "preview",
  "hasAttachment",
];

const EMAIL_FULL_PROPS = [
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "receivedAt",
  "sentAt",
  "hasAttachment",
  "attachments",
  "textBody",
  "htmlBody",
  "bodyValues",
];

async function loadMailboxes(ctx: ToolContext): Promise<Mailbox[]> {
  return ctx.cache.ref(ctx.connId, "mailboxes", REF_TTL_MS, async () => {
    const accountId = accountIdFor(ctx.session, URN.mail);
    const res = await ctx.request(
      [URN.core, URN.mail],
      [["Mailbox/get", { accountId, ids: null, properties: MAILBOX_PROPS }, "m"]],
    );
    return (responseFor(res, "m").list as Mailbox[]) ?? [];
  });
}

/** Resolve a mailbox reference (id, role like "inbox", or name) to its id. */
async function resolveMailboxId(ctx: ToolContext, ref: string): Promise<string | null> {
  const boxes = await loadMailboxes(ctx);
  const lc = ref.toLowerCase();
  return (
    boxes.find((b) => b.id === ref)?.id ??
    boxes.find((b) => (b.role ?? "").toLowerCase() === lc)?.id ??
    boxes.find((b) => b.name.toLowerCase() === lc)?.id ??
    null
  );
}

async function mailboxIdByRole(ctx: ToolContext, role: string): Promise<string | null> {
  const boxes = await loadMailboxes(ctx);
  return boxes.find((b) => (b.role ?? "").toLowerCase() === role)?.id ?? null;
}

interface Identity {
  id: string;
  email: string;
  name?: string;
}

async function loadIdentities(ctx: ToolContext): Promise<Identity[]> {
  return ctx.cache.ref(ctx.connId, "identities", REF_TTL_MS, async () => {
    const accountId = accountIdFor(ctx.session, URN.submission);
    const res = await ctx.request(
      [URN.core, URN.submission],
      [["Identity/get", { accountId, ids: null }, "i"]],
    );
    return (responseFor(res, "i").list as Identity[]) ?? [];
  });
}

const tools: Tool[] = [
  {
    name: "email_list_mailboxes",
    description: "List the account's mailboxes (folders) with their roles and unread/total counts.",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "email_search",
    description:
      "Search messages. Filter by mailbox (id, role like 'inbox', or name), free text, from, to, subject, before/after (ISO date), unread-only, and attachments. Returns message summaries.",
    inputSchema: {
      type: "object",
      properties: {
        mailbox: { type: "string", description: "Mailbox id, role (e.g. inbox, sent, drafts, trash, archive) or name." },
        text: { type: "string", description: "Free-text search across the message." },
        from: { type: "string" },
        to: { type: "string" },
        subject: { type: "string" },
        before: { type: "string", description: "Only messages received before this ISO 8601 date/time." },
        after: { type: "string", description: "Only messages received after this ISO 8601 date/time." },
        unreadOnly: { type: "boolean" },
        hasAttachment: { type: "boolean" },
        limit: { type: "number", description: "Max results (default 25, max 100)." },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "email_get",
    description: "Get one message in full, including body text/HTML and attachment metadata.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Email id." } },
      required: ["id"],
    },
    annotations: READ_ONLY,
  },
  {
    name: "email_get_thread",
    description: "Get all messages in a thread (conversation) by threadId, oldest first.",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "string" } },
      required: ["threadId"],
    },
    annotations: READ_ONLY,
  },
  {
    name: "email_create_draft",
    description: "Create a draft message in the Drafts mailbox. Does not send.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "array", items: { type: "string" }, description: "Recipient email addresses." },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        text: { type: "string", description: "Plain-text body." },
        from: { type: "string", description: "Sender address; defaults to the account's primary identity." },
      },
      required: ["to", "subject"],
    },
  },
  {
    name: "email_send",
    description: "Compose and send a message immediately. Files it in Sent.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "array", items: { type: "string" }, description: "Recipient email addresses." },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        text: { type: "string", description: "Plain-text body." },
        from: { type: "string", description: "Sender address; defaults to the account's primary identity." },
      },
      required: ["to", "subject", "text"],
    },
  },
  {
    name: "email_move",
    description: "Move a message to a different mailbox (id, role, or name).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, mailbox: { type: "string" } },
      required: ["id", "mailbox"],
    },
  },
  {
    name: "email_set_flags",
    description: "Set/clear flags on a message: seen (read), flagged (starred), answered.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        seen: { type: "boolean" },
        flagged: { type: "boolean" },
        answered: { type: "boolean" },
      },
      required: ["id"],
    },
  },
  {
    name: "email_delete",
    description:
      "Delete a message. By default moves it to Trash; set permanent=true to destroy it irreversibly (cannot be undone).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, permanent: { type: "boolean" } },
      required: ["id"],
    },
    annotations: DESTRUCTIVE,
  },
];

function addrList(raw: unknown): { email: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.filter((a): a is string => typeof a === "string").map((email) => ({ email }));
  return list.length ? list : undefined;
}

async function call(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const accountId = accountIdFor(ctx.session, URN.mail);

  switch (name) {
    case "email_list_mailboxes":
      return ok(await loadMailboxes(ctx));

    case "email_search": {
      const filter: Record<string, unknown> = {};
      if (typeof args.mailbox === "string") {
        const id = await resolveMailboxId(ctx, args.mailbox);
        if (!id) return fail("UNKNOWN_MAILBOX", `No mailbox matching '${args.mailbox}'. Use email_list_mailboxes.`);
        filter.inMailbox = id;
      }
      if (typeof args.text === "string") filter.text = args.text;
      if (typeof args.from === "string") filter.from = args.from;
      if (typeof args.to === "string") filter.to = args.to;
      if (typeof args.subject === "string") filter.subject = args.subject;
      if (typeof args.before === "string") filter.before = args.before;
      if (typeof args.after === "string") filter.after = args.after;
      if (args.hasAttachment === true) filter.hasAttachment = true;
      if (args.unreadOnly === true) filter.notKeyword = "$seen";
      const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);

      const calls: MethodCall[] = [
        [
          "Email/query",
          { accountId, filter, sort: [{ property: "receivedAt", isAscending: false }], collapseThreads: false, limit },
          "q",
        ],
        [
          "Email/get",
          { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: EMAIL_LIST_PROPS },
          "g",
        ],
      ];
      const res = await ctx.request([URN.core, URN.mail], calls);
      const query = responseFor(res, "q");
      const got = responseFor(res, "g");
      return ok({ total: query.total, ids: query.ids, messages: got.list });
    }

    case "email_get": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(
        [URN.core, URN.mail],
        [
          [
            "Email/get",
            { accountId, ids: [args.id], properties: EMAIL_FULL_PROPS, fetchTextBodyValues: true, fetchHTMLBodyValues: true },
            "g",
          ],
        ],
      );
      const list = (responseFor(res, "g").list as unknown[]) ?? [];
      if (!list.length) return fail("NOT_FOUND", `No message with id '${args.id}'.`);
      return ok(list[0]);
    }

    case "email_get_thread": {
      if (typeof args.threadId !== "string") return fail("INVALID_ARGS", "threadId is required.");
      const res = await ctx.request(
        [URN.core, URN.mail],
        [
          ["Thread/get", { accountId, ids: [args.threadId] }, "t"],
          [
            "Email/get",
            { accountId, "#ids": { resultOf: "t", name: "Thread/get", path: "/list/*/emailIds" }, properties: EMAIL_FULL_PROPS, fetchTextBodyValues: true },
            "g",
          ],
        ],
      );
      return ok(responseFor(res, "g").list);
    }

    case "email_create_draft":
    case "email_send": {
      const draftsId = await mailboxIdByRole(ctx, "drafts");
      if (!draftsId) return fail("NO_DRAFTS", "Could not find a Drafts mailbox for this account.");
      const identities = await loadIdentities(ctx);
      const fromArg = typeof args.from === "string" ? args.from : undefined;
      const identity = identities.find((i) => i.email === fromArg) ?? identities[0];
      if (!identity) return fail("NO_IDENTITY", "No sending identity is available for this account.");

      const text = typeof args.text === "string" ? args.text : "";
      const draft: Record<string, unknown> = {
        mailboxIds: { [draftsId]: true },
        keywords: { $draft: true, $seen: true },
        from: [{ email: identity.email, name: identity.name }],
        to: addrList(args.to),
        cc: addrList(args.cc),
        bcc: addrList(args.bcc),
        subject: typeof args.subject === "string" ? args.subject : "",
        bodyStructure: { type: "text/plain", partId: "body" },
        bodyValues: { body: { value: text } },
      };

      if (name === "email_create_draft") {
        const res = await ctx.request([URN.core, URN.mail], [["Email/set", { accountId, create: { draft } }, "c"]]);
        const created = responseFor(res, "c");
        const made = (created.created as Record<string, { id: string }> | undefined)?.draft;
        if (!made) return fail("DRAFT_FAILED", JSON.stringify(created.notCreated ?? created));
        return ok({ id: made.id, mailbox: "drafts" });
      }

      // Send: create the draft, submit it, and (on success) move it to Sent.
      const sentId = await mailboxIdByRole(ctx, "sent");
      const onSuccessUpdate: Record<string, unknown> = {
        "keywords/$draft": null,
      };
      if (sentId) {
        onSuccessUpdate[`mailboxIds/${draftsId}`] = null;
        onSuccessUpdate[`mailboxIds/${sentId}`] = true;
      }
      const rcptTo = [args.to, args.cc, args.bcc]
        .flatMap((v) => (Array.isArray(v) ? v : []))
        .filter((e): e is string => typeof e === "string")
        .map((email) => ({ email }));

      const res = await ctx.request(
        [URN.core, URN.mail, URN.submission],
        [
          ["Email/set", { accountId, create: { draft } }, "c"],
          [
            "EmailSubmission/set",
            {
              accountId,
              onSuccessUpdateEmail: { "#sub": onSuccessUpdate },
              create: {
                sub: {
                  identityId: identity.id,
                  emailId: "#draft",
                  envelope: { mailFrom: { email: identity.email }, rcptTo },
                },
              },
            },
            "s",
          ],
        ],
      );
      const sub = responseFor(res, "s");
      const sent = (sub.created as Record<string, { id: string }> | undefined)?.sub;
      if (!sent) return fail("SEND_FAILED", JSON.stringify(sub.notCreated ?? sub));
      return ok({ submitted: true, submissionId: sent.id });
    }

    case "email_move": {
      if (typeof args.id !== "string" || typeof args.mailbox !== "string")
        return fail("INVALID_ARGS", "id and mailbox are required.");
      const target = await resolveMailboxId(ctx, args.mailbox);
      if (!target) return fail("UNKNOWN_MAILBOX", `No mailbox matching '${args.mailbox}'.`);
      const res = await ctx.request(
        [URN.core, URN.mail],
        [["Email/set", { accountId, update: { [args.id]: { mailboxIds: { [target]: true } } } }, "u"]],
      );
      const upd = responseFor(res, "u");
      if ((upd.updated as Record<string, unknown> | undefined)?.[args.id] === undefined && upd.notUpdated)
        return fail("MOVE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, movedTo: target });
    }

    case "email_set_flags": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const patch: Record<string, unknown> = {};
      if (typeof args.seen === "boolean") patch["keywords/$seen"] = args.seen ? true : null;
      if (typeof args.flagged === "boolean") patch["keywords/$flagged"] = args.flagged ? true : null;
      if (typeof args.answered === "boolean") patch["keywords/$answered"] = args.answered ? true : null;
      if (Object.keys(patch).length === 0) return fail("INVALID_ARGS", "Set at least one of seen, flagged, answered.");
      const res = await ctx.request([URN.core, URN.mail], [["Email/set", { accountId, update: { [args.id]: patch } }, "u"]]);
      const upd = responseFor(res, "u");
      if (upd.notUpdated && (upd.notUpdated as Record<string, unknown>)[args.id])
        return fail("UPDATE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, flags: patch });
    }

    case "email_delete": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      if (args.permanent === true) {
        const res = await ctx.request([URN.core, URN.mail], [["Email/set", { accountId, destroy: [args.id] }, "d"]]);
        const del = responseFor(res, "d");
        if (!(del.destroyed as string[] | undefined)?.includes(args.id))
          return fail("DELETE_FAILED", JSON.stringify(del.notDestroyed ?? del));
        return ok({ id: args.id, permanentlyDeleted: true });
      }
      const trashId = await mailboxIdByRole(ctx, "trash");
      if (!trashId) return fail("NO_TRASH", "Could not find a Trash mailbox; pass permanent=true to destroy instead.");
      const res = await ctx.request(
        [URN.core, URN.mail],
        [["Email/set", { accountId, update: { [args.id]: { mailboxIds: { [trashId]: true } } } }, "u"]],
      );
      const upd = responseFor(res, "u");
      if (upd.notUpdated && (upd.notUpdated as Record<string, unknown>)[args.id])
        return fail("DELETE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, movedToTrash: true });
    }
  }

  return fail("UNKNOWN_TOOL", `Email tool '${name}' is not implemented.`);
}

export const emailGroup: ToolGroup = { group: "email", capability: URN.mail, tools, call };
