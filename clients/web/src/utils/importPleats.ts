/**
 * Pleat summaries shared by the registry `server.json` import and the Server
 * Card import, so the two accordions read alike (#3398): the Validation
 * pleat's counts, and the inputs pleat's title for a remote.
 */

type ValidationKind = "success" | "warning" | "info" | "error";

const VALIDATION_SUMMARY: ReadonlyArray<[ValidationKind, string, string]> = [
  ["error", "error", "errors"],
  ["warning", "warning", "warnings"],
  ["info", "note", "notes"],
  ["success", "passed", "passed"],
];

/** "1 warning, 1 note, 1 passed": what the Validation pleat holds. */
export function formatValidationSummary(
  validation: readonly { type: ValidationKind }[],
): string {
  return VALIDATION_SUMMARY.map(([type, one, many]) => {
    const count = validation.filter((result) => result.type === type).length;
    return count === 0 ? "" : `${count} ${count === 1 ? one : many}`;
  })
    .filter((part) => part !== "")
    .join(", ");
}

interface RemoteInputsShape {
  fields: readonly { section: string }[];
  fixedVariables: readonly { section: string }[];
  fixedHeaders: readonly unknown[];
}

/** The inputs pleat's title, naming only the kinds of input the remote has. */
export function remoteInputsTitle(inputs: RemoteInputsShape): string {
  const { fields, fixedVariables, fixedHeaders } = inputs;
  // A fixed variable counts where it is listed: one only a header template
  // references is a header's, not a URL variable (#3401).
  const inSection = (section: string) =>
    fields.some((field) => field.section === section) ||
    fixedVariables.some((fixed) => fixed.section === section);
  const hasVariables = inSection("variable");
  const hasHeaders = fixedHeaders.length > 0 || inSection("header");
  if (hasVariables && hasHeaders) return "URL variables and headers";
  return hasVariables ? "URL variables" : "Headers";
}

/**
 * `open`, plus the Server name pleat when the server id is what blocks Add
 * Server, so the field that fixes it is in view (#3398).
 */
export function withNamePleat(
  open: readonly string[],
  nameBlocked: boolean,
): string[] {
  return nameBlocked && !open.includes("server-name")
    ? [...open, "server-name"]
    : [...open];
}

/** The first finding that blocks Add Server, to show beside the button. */
export function firstBlocker(
  validation: readonly { type: ValidationKind; message: string }[],
): string | undefined {
  return validation.find((result) => result.type === "error")?.message;
}
