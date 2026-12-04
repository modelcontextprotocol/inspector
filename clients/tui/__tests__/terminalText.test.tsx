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
import { describe, it, expect } from "vitest";
import { Text as InkText } from "ink";
import type { FormField, FormStructure } from "ink-form";
import { render } from "./helpers/renderTui";
import { Text } from "../src/components/Text.js";
import { GatedForm, initialFormValues } from "../src/components/GatedForm.js";
import {
  escapeFormDisplay,
  escapeTerminalText,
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
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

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
    const displayed = [
      out.title,
      first!.title,
      ...first!.fields.flatMap((field) => [
        field.label,
        field.description,
        (field as { placeholder?: string }).placeholder,
        ...((field as { options?: { label: string }[] }).options ?? []).map(
          (option) => option.label,
        ),
      ]),
    ];
    for (const text of displayed) {
      if (typeof text === "string") expect(text).not.toMatch(RAW_CONTROL);
    }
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
