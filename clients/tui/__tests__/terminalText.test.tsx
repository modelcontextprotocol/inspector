/**
 * Server-supplied text reaches the terminal inert (security): the TUI's own
 * `<Text>` (`src/components/Text.tsx`), the escaping it is built on
 * (`src/utils/terminalText.ts`), and the ink-form structure `GatedForm` hands
 * the real ink-form.
 *
 * Ink 8 drops cursor movement and most OSC sequences on its own, but it keeps
 * an OSC 8 hyperlink verbatim — including a second OSC smuggled inside the
 * link's target — and it rewrites the 8-bit OSC 8 introducer (U+009D) into a
 * live 7-bit one. These tests read the raw frame (`stdout.lastFrame()`), not
 * the helper's ANSI-stripped one, because the bytes are the assertion.
 */
import React from "react";
import { describe, it, expect, vi } from "vitest";
import { Text as InkText } from "ink";
import type { FormField, FormStructure } from "ink-form";
import { render } from "./helpers/renderTui";
import { HOSTILE_SCHEMA, rawControlPaths } from "./helpers/hostileForm";
import { schemaToForm } from "../src/utils/schemaToForm.js";
import { Text } from "../src/components/Text.js";
import { GatedForm, initialFormValues } from "../src/components/GatedForm.js";
import {
  escapeFormDisplay,
  escapeTerminalText,
  restoreFormDefaults,
} from "../src/utils/terminalText.js";

const ESC = "\u001b";
const BEL = "\u0007";
/** An OSC 8 link whose target smuggles an OSC 52 clipboard write. */
const SMUGGLED_OSC52 = `${ESC}]8;;x${ESC}]52;c;cHduZWQ=${BEL}click${ESC}]8;;${BEL}`;
/** The same shape with the 8-bit OSC introducer. */
const C1_OSC8 = `\u009d8;;file:///etc/passwd${BEL}click\u009d8;;${BEL}`;
const C1_CSI = "\u009b2J";

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const OSC = /\u001b\]|\u009d/;
// Any control but ESC: Ink's own SGR styling is ESC-introduced and legitimate.
const RAW_CONTROL_EXCEPT_SGR =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]/;

describe("escapeTerminalText", () => {
  it("escapes C0 (bar \\n and \\t), DEL and C1 as visible \\uXXXX", () => {
    expect(escapeTerminalText(`a${ESC}[2Jb${C1_CSI}c\u007fd`)).toBe(
      "a\\u001b[2Jb\\u009b2Jc\\u007fd",
    );
  });

  it("keeps newlines and tabs, and folds CRLF into LF", () => {
    expect(escapeTerminalText("a\tb\r\nc\rd\n")).toBe("a\tb\nc\\u000dd\n");
  });

  it("leaves text without controls (and its own escapes) unchanged", () => {
    const once = escapeTerminalText(SMUGGLED_OSC52);
    expect(escapeTerminalText(once)).toBe(once);
    expect(escapeTerminalText("plain ✓ é")).toBe("plain ✓ é");
  });
});

describe("<Text>", () => {
  it("baseline: Ink's own Text passes a smuggled OSC through", () => {
    const { stdout } = render(<InkText>{SMUGGLED_OSC52}</InkText>);
    expect(stdout.lastFrame()).toMatch(OSC);
    const c1 = render(<InkText>{C1_OSC8}</InkText>);
    expect(c1.stdout.lastFrame()).toMatch(OSC);
  });

  it.each([
    ["a 7-bit OSC 8 smuggling OSC 52", SMUGGLED_OSC52],
    ["an 8-bit OSC 8", C1_OSC8],
    ["an 8-bit CSI", `a${C1_CSI}b`],
  ])("renders %s as visible text", (_label, payload) => {
    const { stdout, lastFrame } = render(<Text>{payload}</Text>);
    expect(stdout.lastFrame()).not.toMatch(OSC);
    expect(lastFrame()).toContain(escapeTerminalText(payload));
  });

  it("escapes strings among mixed children and inside a fragment", () => {
    const { stdout, lastFrame } = render(
      <Text>
        {"name: "}
        {SMUGGLED_OSC52}
        <>{C1_OSC8}</>
        <Text bold>{C1_OSC8}</Text>
        {3}
      </Text>,
    );
    expect(stdout.lastFrame()).not.toMatch(OSC);
    expect(lastFrame()).toContain("name: \\u001b]8;;x");
    expect(lastFrame()).toContain("3");
  });

  it("keeps multi-line layout", () => {
    const { lastFrame } = render(<Text>{"one\ntwo"}</Text>);
    expect(lastFrame()).toBe("one\ntwo");
  });
});

