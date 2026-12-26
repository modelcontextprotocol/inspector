/**
 * `--server-card <url>` (#3382): connect to the server a Server Card
 * (SEP-2127) describes, without hand-copying its URL and headers.
 *
 * The card is looked up the way the web import looks it up
 * (`lookUpServerCard`: the URL itself, then the reserved `<url>/server-card`),
 * through the same guarded fetch the CLI's OAuth discovery and
 * `server-card/check` use. One of its remotes is resolved with the run's
 * inputs, and the result becomes the run's `--server-url`, `--transport` and
 * extra headers, so everything downstream (stored auth, OAuth, every method)
 * behaves as if the user had typed them.
 *
 * Inputs share the card's one namespace of keys, split by where a user would
 * naturally give them:
 * - a header the card leaves for the user to fill (`headers.<name>` with no
 *   fixed `value`) comes from `--header "<name>: <value>"`;
 * - every other input, URL variables and the variables inside a fixed header
 *   alike, comes from `--card-var <key>=<value>`.
 *
 * A missing required input fails the run naming every one, and how to give
 * it. Secret values are not echoed: a missing-input error names keys and
 * flags only, the resolver's own messages pass through
 * `resolveRemoteImport`, which masks every input the card declares secret,
 * and the result's `secretValues` let the run mask them in its error envelope
 * once connected (#3394).
 *
 * A `--header` replaces a header of the same name the card fixes (names match
 * case-insensitively), and that header's template is then not resolved, so
 * `--header "Authorization: Bearer …"` needs no `--card-var token=…`.
 *
 * Like the web import, a card reached through a cross-origin redirect is still
 * used: the card is advisory, and only its `extensionsInfo` trust depends on
 * the origin (`trustedExtensionsInfo`), which a connection does not read.
 *
 * Domain discovery stays web-only (the spec's "TUI, CLI and mcpdo" section):
 * picking a catalog entry needs a picker, and a flag would have to pick for
 * the user. So the target is a card URL or an MCP endpoint URL.
 */

import {
  CliExitCodeError,
  EXIT_CODES,
  UsageError,
} from "@inspector/core/cli/exit-codes.js";
import {
  lookUpServerCard,
  NO_REMOTE_MESSAGE,
} from "@inspector/core/extension/server-card/importCard.js";
import {
  remoteForm,
  resolveRemoteImport,
  secretValueForms,
  type RemoteField,
} from "@inspector/core/extension/server-card/remoteInputs.js";
import {
  ServerCardError,
  type ServerCardRemote,
} from "@inspector/core/extension/server-card/sdkShim.js";
import type { ServerCardCache } from "@inspector/core/extension/server-card/fetchCard.js";

/** What the run needs to connect: the values `--server-card` stands in for. */
export interface ServerCardConnection {
  serverUrl: string;
  transport: "http" | "sse";
  /**
   * Every header to send: the card's resolved headers, then the run's own
   * `--header` values on top, so a header the user typed always wins.
   */
  headers: Record<string, string>;
  /**
   * Every spelling of a secret value the connection carries (see
   * `secretValueForms`), for masking the run's error envelope: a secret
   * placed in the URL's path is past what query redaction can see (#3394).
   */
  secretValues: string[];
}

export interface ServerCardConnectOptions {
  /** The card URL, or an MCP endpoint URL whose reserved card is probed. */
  cardUrl: string;
  /** `--card-var` values, by key. */
  cardVars: Readonly<Record<string, string>>;
  /** `--header` values, by header name. */
  headers: Readonly<Record<string, string>>;
  /** `--transport`, to pick a remote of that type when the card has several. */
  transport?: "http" | "sse" | "stdio";
  fetch: typeof fetch;
  /** The cache to read through; the process-wide one by default. */
  cache?: ServerCardCache;
  /**
   * Bound on the whole card lookup (both probes), in ms; `0` for none. The
   * shared loader already gives each fetch its own deadline and refuses a
   * non-card media type before reading the body (#3388); this lets
   * `--connect-timeout` set the run's overall limit, as it does for the
   * connection.
   */
  timeoutMs?: number;
}

const CARD_TYPE_FOR_TRANSPORT = {
  http: "streamable-http",
  sse: "sse",
} as const;

/** Whether `field` is a header the user fills, given with `--header`. */
function isHeaderField(field: RemoteField): boolean {
  return field.path === `headers.${field.key}`;
}

/** How to give `field` on the command line, for a missing-input message. */
function flagFor(field: RemoteField): string {
  return isHeaderField(field)
    ? `--header "${field.key}: …"`
    : `--card-var ${field.key}=…`;
}

