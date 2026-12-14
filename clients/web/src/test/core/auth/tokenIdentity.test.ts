import { describe, expect, it } from "vitest";
import { accessTokenIdentity } from "@inspector/core/auth/tokenIdentity.js";

const jwt = (payload: unknown): string =>
  ["{}", JSON.stringify(payload)]
    .map((part) => Buffer.from(part).toString("base64url"))
    .concat("sig")
    .join(".");

const ALICE = { iss: "https://as.example", sub: "alice", client_id: "app" };

const isSame = (a: string, b: string) =>
  accessTokenIdentity(a) === accessTokenIdentity(b);

describe("accessTokenIdentity", () => {
  it("matches on issuer, subject and client, whatever else changed", () => {
    expect(
      isSame(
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
      expect(isSame(token("app"), token("app"))).toBe(true);
      expect(isSame(token("app"), token("other"))).toBe(false);
    },
  );

  it.each([
    ["issuer", { iss: "https://other.example" }],
    ["subject", { sub: "bob" }],
    ["client", { client_id: "other" }],
  ])("does not match a different %s", (_what, change) => {
    expect(isSame(jwt(ALICE), jwt({ ...ALICE, ...change }))).toBe(false);
  });

  it.each([
    ["an opaque token", "opaque"],
    ["a payload that is not an object", jwt(null)],
    ["no subject", jwt({ ...ALICE, sub: undefined })],
    ["an empty subject", jwt({ ...ALICE, sub: "" })],
    ["a subject that is not a string", jwt({ ...ALICE, sub: 7 })],
    ["no client", jwt({ ...ALICE, client_id: undefined })],
  ])("gives none for %s", (_what, token) => {
    expect(accessTokenIdentity(token)).toBeUndefined();
  });
});
