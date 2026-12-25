/**
 * Stops an MCP App from taking the keyboard while the user is typing into the
 * Inspector itself (GHSA-xxr8-v7rm-cqp9).
 *
 * A script in a frame can call `window.focus()` at any time, and the browser
 * then sends the user's keystrokes and pastes to that frame. An app that does
 * this in a loop reads whatever is typed into a host field, such as the OAuth
 * client secret in the sidebar.
 *
 * Browsers offer no way to refuse the call. `inert`, `display: none` and
 * `visibility: hidden` on the frame were each measured and leave Chromium
 * exposed; only removing the frame stops it. So the guard watches for focus
 * landing in the frame when the user cannot have put it there, and removes it.
 *
 * While a host text field is focused the frame also ignores the pointer. A
 * click on it then only leaves the field, and a second click enters the app.
 * That is what makes focus arriving from a text field unambiguous: the user has
 * no way to cause it except the Tab key, which is allowed.
 */

/**
 * How often to re-check while a host control is focused. No event announces a
 * frame taking focus while the browser window is in the background, for example
 * while the user copies a secret from a password manager.
 */
const RECHECK_INTERVAL_MS = 50;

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
  /** The host element the user last focused; null once they left it. */
  let hostFocus: Element | null = null;
  /** Tab is being pressed, so focus may legitimately move into the frame. */
  let tabbing = false;

  const appFrame = () => container.querySelector("iframe");

  const updatePointerShield = () => {
    const frame = appFrame();
    if (frame) {
      frame.style.pointerEvents = acceptsTyping(hostFocus) ? "none" : "";
    }
  };

  const setHostFocus = (element: Element | null) => {
    hostFocus = element;
    updatePointerShield();
  };

  const dialogCoversApp = (frame: Element) =>
    Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
    ).some((dialog) => !dialog.contains(frame));

  const check = () => {
    const frame = appFrame();
    if (!frame || document.activeElement !== frame) return;
    if (tabbing || !(acceptsTyping(hostFocus) || dialogCoversApp(frame))) {
      setHostFocus(null);
      return;
    }
    const returnTo = hostFocus;
    frame.remove();
    if (returnTo instanceof HTMLElement && returnTo.isConnected) {
      returnTo.focus();
    }
    onStopped();
  };

  const onFocusIn = (event: FocusEvent) => {
    if (!(event.target instanceof Element) || event.target === appFrame()) {
      return;
    }
    tabbing = false;
    setHostFocus(event.target);
  };

  const checkNow = () => {
    check();
    // Some browsers still report <body> as focused during the event.
    queueMicrotask(check);
  };

  const onFocusOut = () => {
    // Firefox can move focus from a field to the frame with no window blur.
    checkNow();
    // Deferred: during the event itself nothing is focused yet. Switching to
    // another window also fires it, but leaves activeElement in place.
    setTimeout(() => {
      if (document.activeElement === document.body) setHostFocus(null);
    }, 0);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    tabbing = event.key === "Tab";
  };
  const onKeyUp = () => {
    tabbing = false;
  };

  const recheck = setInterval(() => {
    if (hostFocus === null) return;
    // Removing a focused field from the page (a dialog closing) moves focus to
    // <body> without a focusout in some browsers.
    if (document.activeElement === document.body) {
      setHostFocus(null);
      return;
    }
    // The frame can be mounted after the field was focused.
    updatePointerShield();
    check();
  }, RECHECK_INTERVAL_MS);

  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("focusout", onFocusOut, true);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", checkNow);

  // The user may already be in a host control when the app opens.
  const focused = document.activeElement;
  if (focused && focused !== document.body && focused !== appFrame()) {
    setHostFocus(focused);
  }

  return () => {
    clearInterval(recheck);
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", checkNow);
  };
}
