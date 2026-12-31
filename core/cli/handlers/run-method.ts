/**
 * `runMethod`, the one dispatch from an MCP method name and its arguments to
 * an `InspectorClient` call, shared by the one-shot CLI and mcpdo. See the
 * comment on `runMethod` below for which client admits which methods.
 */

import type { InspectorClient } from "../../mcp/index.js";
import type { Root } from "@modelcontextprotocol/client";
import {
  ManagedToolsState,
  ManagedResourcesState,
  ManagedResourceTemplatesState,
  ManagedPromptsState,
  ManagedRequestorTasksState,
  ManagedSkillsState,
  MessageLogState,
} from "../../mcp/state/index.js";
import { SKILLS_EXTENSION_KEY } from "../../extension/skills/schemas.js";
import { CliExitCodeError, EXIT_CODES, UsageError } from "../error-handler.js";
import { assertConnected } from "./assert-connected.js";
import { collectAppInfo } from "./collect-app-info.js";
import {
  CLI_SKILL_BUDGET_HINT,
  skillVerificationExitCode,
  summarizeSkillVerification,
} from "./skills-verify.js";
import {
  verifySkills,
  type SkillBudgetHint,
} from "../../extension/skills/verification.js";
import {
  assertEventsSupported,
  eventsStreamOutcome,
  listEventsResult,
  resolveEventType,
} from "./events.js";
import type {
  CliAppInfo,
  McpResponse,
  MethodArgs,
  MethodOutcome,
} from "./method-types.js";
import {
  typedToolArgs,
  type ToolArgValueParser,
} from "../utils/tool-arg-types.js";

/**
 * `JSON.parse` accepts numeric literals JSON cannot represent (`1e999` →
 * `Infinity`); serializing the request for IPC/MCP would then silently send
 * `null` instead of the value the user supplied. Reject anything that cannot
 * round-trip.
 */
function assertJsonRoundTrips(value: unknown): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(
      `${value} has no JSON representation (it would silently be sent as null)`,
    );
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJsonRoundTrips(item);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) assertJsonRoundTrips(item);
  }
}

/**
 * Refuse a `skills/*` call against a server that never declared the extension.
 *
 * Shared by `skills/list` and `skills/get` so the two cannot drift: declaring
 * the extension commits a server to both, so a client that gates one and not
 * the other is inconsistent with the thing it is checking. Not needed for
 * `resources/directory/read`, whose stricter `directoryRead` gate lives in
 * `InspectorClient` itself.
 */
function assertSkillsSupported(
  inspectorClient: InspectorClient,
  method: string,
): void {
  if (!inspectorClient.getSkillsExtension()) {
    throw new CliExitCodeError(
      EXIT_CODES.USAGE,
      `Server does not declare the ${SKILLS_EXTENSION_KEY} extension, so ${method} is not available.`,
      { code: "skills_unsupported" },
    );
  }
}

/**
 * Live `resources/subscribe` stream consumers per client and URI. Streams
 * for the same URI on one connection share a single core subscription
 * (`subscribeToResource` is a no-op filter update when already subscribed),
 * so the unsubscribe must be reference-counted: tearing it down when the
 * first stream closes would leave the survivors open but silent.
 */
const resourceStreamRefs = new WeakMap<
  InspectorClient,
  Map<string, SharedResourceSubscription>
>();

/**
 * One server-side subscription shared by every open subscribe stream for a
 * given client + URI. The entry is the synchronization point for concurrent
 * setups: it is reserved synchronously (before any await), so racing streams
 * all join the same in-flight `ready` promise instead of each subscribing
 * and corrupting the count. Consumers are counted from reservation; on
 * subscribe failure each waiter rolls back its own reservation and the last
 * one out removes the entry so a later subscribe can retry cleanly.
 */
type SharedResourceSubscription = {
  count: number;
  ready: Promise<void>;
};

/**
 * What the calling client contributes to {@link runMethod} beyond the request
 * itself. Kept out of {@link MethodArgs} deliberately: mcpdo builds those from
 * the RPC params its caller sent, and how a client names its own remedies is
 * not something a caller should be able to supply.
 */
