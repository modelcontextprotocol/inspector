/**
 * Make server-supplied text inert before Ink draws it (security).
 *
 * Ink 8 strips cursor movement and most escape sequences from `<Text>`, but it
 * deliberately keeps OSC 8 hyperlinks — and it keeps one verbatim, whatever
 * the link's target holds. A server can therefore smuggle a second OSC (52:
 * write the clipboard, 0: retitle the window) inside the target of an OSC 8
 * it sends, written with a 7-bit `ESC ]` or the 8-bit U+009D introducer, and
 * Ink passes both through to the terminal. Escaping every control character
 * before the text reaches Ink closes that, and every other sequence a later
 * Ink release might decide to keep, in one place.
 *
 * Unlike `escapeControls` (`eventsDisplay.ts`, for single-line log entries),
 * this keeps `\n` and `\t`, which carry layout in multi-line text, and folds a
 * `\r\n` line ending into `\n` the way Ink itself does.
 */
import type { FormField, FormStructure } from "ink-form";

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Escape every C0 control except `\n`/`\t`, DEL, and every C1 control as a
 * visible `\uXXXX`. Text with no control characters is returned unchanged, so
 * applying it twice is harmless.
 */
export function escapeTerminalText(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(
      CONTROLS,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

/** A plain data object (not a RegExp, a React element, a class instance). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if ("$$typeof" in value) return false; // a React element (a JSX description)
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Every string in `value` escaped, at any depth through arrays and plain
 * objects. Anything else (numbers, booleans, functions, a `RegExp`, a JSX
 * element) is returned as is.
 */
function escapeDeep<T>(value: T): T {
  if (typeof value === "string") return escapeTerminalText(value) as T;
  if (Array.isArray(value)) return value.map((item) => escapeDeep(item)) as T;
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, escapeDeep(item)]),
    ) as T;
  }
  return value;
}

/**
 * The label ink-form will draw: `label` escaped when it is a non-empty string,
 * otherwise the escaped `fallback`. ink-form's own fallbacks (`label ??
 * name`, `option.label ?? option.value`) draw the raw identity value, so a
 * missing or non-string label — a server's `enumNames: [null]` — must never
 * reach it. An empty label does not trigger those `??` fallbacks, but it
 * draws as nothing, so it falls back here too.
 */
function displayLabel(label: unknown, fallback: unknown): string {
  return typeof label === "string" && label.trim() !== ""
    ? escapeTerminalText(label)
    : escapeTerminalText(String(fallback));
}

/**
 * One field, escaped by structure rather than by field type: every string it
 * carries is escaped — label, description, placeholder, option labels, and
 * the default whatever its shape (a string on a number field, an enum default
 * outside the options, an array) — because ink-form draws a default it cannot
 * match as the raw value. Two strings are kept: the field `name` and each
 * option's `value`. They are what a submit sends back, and ink-form never
 * draws them, because every field and every option is given a non-empty
 * string label here ({@link displayLabel}), so its `??` fallbacks to the name
 * or the value are never reached.
 */
function escapeField(field: FormField): FormField {
  const escaped: FormField = {
    ...escapeDeep(field),
    name: field.name,
    label: displayLabel(field.label, field.name),
  };
  const options = (field as { options?: unknown }).options;
  if (Array.isArray(options)) {
    (escaped as { options: unknown[] }).options = options.map((option) =>
      isPlainRecord(option) && "value" in option
        ? {
            ...escapeDeep(option),
            value: option.value,
            label: displayLabel(option.label, option.value),
          }
        : escapeDeep(option),
    );
  }
  return escaped;
}

/**
 * A copy of `form` with every string in it escaped, except each field's
 * `name` and each option's `value` (see `escapeField` for why those two are
 * safe to keep and must be kept). Guarantees every field and every option a
 * non-empty string label, so ink-form never falls back to drawing either.
 *
 * Every ink-form in the TUI must be handed its structure through this:
 * `GatedForm` does, and so does the elicitation form in
 * `PendingRequestModal`, whose schema is the server's outright.
 *
 * ink-form draws with Ink's own `<Text>`, not the TUI's escaping one, so its
 * structure is escaped here instead.
 */
export function escapeFormDisplay(form: FormStructure): FormStructure {
  return {
    ...escapeDeep(form),
    sections: form.sections.map((section) => ({
      ...escapeDeep(section),
      fields: section.fields.map(escapeField),
    })),
  };
}
