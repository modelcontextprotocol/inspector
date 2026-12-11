/**
 * The terminal's current size, tracked across `resize` events — the full-screen
 * modals' shared copy of what each of them used to carry inline (#3145).
 *
 * The modals draw over the whole terminal rather than the box their parent
 * gives them, so they read `process.stdout` directly and fall back to the
 * passed dimensions only when stdout reports no size (not a TTY, as under
 * `ink-testing-library`).
 */

import { useEffect, useState } from "react";

export interface TerminalDimensions {
  width: number;
  height: number;
}

function readDimensions(
  fallbackWidth: number,
  fallbackHeight: number,
): TerminalDimensions {
  return {
    width: process.stdout.columns || fallbackWidth,
    height: process.stdout.rows || fallbackHeight,
  };
}

/**
 * The terminal's columns and rows, re-read on every `resize` and whenever the
 * fallbacks change.
 */
export function useTerminalDimensions(
  fallbackWidth: number,
  fallbackHeight: number,
): TerminalDimensions {
  const [dimensions, setDimensions] = useState(() =>
    readDimensions(fallbackWidth, fallbackHeight),
  );

  // A subscription to an external emitter (stdout's `resize`), which is what an
  // effect is for; the immediate read picks up a fallback change too.
  useEffect(() => {
    const update = () =>
      setDimensions(readDimensions(fallbackWidth, fallbackHeight));
    process.stdout.on("resize", update);
    update();
    return () => {
      process.stdout.off("resize", update);
    };
  }, [fallbackWidth, fallbackHeight]);

  return dimensions;
}
