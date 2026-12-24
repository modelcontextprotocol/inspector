import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { isWebhookSecret } from "@inspector/core/extension/events/webhookSecret.js";
import { useServerWebhookSecret } from "./useServerWebhookSecret";

/**
 * One webhook secret per server entry (#3370), across each event in an
 * entry's life: add, reconnect, a second server, rename, and a remove
 * followed by a re-add under the same id. (A page reload drops the hook's state with the page.)
 */

function render(serverId: string | undefined) {
  return renderHook(({ id }) => useServerWebhookSecret(id), {
    initialProps: { id: serverId },
  });
}

describe("useServerWebhookSecret (#3370)", () => {
  it("add: generates a secret on a server's first use", () => {
    const hook = render(undefined);
    hook.rerender({ id: "a" });
    expect(isWebhookSecret(hook.result.current.secret)).toBe(true);
  });

  it("reconnect: keeps the server's secret across a disconnect", () => {
    const hook = render("a");
    const { secret } = hook.result.current;
    hook.rerender({ id: undefined });
    hook.rerender({ id: "a" });
    expect(hook.result.current.secret).toBe(secret);
  });

  it("two servers: distinct secrets, each kept", () => {
    const hook = render("a");
    const a = hook.result.current.secret;
    hook.rerender({ id: "b" });
    const b = hook.result.current.secret;
    expect(isWebhookSecret(b)).toBe(true);
    expect(b).not.toBe(a);
    hook.rerender({ id: "a" });
    expect(hook.result.current.secret).toBe(a);
  });

  it.each(["constructor", "toString", "__proto__"])(
    "generates a secret for a server id named %s",
    (id) => {
      const hook = render(undefined);
      hook.rerender({ id });
      expect(isWebhookSecret(hook.result.current.secret)).toBe(true);
    },
  );

  it("rename: carries the secret to the new id, leaving none under the old", () => {
    const hook = render("a");
    const a = hook.result.current.secret;
    hook.rerender({ id: "b" });
    const b = hook.result.current.secret;
    act(() => hook.result.current.rename("a", "renamed"));
    act(() => hook.result.current.rename("a", "again")); // gone: a no-op
    act(() => hook.result.current.rename("b", "b")); // same id: a no-op
    expect(hook.result.current.secret).toBe(b);
    hook.rerender({ id: "renamed" });
    expect(hook.result.current.secret).toBe(a);
    hook.rerender({ id: "a" });
    expect(hook.result.current.secret).not.toBe(a);
  });

  it("remove, then the same id re-added: the secret is kept", () => {
    // Removal is not an event the hook sees: re-adding the endpoint under
    // the same id resubscribes to the same deterministic id, which the
    // receiver still has bound to this secret.
    const hook = render("a");
    const a = hook.result.current.secret;
    hook.rerender({ id: undefined });
    hook.rerender({ id: "a" });
    expect(hook.result.current.secret).toBe(a);
  });

  it("regenerate: replaces only the current server's secret", () => {
    const hook = render(undefined);
    const none = hook.result.current.secret;
    hook.rerender({ id: "a" });
    const a = hook.result.current.secret;
    act(() => hook.result.current.regenerate());
    const fresh = hook.result.current.secret;
    expect(fresh).not.toBe(a);
    expect(isWebhookSecret(fresh)).toBe(true);
    hook.rerender({ id: undefined });
    expect(hook.result.current.secret).toBe(none);
  });
});
