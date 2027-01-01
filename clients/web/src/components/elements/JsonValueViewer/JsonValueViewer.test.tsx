import { describe, it, expect } from "vitest";
import { renderWithMantine, screen } from "../../../test/renderWithMantine";
import { aceLabel, getAceText } from "../../../test/aceEditor";
import {
  nestedObject,
  OVERFLOW_DEPTH,
  unserializableValue,
} from "../../../test/fixtures/nestedJson";
import {
  JSON_TOO_DEEP_NOTICE,
  MAX_JSON_FORMAT_DEPTH,
} from "../../../utils/jsonFormat";
import { JsonValueViewer } from "./JsonValueViewer";

describe("JsonValueViewer", () => {
  it("renders an ordinary value indented, passing the viewer props on", () => {
    renderWithMantine(
      <JsonValueViewer
        value={{ a: [1] }}
        mimeType="application/json"
        jsonLabel="Payload"
        copyable
      />,
    );
    expect(getAceText()).toBe('{\n  "a": [\n    1\n  ]\n}');
    expect(screen.getByLabelText(aceLabel("Payload"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("renders a value past the depth bound compact", () => {
    const value = nestedObject(MAX_JSON_FORMAT_DEPTH + 1);
    renderWithMantine(<JsonValueViewer value={value} />);
    expect(getAceText()).toBe(JSON.stringify(value));
  });

  it("shows a notice for a value that cannot be serialized", () => {
    renderWithMantine(<JsonValueViewer value={unserializableValue()} />);
    expect(screen.getByText(JSON_TOO_DEEP_NOTICE)).toBeInTheDocument();
  });

  it("does not throw at a depth that overflows the stack when indented", () => {
    const value = nestedObject(OVERFLOW_DEPTH);
    expect(() => JSON.stringify(value, null, 2)).toThrow(RangeError);
    expect(() =>
      renderWithMantine(<JsonValueViewer value={value} />),
    ).not.toThrow();
  });

  it("reformats when the value changes", () => {
    const { rerender } = renderWithMantine(
      <JsonValueViewer value={{ a: 1 }} />,
    );
    rerender(<JsonValueViewer value={{ b: 2 }} />);
    expect(getAceText()).toBe('{\n  "b": 2\n}');
  });
});
