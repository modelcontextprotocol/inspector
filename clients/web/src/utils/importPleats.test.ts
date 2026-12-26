import { describe, it, expect } from "vitest";
import {
  firstBlocker,
  formatValidationSummary,
  remoteInputsTitle,
  withNamePleat,
} from "./importPleats";

describe("formatValidationSummary", () => {
  it("counts each kind, errors first, and skips absent kinds", () => {
    expect(
      formatValidationSummary([
        { type: "success" },
        { type: "warning" },
        { type: "warning" },
        { type: "error" },
        { type: "info" },
      ]),
    ).toBe("1 error, 2 warnings, 1 note, 1 passed");
    expect(formatValidationSummary([{ type: "info" }, { type: "info" }])).toBe(
      "2 notes",
    );
    expect(formatValidationSummary([])).toBe("");
  });
});

describe("remoteInputsTitle", () => {
  const none = { fields: [], fixedVariables: [], fixedHeaders: [] };
  it("names only the kinds of input present", () => {
    expect(
      remoteInputsTitle({ ...none, fields: [{ section: "variable" }] }),
    ).toBe("URL variables");
    expect(remoteInputsTitle({ ...none, fixedHeaders: [{}] })).toBe("Headers");
    expect(
      remoteInputsTitle({
        ...none,
        fixedVariables: [{ section: "variable" }],
        fields: [{ section: "header" }],
      }),
    ).toBe("URL variables and headers");
  });

  it("counts a fixed variable in the section it belongs to (#3401)", () => {
    expect(
      remoteInputsTitle({ ...none, fixedVariables: [{ section: "header" }] }),
    ).toBe("Headers");
    expect(
      remoteInputsTitle({ ...none, fixedVariables: [{ section: "variable" }] }),
    ).toBe("URL variables");
  });
});

describe("withNamePleat", () => {
  it("adds the Server name pleat only when the id blocks, and only once", () => {
    expect(withNamePleat(["a"], false)).toEqual(["a"]);
    expect(withNamePleat(["a"], true)).toEqual(["a", "server-name"]);
    expect(withNamePleat(["server-name"], true)).toEqual(["server-name"]);
  });
});

describe("firstBlocker", () => {
  it("names the first error, ignoring warnings", () => {
    expect(
      firstBlocker([
        { type: "warning", message: "w" },
        { type: "error", message: "e1" },
        { type: "error", message: "e2" },
      ]),
    ).toBe("e1");
    expect(firstBlocker([{ type: "success", message: "ok" }])).toBeUndefined();
  });
});
