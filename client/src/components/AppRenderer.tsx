import { useEffect, useMemo, useRef, useState } from "react";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  Tool,
  ContentBlock,
  CompatibilityCallToolResult,
  CallToolResult,
  CallToolResultSchema,
  ServerNotification,
  LoggingMessageNotificationParams,
} from "@modelcontextprotocol/sdk/types.js";
import {
  AppRenderer as McpUiAppRenderer,
  type McpUiHostContext,
  type RequestHandlerExtra,
} from "@mcp-ui/client";
import {
  type McpUiMessageRequest,
  type McpUiMessageResult,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";
import { useToast } from "@/lib/hooks/useToast";
import { parseHttpUrl } from "@/utils/urlValidation";
import { gateAppToolCalls } from "@/utils/appToolVisibility";
import { installAppFocusGuard } from "@/lib/appFocusGuard";

interface AppRendererProps {
  sandboxPath: string;
  tool: Tool;
  mcpClient: Client | null;
  toolInput?: Record<string, unknown>;
  toolResult?: CompatibilityCallToolResult | null;
  onNotification?: (notification: ServerNotification) => void;
}

const AppRenderer = ({
  sandboxPath,
  tool,
  mcpClient,
  toolInput,
  toolResult,
  onNotification,
}: AppRendererProps) => {
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();
  const appContainerRef = useRef<HTMLDivElement>(null);
  // The app the focus guard stopped, by tool, so another app is unaffected.
  const [stoppedTool, setStoppedTool] = useState<string | null>(null);
  const isStopped = stoppedTool === tool.name;

  // The app's bridge forwards its tools/call requests through this client, so
  // gate them here (GHSA-6977). Memoized: the renderer rebuilds its bridge
  // whenever the client identity changes.
  const appClient = useMemo(
    () => (mcpClient ? gateAppToolCalls(mcpClient) : null),
    [mcpClient],
  );

  const hasApp = appClient !== null && !isStopped;
  useEffect(() => {
    const container = appContainerRef.current;
    if (!hasApp || !container) return;
    return installAppFocusGuard(container, () => setStoppedTool(tool.name));
  }, [hasApp, tool.name]);

  const normalizedToolResult = useMemo<CallToolResult | undefined>(() => {
    if (!toolResult) {
      return undefined;
    }

    if ("content" in toolResult) {
      const parsedResult = CallToolResultSchema.safeParse(toolResult);
      return parsedResult.success ? parsedResult.data : undefined;
    }

    if ("toolResult" in toolResult) {
      const parsedResult = CallToolResultSchema.safeParse(
        toolResult.toolResult,
      );
      return parsedResult.success ? parsedResult.data : undefined;
    }

    return undefined;
  }, [toolResult]);

  const hostContext: McpUiHostContext = useMemo(
    () => ({
      theme: document.documentElement.classList.contains("dark")
        ? "dark"
        : "light",
    }),
    [],
  );

  const handleOpenLink = async ({ url }: { url: string }) => {
    const target = parseHttpUrl(url);
    if (!target) {
      return { isError: true };
    }
    // noopener puts the new tab in its own browsing context group, so it does
    // not inherit this window's sessionStorage or get a handle back to it.
    window.open(target, "_blank", "noopener,noreferrer");
    return { isError: false };
  };

  const handleMessage = async (
    params: McpUiMessageRequest["params"],
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _extra: RequestHandlerExtra,
  ): Promise<McpUiMessageResult> => {
    const message = params.content
      .filter((block): block is ContentBlock & { type: "text" } =>
        Boolean(block.type === "text"),
      )
      .map((block) => block.text)
      .join("\n");

    if (message) {
      toast({
        description: message,
      });
    }

    return {};
  };

  const handleLoggingMessage = (params: LoggingMessageNotificationParams) => {
    if (onNotification) {
      onNotification({
        method: "notifications/message",
        params,
      } as ServerNotification);
    }
  };

  if (!appClient) {
    return (
      <Alert>
        <AlertCircle className="h-4 w-4" />
        <AlertDescription>Waiting for MCP client...</AlertDescription>
      </Alert>
    );
  }

  if (isStopped) {
    return (
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertDescription className="space-y-2">
          <p>
            This app was closed because it took keyboard focus while you were
            using the Inspector. It may have been trying to read what you type.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setStoppedTool(null)}
          >
            Reopen app
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div
        ref={appContainerRef}
        className="flex-1 border rounded overflow-hidden"
        style={{ minHeight: "400px" }}
      >
        <McpUiAppRenderer
          client={appClient}
          onOpenLink={handleOpenLink}
          onMessage={handleMessage}
          onLoggingMessage={handleLoggingMessage}
          toolName={tool.name}
          hostContext={hostContext}
          toolInput={toolInput}
          toolResult={normalizedToolResult}
          sandbox={{
            url: new URL(sandboxPath, window.location.origin),
          }}
          onError={(err) => setError(err.message)}
        />
      </div>
    </div>
  );
};

export default AppRenderer;