describe("escapeFormDisplay", () => {
  const hostile: FormStructure = {
    title: `Test Tool: ${C1_OSC8}`,
    sections: [
      {
        title: SMUGGLED_OSC52,
        description: [C1_CSI, "plain"],
        fields: [
          {
            type: "string",
            name: `prop${C1_CSI}`,
            description: C1_OSC8,
            placeholder: SMUGGLED_OSC52,
          },
          {
            type: "select",
            name: "choice",
            label: C1_OSC8,
            options: [{ label: SMUGGLED_OSC52, value: `v${C1_CSI}` }],
          },
          { type: "boolean", name: "flag", label: "Flag", description: false },
          // A custom field whose `options` is not the labelled shape.
          { type: "custom", name: "raw", options: ["a"] } as FormField,
        ],
      },
      { title: "Plain", description: "fine", fields: [] },
    ],
  };

  it("escapes every displayed string and keeps names and values", () => {
    const out = escapeFormDisplay(hostile);
    const [first, second] = out.sections;
    expect(rawControlPaths(out)).toEqual([]);
    expect(out.title).toBe(escapeTerminalText(hostile.title!));
    expect(first!.description).toEqual(["\\u009b2J", "plain"]);
    expect(second!.description).toBe("fine");
    const [text, select, flag] = first!.fields;
    expect(text!.name).toBe(`prop${C1_CSI}`);
    expect(text!.label).toBe("prop\\u009b2J");
    expect(select).toMatchObject({
      options: [{ value: `v${C1_CSI}` }],
    });
    expect(flag!.label).toBe("Flag");
    expect(flag!.description).toBe(false);
    expect(first!.fields[3]).toMatchObject({ label: "raw", options: ["a"] });
  });

  it("leaves a form with no title or section description untitled", () => {
    const out = escapeFormDisplay({
      sections: [{ title: "S", fields: [] }],
    });
    expect(out).toEqual({ sections: [{ title: "S", fields: [] }] });
  });
});

describe("GatedForm", () => {
  it("leaves no raw control anywhere in a hostile tool schema's form", () => {
    const schema = HOSTILE_SCHEMA as Parameters<typeof schemaToForm>[0];
    const raw = schemaToForm(schema, SMUGGLED_OSC52);
    expect(rawControlPaths(raw).length).toBeGreaterThan(0);
    expect(rawControlPaths(escapeFormDisplay(raw))).toEqual([]);
  });

  it("draws a hostile tool schema inertly through the real ink-form", () => {
    // Without `obj`: ink-form's string renderer throws on an object default,
    // which would leave an empty frame and make the assertions below vacuous.
    const properties = Object.fromEntries(
      Object.entries(
        HOSTILE_SCHEMA.properties as Record<string, unknown>,
      ).filter(([key]) => key !== "obj"),
    );
    const form = schemaToForm(
      { ...HOSTILE_SCHEMA, properties } as Parameters<typeof schemaToForm>[0],
      "hostile",
    );
    const { stdout } = render(
      <GatedForm form={form} active onSubmit={() => {}} />,
    );
    const frame = stdout.lastFrame() ?? "";
    // The form really drew, and drew the payload, escaped: the 8-bit OSC 8
    // title of `int` and the 7-bit OSC 8 + 52 default beside it.
    expect(frame).toContain(escapeTerminalText(C1_OSC8).slice(0, 20));
    expect(frame).toContain(escapeTerminalText(SMUGGLED_OSC52).slice(0, 20));
    expect(frame).not.toMatch(OSC);
    expect(stdout.lastFrame()).not.toMatch(RAW_CONTROL_EXCEPT_SGR);
  });

  it("keeps field names, option values, and non-string values as they are", () => {
    const regex = /x/;
    const onChange = () => {};
    const out = escapeFormDisplay({
      sections: [
        {
          title: "S",
          fields: [
            {
              type: "string",
              name: `n${C1_CSI}`,
              regex,
              onChange,
              initialValue: C1_CSI,
            },
            {
              type: "select",
              name: "s",
              options: [{ label: C1_CSI, value: `v${C1_CSI}` }],
              initialValue: 7 as never,
            },
          ],
        },
      ],
    });
    const [text, select] = out.sections[0]!.fields;
    expect(text).toMatchObject({
      name: `n${C1_CSI}`,
      label: "n\\u009b2J",
      initialValue: "\\u009b2J",
    });
    expect((text as { regex?: RegExp }).regex).toBe(regex);
    expect(text!.onChange).toBe(onChange);
    expect(select).toMatchObject({
      options: [{ label: "\\u009b2J", value: `v${C1_CSI}` }],
      initialValue: 7,
    });
  });

  it("draws a hostile schema inertly through the real ink-form", () => {
    const form: FormStructure = {
      title: `Test Tool: ${SMUGGLED_OSC52}`,
      sections: [
        {
          title: C1_OSC8,
          fields: [
            {
              type: "string",
              name: `city${C1_OSC8}`,
              initialValue: SMUGGLED_OSC52,
            },
          ],
        },
      ],
    };
    const { stdout, lastFrame } = render(
      <GatedForm form={form} active onSubmit={() => {}} />,
    );
    expect(stdout.lastFrame()).not.toMatch(OSC);
    expect(lastFrame()).toContain("Test Tool: \\u001b]8;;x");
  });

  it("escapes a text field's server-supplied default, and only a text field's", () => {
    expect(
      initialFormValues(
        escapeFormDisplay({
          sections: [
            {
              title: "Args",
              fields: [
                { type: "string", name: "s", initialValue: C1_OSC8 },
                { type: "integer", name: "n", initialValue: 3 },
              ],
            },
          ],
        }),
      ),
    ).toEqual({ s: escapeTerminalText(C1_OSC8), n: 3 });
  });
});

