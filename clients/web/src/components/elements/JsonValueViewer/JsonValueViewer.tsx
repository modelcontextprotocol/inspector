/**
 * Renders an already-parsed JSON value through {@link ContentViewer}. See the
 * comment on `JsonValueViewer` below for why a panel should not stringify the
 * value itself.
 */

import { useMemo } from "react";
import { Text } from "@mantine/core";
import {
  formatJsonValue,
  JSON_TOO_DEEP_NOTICE,
} from "../../../utils/jsonFormat";
import { ContentViewer } from "../ContentViewer/ContentViewer";
import type { ContentViewerProps } from "../ContentViewer/ContentViewer";

export interface JsonValueViewerProps extends Pick<
  ContentViewerProps,
  "copyable" | "mimeType" | "jsonLabel"
> {
  /** The parsed value. Memoized on, so pass the same reference while unchanged. */
  value: unknown;
}

const NoticeText = Text.withProps({ size: "sm", c: "dimmed" });

/**
 * Pretty-printed JSON for a value that arrives already parsed.
 *
 * `ContentViewer` bounds how much it will reindent JSON *text*, but a panel
 * that stringifies a value with an indent before handing it over has done the
 * unbounded work already. Going through here applies the same bounds first: an
 * ordinary value is indented, one past the bounds is shown compact, and one
 * nested too deeply to serialize gets a notice instead of throwing during
 * render, which would unmount the app.
 */
export function JsonValueViewer({ value, ...viewer }: JsonValueViewerProps) {
  const text = useMemo(() => formatJsonValue(value), [value]);
  if (text === null) return <NoticeText>{JSON_TOO_DEEP_NOTICE}</NoticeText>;
  return <ContentViewer block={{ type: "text", text }} {...viewer} />;
}
