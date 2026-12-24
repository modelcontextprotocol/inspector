import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { isWebhookSecret } from "@inspector/core/extension/events/webhookSecret.js";
import { useServerWebhookSecret } from "./useServerWebhookSecret";

function render(serverId: string | undefined) {
  return renderHook(({ id }) => useServerWebhookSecret(id), {
    initialProps: { id: serverId },
  });
}

describe("useServerWebhookSecret (#3370)", () => {
  it("keeps one secret per server across a disconnect and reconnect", () => {
    const hook = render("a");
    const [first] = hook.result.current;
    expect(isWebhookSecret(first)).toBe(true);
    hook.rerender({ id: undefined });
    hook.rerender({ id: "a" });
    expect(hook.result.current[0]).toBe(first);
  });

  it("gives different servers different secrets, and keeps each", () => {
    const hook = render("a");
    const [a] = hook.result.current;
    hook.rerender({ id: "b" });
    const [b] = hook.result.current;
    expect(isWebhookSecret(b)).toBe(true);
    expect(b).not.toBe(a);
    hook.rerender({ id: "a" });
    expect(hook.result.current[0]).toBe(a);
  });

  it.each(["constructor", "toString", "__proto__"])(
    "generates a secret for a server id named %s",
    (id) => {
      const hook = render(undefined);
      hook.rerender({ id });
      expect(isWebhookSecret(hook.result.current[0])).toBe(true);
    },
  );

  it("carries a server's secret to its new id on a rename", () => {
    const hook = render("a");
    const [a] = hook.result.current;
    hook.rerender({ id: "b" });
    const [b] = hook.result.current;
    act(() => hook.result.current[2]("a", "renamed"));
    act(() => hook.result.current[2]("a", "again")); // gone: a no-op
    act(() => hook.result.current[2]("b", "b")); // same id: a no-op
    expect(hook.result.current[0]).toBe(b);
    hook.rerender({ id: "renamed" });
    expect(hook.result.current[0]).toBe(a);
    hook.rerender({ id: "a" });
    expect(hook.result.current[0]).not.toBe(a);
  });

  it("regenerates only the current server's secret", () => {
    const hook = render(undefined);
    const [none] = hook.result.current;
    hook.rerender({ id: "a" });
    const [a] = hook.result.current;
    act(() => hook.result.current[1]());
    const [fresh] = hook.result.current;
    expect(fresh).not.toBe(a);
    expect(isWebhookSecret(fresh)).toBe(true);
    hook.rerender({ id: undefined });
    expect(hook.result.current[0]).toBe(none);
  });
});
