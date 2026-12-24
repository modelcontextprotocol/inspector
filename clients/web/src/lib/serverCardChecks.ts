/**
 * The web client's side of the Server Card hosting checks (#3369): the store
 * the modal reads, wired to the backend relay, and the in-page CORS probe.
 *
 * Every check request but one goes through the backend's `/api/fetch` relay,
 * which can read every response header and is guarded against link-local and
 * metadata targets. The probe is the exception, on purpose: the relay is not
 * subject to CORS, so it can only say what a browser *would* allow, and the
 * probe asks one. It is `lib` because it instantiates the relay fetch and
 * performs network I/O from the page.
 */

import {
  runHostingChecks,
  type BrowserCorsProbe,
  type BrowserCorsProbeResult,
  type HostingConsistencyFinding,
} from "@inspector/core/extension/server-card/checks.js";
import {
  HostingChecksStore,
  type HostingChecksCompare,
} from "@inspector/core/extension/server-card/checksStore.js";
import {
  reconcileWithConnection,
  type ServerCardDifferenceField,
} from "@inspector/core/extension/server-card/reconcile.js";
import type { ServerCardDocumentClient } from "@inspector/core/extension/server-card/serverCardDocument.js";
import { getWebProxiedFetch } from "./webProxiedFetch";

/**
 * A credential-free CORS GET of `url`. Readable means the page got a 2xx and
 * could read its body; `etagVisible` says whether `Access-Control-Expose-Headers`
 * let the page read the `ETag`. The browser reports a CORS refusal only as a
 * generic network error, so the message says what it most likely means.
 */
/**
 * Proves the page can read the body without buffering it: one chunk is
 * enough, and the size cap is the backend GET's to grade, so a host that sends
 * the page a larger body than the relay cannot hold the tab's memory.
 */
async function readFirstChunk(response: Response): Promise<void> {
  if (response.body === null) return;
  const reader = response.body.getReader();
  await reader.read();
  // void: the rest of the body is not needed, and `cancel()` adopts the
  // source's promise, which may never settle; its rejection is caught.
  void reader.cancel().catch(() => {});
}

export const probeServerCardFromBrowser: BrowserCorsProbe = async (
  url,
  accept,
  signal,
): Promise<BrowserCorsProbeResult> => {
  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      headers: { Accept: accept },
      credentials: "omit",
      mode: "cors",
      // Re-run must see the host's current headers, not a cached answer.
      cache: "no-store",
      signal,
    });
  } catch (error) {
    // A cancelled run is not a finding; let it end the run.
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      readable: false,
      error: `${message}: the browser refused the response (most likely CORS) or could not reach the host`,
    };
  }
  if (!response.ok) {
    // void: only the status is reported, and the body's `cancel()` may never
    // settle; its rejection is caught.
    void response.body?.cancel().catch(() => {});
    return {
      readable: false,
      error: `The page received ${response.status} instead of the document`,
    };
  }
  try {
    await readFirstChunk(response);
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { readable: false, error: `The body could not be read: ${message}` };
  }
  return { readable: true, etagVisible: response.headers.get("etag") !== null };
};

/**
 * The store the web modal reads: checks run through the backend relay, plus
 * the in-page probe. A run compares with a live connection only when it is
 * handed {@link compareWithConnection}'s result; otherwise the Consistency
 * group is skipped.
 */
export function createWebHostingChecksStore(
  authToken: string | undefined,
): HostingChecksStore {
  return new HostingChecksStore((target, signal, compare) =>
    runHostingChecks(target, {
      fetch: getWebProxiedFetch(authToken),
      signal,
      browserProbe: probeServerCardFromBrowser,
      ...(compare !== undefined && { compare }),
    }),
  );
}

const DIFFERENCE_LABELS: Readonly<Record<ServerCardDifferenceField, string>> = {
  name: "Name",
  version: "Version",
  title: "Title",
  websiteUrl: "Website",
  description: "Description",
  icons: "Icons",
  protocolVersion: "Protocol version",
  remote: "Remote",
  transport: "Transport",
};

/** What the comparison reads off the connected client. */
export type HostingChecksConnection = Pick<
  ServerCardDocumentClient,
  | "getTransportConfig"
  | "getServerInfo"
  | "getProtocolVersion"
  | "getDiscoverResult"
>;

/**
 * The Consistency group's comparison for a run started from a connected
 * server: the freshly fetched card against `client`'s live connection, through
 * the same `reconcileWithConnection` the Connection Info card view uses, so the
 * two never disagree. `undefined` for a transport that cannot publish a card.
 */
export function compareWithConnection(
  client: HostingChecksConnection,
): HostingChecksCompare | undefined {
  const config = client.getTransportConfig();
  if (config.type !== "streamable-http" && config.type !== "sse") {
    return undefined;
  }
  return (card): HostingConsistencyFinding[] =>
    reconcileWithConnection(card, {
      serverInfo: client.getServerInfo(),
      url: config.url,
      transport: config.type,
      protocolVersion: client.getProtocolVersion(),
      discoverSupportedVersions: client.getDiscoverResult()?.supportedVersions,
    }).differences.map((difference) => ({
      label: DIFFERENCE_LABELS[difference.field],
      detail: `Card says ${difference.cardValue}; the live server says ${difference.liveValue}`,
    }));
}
