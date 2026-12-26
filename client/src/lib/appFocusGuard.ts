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
 * app: pressing Tab, or clicking the app. The host is not told about clicks
 * inside a frame, so from then on the frame ignores the pointer. The first
 * click on it lands on the host element behind, which is how the guard sees it,
 * and only makes the app usable again; the next one reaches the app. Where the
 * pointer merely rests is no evidence: it may have been left over the app.
 *
 * An app may focus itself as it opens, and keeps focus until the user turns to
 * a host control.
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
  "input, textarea, select, [contenteditable], [role=combobox], button, a[href], [role=option]";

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
  /** The Tab press being handled, which may move focus into the frame. */
  let tab: KeyboardEvent | null = null;
  /** A press on a control is being handled, so focus has not settled yet. */
  let pressing = false;
  /**
   * The guard took focus out of the frame and nothing on the host has it yet.
   * In Firefox an app can take it straight back while <body> still counts as
   * focused, so the next Tab may be the app's doing rather than the user's.
   */
  let expelled = false;

  const appFrame = () => container.querySelector("iframe");

  /** The frame ignores the pointer for as long as there is a control. */
  const setControl = (next: HTMLElement | null) => {
    control = next;
    const frame = appFrame();
    if (frame) frame.style.pointerEvents = next ? "none" : "";
  };

  const stopApp = () => {
    const returnTo = control;
    appFrame()?.remove();
    returnTo?.focus();
    onStopped();
  };

  const check = () => {
    const frame = appFrame();
    if (!frame || !control || pressing) return;
    if (document.activeElement !== frame) return;
    // An open dropdown, for one, cancels Tab: focus then does not move.
    if (tab && !tab.defaultPrevented) {
      setControl(null);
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
    tab = null;
    expelled = false;
    const next = hostControl(event.target);
    if (next) setControl(next);
  };

  const onFocusOut = (event: FocusEvent) => {
    // Firefox can move focus from a field to the frame with no window blur. It
    // also reports the frame itself losing focus before it moves on.
    if (event.target !== appFrame()) checkNow();
  };

  /**
   * An app that takes focus back as it loses it can stop a pressed control
   * from ever being focused, with no focusin to show for it. So the press
   * itself counts, and focus must be on the host once it was handled.
   */
  const onPress = (event: MouseEvent) => {
    // A touch moves focus only on release, when it is reported as a mousedown.
    if ("pointerType" in event && event.pointerType !== "mouse") return;
    if (event.target instanceof Node && container.contains(event.target)) {
      setControl(null);
      return;
    }
    const pressed = hostControl(event.target);
    if (!pressed || pressed.matches(":disabled")) return;
    setControl(pressed);
    pressing = true;
    // Focusing a control by hand is right only for a press that would have done
    // so: a tab cancels a right-click, and a label would lose its selection.
    const direct =
      event.target instanceof Element &&
      event.target.closest(CONTROLS) === pressed;
    setTimeout(() => {
      const focusable =
        direct &&
        // Ctrl+click is a right-click on macOS.
        ((event.button === 0 && !event.ctrlKey) ||
          (event.type === "mousedown" && !event.defaultPrevented));
      const frame = appFrame();
      const active = document.activeElement;
      if (frame && pressed.isConnected) {
        if (focusable && (active === document.body || active === frame)) {
          // Not every press moves focus: Safari does not focus buttons, and a
          // control may cancel it. Ask before concluding the app prevents it.
          pressed.focus();
          if (document.activeElement !== pressed) stopApp();
        } else if (active === frame) {
          frame.blur();
          // WebKit applies the blur later, and would still report the frame.
          window.focus();
          expelled = true;
        }
      }
      pressing = false;
      check();
    }, 0);
  };

  // A label focuses its field only on release, once the click was handled.
  const onClick = () => {
    setTimeout(check, 0);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const typedIn = hostControl(event.target);
    if (typedIn) setControl(typedIn);
    // With a modifier, Tab switches browser tabs or windows instead.
    const movesFocus =
      event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey;
    tab = movesFocus && !expelled ? event : null;
    if (!movesFocus) return;
    // Focus has moved by then. Waiting for the keyup would leave Tab excusing
    // the app for as long as the user is away, if it is released elsewhere.
    setTimeout(() => {
      check();
      if (tab === event) tab = null;
    }, 0);
  };

  const recheck = setInterval(() => {
    if (!control) return;
    // The frame can be mounted after the control was used.
    setControl(control);
    check();
  }, RECHECK_INTERVAL_MS);

  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("focusout", onFocusOut, true);
  // Both: a dropdown that cancels pointerdown never gets a mousedown.
  document.addEventListener("pointerdown", onPress, true);
  document.addEventListener("mousedown", onPress, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
  // Browsers slow the timer in a hidden tab, so check on the way back too.
  document.addEventListener("visibilitychange", checkNow);
  window.addEventListener("focus", checkNow);
  window.addEventListener("blur", checkNow);

  // The user may already be in a host control when the app opens.
  setControl(hostControl(document.activeElement));

  return () => {
    clearInterval(recheck);
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("pointerdown", onPress, true);
    document.removeEventListener("mousedown", onPress, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("visibilitychange", checkNow);
    window.removeEventListener("focus", checkNow);
    window.removeEventListener("blur", checkNow);
  };
}
