import { describe, expect, it } from "vitest";
import { isSameTokenIdentity } from "@inspector/core/auth/tokenIdentity.js";

const jwt = (payload: unknown): string =>
  ["{}", JSON.stringify(payload)]
    .map((part) => Buffer.from(part).toString("base64url"))
    .concat("sig")
    .join(".");

const ALICE = { iss: "https://as.example", sub: "alice", client_id: "app" };

describe("isSameTokenIdentity", () => {
  it("matches on issuer, subject and client, whatever else changed", () => {
    expect(
      isSameTokenIdentity(
        jwt({ ...ALICE, scope: "read", exp: 1 }),
        jwt({ ...ALICE, scope: "read write", exp: 2 }),
      ),
    ).toBe(true);
  });

  it.each(["client_id", "azp", "cid", "appid"])(
    "reads the client from %s",
    (claim) => {
      const token = (client: string) =>
        jwt({ iss: "i", sub: "s", [claim]: client });
      expect(isSameTokenIdentity(token("app"), token("app"))).toBe(true);
      expect(isSameTokenIdentity(token("app"), token("other"))).toBe(false);
    },
  );

  it.each([
    ["issuer", { iss: "https://other.example" }],
    ["subject", { sub: "bob" }],
    ["client", { client_id: "other" }],
  ])("does not match a different %s", (_what, change) => {
    expect(isSameTokenIdentity(jwt(ALICE), jwt({ ...ALICE, ...change }))).toBe(
      false,
    );
  });

  it.each([
    ["an opaque token", "opaque"],
    ["a payload that is not an object", jwt(null)],
    ["no subject", jwt({ ...ALICE, sub: undefined })],
    ["an empty subject", jwt({ ...ALICE, sub: "" })],
    ["a subject that is not a string", jwt({ ...ALICE, sub: 7 })],
    ["no client", jwt({ ...ALICE, client_id: undefined })],
  ])("does not match %s, even with itself", (_what, token) => {
    expect(isSameTokenIdentity(token, token)).toBe(false);
  });
});