export type RunMethodOptions = {
  /**
   * The remedies `--verify` names for a skill past the catalog budget
   * (#2633). Defaults to the one-shot CLI's.
   */
  skillBudgetHint?: SkillBudgetHint;
  /**
   * The client's JSON parse for `toolArgText` values whose schema type is not
   * `string` (#3075). Defaults to `parseToolArgJson`.
   */
  parseToolArgValue?: ToolArgValueParser;
  /**
   * How to name the tool, appended when `tools/call` was given none (#3258).
   * Defaults to the one-shot CLI's flag; mcpdo takes a positional argument.
   */
  toolNameHint?: string;
  /**
   * The client's own message for an auth challenge that ended an
   * `events/stream` (#3293): that stream reports it as a line, not as an error
   * the client could rewrite. `undefined` keeps the engine's message.
   */
  describeAuthError?: (error: unknown) => string | undefined;
};

const CLI_TOOL_NAME_HINT = "Use --tool-name to specify the tool name.";

/**
 * Run one MCP method against a connected {@link InspectorClient}.
 * Core method dispatch used by the CLI (and other Inspector Node runners).
 *
 * The stream / task / roots / subscribe paths are exercised by the
 * experimental connection CLI (`mcpdo`); `mcp-inspector --cli` only admits
 * {@link ONE_SHOT_METHODS} plus catalog `servers/*`.
 */
