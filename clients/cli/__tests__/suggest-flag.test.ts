/**
 * "Did you mean …?" for a forwarded flag (#3074) — the pure helper in
 * core/cli/suggest-flag.ts. The CLI wiring is covered in arg-order.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  editDistance,
  misspelledFlagWarnings,
  suggestFlag,
} from "@inspector/core/cli/suggest-flag.js";

const KNOWN = [
  "--tool-name",
  "--tool-arg",
  "--method",
  "--strict",
  "--cwd",
  "--server",
];

describe("editDistance", () => {
  it("counts insertions, deletions and substitutions", () => {
    expect(editDistance("", "")).toBe(0);
    expect(editDistance("abc", "")).toBe(3);
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("method", "metod")).toBe(1);
    expect(editDistance("method", "methox")).toBe(1);
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it("counts an adjacent transposition as one edit", () => {
    expect(editDistance("tool-agr", "tool-arg")).toBe(1);
  });
});

describe("suggestFlag", () => {
  it("suggests the option a typo most plausibly meant", () => {
    expect(suggestFlag("--tool-agr", KNOWN)).toBe("--tool-arg");
    expect(suggestFlag("--metod", KNOWN)).toBe("--method");
    expect(suggestFlag("--tool-nmae", KNOWN)).toBe("--tool-name");
    expect(suggestFlag("--servers", KNOWN)).toBe("--server");
  });

  it("ignores an `=value` suffix", () => {
    expect(suggestFlag("--tool-agr=a=1", KNOWN)).toBe("--tool-arg");
  });

  it("prefers the closer of two candidates", () => {
    expect(suggestFlag("--tool-ar", ["--tool-name", "--tool-arg"])).toBe(
      "--tool-arg",
    );
  });

  it("does not suggest for an exact known flag", () => {
    expect(suggestFlag("--method", KNOWN)).toBeUndefined();
  });

  it("does not suggest for an unrelated flag", () => {
    expect(suggestFlag("--crashable", KNOWN)).toBeUndefined();
    expect(suggestFlag("--port", KNOWN)).toBeUndefined();
  });

  it("does not read a short name's edit as a slip", () => {
    // Within two edits of `cwd`, but that is most of the name: a different
    // word, not a slip.
    expect(suggestFlag("--cx", KNOWN)).toBeUndefined();
  });

  it("only considers `--long` tokens and `--long` candidates", () => {
    expect(suggestFlag("-m", KNOWN)).toBeUndefined();
    expect(suggestFlag("--", KNOWN)).toBeUndefined();
    expect(suggestFlag("method", KNOWN)).toBeUndefined();
    expect(suggestFlag("--metod", ["-m", "method"])).toBeUndefined();
  });
});

describe("misspelledFlagWarnings", () => {
  it("warns once per distinct misspelled flag, in order, skipping the rest", () => {
    expect(
      misspelledFlagWarnings(
        [
          "node",
          "server.mjs",
          "--tool-agr",
          "a=1",
          "--crashable",
          "--tool-agr=b=2",
          "--metod",
        ],
        KNOWN,
      ),
    ).toEqual([
      "warning: --tool-agr was passed to the server; did you mean --tool-arg?",
      "warning: --metod was passed to the server; did you mean --method?",
    ]);
  });

  it("returns nothing when no token is a near miss", () => {
    expect(misspelledFlagWarnings(["node", "--crashable"], KNOWN)).toEqual([]);
  });
});
