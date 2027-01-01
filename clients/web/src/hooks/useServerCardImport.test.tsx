import { nestedObject } from "../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "../utils/jsonFormat";
import { ServerListReloadError } from "@inspector/core/react/useServers.js";
import { describe, it, expect, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { ServerCardCache } from "@inspector/core/extension/server-card/fetchCard.js";
import {
  AI_CATALOG_MEDIA_TYPE,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
} from "@inspector/core/extension/server-card/constants.js";
import { FetchTargetError } from "@inspector/core/auth/fetchRefusal.js";
import {
  useServerCardImport,
  type ServerCardImportViewModel,
  type UseServerCardImportOptions,
} from "./useServerCardImport";
import { SECRET_MASK } from "./useServerJsonImport";

vi.mock("../lib/webProxiedFetch", () => ({
  getWebProxiedFetch: vi.fn(
    () => async () => new Response(null, { status: 404 }),
  ),
}));

const CARD = {
  $schema: SERVER_CARD_SCHEMA_URL,
  name: "acme/docs-search",
  title: "Docs Search",
  version: "1.1.0",
  description: "Search Acme docs.",
  remotes: [
    {
      type: "streamable-http",
      url: "https://saas.test/acme/{region}/mcp",
      variables: {
        region: { isRequired: true, choices: ["us-east", "eu-west"] },
      },
      headers: [
        { name: "X-Api-Key", isRequired: true, isSecret: true },
        { name: "X-Cert", format: "filepath" },
      ],
    },
    { type: "sse", url: "https://saas.test/acme/sse" },
  ],
};

type Answer = () => Response | Promise<Response>;

function jsonAnswer(body: unknown, mediaType: string): Answer {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": mediaType },
    });
}

const cardAnswer = (body: unknown = CARD) =>
  jsonAnswer(body, SERVER_CARD_MEDIA_TYPE);
const status =
  (code: number): Answer =>
  () =>
    new Response(null, { status: code });

function routedFetch(routes: Record<string, Answer>): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    return (routes[url] ?? status(404))();
  });
}

function setup(
  routes: Record<string, Answer>,
  over: Partial<UseServerCardImportOptions> = {},
) {
  const onAddServer = over.onAddServer ?? vi.fn(async () => {});
  const opts: UseServerCardImportOptions = {
    opened: true,
    existingIds: [],
    onAddServer,
    fetchFn: routedFetch(routes),
    cache: new ServerCardCache(),
    ...over,
  };
  const view = renderHook(
    (p: UseServerCardImportOptions) => useServerCardImport(p),
    { initialProps: opts },
  );
  return { ...view, onAddServer, opts };
}

async function fetchFor(
  result: { current: ServerCardImportViewModel },
  input: string,
) {
  act(() => result.current.setInput(input));
  await act(async () => {
    await result.current.fetchTarget();
  });
}

function configureOf(vm: ServerCardImportViewModel) {
  if (vm.view.step !== "configure") {
    throw new Error(`expected the configure step, got ${vm.view.step}`);
  }
  return vm.view.configure;
}

const CARD_URL = "https://saas.test/acme/server-card";
const CATALOG_URL = "https://acme.test/.well-known/ai-catalog.json";

