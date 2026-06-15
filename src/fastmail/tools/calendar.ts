import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { ok, fail } from "../../mcp/respond.ts";
import { URN, accountIdFor, responseFor } from "../jmap.ts";
import { DESTRUCTIVE, READ_ONLY, type ToolContext, type ToolGroup } from "./types.ts";

const REF_TTL_MS = 60_000;

interface Calendar {
  id: string;
  name: string;
  color?: string;
  isVisible?: boolean;
  myRights?: Record<string, boolean>;
}

const EVENT_PROPS = [
  "id",
  "calendarIds",
  "title",
  "description",
  "start",
  "duration",
  "timeZone",
  "showWithoutTime",
  "location",
  "locations",
  "participants",
  "status",
  "freeBusyStatus",
];

async function loadCalendars(ctx: ToolContext): Promise<Calendar[]> {
  return ctx.cache.ref(ctx.connId, "calendars", REF_TTL_MS, async () => {
    const accountId = accountIdFor(ctx.session, URN.calendars);
    const res = await ctx.request(
      [URN.core, URN.calendars],
      [["Calendar/get", { accountId, ids: null, properties: ["id", "name", "color", "isVisible", "myRights"] }, "c"]],
    );
    return (responseFor(res, "c").list as Calendar[]) ?? [];
  });
}

async function resolveCalendarId(ctx: ToolContext, ref: string): Promise<string | null> {
  const cals = await loadCalendars(ctx);
  const lc = ref.toLowerCase();
  return cals.find((c) => c.id === ref)?.id ?? cals.find((c) => c.name.toLowerCase() === lc)?.id ?? null;
}

const tools: Tool[] = [
  {
    name: "calendar_list",
    description: "List the account's calendars.",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "calendar_search_events",
    description:
      "List/search calendar events in a time window. Filter by after/before (ISO 8601), calendar (id or name), and free text.",
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "string", description: "Window start, ISO 8601 (events ending after this)." },
        before: { type: "string", description: "Window end, ISO 8601 (events starting before this)." },
        calendar: { type: "string", description: "Restrict to one calendar (id or name)." },
        text: { type: "string", description: "Free-text match on title/description/location." },
        limit: { type: "number", description: "Max results (default 50, max 200)." },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "calendar_get_event",
    description: "Get one calendar event in full by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: READ_ONLY,
  },
  {
    name: "calendar_create_event",
    description:
      "Create a calendar event. start is a local date-time (e.g. 2026-06-20T14:00:00), duration is ISO 8601 (e.g. PT1H).",
    inputSchema: {
      type: "object",
      properties: {
        calendar: { type: "string", description: "Target calendar (id or name); defaults to the first calendar." },
        title: { type: "string" },
        start: { type: "string", description: "Local start date-time, e.g. 2026-06-20T14:00:00." },
        duration: { type: "string", description: "ISO 8601 duration, e.g. PT1H or PT30M. Default PT1H." },
        timeZone: { type: "string", description: "IANA time zone, e.g. America/Edmonton. Default UTC." },
        description: { type: "string" },
        location: { type: "string" },
        participants: { type: "array", items: { type: "string" }, description: "Participant email addresses." },
      },
      required: ["title", "start"],
    },
  },
  {
    name: "calendar_update_event",
    description: "Update fields on an existing event by id (only the provided fields change).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        start: { type: "string" },
        duration: { type: "string" },
        timeZone: { type: "string" },
        description: { type: "string" },
        location: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "calendar_delete_event",
    description: "Permanently delete a calendar event by id (cannot be undone).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: DESTRUCTIVE,
  },
];

function participantsObject(raw: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const emails = raw.filter((e): e is string => typeof e === "string");
  if (!emails.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const email of emails) {
    out[email] = { "@type": "Participant", email, sendTo: { imip: `mailto:${email}` }, roles: { attendee: true } };
  }
  return out;
}

