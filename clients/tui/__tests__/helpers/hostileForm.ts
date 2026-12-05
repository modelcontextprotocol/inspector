/**
 * Shared fixtures for the TUI's form-escaping tests (security): a hostile
 * JSON Schema with every field shape the form builders emit, and a walker
 * that finds any string in an ink-form structure still carrying a raw
 * control character.
 *
 * The walker is structural on purpose. It checks every string at any depth,
 * not a list of the keys ink-form is known to draw, so a shape nobody thought
 * to list (a string default on a number field, an array default) cannot slip
 * past it. It exempts exactly two paths, the ones `escapeFormDisplay` keeps
 * raw: a field's `name` and an option's `value`, and each only where that
 * field or option has a non-empty string label. A missing label is reported
 * as a finding of its own, since ink-form would draw the raw value instead.
 */
import type { FormStructure } from "ink-form";

const ESC = "\u001b";
const BEL = "\u0007";
/** An OSC 8 link whose target smuggles an OSC 52 clipboard write. */
export const SMUGGLED_OSC52 = `${ESC}]8;;x${ESC}]52;c;cHduZWQ=${BEL}click${ESC}]8;;${BEL}`;
/** The same shape with the 8-bit OSC introducer. */
export const C1_OSC8 = `\u009d8;;file:///etc/passwd${BEL}click\u009d8;;${BEL}`;

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/**
 * A schema whose every property puts the payload in every place a server
 * can: the key, title, description, enum labels, and a default of each shape
 * ink-form draws raw when it cannot match it — a string on an integer or
 * number field, an enum default outside its options, an array default.
 */
export const HOSTILE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    [`key${C1_OSC8}`]: {
      type: "string",
      title: SMUGGLED_OSC52,
      description: C1_OSC8,
      default: SMUGGLED_OSC52,
    },
    int: { type: "integer", title: C1_OSC8, default: SMUGGLED_OSC52 },
    num: { type: "number", description: SMUGGLED_OSC52, default: C1_OSC8 },
    flag: { type: "boolean", title: SMUGGLED_OSC52, default: C1_OSC8 },
    pick: {
      type: "string",
      enum: ["a", "b"],
      enumNames: [SMUGGLED_OSC52, C1_OSC8],
      default: C1_OSC8,
    },
    // enumNames that are not usable labels: ink-form falls back to the value.
    badNames: {
      type: "string",
      enum: [SMUGGLED_OSC52, C1_OSC8, `c${C1_OSC8}`, `d${SMUGGLED_OSC52}`],
      enumNames: [null, 7, "", "  "],
    },
    shortNames: {
      type: "string",
      enum: [C1_OSC8, SMUGGLED_OSC52],
      enumNames: ["only one"],
    },
    noNames: { type: "string", enum: [C1_OSC8] },
    many: {
      type: "array",
      items: { type: "string", enum: ["a", `b${C1_OSC8}`] },
      default: [SMUGGLED_OSC52],
    },
    other: { type: "foo", title: C1_OSC8, default: [C1_OSC8] },
    obj: {
      type: "object",
      title: SMUGGLED_OSC52,
      properties: { inner: { type: "string", default: C1_OSC8 } },
      default: { inner: SMUGGLED_OSC52 },
    },
  },
};

/** Paths of every string in `form` with a raw control in it, bar the exemptions. */
export function rawControlPaths(form: FormStructure): string[] {
  const found: string[] = [];
  const visit = (value: unknown, path: string[]): void => {
    if (typeof value === "string") {
      if (RAW_CONTROL.test(value)) found.push(path.join("."));
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    // A field's `name` or an option's `value` is exempt only where the same
    // element carries a non-empty string label: without one, ink-form draws
    // the name or value itself (`label ?? name`, `label ?? value`).
    const labelled =
      typeof record.label === "string" && record.label.trim() !== "";
    const parent = path.at(-2);
    for (const [key, item] of Object.entries(record)) {
      const identity =
        (key === "name" && parent === "fields") ||
        (key === "value" && parent === "options");
      if (identity && labelled) continue;
      if (identity && !labelled) {
        found.push([...path, "label"].join(".") + " (missing)");
      }
      visit(item, [...path, key]);
    }
  };
  visit(form, []);
  return found;
}