function pickRemote(
  first: ServerCardRemote,
  remotes: readonly ServerCardRemote[],
  transport: "http" | "sse" | undefined,
): ServerCardRemote {
  if (transport === undefined) return first;
  const wanted = CARD_TYPE_FOR_TRANSPORT[transport];
  const match = remotes.find((remote) => remote.type === wanted);
  if (match === undefined) {
    const offered = [...new Set(remotes.map((remote) => remote.type))];
    throw new UsageError(
      `The Server Card has no ${wanted} remote for --transport ${transport}; it offers: ${offered.join(", ")}.`,
    );
  }
  return match;
}

/**
 * The `--header` values that fill a header input of `fields`, keyed by the
 * card's spelling of the header name. Header names are case-insensitive, so
 * `--header "x-api-key: …"` fills a card's `X-Api-Key`.
 */
function headerInputs(
  fields: readonly RemoteField[],
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const byLowerName = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const inputs: Record<string, string> = {};
  for (const field of fields) {
    if (!isHeaderField(field)) continue;
    const value = byLowerName.get(field.key.toLowerCase());
    if (value !== undefined) inputs[field.key] = value;
  }
  return inputs;
}

/**
 * Looks up the card at `cardUrl` and resolves one of its remotes into the
 * run's connection.
 *
 * @throws UsageError when the card cannot be used as given: none found, no
 *   remote (of the requested transport), an unknown `--card-var` key, a
 *   missing required input, or a value the card does not allow
 * @throws ServerCardError when the card lookup itself fails (network, refused
 *   destination, server error, cross-origin redirect)
 */
export async function resolveServerCardConnection(
  options: ServerCardConnectOptions,
): Promise<ServerCardConnection> {
  if (options.transport === "stdio") {
    throw new UsageError(
      "--server-card connects over HTTP; --transport stdio does not apply.",
    );
  }
  let cardUrl: URL;
  try {
    cardUrl = new URL(options.cardUrl);
  } catch {
    throw new UsageError(
      `--server-card needs an http(s) URL; got: ${options.cardUrl}`,
    );
  }
  if (cardUrl.protocol !== "http:" && cardUrl.protocol !== "https:") {
    throw new UsageError(
      `--server-card needs an http(s) URL; got: ${options.cardUrl}`,
    );
  }

  const timeoutMs = options.timeoutMs ?? 0;
  const lookup = await lookUpServerCard(
    cardUrl.href,
    {
      fetch: options.fetch,
      ...(timeoutMs > 0 && {
        // AbortSignal.timeout throws on a fractional value.
        signal: AbortSignal.timeout(Math.ceil(timeoutMs)),
      }),
    },
    options.cache === undefined ? {} : { cache: options.cache },
  ).catch((error: unknown) => {
    // A failure that is not "no card here" (network, refused destination,
    // server error, cross-origin redirect): the card host could not serve it,
    // the same class as an MCP server that cannot be reached.
    // A rejected fetch reaches here unwrapped: the `TypeError` fetch rejects
    // with, or the `TimeoutError` of the deadline above. Anything else is not
    // a lookup failure.
    if (
      error instanceof ServerCardError ||
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === "TimeoutError")
    ) {
      const status =
        error instanceof ServerCardError ? error.status : undefined;
      const url = error instanceof ServerCardError ? error.url : undefined;
      throw new CliExitCodeError(
        EXIT_CODES.UNREACHABLE,
        `Server Card lookup failed: ${error.message}`,
        {
          code: "server_card_unavailable",
          url: url ?? cardUrl.href,
          ...(status === undefined ? {} : { status }),
        },
        { cause: error },
      );
    }
    throw error;
  });
  if (lookup.status === "not-found") {
    const tried = lookup.attempts
      .map((attempt) => `${attempt.url} (${attempt.outcome})`)
      .join("; ");
    throw new UsageError(`No Server Card found. Tried: ${tried}.`);
  }

  const remotes = lookup.card.remotes ?? [];
  const [first] = remotes;
  if (first === undefined) {
    throw new UsageError(`${NO_REMOTE_MESSAGE} (${lookup.cardUrl})`);
  }
  const remote = withoutOverriddenTemplates(
    pickRemote(first, remotes, options.transport),
    options.headers,
  );
  const { fields } = remoteForm(remote);

  const varKeys = new Set(
    fields.filter((field) => !isHeaderField(field)).map((field) => field.key),
  );
  const unknown = Object.keys(options.cardVars).filter(
    (key) => !varKeys.has(key),
  );
  if (unknown.length > 0) {
    const known = [...varKeys];
    throw new UsageError(
      `--card-var ${unknown.join(", ")} ${unknown.length === 1 ? "is not an input" : "are not inputs"} of this card's remote. ` +
        (known.length === 0
          ? "It takes no --card-var values."
          : `It takes: ${known.join(", ")}.`),
    );
  }

  const values = {
    ...options.cardVars,
    ...headerInputs(fields, options.headers),
  };
  const resolution = resolveRemoteImport(remote, values);
  if (!resolution.ok) {
    if (resolution.missing.length === 0) {
      throw new UsageError(`Server Card input rejected: ${resolution.message}`);
    }
    const byKey = new Map(fields.map((field) => [field.key, field]));
    const missing = resolution.missing.map((key) => {
      const field = byKey.get(key);
      /* v8 ignore next -- every missing key is a promptable input, so a field */
      return field === undefined ? key : `${key} (${flagFor(field)})`;
    });
    throw new UsageError(
      `The Server Card requires ${missing.length === 1 ? "an input" : "inputs"} not given: ${missing.join(", ")}.`,
    );
  }

  return {
    serverUrl: resolution.config.url,
    transport: resolution.config.type === "sse" ? "sse" : "http",
    headers: mergeHeaders(
      resolution.headers,
      withoutFilledInputs(remote, options.headers),
    ),
    secretValues: secretValueForms(remote, nonEmpty(values)),
  };
}

