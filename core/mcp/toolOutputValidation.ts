/**
 * Non-throwing check of a tool result's `structuredContent` against the tool's
 * `outputSchema`, and the error type used when that check must fail a call. See
 * the comment on `validateToolOutput` below for why MCP Apps need the advisory,
 * non-fatal form.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";
import type {
  JsonSchemaType,
  jsonSchemaValidator,
} from "@modelcontextprotocol/client";

/**
 * Validate a delivered tool result's `structuredContent` against the tool's
 * declared `outputSchema`, mirroring the SDK client's strict check but WITHOUT
 * throwing. Returns a human-readable error message when a strict client would
 * reject the payload, or `undefined` when it's valid (or there's nothing to
 * check).
 *
 * Used by {@link InspectorClient.callTool}'s `skipOutputValidation` path: MCP
 * Apps forward the result verbatim to the running view, so the host must not
 * reject it — but it should still surface the mismatch as a non-fatal advisory.
 *
 * @param provider A JSON Schema validator provider. InspectorClient passes
 *   `LinearPatternJsonSchemaValidator`, whose `pattern` checks run in
 *   bounded time — the schema is server-controlled.
 * @param tool The tool that was called (carries the declared outputSchema).
 * @param result The delivered CallToolResult.
 */
export function validateToolOutput(
  provider: jsonSchemaValidator,
  tool: Tool,
  result: CallToolResult,
): string | undefined {
  if (!tool.outputSchema) return undefined;
  const structured = result.structuredContent;
  if (structured == null) {
    // Strict clients reject "has outputSchema but no structuredContent" unless
    // the result is itself an error.
    return result.isError
      ? undefined
      : `Tool "${tool.name}" declares an output schema but returned no structured content`;
  }
  try {
    // `tool.outputSchema` is the SDK's own object-schema shape; `JsonSchemaType`
    // is the validator provider's third-party JSON Schema interface. The two are
    // structurally compatible but nominally unrelated, so a cast is required to
    // bridge them here.
    const validate = provider.getValidator(tool.outputSchema as JsonSchemaType);
    const validation = validate(structured);
    return validation.valid ? undefined : validation.errorMessage;
  } catch {
    // A malformed schema (validator compilation failure) shouldn't block the
    // call or produce a misleading warning.
    return undefined;
  }
}

/** Marks a {@link ToolOutputValidationError}; module-private, so unforgeable. */
const LOCAL_OUTPUT_VALIDATION = Symbol("toolOutputValidation");

/**
 * Thrown by `InspectorClient.callTool` when a successful tool result fails
 * the tool's declared `outputSchema` — the strict client's rejection, raised
 * locally. Still a `ProtocolError` (`-32602`), so every consumer that already
 * handles one is unchanged; marked so the CLI's classifier can tell it apart
 * from a JSON-RPC error the server actually sent (#3070), since the server
 * here returned a result and no error code at all.
 *
 * The marker is a symbol rather than an `instanceof` check because the SDK
 * brands `ProtocolError`'s `instanceof`, and an unbranded subclass would
 * inherit a guard that matches every `ProtocolError`.
 */
export class ToolOutputValidationError extends ProtocolError {
  readonly [LOCAL_OUTPUT_VALIDATION] = true;

  constructor(message: string) {
    super(ProtocolErrorCode.InvalidParams, message);
    this.name = "ToolOutputValidationError";
  }
}

/** Whether `error` is a {@link ToolOutputValidationError}. */
export function isToolOutputValidationError(
  error: unknown,
): error is ToolOutputValidationError {
  return (
    typeof error === "object" &&
    error !== null &&
    LOCAL_OUTPUT_VALIDATION in error
  );
}
