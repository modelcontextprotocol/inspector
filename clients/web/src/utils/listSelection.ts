/**
 * Selection helper shared by the sidebar list panels (Tools, Prompts,
 * Resources, Apps, Events).
 *
 * Every one of those panels guarded its row `onClick` with the same inline
 * "only if it isn't already selected" check (#3144). Clicking the row that is
 * already selected is a no-op rather than a re-selection, so the screen does
 * not re-run whatever its selection handler does (reset a form, re-read a
 * resource) for a click that changed nothing. Kept as one pure function so the
 * rule lives in one place and the row handler stays a single call.
 */
export function selectIfChanged<T>(
  next: T,
  selected: T | undefined,
  onSelect: (value: T) => void,
): void {
  if (next !== selected) onSelect(next);
}