/**
 * `values` without empty entries, as the resolver reads them: an empty value
 * falls back to the declared default, which is then the value sent.
 */
function nonEmpty(
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== ""),
  );
}

/**
 * `remote` with every fixed header a `--header` replaces neutralized: its
 * template becomes empty, so nothing in it is resolved, and its variables
 * become optional, so none is demanded. The user's value is sent instead (see
 * {@link mergeHeaders}).
 *
 * Neutralized rather than removed, so the header's declarations stay on the
 * remote: a secret declared there still masks that key's value everywhere,
 * and a key it shares with the URL is still an input `--card-var` may fill.
 */
function withoutOverriddenTemplates(
  remote: ServerCardRemote,
  own: Readonly<Record<string, string>>,
): ServerCardRemote {
  if (remote.headers === undefined) return remote;
  const ownNames = lowerNames(own);
  return {
    ...remote,
    headers: remote.headers.map((header) => {
      if (
        header.value === undefined ||
        !ownNames.has(header.name.toLowerCase())
      ) {
        return header;
      }
      const variables =
        header.variables === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(header.variables).map(([key, input]) => [
                key,
                { ...input, isRequired: false },
              ]),
            );
      return { ...header, value: "", ...(variables && { variables }) };
    }),
  };
}

function lowerNames(headers: Readonly<Record<string, string>>): Set<string> {
  return new Set(Object.keys(headers).map((name) => name.toLowerCase()));
}

/**
 * `own` without the headers the card leaves for the user to fill. Those were
 * given to the resolver as inputs, so its result already carries them, and an
 * empty one has fallen back to the declared default, which a raw empty header
 * must not then replace.
 */
function withoutFilledInputs(
  remote: ServerCardRemote,
  own: Readonly<Record<string, string>>,
): Record<string, string> {
  const filled = new Set(
    (remote.headers ?? [])
      .filter((header) => header.value === undefined)
      .map((header) => header.name.toLowerCase()),
  );
  return Object.fromEntries(
    Object.entries(own).filter(([name]) => !filled.has(name.toLowerCase())),
  );
}

/**
 * `card`'s headers with `own` on top. Header names are case-insensitive, so a
 * `--header "x-api-key: …"` replaces the card's `X-Api-Key` rather than
 * sending the header twice.
 */
function mergeHeaders(
  card: Readonly<Record<string, string>>,
  own: Readonly<Record<string, string>>,
): Record<string, string> {
  const ownNames = lowerNames(own);
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(card)) {
    if (!ownNames.has(name.toLowerCase())) merged[name] = value;
  }
  return { ...merged, ...own };
}

/**
 * A `--card-var` value as `key=value`, accumulated across repeats. The value
 * is kept verbatim (no JSON parsing): a card input is a string.
 */
export function parseCardVarPair(
  value: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  const separator = value.indexOf("=");
  if (separator <= 0) {
    // The value is not echoed: a malformed pair may be a secret typed
    // without its key.
    throw new UsageError("Invalid --card-var: use key=value format.");
  }
  return {
    ...previous,
    [value.slice(0, separator)]: value.slice(separator + 1),
  };
}
