/**
 * The elicitation form hands ink-form an escaped structure (security).
 *
 * An `elicitation/create` schema is the server's outright: its property
 * titles and keys, descriptions, enum labels and defaults all reach the
 * terminal through ink-form, which draws with Ink's own `<Text>`, not the
 * TUI's escaping one. So `PendingRequestModal` must pass the structure
 * through `escapeFormDisplay`. The modal is absolutely positioned, which
 * ink-testing-library draws as an empty frame (see PendingRequestModal.test),
 * so this records the structure ink-form is handed rather than reading the
 * frame. How ink-form then draws an escaped structure is covered in
 * terminalText.test.tsx, against the real ink-form.
 */
import React from "react";
import { describe, it, expect, vi } from "vitest";
import type { FormStructure } from "ink-form";
import type { ElicitationCreateMessage } from "@inspector/core/mcp/elicitationCreateMessage.js";
import { render } from "./helpers/renderTui";

const handed = vi.hoisted(() => ({ forms: [] as FormStructure[] }));
vi.mock("ink-form", () => ({
  Form: ({ form }: { form: FormStructure }) => {
    handed.forms.push(form);
    return null;
  },
}));
vi.mock("ink-scroll-view", () => import("./helpers/inkScrollViewMock.js"));

import { PendingRequestModal } from "../src/components/PendingRequestModal.js";

const ESC = "\u001b";
const BEL = "\u0007";
const SMUGGLED_OSC52 = `${ESC}]8;;x${ESC}]52;c;cHduZWQ=${BEL}click${ESC}]8;;${BEL}`;
const C1_OSC8 = `\u009d8;;file:///etc/passwd${BEL}click\u009d8;;${BEL}`;

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** Every string in `value` that ink-form displays (not names or values). */
function displayedStrings(form: FormStructure): string[] {
  const out: string[] = [];
  const push = (text: unknown) => {
    if (typeof text === "string") out.push(text);
  };
  push(form.title);
  for (const section of form.sections) {
    push(section.title);
    push(section.description);
    for (const field of section.fields) {
      push(field.label);
      push(field.description);
      if (field.type === "string") push(field.initialValue);
      const options = (field as { options?: { label?: unknown }[] }).options;
      for (const option of options ?? []) push(option.label);
    }
  }
  return out;
}

describe("PendingRequestModal elicitation form", () => {
  it("hands ink-form a structure with every displayed string escaped", () => {
    const elicitation = {
      id: "e1",
      origin: "server-request",
      request: {
        params: {
          message: "Who are you?",
          requestedSchema: {
            type: "object",
            properties: {
              [`key${C1_OSC8}`]: {
                type: "string",
                description: SMUGGLED_OSC52,
                default: SMUGGLED_OSC52,
              },
              pick: {
                type: "string",
                title: C1_OSC8,
                enum: ["a"],
                enumNames: [SMUGGLED_OSC52],
              },
            },
          },
        },
      },
      respond: vi.fn(async () => {}),
      reject: vi.fn(async () => {}),
    };
    render(
      <PendingRequestModal
        pendingSamples={[]}
        pendingElicitations={
          // The modal reads only id/origin/request and calls respond/reject;
          // see PendingRequestModal.test.tsx for why a structural fake.
          [elicitation] as unknown as ElicitationCreateMessage[]
        }
        inspectorClient={null}
        width={100}
        height={40}
      />,
    );

    const form = handed.forms.at(-1);
    expect(form).toBeDefined();
    const strings = displayedStrings(form!);
    // The hostile property's label, description and default, and the enum's
    // title and option label, are all among what was handed over.
    expect(strings.join("\n")).toContain("\\u001b]8;;x");
    expect(strings.join("\n")).toContain("\\u009d8;;file:");
    for (const text of strings) expect(text).not.toMatch(RAW_CONTROL);
  });
});