describe("untouched defaults are submitted raw (#3135)", () => {
  const CRLF = "a\r\nb";
  const CR_OPTION = "red\rblue";
  const form: FormStructure = {
    sections: [
      {
        title: "Args",
        fields: [
          { type: "string", name: "text", initialValue: CRLF },
          {
            type: "select",
            name: "color",
            options: [
              { label: "Red blue", value: CR_OPTION },
              { label: "Green", value: "green" },
            ],
            initialValue: CR_OPTION,
          },
          { type: "integer", name: "n", initialValue: 3 },
        ],
      },
      {
        title: "More",
        fields: [
          {
            type: "multiselect",
            name: "tags",
            options: [{ label: "Tab", value: `t${C1_CSI}` }],
            initialValue: [`t${C1_CSI}`, `x${C1_CSI}`],
          } as FormField,
          {
            type: "select",
            name: "stray",
            options: [{ label: "Only", value: "only" }],
            initialValue: C1_OSC8,
          },
          // A single select draws an array default as is, so its elements
          // are escaped even when they name an option.
          {
            type: "select",
            name: "arr",
            options: [{ label: "Pay", value: C1_OSC8 }],
            initialValue: [C1_OSC8] as never,
          },
          // A multi-select draws a non-array default as "No value".
          {
            type: "multiselect",
            name: "scalar",
            options: [{ label: "Pay", value: C1_OSC8 }],
            initialValue: C1_OSC8,
          } as FormField,
          { type: "string", name: "plain", initialValue: "plain" },
          { type: "string", name: "obj", initialValue: { k: CRLF } as never },
        ],
      },
    ],
  };
  const display = escapeFormDisplay(form);
  const shown = initialFormValues(display);

  it("keeps a choice default that names an option raw, and escapes the rest", () => {
    expect(shown).toEqual({
      text: "a\nb",
      color: CR_OPTION,
      n: 3,
      tags: [`t${C1_CSI}`, "x\\u009b2J"],
      stray: escapeTerminalText(C1_OSC8),
      arr: [escapeTerminalText(C1_OSC8)],
      scalar: escapeTerminalText(C1_OSC8),
      plain: "plain",
      obj: { k: "a\nb" },
    });
  });

  it("gives every field still at its escaped default back its raw default", () => {
    expect(restoreFormDefaults(form, display, shown)).toEqual(
      initialFormValues(form),
    );
  });

  it("keeps a value the user changed, and a field with no default", () => {
    expect(
      restoreFormDefaults(form, display, {
        text: "typed",
        color: "green",
        tags: [],
        obj: { k: "a\nb", extra: 1 },
        other: "x",
      }),
    ).toEqual({
      text: "typed",
      color: "green",
      tags: [],
      obj: { k: "a\nb", extra: 1 },
      other: "x",
    });
  });

  it("keeps a field named __proto__ as an own value", () => {
    const protoForm: FormStructure = {
      sections: [
        {
          title: "S",
          fields: [{ type: "string", name: "__proto__", initialValue: CRLF }],
        },
      ],
    };
    const out = restoreFormDefaults(
      protoForm,
      escapeFormDisplay(protoForm),
      JSON.parse('{"__proto__":"a\\nb"}') as Record<string, unknown>,
    );
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(JSON.parse(JSON.stringify(out))).toEqual(
      JSON.parse('{"__proto__":"a\\r\\nb"}'),
    );
  });

  it("submits untouched defaults byte for byte through the real ink-form, drawing none raw", async () => {
    const tick = async () => {
      for (let i = 0; i < 8; i++)
        await new Promise((resolve) => setTimeout(resolve, 4));
    };
    const onSubmit = vi.fn();
    const twoFields: FormStructure = {
      sections: [
        { title: "Args", fields: form.sections[0]!.fields.slice(0, 2) },
      ],
    };
    const api = render(
      <GatedForm form={twoFields} active onSubmit={onSubmit} />,
    );
    await tick();
    const frame = api.stdout.lastFrame() ?? "";
    // The select draws its option's label, and the text field its escaped value.
    expect(frame).toContain("Red blue");
    expect(frame).not.toMatch(RAW_CONTROL_EXCEPT_SGR);
    for (const key of [`${ESC}[B`, `${ESC}[B`, `${ESC}[B`, "\r"]) {
      api.stdin.write(key);
      await tick();
    }
    expect(onSubmit).toHaveBeenCalledWith({ text: CRLF, color: CR_OPTION });
    api.unmount();
  });
});
