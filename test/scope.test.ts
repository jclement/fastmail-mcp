import { describe, expect, test } from "bun:test";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  connectionAllowed,
  describeScope,
  isReadOnlyTool,
  isUnrestricted,
  modeFor,
  parseScope,
  parseScopeForm,
  scopeFromForm,
  serializeScope,
  toolAllowed,
} from "../src/auth/scope.ts";

const readTool: Tool = { name: "email_get", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const writeTool: Tool = { name: "email_send", inputSchema: { type: "object" } };

describe("scope helpers", () => {
  test("null scope is fully unrestricted", () => {
    expect(connectionAllowed(null, "any")).toBe(true);
    expect(modeFor(null, "email")).toBe("rw");
    expect(toolAllowed(null, "email", writeTool)).toBe(true);
  });

  test("round-trips through serialize/parse and fills missing groups with rw", () => {
    const s = scopeFromForm("*", { email: "r" });
    const back = parseScope(serializeScope(s));
    expect(back?.modes.email).toBe("r");
    expect(back?.modes.calendar).toBe("rw"); // unspecified -> full
    expect(back?.connections).toBe("*");
  });

  test("parseScope tolerates null/garbage as unrestricted", () => {
    expect(parseScope(null)).toBeNull();
    expect(parseScope("")).toBeNull();
    expect(parseScope("{not json")).toBeNull();
  });

  test("connectionAllowed honours the allowlist", () => {
    const s = scopeFromForm(["c1"], {});
    expect(connectionAllowed(s, "c1")).toBe(true);
    expect(connectionAllowed(s, "c2")).toBe(false);
  });

  test("toolAllowed enforces read-only mode", () => {
    const s = scopeFromForm("*", { email: "r" });
    expect(toolAllowed(s, "email", readTool)).toBe(true);
    expect(toolAllowed(s, "email", writeTool)).toBe(false);
  });

  test("toolAllowed hides a 'none' group entirely", () => {
    const s = scopeFromForm("*", { email: "none" });
    expect(toolAllowed(s, "email", readTool)).toBe(false);
    expect(toolAllowed(s, "email", writeTool)).toBe(false);
  });

  test("isReadOnlyTool reads the annotation", () => {
    expect(isReadOnlyTool(readTool)).toBe(true);
    expect(isReadOnlyTool(writeTool)).toBe(false);
  });

  test("isUnrestricted is true only for all-connections + all-rw", () => {
    expect(isUnrestricted(scopeFromForm("*", {}))).toBe(true);
    expect(isUnrestricted(scopeFromForm("*", { email: "r" }))).toBe(false);
    expect(isUnrestricted(scopeFromForm(["c1"], {}))).toBe(false);
  });

  test("parseScopeForm returns null when nothing is narrowed", () => {
    // all connections checked, all groups defaulting to rw -> unrestricted -> null
    const body = { conn_c1: "on", conn_c2: "on", mode_email: "rw", mode_calendar: "rw", mode_contacts: "rw", mode_masked_email: "rw" };
    expect(parseScopeForm(body, ["c1", "c2"])).toBeNull();
  });

  test("parseScopeForm captures a narrowed selection", () => {
    const body = { conn_c1: "on", mode_email: "r", mode_masked_email: "none" };
    const s = parseScopeForm(body, ["c1", "c2"]);
    expect(s).not.toBeNull();
    expect(s!.connections).toEqual(["c1"]); // c2 unchecked
    expect(s!.modes.email).toBe("r");
    expect(s!.modes.masked_email).toBe("none");
    expect(s!.modes.calendar).toBe("rw");
  });

  test("describeScope summarises", () => {
    expect(describeScope(null)).toBe("full access");
    expect(describeScope(scopeFromForm("*", { email: "r" }))).toContain("email r");
  });
});
