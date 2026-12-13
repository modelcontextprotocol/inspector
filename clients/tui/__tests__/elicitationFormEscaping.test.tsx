/**
 * The elicitation form hands ink-form an escaped structure (security).
 *
 * An `elicitation/create` schema is the server's outright: its property
 * titles and keys, descriptions, enum labels and defaults all reach the
 * terminal through ink-form, which draws with Ink's own `<Text>`, not the
 * TUI's escaping one. So `PendingRequestModal` must pass the structure
 * through `escapeFormDisplay`, every string in it escaped whatever the field
 * type (see helpers/hostileForm.ts). The modal is absolutely positioned, which
 * ink-testing-library draws as an empty frame (see PendingRequestModal.test),
 * so this records the structure ink-form is handed rather than reading the
 * frame. How ink-form then draws an escaped structure is covered in
 * terminalText.test.tsx, against the real ink-form.
 */
import { describe, it, expect, vi } from "vitest";
import type { FormStructure } from "ink-form";
import type { ElicitationCreateMessage } from "@inspector/core/mcp/elicitationCreateMessage.js";
import { render } from "./helpers/renderTui";
import { HOSTILE_SCHEMA, rawControlPaths } from "./helpers/hostileForm";
import {
  elicitationForm,
  type ElicitFormParams,
} from "../src/utils/pendingRequests.js";

const handed = vi.hoisted(() => ({ forms: [] as FormStructure[] }));
vi.mock("ink-form", () => ({
  Form: ({ form }: { form: FormStructure }) => {
    handed.forms.push(form);
    return null;
  },
}));
vi.mock("ink-scroll-view", () => import("./helpers/inkScrollViewMock.js"));

import { PendingRequestModal } from "../src/components/PendingRequestModal.js";
import { partialMock } from "@inspector/core/__tests__/partialMock.js";

describe("PendingRequestModal elicitation form", () => {
  it("hands ink-form a structure with every displayed string escaped", () => {
    // The modal reads only id/origin/request and calls respond/reject.
    const elicitation = partialMock<ElicitationCreateMessage>({
      id: "e1",
      origin: "server-request",
      request: {
        method: "elicitation/create",
        params: {
          message: "Who are you?",
          requestedSchema:
            HOSTILE_SCHEMA as ElicitFormParams["requestedSchema"],
        },
      },
      respond: vi.fn(async () => {}),
      reject: vi.fn(async () => {}),
    });
    render(
      <PendingRequestModal
        pendingSamples={[]}
        pendingElicitations={[elicitation]}
        inspectorClient={null}
        width={100}
        height={40}
      />,
    );

    const form = handed.forms.at(-1);
    expect(form).toBeDefined();
    // The builder passes the payload through, so the check has teeth.
    expect(
      rawControlPaths(
        elicitationForm(
          HOSTILE_SCHEMA as Parameters<typeof elicitationForm>[0],
        ),
      ).length,
    ).toBeGreaterThan(0);
    expect(rawControlPaths(form!)).toEqual([]);
  });
});
