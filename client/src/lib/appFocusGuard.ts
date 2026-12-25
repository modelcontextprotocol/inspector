/**
 * Stops an MCP App from taking the keyboard while the user is working in the
 * Inspector itself (GHSA-xxr8-v7rm-cqp9).
 *
 * A script in a frame can call `window.focus()` at any time, and the browser
 * then sends the user's keystrokes and pastes to that frame. An app that does
 * this repeatedly reads whatever is typed into a host field, such as the OAuth
 * client secret in the sidebar.
 *
 * Browsers offer no way to refuse the call. `inert`, `display: none` and
 * `visibility: hidden` on the frame were each measured and leave Chromium
 * exposed; only removing the frame stops it. So the guard watches for focus
 * landing in the frame when the user did not put it there, and removes it.
 *
 * Once the user has used a host control, only two things count as entering the
 * app: pressing Tab, or the pointer being over the frame. The host is not told
 * about clicks inside a frame, so the pointer's position stands in for one.
 * While the user is in a text field, or reached a control by keyboard, the
 * pointer may just be resting there. The frame then ignores the pointer: one
 * click leaves the control and a second enters the app.
 *
 * Known limit: after CLICKING a control that takes no text, a user who rests
 * the pointer on the app without clicking looks the same as one who clicked.
 */

/**
 * How often to re-check once a host control was used. Not every focus change
 * is announced: Firefox can leave focus in the frame with no event at all, and
 * nothing reports it while the window is in the background.
 */
const RECHECK_INTERVAL_MS = 50;

/**
 * Host elements whose use means the user is working in the Inspector. Merely
 * focusable containers (a tab panel) are left out: clicking blank space in one
 * says nothing about where the user means to type.
 */
const CONTROLS =
  "input, textarea, select, button, a[href], [contenteditable], [role=combobox]";

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function acceptsTyping(element: Element | null): boolean {
  if (element instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(element.type);
  }
  return (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLElement && element.isContentEditable)
  );
}

/**
 * Guard the app frame rendered anywhere inside `container`. `onStopped` runs
 * after a frame was removed for taking focus. Returns a function that removes
 * the guard.
 */
export function installAppFocusGuard(
  container: HTMLElement,
  onStopped: () => void,
): () => void {
  /** The host control the user last used; null once they entered the app. */
  let control: HTMLElement | null = null;
  /** The frame is ignoring the pointer, so the pointer cannot enter it. */
  let shielded = false;
  /** Tab is being pressed, so focus may legitimately move into the frame. */
  let tabbing = false;
  /** A press on a host element is being handled; focus follows from it. */
  let pressing = false;

  const appFrame = () => container.querySelector("iframe");

  const setShield = (on: boolean) => {
    shielded = on;
    const frame = appFrame();
    if (frame) frame.style.pointerEvents = on ? "none" : "";
  };

  const setControl = (next: HTMLElement | null, shield: boolean) => {
    control = next;
    setShield(shield);
  };

  const stopApp = () => {
    const returnTo = control;
    appFrame()?.remove();
    returnTo?.focus();
    onStopped();
  };

  const check = () => {
    const frame = appFrame();
    if (!frame || !control || document.activeElement !== frame) return;
    const entered = tabbing || (!shielded && frame.matches(":hover"));
    if (entered || !control.isConnected) {
      setControl(null, false);
      return;
    }
    stopApp();
  };

  const checkNow = () => {
    check();
    // Some browsers still report <body> as focused during the event.
    queueMicrotask(check);
  };

  const hostControl = (target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element) || container.contains(target)) return null;
    const label = target.closest("label");
    return label?.control ?? target.closest<HTMLElement>(CONTROLS);
  };

  const onFocusIn = (event: FocusEvent) => {
    if (event.target === appFrame()) return;
    tabbing = false;
    const next = hostControl(event.target);
    if (next) setControl(next, acceptsTyping(next) || !pressing);
    else setShield(false);
  };

  const onFocusOut = () => {
    // Firefox can move focus from a field to the frame with no window blur.
    checkNow();
    // Deferred: during the event itself nothing is focused yet. Switching to
    // another window also fires it, but leaves activeElement in place.
    setTimeout(() => {
      if (document.activeElement === document.body) setShield(false);
    }, 0);
  };

  /**
   * An app that takes focus back as it loses it can stop a pressed control
   * from ever being focused, with no focusin to show for it. So the press
   * itself counts, and the control must hold focus once it was handled.
   */
  const onMouseDown = (event: MouseEvent) => {
    tabbing = false;
    const pressed = hostControl(event.target);
    if (!pressed || pressed.matches(":disabled")) return;
    pressing = true;
    setControl(pressed, acceptsTyping(pressed));
    setTimeout(() => {
      pressing = false;
      check();
      if (!appFrame() || !pressed.isConnected) return;
      if (document.activeElement !== document.body) return;
      // Safari does not focus a pressed button and a label focuses its field
      // only on release, so ask before concluding that the app prevents it.
      pressed.focus();
      if (document.activeElement !== pressed) stopApp();
    }, 0);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    tabbing = event.key === "Tab";
    if (hostControl(event.target)) setShield(true);
  };
  const onKeyUp = () => {
    tabbing = false;
  };

  const recheck = setInterval(() => {
    if (!control) return;
    // A control that left the page (a closed form) no longer needs protecting.
    if (!control.isConnected) {
      setControl(null, false);
      return;
    }
    // The frame can be mounted after the control was focused.
    setShield(shielded);
    check();
  }, RECHECK_INTERVAL_MS);

  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("focusout", onFocusOut, true);
  document.addEventListener("mousedown", onMouseDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("keyup", onKeyUp, true);
  // Browsers slow the timer in a hidden tab, so check on the way back too.
  document.addEventListener("visibilitychange", checkNow);
  window.addEventListener("focus", checkNow);
  window.addEventListener("blur", checkNow);

  // The user may already be typing in a host field when the app opens. A
  // button is most likely the one that opened it, and an app may well focus
  // itself on load, so that does not count.
  const focused = hostControl(document.activeElement);
  if (acceptsTyping(focused)) setControl(focused, true);

  return () => {
    clearInterval(recheck);
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("mousedown", onMouseDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("keyup", onKeyUp, true);
    document.removeEventListener("visibilitychange", checkNow);
    window.removeEventListener("focus", checkNow);
    window.removeEventListener("blur", checkNow);
  };
}
