import { describe, it, expect } from "vitest";
import {
  parseToolArgValue,
  parseToolCallPositionals,
  resolveToolCallArgs,
  splitToolCallPositionals,
} from "../src/connection/parse-tool-args.js";

describe("parseToolCallPositionals", () => {
  it("parses key:=value with JSON typing", () => {
    expect(
      parseToolCallPositionals([
        "message:=Foo",
        "count:=10",
        "enabled:=true",
        'cfg:={"a":1}',
        'id:="012"',
      ]),
    ).toEqual({
      message: "Foo",
      count: 10,
      enabled: true,
      cfg: { a: 1 },
      id: "012",
    });
  });

  it('keeps a literal "__proto__" key as an own property, matching the inline-JSON path', () => {
    // On a plain {} accumulator this key would hit the prototype setter and
    // vanish while remapping the accumulator's prototype.
    const out = parseToolCallPositionals(['__proto__:={"polluted":true}']);
    expect(Object.getOwnPropertyNames(out)).toContain("__proto__");
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toEqual({
      polluted: true,
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("parses a single inline JSON object", () => {
    expect(parseToolCallPositionals(['{"message":"Foo","count":2}'])).toEqual({
      message: "Foo",
      count: 2,
    });
  });

  it("rejects bare values, arrays, and mixed JSON+pairs", () => {
    expect(() => parseToolCallPositionals(["foo"])).toThrow(/key:=value/);
    expect(() => parseToolCallPositionals(["[1]"])).toThrow(/JSON object/);
    expect(() => parseToolCallPositionals(["{not-json"])).toThrow(
      /Invalid JSON/,
    );
    expect(() => parseToolCallPositionals(['{"a":1}', "b:=2"])).toThrow(
      /only one argument/,
    );
    expect(() => parseToolCallPositionals([":=x"])).toThrow(/missing key/);
    expect(parseToolCallPositionals([])).toEqual({});
  });
});

describe("splitToolCallPositionals (#3075)", () => {
  it("keeps key:=value text as typed, empty values included", () => {
    expect(
      splitToolCallPositionals(["zip:=10001", "v:=1.10", "e:=", "q:=a:=b"]),
    ).toEqual({ text: { zip: "10001", v: "1.10", e: "", q: "a:=b" } });
  });
});

describe("parseToolArgValue", () => {
  it("parses as key:=value always has, naming the key on a refusal", () => {
    expect(parseToolArgValue("n", "10")).toBe(10);
    expect(parseToolArgValue("s", "hi")).toBe("hi");
    expect(() => parseToolArgValue("n", "1e999")).toThrow(
      /tool argument "n".*no JSON representation/,
    );
  });

  it("refuses an integer a double would round, naming only the key (#3068 with #3075)", () => {
    const run = () => parseToolArgValue("id", "12345678901234567890");
    expect(run).toThrow(/Invalid value for "id"/);
    expect(run).not.toThrow(/12345678901234567890/);
  });
});

describe("resolveToolCallArgs", () => {
  it("uses positionals as the default style", () => {
    expect(
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsPos: ["message:=hi", "zip:=10001"],
      }),
    ).toEqual({
      toolName: "echo",
      toolArg: {},
      // Raw text, for the daemon to type by the tool's schema (#3075).
      toolArgText: { message: "hi", zip: "10001" },
    });
  });

  it("sends an inline JSON positional verbatim, not as text", () => {
    expect(
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsPos: ['{"zip":10001}'],
      }),
    ).toEqual({ toolName: "echo", toolArg: { zip: 10001 } });
  });

  it("returns no text when there are no arguments", () => {
    expect(resolveToolCallArgs({ toolNamePos: "echo" })).toEqual({
      toolName: "echo",
      toolArg: {},
    });
  });

  it("treats the name slot as an arg when --tool-name is set", () => {
    expect(
      resolveToolCallArgs({
        toolNameFlag: "echo",
        toolNamePos: "message:=hi",
      }),
    ).toEqual({
      toolName: "echo",
      toolArg: {},
      toolArgText: { message: "hi" },
    });
  });

  it("keeps --tool-arg and --tool-args-json as alternatives", () => {
    expect(
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgFlag: { message: "via-flag" },
      }),
    ).toEqual({
      toolName: "echo",
      toolArg: {},
      toolArgText: { message: "via-flag" },
    });

    expect(
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsJson: '{"message":"json"}',
      }),
    ).toEqual({ toolName: "echo", toolArg: { message: "json" } });
  });

  it("rejects mixing argument styles", () => {
    expect(() =>
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsPos: ["message:=a"],
        toolArgFlag: { message: "b" },
      }),
    ).toThrow(/one style/);
    expect(() =>
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsPos: ["message:=a"],
        toolArgsJson: '{"message":"b"}',
      }),
    ).toThrow(/one style/);
  });

  it("rejects non-finite numbers that JSON cannot represent", () => {
    // 1e999 parses to Infinity; NDJSON serialization would send null.
    expect(() => parseToolCallPositionals(["count:=1e999"])).toThrow(
      /no JSON representation/,
    );
    expect(() => parseToolCallPositionals(["count:=-1e999"])).toThrow(
      /no JSON representation/,
    );
    expect(() => parseToolCallPositionals(['{"count":1e999}'])).toThrow(
      /no JSON representation/,
    );
    // Nested values are validated recursively.
    expect(() => parseToolCallPositionals(['{"a":{"b":[1,2,1e999]}}'])).toThrow(
      /no JSON representation/,
    );
    expect(() =>
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsJson: '{"count":1e999}',
      }),
    ).toThrow(/no JSON representation/);
    // Large-but-finite numbers still round-trip and are accepted.
    expect(parseToolCallPositionals(["count:=1e308"])).toEqual({
      count: 1e308,
    });
  });

  it("rejects integers a double would round, naming only the key (#3068)", () => {
    const big = "12345678901234567890";
    const cases: Array<[() => unknown, RegExp]> = [
      [
        () => parseToolCallPositionals([`id:=${big}`]),
        /^Invalid value for "id": the integer is too large/,
      ],
      [
        () => parseToolCallPositionals([`{"id":${big}}`]),
        /^Invalid inline JSON tool arguments: the integer at "id"/,
      ],
      [
        () => parseToolCallPositionals([`{"id":${big}}`], "event"),
        /^Invalid inline JSON event arguments: the integer at "id"/,
      ],
      [
        () =>
          resolveToolCallArgs({
            toolNamePos: "echo",
            toolArgsJson: `{"a":{"b":[1,${big}]}}`,
          }),
        /^Invalid --tool-args-json: the integer at "1"/,
      ],
    ];
    for (const [run, message] of cases) {
      expect(run).toThrow(message);
      try {
        run();
      } catch (e) {
        expect(String(e)).not.toContain(big);
      }
    }
    // A quoted value is a string and passes through untouched, and an
    // integer a double holds exactly is still sent as a number.
    expect(
      parseToolCallPositionals([`id:="${big}"`, "n:=9007199254740991"]),
    ).toEqual({ id: big, n: 9007199254740991 });
  });

  it("rejects invalid --tool-args-json", () => {
    expect(() =>
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsJson: "{bad",
      }),
    ).toThrow(/not valid JSON/);
    expect(() =>
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsJson: "[]",
      }),
    ).toThrow(/must be a JSON object/);
    expect(() =>
      resolveToolCallArgs({
        toolNamePos: "echo",
        toolArgsJson: "null",
      }),
    ).toThrow(/must be a JSON object/);
  });
});
