import { describe, it, expect } from "vitest";
import {
  coerceToolArgText,
  collectToolArgText,
  declaredToolArgType,
  parseToolArgJson,
  typedToolArgs,
} from "@inspector/core/cli/utils/tool-arg-types.js";
import { hasLoadPlaceholder } from "@inspector/core/cli/handlers/load-template.js";

const schema = {
  type: "object",
  properties: {
    zip: { type: "string" },
    count: { type: "integer" },
    price: { type: "number" },
    flag: { type: "boolean" },
    opts: { type: "object" },
    tags: { type: "array" },
    maybe: { type: ["string", "null"] },
    either: { anyOf: [{ type: "string" }, { type: "number" }] },
    nothing: { type: "null" },
    odd: true,
  },
};

describe("collectToolArgText (#3075)", () => {
  it("keeps the value as typed, split at the first =", () => {
    expect(collectToolArgText("zip=10001")).toEqual({ zip: "10001" });
    expect(collectToolArgText("q=a=b", { zip: "1" })).toEqual({
      zip: "1",
      q: "a=b",
    });
  });

  it("keeps an empty value as the empty string (#3069)", () => {
    expect(collectToolArgText("k=")).toEqual({ k: "" });
  });

  it.each(["novalue", "=x", "="])("rejects %j", (pair) => {
    expect(() => collectToolArgText(pair)).toThrow(
      `Invalid parameter format: ${pair}. Use key=value format.`,
    );
  });
});

describe("k= with schema typing (#3069 with #3075)", () => {
  it("sends the empty string to a string or undeclared property", () => {
    expect(
      coerceToolArgText({ zip: "", extra: "" }, schema, parseToolArgJson),
    ).toEqual({ zip: "", extra: "" });
  });

  it("is a usage error for a typed non-string property", () => {
    expect(() =>
      coerceToolArgText({ count: "" }, schema, parseToolArgJson),
    ).toThrow(/"count".*declares it an integer/);
  });
});

describe("declaredToolArgType", () => {
  it("reads a single declared type", () => {
    expect(declaredToolArgType(schema, "zip")).toBe("string");
    expect(declaredToolArgType(schema, "count")).toBe("integer");
    expect(declaredToolArgType(schema, "tags")).toBe("array");
  });

  it.each(["maybe", "either", "nothing", "odd", "missing", "toString"])(
    "pins no type for %j",
    (key) => {
      expect(declaredToolArgType(schema, key)).toBeUndefined();
    },
  );

  it("pins nothing without a usable schema", () => {
    expect(declaredToolArgType(undefined, "zip")).toBeUndefined();
    expect(declaredToolArgType({ type: "object" }, "zip")).toBeUndefined();
  });
});

describe("parseToolArgJson", () => {
  it("parses JSON and falls back to the text", () => {
    expect(parseToolArgJson("n", "1.5")).toBe(1.5);
    expect(parseToolArgJson("s", "hello")).toBe("hello");
  });

  it("refuses a number JSON cannot represent, naming the key", () => {
    expect(() => parseToolArgJson("n", "1e400")).toThrow(
      /Invalid value for "n": numbers must be finite/,
    );
  });
});

