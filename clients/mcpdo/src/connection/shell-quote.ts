/**
 * Quotes values for commands mcpdo prints for someone to paste into a shell
 * (the `private` exports and the reconnect command in daemon errors), so a
 * space or a metacharacter in a value reaches the program as typed.
 */

/** POSIX single quotes: nothing inside expands. 'foo'\''bar' embeds a quote. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * `arg` as one shell word, left bare when no shell would touch it.
 *
 * Windows gets double quotes with the C runtime's backslash rules, since
 * single quotes mean nothing to cmd.exe. `%VAR%` (cmd) and `$var`
 * (PowerShell) still expand inside them: no one quoting suits both shells.
 * Its bare set is smaller because PowerShell reads a leading `@` as splatting
 * and a comma as an array.
 */
export function quoteShellArg(
  arg: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    if (/^[\w./:\\-]+$/.test(arg) && !arg.endsWith("\\")) return arg;
    // Backslashes are literal except before a quote, where they are doubled.
    const escaped = arg.replace(/(?<!\\)\\+(?="|$)|"/g, (match) =>
      match === '"' ? '\\"' : match + match,
    );
    return `"${escaped}"`;
  }
  // A leading `=` is command-path expansion in zsh.
  return /^[\w./:@%+,-][\w./:@%+,=-]*$/.test(arg) ? arg : shellSingleQuote(arg);
}