async function call(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const accountId = accountIdFor(ctx.session, URN.calendars);

  switch (name) {
    case "calendar_list":
      return ok(await loadCalendars(ctx));

    case "calendar_search_events": {
      const filter: Record<string, unknown> = {};
      if (typeof args.after === "string") filter.after = args.after;
      if (typeof args.before === "string") filter.before = args.before;
      if (typeof args.text === "string") filter.text = args.text;
      if (typeof args.calendar === "string") {
        const id = await resolveCalendarId(ctx, args.calendar);
        if (!id) return fail("UNKNOWN_CALENDAR", `No calendar matching '${args.calendar}'. Use calendar_list.`);
        filter.inCalendars = [id];
      }
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      const res = await ctx.request(
        [URN.core, URN.calendars],
        [
          ["CalendarEvent/query", { accountId, filter, sort: [{ property: "start", isAscending: true }], limit }, "q"],
          [
            "CalendarEvent/get",
            { accountId, "#ids": { resultOf: "q", name: "CalendarEvent/query", path: "/ids" }, properties: EVENT_PROPS },
            "g",
          ],
        ],
      );
      return ok({ total: responseFor(res, "q").total, events: responseFor(res, "g").list });
    }

    case "calendar_get_event": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(
        [URN.core, URN.calendars],
        [["CalendarEvent/get", { accountId, ids: [args.id], properties: EVENT_PROPS }, "g"]],
      );
      const list = (responseFor(res, "g").list as unknown[]) ?? [];
      if (!list.length) return fail("NOT_FOUND", `No event with id '${args.id}'.`);
      return ok(list[0]);
    }

    case "calendar_create_event": {
      if (typeof args.title !== "string" || typeof args.start !== "string")
        return fail("INVALID_ARGS", "title and start are required.");
      let calendarId: string | null;
      if (typeof args.calendar === "string") {
        calendarId = await resolveCalendarId(ctx, args.calendar);
        if (!calendarId) return fail("UNKNOWN_CALENDAR", `No calendar matching '${args.calendar}'.`);
      } else {
        calendarId = (await loadCalendars(ctx))[0]?.id ?? null;
        if (!calendarId) return fail("NO_CALENDAR", "This account has no calendars.");
      }
      const event: Record<string, unknown> = {
        "@type": "Event",
        calendarIds: { [calendarId]: true },
        title: args.title,
        start: args.start,
        duration: typeof args.duration === "string" ? args.duration : "PT1H",
        timeZone: typeof args.timeZone === "string" ? args.timeZone : "Etc/UTC",
      };
      if (typeof args.description === "string") event.description = args.description;
      if (typeof args.location === "string") event.locations = { loc1: { "@type": "Location", name: args.location } };
      const participants = participantsObject(args.participants);
      if (participants) event.participants = participants;

      const res = await ctx.request(
        [URN.core, URN.calendars],
        [["CalendarEvent/set", { accountId, create: { ev: event } }, "c"]],
      );
      const created = responseFor(res, "c");
      const made = (created.created as Record<string, { id: string }> | undefined)?.ev;
      if (!made) return fail("CREATE_FAILED", JSON.stringify(created.notCreated ?? created));
      return ok({ id: made.id, calendarId });
    }

    case "calendar_update_event": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const patch: Record<string, unknown> = {};
      for (const k of ["title", "start", "duration", "timeZone", "description"] as const) {
        if (typeof args[k] === "string") patch[k] = args[k];
      }
      if (typeof args.location === "string") patch.locations = { loc1: { "@type": "Location", name: args.location } };
      if (Object.keys(patch).length === 0) return fail("INVALID_ARGS", "Provide at least one field to update.");
      const res = await ctx.request(
        [URN.core, URN.calendars],
        [["CalendarEvent/set", { accountId, update: { [args.id]: patch } }, "u"]],
      );
      const upd = responseFor(res, "u");
      if (upd.notUpdated && (upd.notUpdated as Record<string, unknown>)[args.id])
        return fail("UPDATE_FAILED", JSON.stringify(upd.notUpdated));
      return ok({ id: args.id, updated: Object.keys(patch) });
    }

    case "calendar_delete_event": {
      if (typeof args.id !== "string") return fail("INVALID_ARGS", "id is required.");
      const res = await ctx.request(
        [URN.core, URN.calendars],
        [["CalendarEvent/set", { accountId, destroy: [args.id] }, "d"]],
      );
      const del = responseFor(res, "d");
      if (!(del.destroyed as string[] | undefined)?.includes(args.id))
        return fail("DELETE_FAILED", JSON.stringify(del.notDestroyed ?? del));
      return ok({ id: args.id, deleted: true });
    }
  }

  return fail("UNKNOWN_TOOL", `Calendar tool '${name}' is not implemented.`);
}

export const calendarGroup: ToolGroup = { group: "calendar", capability: URN.calendars, tools, call };
