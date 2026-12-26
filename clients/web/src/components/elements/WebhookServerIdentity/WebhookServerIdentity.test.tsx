import { describe, it, expect } from "vitest";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import type { EventsWebhooksInfo } from "@inspector/core/extension/events/serverIdentity.js";
import { WebhookServerIdentity } from "./WebhookServerIdentity";

const KEY = {
  kty: "OKP",
  crv: "Ed25519",
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
} as const;

function info(overrides: Partial<EventsWebhooksInfo> = {}): EventsWebhooksInfo {
  return {
    signingKeys: [{ ...KEY, kid: "k1" }, KEY],
    egressIpRanges: ["203.0.113.0/24"],
    problems: [],
    ...overrides,
  };
}

describe("WebhookServerIdentity", () => {
  it("lists a trusted card's keys by kid and its egress ranges", () => {
    renderWithMantine(
      <WebhookServerIdentity identity={{ kind: "trusted", info: info() }} />,
    );
    expect(
      screen.getByText(/2 signing keys from the trusted/),
    ).toBeInTheDocument();
    expect(screen.getByText("Keys:")).toBeInTheDocument();
    expect(screen.getByText("k1")).toBeInTheDocument();
    expect(screen.getByText("key 2 (no kid)")).toBeInTheDocument();
    expect(screen.getByText("203.0.113.0/24")).toBeInTheDocument();
    expect(screen.getByText(/shown, not enforced/)).toBeInTheDocument();
  });

  it("says when a trusted entry has no usable keys, and names what was dropped", () => {
    renderWithMantine(
      <WebhookServerIdentity
        identity={{
          kind: "trusted",
          info: info({
            signingKeys: [],
            egressIpRanges: [],
            problems: ["egressIpRanges[0] is not a CIDR"],
          }),
        }}
      />,
    );
    expect(
      screen.getByText(/lists no usable signing keys/),
    ).toBeInTheDocument();
    expect(
      screen.getByText("egressIpRanges[0] is not a CIDR"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Keys:")).not.toBeInTheDocument();
  });

  it("names one key in the singular", () => {
    renderWithMantine(
      <WebhookServerIdentity
        identity={{ kind: "trusted", info: info({ signingKeys: [KEY] }) }}
      />,
    );
    expect(screen.getByText(/^1 signing key from/)).toBeInTheDocument();
  });

  it("shows an untrusted entry with its reason and marks its keys unused", () => {
    renderWithMantine(
      <WebhookServerIdentity
        identity={{ kind: "untrusted", reason: "http", info: info() }}
      />,
    );
    expect(
      screen.getByText(/not used: Card fetched over HTTP/),
    ).toBeInTheDocument();
    expect(screen.getByText("Published keys (not used):")).toBeInTheDocument();
  });

  it.each([
    ["unmatched", /none of its remotes matches/],
    ["none", /publishes no webhook signing keys/],
    ["pending", /looked up when you subscribe/],
  ] as const)("explains the %s state", (kind, text) => {
    renderWithMantine(
      <WebhookServerIdentity
        identity={
          kind === "unmatched"
            ? { kind, info: info({ signingKeys: [], egressIpRanges: [] }) }
            : { kind }
        }
      />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByTestId("webhook-server-identity")).toHaveAttribute(
      "data-kind",
      kind,
    );
  });
});
