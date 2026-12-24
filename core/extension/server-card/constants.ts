/**
 * Server Card extension identifiers (`io.modelcontextprotocol/server-card`,
 * SEP-2127) and the upstream commits the local SDK shim was written against.
 *
 * **Restated here, not re-exported, until the SDK ships them.** The TypeScript
 * SDK's `ext/server-card` subpaths are still an open PR
 * (typescript-sdk#2527), so the values below are copied from its
 * `packages/core/src/ext/serverCard/constants.ts` under the same names.
 * TODO(#3374): once a released SDK exports them, re-export them from
 * `@modelcontextprotocol/client/ext/server-card` the way the Tasks and Skills
 * constants are, and delete the copies.
 *
 * **The upstream commits the shim copies**, so the adoption PR can diff the
 * released SDK against them instead of guessing what changed:
 * - modelcontextprotocol/ext-server-card `28db12c9b4a379489d46e49bf1bd4a991f05c9b7`
 *   (`schema.ts`, `docs/discovery.md`: the normative text);
 * - typescript-sdk#2527 head `e7295e5db3907ba7c422d0d58dad71d0e554e75f`
 *   (`packages/{core,client}/src/ext/serverCard/*`: names and signatures).
 *
 * Plain values only: no I/O, no SDK runtime, safe in the browser bundle and in
 * the Node clients alike.
 */

/**
 * The canonical `$schema` URL every v1 Server Card document must carry. A
 * breaking revision publishes a new `vN` family rather than a dated URL.
 */
export const SERVER_CARD_SCHEMA_URL =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";

/** Media type a card is served with, and sent in `Accept` when fetching one. */
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";

/**
 * Reserved suffix for the recommended card location:
 * `GET <streamable-http-url>/server-card`. Appended to the endpoint path, never
 * to the domain root.
 */
export const SERVER_CARD_PATH_SUFFIX = "/server-card";

/** Media type of an AI Catalog document (external Agent-Card spec). */
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";

/** Well-known path of a domain's AI Catalog. */
export const AI_CATALOG_WELL_KNOWN_PATH = "/.well-known/ai-catalog.json";
