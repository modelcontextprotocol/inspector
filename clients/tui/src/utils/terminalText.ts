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
import type { Description, FormField, FormStructure } from "ink-form";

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

function escapeDescription(description: Description): Description {
  if (typeof description === "string") return escapeTerminalText(description);
  if (Array.isArray(description)) return description.map(escapeTerminalText);
  return description;
}

/** True when `options` is the `{ label, value }[]` shape select fields use. */
function hasLabelledOptions(
  field: FormField,
): field is FormField & { options: { label: string; value: unknown }[] } {
  const options = (field as { options?: unknown }).options;
  return (
    Array.isArray(options) &&
    options.every(
      (option: unknown) =>
        typeof option === "object" &&
        option !== null &&
        typeof (option as { label?: unknown }).label === "string",
    )
  );
}

function escapeField(field: FormField): FormField {
  // ink-form falls back to the field name when there is no label, and a field
  // name is a schema property key the server chose: label it explicitly.
  const escaped: FormField = {
    ...field,
    label: escapeTerminalText(field.label ?? field.name),
  };
  if (field.description !== undefined) {
    escaped.description = escapeDescription(field.description);
  }
  const placeholder = (field as { placeholder?: unknown }).placeholder;
  if (typeof placeholder === "string") {
    (escaped as { placeholder?: string }).placeholder =
      escapeTerminalText(placeholder);
  }
  if (field.type === "string" && typeof field.initialValue === "string") {
    // ink-form draws a text field's default as its value. Escaping it means
    // the user sees, and submits, exactly the escaped text; a default with
    // terminal controls in it is not one a real server sends.
    escaped.initialValue = escapeTerminalText(field.initialValue);
  }
  if (hasLabelledOptions(field)) {
    // Labels only: an option's `value` is what a submit sends back.
    (escaped as { options: unknown[] }).options = field.options.map(
      (option) => ({ ...option, label: escapeTerminalText(option.label) }),
    );
  }
  return escaped;
}

/**
 * A copy of `form` with every string ink-form displays escaped: the form
 * title, section titles and descriptions, and each field's label,
 * description, placeholder, option labels and text-field default. Field names
 * and option values are left alone, since those are what a submit sends.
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
    ...form,
    ...(form.title !== undefined && { title: escapeTerminalText(form.title) }),
    sections: form.sections.map((section) => ({
      ...section,
      title: escapeTerminalText(section.title),
      ...(section.description !== undefined && {
        description: escapeDescription(section.description),
      }),
      fields: section.fields.map(escapeField),
    })),
  };
}
