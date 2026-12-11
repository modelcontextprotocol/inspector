/**
 * Named `autoClose` tiers for one-shot toasts shown by the web hooks. Pure
 * constants, so `utils`.
 *
 * The tiers name the durations the call sites already used (#3198); they are
 * not keyed to toast color or severity, because the existing sites do not map
 * onto those consistently, and moving a site between tiers would change what
 * the user sees. Pick a tier by how long the message needs to stay readable.
 * Toasts with timing of their own keep their own constant beside the toast
 * (`PROGRESS_TOAST_AUTOCLOSE_MS`, `TASK_CANCELLED_TOAST_AUTOCLOSE_MS`).
 */

/** A bare acknowledgement of something the user just did (3s). */
export const TOAST_AUTOCLOSE_BRIEF_MS = 3000;

/** A short status line: progress started, authorization restored (4s). */
export const TOAST_AUTOCLOSE_SHORT_MS = 4000;

/** A notice the user may need to act on: a pending or blocked flow (5s). */
export const TOAST_AUTOCLOSE_MEDIUM_MS = 5000;

/** A failure or outcome with a longer message to read (6s). */
export const TOAST_AUTOCLOSE_LONG_MS = 6000;
