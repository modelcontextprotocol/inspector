/**
 * `--method server-card/check <url-or-domain>` (#3369): runs the Server Card
 * hosting checks against a card URL, a catalog URL or a domain, prints the
 * report, and fails the run when any check failed — the same shape as
 * `--strict` and `--verify`, so a CI job can gate a deployment on it.
 *
 * No MCP connection. The requests go through the guarded fetch the CLI's OAuth
 * discovery uses, so a link-local or cloud-metadata target is refused the same
 * way. There is no browser here, so the report has no "CORS (this browser)"
 * group, and nothing is connected, so Consistency is skipped.
 */

import {
  formatHostingCheckSummary,
  hostingChecksFailed,
  HOSTING_CHECK_GROUP_TITLES,
  runHostingChecks,
  type HostingCheck,
  type HostingCheckGroup,
  type HostingCheckReport,
  type HostingCheckRequest,
} from "@inspector/core/extension/server-card/checks.js";
import {
  CliExitCodeError,
  EXIT_CODES,
  UsageError,
} from "@inspector/core/cli/exit-codes.js";
import { sanitizeText, stringifySafe } from "@inspector/core/cli/sanitize.js";
import { awaitableLog } from "@inspector/core/cli/utils/awaitable-log.js";

/** The method name, as `--method` takes it. */
export const SERVER_CARD_CHECK_METHOD = "server-card/check";

const MARKS: Readonly<Record<HostingCheck["status"], string>> = {
  pass: "✓",
  warn: "⚠",
  fail: "✗",
  skip: "–",
};

const LABEL_WIDTH = 18;

function formatChecks(
  checks: readonly HostingCheck[],
  indent: string,
): string[] {
  const lines: string[] = [];
  const order = Object.keys(HOSTING_CHECK_GROUP_TITLES) as HostingCheckGroup[];
  for (const group of order) {
    const rows = checks.filter((c) => c.group === group);
    if (rows.length === 0) continue;
    lines.push("", `${indent}${HOSTING_CHECK_GROUP_TITLES[group]}`);
    for (const row of rows) {
      lines.push(
        `${indent}  ${MARKS[row.status]} ${row.label.padEnd(LABEL_WIDTH)} ${row.detail}`,
      );
    }
  }
  return lines;
}

/** The human report. Server-supplied text is sanitized by the caller. */
export function formatHostingCheckReport(report: HostingCheckReport): string {
  const what = report.kind === "card" ? "Server Card" : "AI Catalog";
  const lines = [
    `${what} hosting checks: ${report.url}`,
    formatHostingCheckSummary(report.summary),
    ...formatChecks(report.checks, ""),
  ];
  for (const entry of report.entries ?? []) {
    const name =
      entry.displayName === undefined
        ? entry.identifier
        : `${entry.displayName} (${entry.identifier})`;
    lines.push(
      "",
      `Entry ${name}, ${entry.carriage === "inline" ? "inline card" : entry.report.url}: ${formatHostingCheckSummary(entry.report.summary)}`,
      ...formatChecks(entry.report.checks, "  "),
    );
    if (entry.report.requests.length > 0) {
      lines.push(
        "",
        "  Requests",
        ...formatRequests(entry.report.requests, "    "),
      );
    }
  }
  lines.push("", "Requests", ...formatRequests(report.requests, "  "));
  return lines.join("\n");
}

function formatRequests(
  requests: readonly HostingCheckRequest[],
  indent: string,
): string[] {
  return requests.map((request) => {
    const outcome =
      request.status ?? `no answer (${request.error ?? "unknown error"})`;
    return `${indent}${request.method} ${request.url} → ${outcome} · ${request.purpose}`;
  });
}

/** What the CLI hands the check. */
export interface ServerCardCheckInput {
  /** The positional arguments; exactly one, the target. */
  target: readonly string[];
  format: "text" | "json";
  fetch: typeof fetch;
}

/**
 * Runs the checks and writes the report to stdout.
 *
 * @throws UsageError without exactly one target, or for one that is neither a
 * URL nor a domain
 * @throws CliExitCodeError (`server_card_check_failed`) when any check failed,
 * after the report is written
 */
export async function runServerCardCheck(
  input: ServerCardCheckInput,
): Promise<void> {
  if (input.target.length !== 1) {
    throw new UsageError(
      `${SERVER_CARD_CHECK_METHOD} takes exactly one target: a card URL, an AI Catalog URL or a domain.`,
    );
  }
  const target = input.target[0] ?? "";
  let report: HostingCheckReport;
  try {
    report = await runHostingChecks(target, { fetch: input.fetch });
  } catch (error) {
    throw new UsageError(
      error instanceof Error ? error.message : String(error),
    );
  }
  await awaitableLog(
    input.format === "json"
      ? stringifySafe({ result: report }) + "\n"
      : sanitizeText(formatHostingCheckReport(report)) + "\n",
  );
  if (hostingChecksFailed(report)) {
    throw new CliExitCodeError(
      EXIT_CODES.SERVER_CARD_CHECK_FAILED,
      `${report.summary.fail} Server Card hosting check${report.summary.fail === 1 ? "" : "s"} failed`,
      { code: "server_card_check_failed", url: report.url },
    );
  }
}