describe("coerceToolArgText (#3075)", () => {
  it("keeps a string-typed value verbatim, never JSON-parsed", () => {
    const out = coerceToolArgText(
      {
        zip: "10001",
      },
      schema,
      parseToolArgJson,
    );
    expect(out.zip).toBe("10001");
    for (const raw of ["1.10", "9007199254740993", "1e400", "true", "{}"]) {
      expect(coerceToolArgText({ zip: raw }, schema, parseToolArgJson)).toEqual(
        { zip: raw },
      );
    }
  });

  it("unquotes a whole JSON string literal, as key='\"…\"' always did", () => {
    expect(
      coerceToolArgText({ zip: '"10001"' }, schema, parseToolArgJson).zip,
    ).toBe("10001");
    expect(coerceToolArgText({ zip: '""' }, schema, parseToolArgJson).zip).toBe(
      "",
    );
    // Surrounding whitespace is ignored, as JSON.parse always ignored it.
    expect(
      coerceToolArgText({ zip: ' "10001" ' }, schema, parseToolArgJson).zip,
    ).toBe("10001");
    // Not one literal: kept as typed, padding included.
    expect(
      coerceToolArgText({ zip: " 10001 " }, schema, parseToolArgJson).zip,
    ).toBe(" 10001 ");
    for (const raw of ['"a" "b"', '"', '"unterminated']) {
      expect(
        coerceToolArgText({ zip: raw }, schema, parseToolArgJson).zip,
      ).toBe(raw);
    }
  });

  it("JSON-parses a value of each non-string type", () => {
    expect(
      coerceToolArgText(
        {
          count: "3",
          price: "1.5",
          flag: "false",
          opts: '{"a":1}',
          tags: "[1,2]",
        },
        schema,
        parseToolArgJson,
      ),
    ).toEqual({
      count: 3,
      price: 1.5,
      flag: false,
      opts: { a: 1 },
      tags: [1, 2],
    });
  });

  it.each([
    ["count", "1.5", "an integer"],
    ["count", "abc", "an integer"],
    ["price", "abc", "a number"],
    ["flag", "yes", "a boolean"],
    ["opts", "[1]", "an object"],
    ["opts", "null", "an object"],
    ["tags", '{"a":1}', "an array"],
  ])("refuses %s=%s as a usage error naming the key", (key, raw, expected) => {
    let thrown: unknown;
    try {
      coerceToolArgText({ [key]: raw }, schema, parseToolArgJson);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({
      exitCode: 1,
      envelope: { code: "usage" },
    });
    const message = (thrown as Error).message;
    expect(message).toContain(`"${key}"`);
    expect(message).toContain(expected);
    expect(message).not.toContain(raw);
  });

  it("keeps the old parse for an undeclared or union-typed key", () => {
    expect(
      coerceToolArgText(
        { maybe: "10001", either: "true", extra: "x" },
        schema,
        parseToolArgJson,
      ),
    ).toEqual({ maybe: 10001, either: true, extra: "x" });
  });

  it("turns a parser refusal into a usage error", () => {
    expect(() =>
      coerceToolArgText({ count: "1e400" }, schema, parseToolArgJson),
    ).toThrow(expect.objectContaining({ exitCode: 1 }));
    expect(() =>
      coerceToolArgText({ count: "1" }, schema, () => {
        throw "not an Error";
      }),
    ).toThrow("not an Error");
  });

  it("uses the client's parser, and only off the string path", () => {
    const seen: string[] = [];
    const out = coerceToolArgText(
      { zip: "1", count: "2" },
      schema,
      (key, raw) => {
        seen.push(`${key}=${raw}`);
        return Number(raw);
      },
    );
    expect(seen).toEqual(["count=2"]);
    expect(out).toEqual({ zip: "1", count: 2 });
  });

  it("skips the type check for text the caller marks", () => {
    expect(
      coerceToolArgText({ count: "{{rand:1-50}}" }, schema, parseToolArgJson, {
        skipTypeCheck: hasLoadPlaceholder,
      }),
    ).toEqual({ count: "{{rand:1-50}}" });
    // A JSON escape only spells the placeholder once decoded.
    expect(
      coerceToolArgText(
        { count: '"{{rand:1\\u002d50}}"' },
        schema,
        parseToolArgJson,
        { skipTypeCheck: hasLoadPlaceholder },
      ),
    ).toEqual({ count: "{{rand:1-50}}" });
    // Still checked when nothing is a placeholder, raw or decoded.
    expect(() =>
      coerceToolArgText({ count: '"x"' }, schema, parseToolArgJson, {
        skipTypeCheck: hasLoadPlaceholder,
      }),
    ).toThrow(/an integer/);
  });

  it("keeps a __proto__ key as an own property", () => {
    const out = coerceToolArgText(
      { ["__proto__"]: "x" },
      schema,
      parseToolArgJson,
    );
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
  });
});

describe("typedToolArgs", () => {
  it("returns toolArg untouched without text", () => {
    const toolArg = { a: 1 };
    expect(typedToolArgs({ toolArg }, schema)).toBe(toolArg);
    expect(typedToolArgs({}, schema)).toEqual({});
  });

  it("merges typed text over toolArg with the default parser", () => {
    expect(
      typedToolArgs(
        { toolArg: { zip: 1, other: true }, toolArgText: { zip: "02134" } },
        schema,
      ),
    ).toEqual({ zip: "02134", other: true });
  });
});
