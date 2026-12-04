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
 * raw: a field's `name` and an option's `value`.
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
      const exempt =
        (path.at(-1) === "name" && path.at(-3) === "fields") ||
        (path.at(-1) === "value" && path.at(-3) === "options");
      if (!exempt && RAW_CONTROL.test(value)) found.push(path.join("."));
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, item] of Object.entries(value)) {
      visit(item, [...path, key]);
    }
  };
  visit(form, []);
  return found;
}
