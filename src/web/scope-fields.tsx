import { CAP_GROUPS, type CapGroup, type ConnectionRow } from "../connections/store.ts";

const GROUP_LABEL: Record<CapGroup, string> = {
  email: "Email",
  calendar: "Calendar",
  contacts: "Contacts",
  masked_email: "Masked email",
};

/**
 * The scope picker shared by the API-key form and the OAuth consent screen.
 * Field convention matches `parseScopeForm` in src/auth/scope.ts: a checkbox
 * `conn_<id>` per connection, and a `mode_<group>` select of rw|r|none. The
 * defaults (all connections checked, every group "Full") mean "no restriction".
 */
export function ScopeFields(props: { connections: Pick<ConnectionRow, "id" | "slug" | "label">[] }) {
  const { connections } = props;
  return (
    <div class="flex flex-col gap-4 rounded-md border border-base-700 bg-base-900 p-4 text-left">
      {connections.length > 0 ? (
        <fieldset>
          <legend class="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">Connections</legend>
          <div class="flex flex-col gap-1">
            {connections.map((c) => (
              <label class="flex items-center gap-2 text-sm">
                <input type="checkbox" name={`conn_${c.id}`} value="on" checked={true} class="accent-accent" />
                <span>{c.label}</span>
                <span class="font-mono text-xs text-text-muted">{c.slug}</span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <fieldset>
        <legend class="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">Capabilities</legend>
        <div class="flex flex-col gap-2">
          {CAP_GROUPS.map((g) => (
            <label class="flex items-center justify-between gap-3 text-sm">
              <span>{GROUP_LABEL[g]}</span>
              <select
                name={`mode_${g}`}
                class="rounded-md border border-base-600 bg-base-800 px-2 py-1 text-sm focus:border-accent focus:outline-none"
              >
                <option value="rw" selected={true}>
                  Full (read + write)
                </option>
                <option value="r">Read-only</option>
                <option value="none">None</option>
              </select>
            </label>
          ))}
        </div>
      </fieldset>
      <p class="text-xs text-text-muted">
        Defaults grant full access. Narrow access by unchecking connections or lowering a capability's mode.
      </p>
    </div>
  );
}
