import { describe, it, expect, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasWebSource } from "../../../../server/web-source.js";

describe("hasWebSource", () => {
  it("looks for Vite's entry document at the web root", () => {
    const exists = vi.fn().mockReturnValue(true);

    expect(hasWebSource("/repo/clients/web", exists)).toBe(true);
    expect(exists).toHaveBeenCalledWith(
      join("/repo/clients/web", "index.html"),
    );
  });

  it("is false for an installed layout, which has only the built dist/index.html", async () => {
    const webRoot = await mkdtemp(join(tmpdir(), "web-source-"));
    try {
      await mkdir(join(webRoot, "dist"));
      await writeFile(join(webRoot, "dist", "index.html"), "");
      expect(hasWebSource(webRoot)).toBe(false);

      await writeFile(join(webRoot, "index.html"), "");
      expect(hasWebSource(webRoot)).toBe(true);
    } finally {
      await rm(webRoot, { recursive: true, force: true });
    }
  });
});