export async function runMethod(
  inspectorClient: InspectorClient,
  args: MethodArgs & { method: string },
  options: RunMethodOptions = {},
): Promise<MethodOutcome> {
  const skillBudgetHint = options.skillBudgetHint ?? CLI_SKILL_BUDGET_HINT;
  let managedToolsState: ManagedToolsState | null = null;
  let managedResourcesState: ManagedResourcesState | null = null;
  let managedResourceTemplatesState: ManagedResourceTemplatesState | null =
    null;
  let managedPromptsState: ManagedPromptsState | null = null;
  let managedTasksState: ManagedRequestorTasksState | null = null;
  let managedSkillsState: ManagedSkillsState | null = null;

  try {
    let result: McpResponse;
    let appInfo: CliAppInfo | undefined;

    if (args.method === "tools/list" || args.method === "tools/call") {
      managedToolsState = new ManagedToolsState(inspectorClient);
      managedToolsState.setMetadata(args.metadata);
      assertConnected(inspectorClient, "tools/list");
      await managedToolsState.refresh();
    }

    if (args.method === "resources/list") {
      managedResourcesState = new ManagedResourcesState(inspectorClient);
      managedResourcesState.setMetadata(args.metadata);
      assertConnected(inspectorClient, "resources/list");
      await managedResourcesState.refresh();
    } else if (args.method === "resources/templates/list") {
      managedResourceTemplatesState = new ManagedResourceTemplatesState(
        inspectorClient,
      );
      managedResourceTemplatesState.setMetadata(args.metadata);
      assertConnected(inspectorClient, "resources/templates/list");
      await managedResourceTemplatesState.refresh();
    } else if (args.method === "prompts/list") {
      managedPromptsState = new ManagedPromptsState(inspectorClient);
      managedPromptsState.setMetadata(args.metadata);
      assertConnected(inspectorClient, "prompts/list");
      await managedPromptsState.refresh();
    } else if (args.method === "tasks/list") {
      managedTasksState = new ManagedRequestorTasksState(inspectorClient);
      assertConnected(inspectorClient, "tasks/list");
      await managedTasksState.refresh();
    }

    if (args.method === "tools/list") {
      const tools = managedToolsState!.getTools();
      if (args.appInfo) {
        // Collect every probe first, then emit NDJSON as a batch. A piped
        // consumer therefore sees lines only after all tools are probed (not
        // as each completes). Preferable to a partial stream when one tool's
        // probe fails mid-list; collectAppInfo never throws for a single tool.
        const lines: unknown[] = [];
        for (const tool of tools) {
          lines.push(
            await collectAppInfo(inspectorClient, tool, args.metadata),
          );
        }
        return { kind: "ndjson", lines };
      }
      result = { tools };
    } else if (args.method === "tools/call") {
      if (!args.toolName) {
        throw new UsageError(
          `Tool name is required for tools/call method. ${options.toolNameHint ?? CLI_TOOL_NAME_HINT}`,
        );
      }

      const tool = managedToolsState!
        .getTools()
        .find((t) => t.name === args.toolName);
      if (!tool) {
        // Distinct from tools/call isError:true (tool ran, reported failure)
        // and from "no App" under --app-info — the tool simply isn't listed.
        throw new CliExitCodeError(
          EXIT_CODES.TOOL_ERROR,
          `Tool '${args.toolName}' not found on server.`,
          { code: "tool_not_found" },
        );
      }

      // collectAppInfo only for --app-info / --format json — text mode skips
      // the resources/read probe so a plain tools/call stays a single RPC.
      if (args.appInfo || args.format === "json") {
        appInfo = await collectAppInfo(inspectorClient, tool, args.metadata);
      }
      if (args.appInfo) {
        result = { ...appInfo };
      } else {
        // A tool declaring `taskSupport: "required"` (legacy era) can only be
        // called task-augmented — callTool() refuses it outright — so take the
        // task path for it whether or not `--task` was passed (#2649).
        const useTask =
          args.task === true || tool.execution?.taskSupport === "required";
        const toolArgs = typedToolArgs(
          args,
          tool.inputSchema,
          options.parseToolArgValue,
        );
        // Already typed JSON, so the client must not retype it (#3328).
        const callOptions = { verbatimArgs: true };
        const invocation = useTask
          ? await inspectorClient.callToolStream(
              tool,
              toolArgs,
              args.metadata,
              args.toolMeta,
              undefined,
              callOptions,
            )
          : await inspectorClient.callTool(
              tool,
              toolArgs,
              args.metadata,
              args.toolMeta,
              undefined,
              callOptions,
            );
        if (invocation.result !== null) {
          result = invocation.result;
        } else {
          result = {
            content: [
              {
                type: "text" as const,
                text: invocation.error || "Tool call failed",
              },
            ],
            isError: true,
          };
        }
      }
    } else if (args.method === "resources/list") {
      result = { resources: managedResourcesState!.getResources() };
    } else if (args.method === "resources/read") {
      if (!args.uri) {
        throw new UsageError(
          "URI is required for resources/read method. Use --uri to specify the resource URI.",
        );
      }
      const invocation = await inspectorClient.readResource(
        args.uri,
        args.metadata,
      );
      result = invocation.result;
    } else if (args.method === "resources/templates/list") {
      result = {
        resourceTemplates:
          managedResourceTemplatesState!.getResourceTemplates(),
      };
    } else if (args.method === "resources/subscribe") {
      if (!args.uri) {
        throw new UsageError(
          "URI is required for resources/subscribe. Use --uri to specify the resource URI.",
        );
      }
      let refs = resourceStreamRefs.get(inspectorClient);
      if (!refs) {
        refs = new Map();
        resourceStreamRefs.set(inspectorClient, refs);
      }
      const uri = args.uri;
      // Reserve before awaiting (see SharedResourceSubscription): the first
      // arrival creates the entry with the in-flight subscribe, and every
      // concurrent arrival joins it. The stream is only exposed once the
      // shared subscribe has succeeded.
      let shared = refs.get(uri);
      if (!shared) {
        shared = { count: 0, ready: inspectorClient.subscribeToResource(uri) };
        refs.set(uri, shared);
      }
      const entry = shared;
      entry.count++;
      // Attached BEFORE the subscribe handshake completes: a server may
      // notify immediately after (or with) its subscribe response, and the
      // stream's consumer only calls start() after this outcome crosses
      // back through dispatch. Updates landing in that window are buffered
      // and flushed to the first writeLine; ipc-glue guarantees every
      // stream outcome is started (inert-started on a vanished caller), so
      // stop() below always detaches this listener.
      const buffered: Array<{ type: string; uri: string }> = [];
      let sink: ((obj: unknown) => void) | undefined;
      const onUpdate = (ev: Event) => {
        const detail = (ev as CustomEvent<{ uri: string }>).detail;
        // Multiple subscribe streams can share one connection; only
        // forward updates for this stream's URI. Events without a uri
        // (spec-noncompliant server) still pass through as before.
        if (detail?.uri !== undefined && detail.uri !== uri) return;
        const line = { type: "resources/updated", uri: detail?.uri ?? uri };
        if (sink) sink(line);
        else buffered.push(line);
      };
      inspectorClient.addEventListener("resourceUpdated", onUpdate);
      try {
        await entry.ready;
      } catch (error) {
        inspectorClient.removeEventListener("resourceUpdated", onUpdate);
        entry.count--;
        if (entry.count === 0 && refs.get(uri) === entry) refs.delete(uri);
        throw error;
      }
      return {
        kind: "stream",
        label: "resources/subscribe",
        start: (writeLine) => {
          writeLine({ type: "subscribed", uri: args.uri });
          for (const line of buffered) writeLine(line);
          buffered.length = 0;
          sink = writeLine;
          let closed = false;
          return () => {
            // A second stop from any caller must not double-decrement the
            // shared count.
            if (closed) return;
            closed = true;
            inspectorClient.removeEventListener("resourceUpdated", onUpdate);
            entry.count--;
            if (entry.count > 0) return;
            // Guard against deleting a successor generation: only remove
            // the mapping if it is still this stream's entry.
            if (refs.get(uri) === entry) refs.delete(uri);
            // Catch the rejection here: this stop can run during daemon
            // shutdown after disconnectAll has closed the client, where the
            // unsubscribe rejects; a bare `void` would surface that as an
            // unhandled rejection outside any caller's try/catch.
            void inspectorClient.unsubscribeFromResource(uri).catch(() => {});
          };
        },
      };
    } else if (args.method === "resources/unsubscribe") {
      if (!args.uri) {
        throw new UsageError(
          "URI is required for resources/unsubscribe. Use --uri to specify the resource URI.",
        );
      }
      // Subscribe streams share one server-side subscription per URI (see
      // resourceStreamRefs above). An explicit unsubscribe here would tear
      // that shared subscription down while the counted streams stay open
      // and silent — and the last stream's cleanup would unsubscribe again.
      const activeStreams =
        resourceStreamRefs.get(inspectorClient)?.get(args.uri)?.count ?? 0;
      if (activeStreams > 0) {
        throw new Error(
          `Cannot unsubscribe: ${activeStreams} active resources/subscribe stream(s) share this URI's subscription. Close those streams (Ctrl-C) instead; the subscription ends when the last one closes.`,
        );
      }
      await inspectorClient.unsubscribeFromResource(args.uri);
      result = { unsubscribed: true, uri: args.uri };
    } else if (args.method === "prompts/list") {
      result = { prompts: managedPromptsState!.getPrompts() };
    } else if (args.method === "prompts/get") {
      if (!args.promptName) {
        throw new UsageError(
          "Prompt name is required for prompts/get method. Use --prompt-name to specify the prompt name.",
        );
      }
      const invocation = await inspectorClient.getPrompt(
        args.promptName,
        args.promptArgs || {},
        args.metadata,
      );
      result = invocation.result;
    } else if (args.method === "prompts/complete") {
      if (!args.completeRefType || !args.completeRef || !args.completeArgName) {
        throw new UsageError(
          "prompts/complete requires --complete-ref-type, --complete-ref, and --complete-arg-name.",
        );
      }
      const ref =
        args.completeRefType === "ref/prompt"
          ? ({ type: "ref/prompt", name: args.completeRef } as const)
          : ({ type: "ref/resource", uri: args.completeRef } as const);
      result = await inspectorClient.getCompletions(
        ref,
        args.completeArgName,
        args.completeArgValue ?? "",
        undefined,
        args.metadata,
      );
    } else if (args.method === "initialize") {
      result = {
        serverInfo: inspectorClient.getServerInfo(),
        protocolVersion: inspectorClient.getProtocolVersion(),
        capabilities: inspectorClient.getCapabilities(),
        instructions: inspectorClient.getInstructions(),
      };
    } else if (args.method === "logging/setLevel") {
      if (!args.logLevel) {
        throw new UsageError(
          "Log level is required for logging/setLevel method. Use --log-level to specify the log level.",
        );
      }
      await inspectorClient.setLoggingLevel(args.logLevel);
      result = {};
    } else if (args.method === "logging/tail") {
      return {
        kind: "stream",
        label: "logging/tail",
        start: (writeLine) => {
          const log = new MessageLogState(inspectorClient);
          const onMessage = (ev: Event) => {
            const entry = (ev as CustomEvent).detail as {
              direction?: string;
              message?: { method?: string };
            };
            // Follow server logging notifications only (not full RPC history).
            if (
              entry.direction === "notification" &&
              entry.message?.method === "notifications/message"
            ) {
              writeLine(entry);
            }
          };
          log.addEventListener("message", onMessage);
          return () => {
            log.removeEventListener("message", onMessage);
            log.destroy();
          };
        },
      };
    } else if (args.method === "tasks/list") {
      result = { tasks: managedTasksState!.getTasks() };
    } else if (args.method === "tasks/get") {
      if (!args.taskId) {
        throw new UsageError(
          "Task id is required for tasks/get. Use --task-id.",
        );
      }
      result = {
        task: await inspectorClient.getRequestorTask(args.taskId),
      };
    } else if (args.method === "tasks/cancel") {
      if (!args.taskId) {
        throw new UsageError(
          "Task id is required for tasks/cancel. Use --task-id.",
        );
      }
      await inspectorClient.cancelRequestorTask(args.taskId);
      result = { cancelled: true, taskId: args.taskId };
    } else if (args.method === "tasks/result") {
      if (!args.taskId) {
        throw new UsageError(
          "Task id is required for tasks/result. Use --task-id.",
        );
      }
      // SDK return type is a protocol result object; we only need a JSON bag.
      result = (await inspectorClient.getRequestorTaskResult(
        args.taskId,
      )) as McpResponse;
    } else if (args.method === "tasks/update") {
      if (!args.taskId) {
        throw new UsageError(
          "Task id is required for tasks/update. Use --task-id.",
        );
      }
      if (!args.inputResponsesJson) {
        throw new UsageError(
          "tasks/update requires --input-responses '<json object keyed by inputRequests id>'.",
        );
      }
      let inputResponses: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(args.inputResponsesJson);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          throw new Error("must be a JSON object");
        }
        assertJsonRoundTrips(parsed);
        inputResponses = parsed as Record<string, unknown>;
      } catch (e) {
        throw new UsageError(
          `--input-responses is invalid: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        );
      }
      await inspectorClient.updateRequestorTask(args.taskId, inputResponses);
      // The server acks with an empty result and the task's status advances
      // only on a subsequent tasks/get poll (updateRequestorTask says so) —
      // so echo back what was actually sent rather than imply a fresher
      // status is available here.
      result = { updated: true, taskId: args.taskId };
    } else if (args.method === "skills/list") {
      // The store's cursor walk is reused rather than re-implemented — it
      // carries the repeated-cursor and page-cap guards, and a second copy of
      // a pagination walk is how the two come to disagree. What the CLI adds
      // is the check below: the store answers "no extension" with an empty
      // list, which is right for a UI that must render *something*, and wrong
      // for a CLI where "this server has no skills" and "this server does not
      // serve skills at all" are different answers a script has to tell apart.
      assertSkillsSupported(inspectorClient, args.method);
      managedSkillsState = new ManagedSkillsState(inspectorClient);
      assertConnected(inspectorClient, "skills/list");
      const skills = await managedSkillsState.refresh(args.metadata);
      if (args.verify) {
        const reports = await verifySkills(
          inspectorClient,
          skills,
          args.metadata,
          skillBudgetHint,
        );
        return {
          kind: "ndjson",
          lines: reports,
          summary: summarizeSkillVerification(reports),
          exitCode: skillVerificationExitCode(
            reports,
            args.requireDigests === true,
          ),
        };
      }
      result = { skills };
    } else if (args.method === "skills/get") {
      if (!args.uri) {
        throw new UsageError(
          "URI is required for skills/get method. Use --uri to specify the skill URI.",
        );
      }
      // Same gate as `skills/list`, and for the same reason. Without it an
      // undeclared server answers `-32601`, which a script cannot tell apart
      // from the `-32602` a *declared* server returns for a skill URI it does
      // not serve — "this server has no Skills support" and "no such skill"
      // are different answers (Copilot).
      assertSkillsSupported(inspectorClient, args.method);
      // The ENVELOPE, not the unwrapped entry. `getSkill` discards every other
      // member the result carried — including the `ttlMs` / `cacheScope` that
      // SEP-2640 explicitly leaves open — and a CLI whose contract is "print
      // the result" must not drop what the server actually sent (Copilot).
      const envelope = await inspectorClient.getSkillResult(
        args.uri,
        args.metadata,
      );
      const skill = envelope.skill;
      if (args.verify) {
        const reports = await verifySkills(
          inspectorClient,
          [skill],
          args.metadata,
          skillBudgetHint,
        );
        return {
          kind: "ndjson",
          lines: reports,
          summary: summarizeSkillVerification(reports),
          exitCode: skillVerificationExitCode(
            reports,
            args.requireDigests === true,
          ),
        };
      }
      result = envelope;
    } else if (args.method === "resources/directory/read") {
      if (!args.uri) {
        throw new UsageError(
          "URI is required for resources/directory/read. Use --uri to specify the directory URI.",
        );
      }
      // One page, not a walk. SEP-2640 says the listing is not recursive and
      // clients descend by calling again on a child, so aggregating pages here
      // would present a subtree as a directory — and the cursor is exposed as
      // `--cursor` precisely so a script can do the descending.
      result = await inspectorClient.readResourceDirectory(
        args.uri,
        args.cursor,
        args.metadata,
      );
    } else if (args.method === "events/list") {
      assertEventsSupported(inspectorClient, args.method);
      result = await listEventsResult(inspectorClient, args.metadata);
    } else if (args.method === "events/poll") {
      assertEventsSupported(inspectorClient, args.method);
      const eventType = await resolveEventType(
        inspectorClient,
        args.eventName,
        "poll",
        args.method,
        args.metadata,
      );
      // One poll, printed whole: the `cursor` it returns is what the caller
      // passes back as `--cursor` for the next one, and `hasMore` /
      // `nextPollMs` tell it when.
      result = await inspectorClient.pollEvents(
        eventType,
        {
          arguments: args.eventArgs ?? {},
          ...(args.cursor !== undefined && { cursor: args.cursor }),
        },
        args.metadata,
      );
    } else if (args.method === "events/stream") {
      assertEventsSupported(inspectorClient, args.method);
      const eventType = await resolveEventType(
        inspectorClient,
        args.eventName,
        "push",
        args.method,
        args.metadata,
      );
      return eventsStreamOutcome(inspectorClient, eventType, {
        arguments: args.eventArgs,
        cursor: args.cursor,
        metadata: args.metadata,
        describeAuthError: options.describeAuthError,
      });
    } else if (args.method === "roots/list") {
      result = { roots: inspectorClient.getRoots() };
    } else if (args.method === "roots/set") {
      if (!args.rootsJson) {
        throw new UsageError(
          "roots/set requires --roots-json '<json array of {uri,name?}>'.",
        );
      }
      let roots: Root[];
      try {
        const parsed: unknown = JSON.parse(args.rootsJson);
        if (!Array.isArray(parsed)) {
          throw new Error("must be a JSON array");
        }
        roots = parsed as Root[];
      } catch (e) {
        throw new UsageError(
          `--roots-json is invalid: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        );
      }
      await inspectorClient.setRoots(roots);
      result = { roots: inspectorClient.getRoots() };
    } else {
      throw new UsageError(
        `Unsupported method: ${args.method}. Supported methods include: initialize, tools/*, resources/*, prompts/*, logging/*, tasks/*, roots/*, skills/*, events/*.`,
      );
    }

    return { kind: "result", result, appInfo };
  } finally {
    managedToolsState?.destroy();
    managedResourcesState?.destroy();
    managedResourceTemplatesState?.destroy();
    managedPromptsState?.destroy();
    managedSkillsState?.destroy();
    managedTasksState?.destroy();
  }
}
