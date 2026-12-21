/**
 * Tests for how the `mcp.json` watcher behind GET /api/servers/events starts
 * (#3320): an edit must reach the stream even when it lands before the watcher
 * is up, or when the file did not exist yet when the watcher started.
 *
 * Both depend on timing that a busy machine gets wrong now and then, so
 * chokidar is wrapped to get it wrong every time: a watcher started without
 * the file never reports anything (what macOS's directory events do under
 * load), and a watcher's attach can be held until the test releases it. What
 * happens once a watcher is attached is the real chokidar.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteApp } from "@inspector/core/mcp/remote/node/server.js";
import { InMemorySecretStore } from "@inspector/core/auth/node/secret-store.js";

const control = vi.hoisted(() => ({
  /** Keep new watchers detached; `release` attaches them. */
  hold: false,
  release: [] as (() => void)[],
}));

vi.mock("chokidar", async (importOriginal) => {
  const real = await importOriginal<typeof import("chokidar")>();
  const watch = (path: string, options: object) => {
    const watcher = new real.FSWatcher(options);
    if (control.hold) {
      control.release.push(() => {
        watcher.add(path);
      });
    } else if (existsSync(path)) {
      watcher.add(path);
    }
    return watcher;
  };
  return { ...real, watch };
});

function catalog(id: string): string {
  return JSON.stringify({ mcpServers: { [id]: { command: "node" } } });
}

describe("mcp.json watcher start (#3320)", () => {
  let tempDir: string;
  let configPath: string;
  let remote: ReturnType<typeof createRemoteApp>;

  beforeEach(() => {
    control.hold = false;
    control.release = [];
    tempDir = mkdtempSync(join(tmpdir(), "inspector-watch-start-"));
    configPath = join(tempDir, "mcp.json");
    remote = createRemoteApp({
      dangerouslyOmitAuth: true,
      mcpConfigPath: configPath,
      initialConfig: { defaultEnvironment: {} },
      secretStore: new InMemorySecretStore(),
    });
  });

  afterEach(async () => {
    await remote.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Open the change stream; resolves once the backend has subscribed it. */
  async function subscribe(): Promise<{ change: () => Promise<string> }> {
    const res = await remote.app.request("/api/servers/events");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read(); // the priming comment
    return {
      change: async () => decoder.decode((await reader.read()).value),
    };
  }

  it("reports an edit to a catalog the backend created after the stream opened", async () => {
    const stream = await subscribe();
    expect(existsSync(configPath)).toBe(false);
    // First launch: the list read seeds the missing file.
    expect((await remote.app.request("/api/servers")).status).toBe(200);
    expect(readFileSync(configPath, "utf-8")).toContain("mcpServers");

    const change = stream.change();
    writeFileSync(configPath, catalog("external"));
    expect(await change).toContain("event: change");
  });

  it("reports an edit made before the watcher has attached", async () => {
    writeFileSync(configPath, catalog("before"));
    control.hold = true;
    const stream = await subscribe();

    writeFileSync(configPath, catalog("external"));
    const change = stream.change();
    control.release.forEach((attach) => attach());
    expect(await change).toContain("event: change");
  });

  it("reports an edit made before the watcher has attached that keeps the mtime", async () => {
    // A coarse filesystem clock (Windows) stamps two writes in one tick with the
    // same mtime (#3354). Pin both to one time so every platform sees that.
    const tick = new Date("2026-01-01T00:00:00Z");
    writeFileSync(configPath, catalog("before"));
    utimesSync(configPath, tick, tick);
    control.hold = true;
    const stream = await subscribe();

    writeFileSync(configPath, catalog("external"));
    utimesSync(configPath, tick, tick);
    const change = stream.change();
    control.release.forEach((attach) => attach());
    expect(await change).toContain("event: change");
  });

  // chmod cannot make a file unreadable on Windows, or to root.
  const canRevokeRead =
    process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!canRevokeRead)(
    "does not report a catalog it cannot read during its start as changed",
    async () => {
      writeFileSync(configPath, catalog("before"));
      control.hold = true;
      const stream = await subscribe();

      chmodSync(configPath, 0o000);
      try {
        const next = stream.change();
        control.release.forEach((attach) => attach());
        // Well past the start check (WATCH_SETTLE_MS after "ready"), and well
        // short of the 15 s keepalive.
        const quiet = new Promise<string>((r) =>
          setTimeout(() => r("quiet"), 1_000),
        );
        expect(await Promise.race([next, quiet])).toBe("quiet");
      } finally {
        chmodSync(configPath, 0o644);
      }
    },
  );

  it("reports a catalog someone else creates, and later edits to it", async () => {
    const stream = await subscribe();

    const created = stream.change();
    writeFileSync(configPath, catalog("created"));
    expect(await created).toContain("event: change");

    const edited = stream.change();
    writeFileSync(configPath, catalog("edited-later"));
    expect(await edited).toContain("event: change");
  });

  it("reports a catalog only once it is fully written", async () => {
    const stream = await subscribe();

    // A slow save: the content grows for longer than the missing-file poll
    // interval, and is not valid JSON until the last piece.
    const full = catalog("slow");
    let complete = false;
    const change = stream.change().then((frame) => {
      expect(complete).toBe(true);
      return frame;
    });
    const pieces = 20;
    for (let i = 1; i < pieces; i++) {
      writeFileSync(configPath, full.slice(0, i));
      await new Promise((r) => setTimeout(r, 30));
    }
    writeFileSync(configPath, full);
    complete = true;
    expect(await change).toContain("event: change");
  });

  it("reports a catalog that is deleted before it was watched", async () => {
    const stream = await subscribe();
    const change = stream.change();
    writeFileSync(configPath, catalog("short-lived"));
    // Long enough for the 250 ms poll to see the file once, not twice. Should a
    // slow machine let it look twice, the creation is reported instead.
    await new Promise((r) => setTimeout(r, 300));
    unlinkSync(configPath);
    expect(await change).toContain("event: change");
  });

  it("reports a catalog that is deleted and then created again", async () => {
    writeFileSync(configPath, catalog("before"));
    const stream = await subscribe();

    const deleted = stream.change();
    unlinkSync(configPath);
    expect(await deleted).toContain("event: change");

    const recreated = stream.change();
    writeFileSync(configPath, catalog("recreated"));
    expect(await recreated).toContain("event: change");
  });
});
