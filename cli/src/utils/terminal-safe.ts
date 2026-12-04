/**
 * Terminal-safe output for server-controlled text.
 *
 * Everything the CLI prints about a server — a method's result, an error
 * message the server sent back, a note about a schema it supplied — is text
 * the server chose. Control characters in it are terminal commands: OSC 52
 * writes the clipboard, OSC 0 retitles the window, CSI moves the cursor and
 * erases earlier output. They can be written in 7-bit form (ESC + `[` / `]`)
 * or as the single 8-bit C1 characters U+009B (CSI) and U+009D (OSC), which
 * terminals that honor C1 act on.
 *
 * `JSON.stringify` escapes C0 controls (ESC included) but writes C1 controls
 * literally, so a JSON result alone is not safe. {@link stringifySafe} escapes
 * those too; {@link sanitizeText} covers plain text such as error messages.
 * Both use the `\uXXXX` form, which leaves JSON parseable to the same value.
 */

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const C1_CONTROLS = /[\u0080-\u009f]/g;

// C0 except tab and newline, DEL, and C1.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const TEXT_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

function escapeControl(ch: string): string {
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/**
 * `JSON.stringify(value, null, space)` with C1 controls written as `\uXXXX`
 * escapes. Every such character sits inside a JSON string, where the escape
 * is valid, so `JSON.parse` of the output yields the same value.
 */
export function stringifySafe(value: unknown, space?: number): string {
  const json = JSON.stringify(value, null, space) as string | undefined;
  return (json ?? "null").replace(C1_CONTROLS, escapeControl);
}

/**
 * Escape every control character except `\n` and `\t` as visible `\uXXXX`
 * text, for plain-text output such as an error message.
 */
export function sanitizeText(text: string): string {
  return text.replace(TEXT_CONTROLS, escapeControl);
}