describe("useServerCardImport", () => {
  it("starts on step 1", () => {
    const { result } = setup({});
    expect(result.current.view).toEqual({ step: "target" });
    expect(result.current.canRetry).toBe(false);
  });

  it("previews a card past the depth bound compact", async () => {
    const card = {
      ...CARD,
      _meta: { nested: nestedObject(MAX_JSON_FORMAT_DEPTH + 1) },
    };
    const { result } = setup({ [CARD_URL]: cardAnswer(card) });
    await fetchFor(result, CARD_URL);
    const { cardJson } = configureOf(result.current);
    expect(cardJson).not.toContain("\n");
    expect(JSON.parse(cardJson)).toEqual(card);
  });

  it("fetches a card URL into step 3 and adds the resolved server with its source", async () => {
    const { result, onAddServer } = setup({ [CARD_URL]: cardAnswer() });
    await fetchFor(result, CARD_URL);
    let configure = configureOf(result.current);
    expect(configure.title).toBe("Docs Search");
    expect(configure.sourceLabel).toBe(`from ${CARD_URL}`);
    expect(configure.remotes).toEqual([
      "streamable-http  https://saas.test/acme/{region}/mcp",
      "sse  https://saas.test/acme/sse",
    ]);
    expect(configure.defaultServerName).toBe("docs-search");
    expect(configure.canAdd).toBe(false);
    expect(configure.launchPreview.value).toBe(
      "https://saas.test/acme/{region}/mcp",
    );
    // The form warning stays a warning; the unresolved remote blocks Add
    // Server, so it is an error (#3398).
    expect(configure.validation.map((v) => v.type)).toEqual([
      "success",
      "warning",
      "error",
    ]);

    act(() => result.current.setRemoteInput("region", "eu-west"));
    act(() => result.current.setRemoteInput("X-Api-Key", "k-1"));
    configure = configureOf(result.current);
    expect(configure.canAdd).toBe(true);
    expect(configure.launchPreview).toEqual({
      kind: "url",
      value: "https://saas.test/acme/eu-west/mcp",
      env: [],
      headers: [
        {
          name: "X-Api-Key",
          display: `X-Api-Key: ${SECRET_MASK}`,
          masked: true,
        },
      ],
    });

    let added = false;
    await act(async () => {
      added = await result.current.submit();
    });
    expect(added).toBe(true);
    expect(onAddServer).toHaveBeenCalledWith(
      "docs-search",
      { type: "streamable-http", url: "https://saas.test/acme/eu-west/mcp" },
      expect.objectContaining({
        headers: [{ key: "X-Api-Key", value: "k-1" }],
        serverCard: { kind: "url", cardUrl: CARD_URL },
      }),
    );
  });

  it("clears entered values when the remote changes, not when it is re-selected", async () => {
    const { result } = setup({ [CARD_URL]: cardAnswer() });
    await fetchFor(result, CARD_URL);
    act(() => result.current.setRemoteInput("X-Api-Key", "k-1"));
    act(() => result.current.selectRemote(0));
    const keyValue = () =>
      configureOf(result.current).remoteInputs.fields.find(
        (field) => field.key === "X-Api-Key",
      )?.value;
    expect(keyValue()).toBe("k-1");
    act(() => result.current.selectRemote(1));
    act(() => result.current.selectRemote(0));
    expect(keyValue()).toBe("");
  });

  it("switches remotes and honours a server name override", async () => {
    const { result, onAddServer } = setup(
      { [CARD_URL]: cardAnswer() },
      { existingIds: ["docs-search"] },
    );
    await fetchFor(result, CARD_URL);
    // The taken default is not proposed: the next free id is (#3398).
    expect(configureOf(result.current).defaultServerName).toBe("docs-search-2");
    act(() => result.current.setServerName("docs-search"));
    expect(configureOf(result.current).nameBlocked).toBe(true);
    expect(configureOf(result.current).validation).toContainEqual({
      type: "error",
      message: 'A server with id "docs-search" already exists.',
    });
    act(() => result.current.selectRemote(1));
    act(() => result.current.setServerName("docs-2"));
    const configure = configureOf(result.current);
    expect(configure.selectedRemoteIndex).toBe(1);
    expect(configure.nameOverride).toBe("docs-2");
    expect(configure.canAdd).toBe(true);
    await act(async () => {
      await result.current.submit();
    });
    expect(onAddServer).toHaveBeenCalledWith(
      "docs-2",
      { type: "sse", url: "https://saas.test/acme/sse" },
      expect.objectContaining({
        serverCard: { kind: "url", cardUrl: CARD_URL },
      }),
    );
  });

  it("flags an invalid server id and refuses to submit", async () => {
    const { result, onAddServer } = setup({ [CARD_URL]: cardAnswer() });
    await fetchFor(result, CARD_URL);
    act(() => result.current.selectRemote(1));
    act(() => result.current.setServerName("bad id"));
    expect(configureOf(result.current).validation).toContainEqual({
      type: "error",
      message:
        "Server id must use only letters, numbers, hyphens, underscores.",
    });
    let added = true;
    await act(async () => {
      added = await result.current.submit();
    });
    expect(added).toBe(false);
    expect(result.current.submitError).toBe(
      "Fix the validation errors before adding the server.",
    );
    expect(onAddServer).not.toHaveBeenCalled();
  });

  it("surfaces an onAddServer failure", async () => {
    const { result } = setup(
      { [CARD_URL]: cardAnswer() },
      {
        onAddServer: vi.fn(async () => Promise.reject(new Error("disk full"))),
      },
    );
    await fetchFor(result, CARD_URL);
    act(() => result.current.selectRemote(1));
    let added = true;
    await act(async () => {
      added = await result.current.submit();
    });
    expect(added).toBe(false);
    expect(result.current.submitError).toBe("disk full");
    // Editing clears the stale failure.
    act(() => result.current.setServerName("x"));
    expect(result.current.submitError).toBeUndefined();
  });

  it("counts a save whose list reload failed as added (#3398)", async () => {
    // The save landed and only the reload after it failed. Reporting it as a
    // failure would invite a retry that saves the server a second time.
    const onAddServer = vi.fn<UseServerCardImportOptions["onAddServer"]>(
      async () =>
        Promise.reject(
          new ServerListReloadError(
            "The server was saved, but the server list could not be reloaded",
          ),
        ),
    );
    const { result } = setup({ [CARD_URL]: cardAnswer() }, { onAddServer });
    await fetchFor(result, CARD_URL);
    act(() => result.current.selectRemote(1));
    let added = false;
    await act(async () => {
      added = await result.current.submit();
    });
    expect(added).toBe(true);
    expect(result.current.submitError).toBeUndefined();
  });

  it("ignores a second Add Server while the first save is in flight (#3398)", async () => {
    let finish: () => void = () => {};
    const onAddServer = vi.fn<UseServerCardImportOptions["onAddServer"]>(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = setup({ [CARD_URL]: cardAnswer() }, { onAddServer });
    await fetchFor(result, CARD_URL);
    act(() => result.current.selectRemote(1));
    let first: Promise<boolean> = Promise.resolve(false);
    let second = true;
    await act(async () => {
      first = result.current.submit();
      second = await result.current.submit();
    });
    expect(second).toBe(false);
    await act(async () => {
      finish();
      expect(await first).toBe(true);
    });
    expect(onAddServer).toHaveBeenCalledTimes(1);
  });

  it("probes <url>/server-card after an MCP URL and says so", async () => {
    const { result } = setup({
      "http://localhost:3000/mcp": status(405),
      "http://localhost:3000/mcp/server-card": cardAnswer({
        ...CARD,
        remotes: [{ type: "sse", url: "http://localhost:3000/sse" }],
      }),
    });
    await fetchFor(result, "http://localhost:3000/mcp");
    const messages = configureOf(result.current).validation.map(
      (v) => v.message,
    );
    expect(messages).toContain(
      "Not a card at the URL entered; found at the reserved location http://localhost:3000/mcp/server-card.",
    );
    expect(messages).toContain(
      "Fetched over plain HTTP: fine for local development, never trusted for extensionsInfo.",
    );
  });

  it("reports both URLs when neither is a card, and Back returns to step 1", async () => {
    const { result } = setup({});
    await fetchFor(result, "https://x.test/mcp");
    expect(result.current.view).toEqual({
      step: "error",
      error: {
        message:
          "No Server Card at https://x.test/mcp or at https://x.test/mcp/server-card.",
        details: [
          "https://x.test/mcp: HTTP 404",
          "https://x.test/mcp/server-card: HTTP 404",
        ],
      },
    });
    expect(result.current.canRetry).toBe(true);
    act(() => result.current.back());
    expect(result.current.view).toEqual({ step: "target" });
  });

  it("shows an invalid target as an error without a retry", async () => {
    const { result } = setup({});
    await fetchFor(result, "ftp://x.test/card");
    expect(result.current.view).toMatchObject({
      step: "error",
      error: { message: "Only http and https URLs can be fetched, not ftp:" },
    });
    expect(result.current.canRetry).toBe(false);
    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.view.step).toBe("error");
  });

  it("shows a fetch failure, and a guard refusal in the refusal's words", async () => {
    const { result } = setup({ "https://x.test/server-card": status(500) });
    await fetchFor(result, "https://x.test/server-card");
    expect(result.current.view).toMatchObject({
      step: "error",
      error: { message: expect.stringContaining("500") },
    });

    const refusing = setup(
      {},
      {
        fetchFn: vi.fn(async () => {
          throw new FetchTargetError(
            "link-local address",
            "http://169.254.169.254/server-card",
          );
        }),
      },
    );
    await fetchFor(refusing.result, "http://169.254.169.254/server-card");
    expect(refusing.result.current.view).toMatchObject({
      step: "error",
      error: {
        message:
          "Refused to fetch http://169.254.169.254/server-card: link-local address",
      },
    });
  });

  it("shows a non-card error by its message", async () => {
    const { result } = setup(
      {},
      {
        fetchFn: vi.fn(async () => {
          throw new Error("socket hang up");
        }),
      },
    );
    await fetchFor(result, "https://x.test/server-card");
    expect(result.current.view).toMatchObject({
      step: "error",
      error: { message: expect.stringContaining("socket hang up") },
    });
  });

  describe("domains", () => {
    const catalog = {
      specVersion: "1.0",
      entries: [
        {
          identifier: "docs",
          type: SERVER_CARD_MEDIA_TYPE,
          url: CARD_URL,
        },
        {
          identifier: "ci",
          type: SERVER_CARD_MEDIA_TYPE,
          url: "https://acme.test/ci/server-card",
          displayName: "CI/CD",
        },
        {
          identifier: "inline",
          type: SERVER_CARD_MEDIA_TYPE,
          data: {
            name: "acme/inline",
            version: "1.0.0",
            description: "Inline.",
            remotes: [{ type: "sse", url: "https://acme.test/inline/sse" }],
          },
        },
      ],
    };
    const routes = {
      [CATALOG_URL]: jsonAnswer(catalog, AI_CATALOG_MEDIA_TYPE),
      [CARD_URL]: cardAnswer(),
    };

    it("lists the catalog's cards and goes from a row to step 3 and back", async () => {
      const { result } = setup(routes);
      await fetchFor(result, "acme.test");
      const view = result.current.view;
      if (view.step !== "catalog") throw new Error("expected the catalog");
      expect(view.catalog.domain).toBe("acme.test");
      expect(view.catalog.rows.map((row) => row.identifier)).toEqual([
        "docs",
        "ci",
        "inline",
      ]);
      expect(view.catalog.selectedIdentifier).toBe("docs");

      act(() => result.current.selectRow("inline"));
      act(() => result.current.continueWithRow());
      const configure = configureOf(result.current);
      expect(configure.sourceLabel).toBe(
        `inline in ${CATALOG_URL} (entry inline)`,
      );
      expect(configure.validation.map((v) => v.message)).toContain(
        "Embedded in the AI Catalog: an inline card is never trusted for extensionsInfo.",
      );

      act(() => result.current.back());
      const back = result.current.view;
      if (back.step !== "catalog") throw new Error("expected the catalog");
      expect(back.catalog.selectedIdentifier).toBe("inline");
    });

    it("does not continue with a failed row", async () => {
      const { result } = setup(routes);
      await fetchFor(result, "acme.test");
      act(() => result.current.selectRow("ci"));
      act(() => result.current.continueWithRow());
      expect(result.current.view.step).toBe("catalog");
    });

    it("refreshes the catalog on retry", async () => {
      const fetchFn = routedFetch(routes);
      const { result } = setup({}, { fetchFn });
      await fetchFor(result, "acme.test");
      const calls = vi.mocked(fetchFn).mock.calls.length;
      await act(async () => {
        await result.current.retry();
      });
      expect(vi.mocked(fetchFn).mock.calls.length).toBeGreaterThan(calls);
      expect(result.current.view.step).toBe("catalog");
    });

    it("says when a domain has no catalog", async () => {
      const { result } = setup({});
      await fetchFor(result, "nothing.test");
      expect(result.current.view).toMatchObject({
        step: "error",
        error: {
          message:
            "No AI Catalog at https://nothing.test/.well-known/ai-catalog.json (HTTP 404). Try the server's card URL or MCP URL instead.",
        },
      });
    });

    it("says when a catalog lists no Server Cards", async () => {
      const { result } = setup({
        [CATALOG_URL]: jsonAnswer(
          {
            specVersion: "1.0",
            entries: [
              { identifier: "a", type: "application/a2a+json", url: "x" },
            ],
          },
          AI_CATALOG_MEDIA_TYPE,
        ),
      });
      await fetchFor(result, "acme.test");
      expect(result.current.view).toMatchObject({
        step: "error",
        error: {
          message: `The AI Catalog at ${CATALOG_URL} lists no Server Cards.`,
        },
      });
    });

    it("ignores row actions outside step 2 and edits outside step 3", async () => {
      const { result } = setup({});
      act(() => result.current.selectRow("x"));
      act(() => result.current.continueWithRow());
      act(() => result.current.setRemoteInput("k", "v"));
      expect(result.current.view).toEqual({ step: "target" });
      let added = true;
      await act(async () => {
        added = await result.current.submit();
      });
      expect(added).toBe(false);
    });
  });

  it("drops a lookup answered after Back", async () => {
    let release: (() => void) | undefined;
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(cardAnswer()() as Response);
        }),
    );
    const { result } = setup({}, { fetchFn });
    act(() => result.current.setInput(CARD_URL));
    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.fetchTarget();
    });
    expect(result.current.view).toEqual({
      step: "loading",
      message: `Fetching ${CARD_URL}…`,
    });
    expect(result.current.canRetry).toBe(false);
    act(() => result.current.back());
    await act(async () => {
      release?.();
      await pending;
    });
    expect(result.current.view).toEqual({ step: "target" });
  });

  it("drops a failed lookup answered after Back", async () => {
    let fail: (() => void) | undefined;
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          fail = () => reject(new Error("late"));
        }),
    );
    const { result } = setup({}, { fetchFn });
    act(() => result.current.setInput("acme.test"));
    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.fetchTarget();
    });
    act(() => result.current.back());
    await act(async () => {
      fail?.();
      await pending;
    });
    expect(result.current.view).toEqual({ step: "target" });
  });

  it("drops a not-found or empty answer that arrives after Back", async () => {
    for (const input of ["https://x.test/server-card", "acme.test"]) {
      let release: (() => void) | undefined;
      const fetchFn = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = () => resolve(new Response(null, { status: 404 }));
          }),
      );
      const { result } = setup({}, { fetchFn });
      act(() => result.current.setInput(input));
      let pending: Promise<void> | undefined;
      act(() => {
        pending = result.current.fetchTarget();
      });
      act(() => result.current.back());
      await act(async () => {
        release?.();
        await pending;
      });
      expect(result.current.view).toEqual({ step: "target" });
    }
  });

  it("uses the backend relay when no fetch is given", async () => {
    const { result } = setup({}, { fetchFn: undefined });
    await fetchFor(result, "https://x.test/server-card");
    expect(result.current.view.step).toBe("error");
  });

  it("refuses a card URL whose card declares no remote", async () => {
    const { result } = setup({
      [CARD_URL]: cardAnswer({ ...CARD, remotes: undefined }),
    });
    await fetchFor(result, CARD_URL);
    expect(result.current.view).toEqual({
      step: "error",
      error: {
        message: "The card declares no remote endpoint to connect to.",
        details: [],
      },
    });
  });

  it("drops a lookup still in flight when the modal closes and re-opens", async () => {
    let release: (() => void) | undefined;
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(cardAnswer()() as Response);
        }),
    );
    const { result, rerender, opts } = setup({}, { fetchFn });
    act(() => result.current.setInput(CARD_URL));
    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.fetchTarget();
    });
    rerender({ ...opts, opened: false });
    rerender({ ...opts, opened: true });
    await act(async () => {
      release?.();
      await pending;
    });
    expect(result.current.view).toEqual({ step: "target" });
  });

  it("resets when the modal re-opens", async () => {
    const { result, rerender, opts } = setup({});
    await fetchFor(result, "https://x.test/server-card");
    rerender({ ...opts, opened: false });
    rerender({ ...opts, opened: true });
    expect(result.current.input).toBe("");
    expect(result.current.view).toEqual({ step: "target" });
  });
});
