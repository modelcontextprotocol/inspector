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
 * Tab skips the frame as well, unless it is pressed in the control the user
 * last used. Noticing it afterwards would be too late: what is typed right
 * behind it reaches the app first. An app that takes focus by itself can only
 * be noticed afterwards, so that limit remains there.
 *
 * An app may focus itself as it opens, and keeps focus until the user turns to
 * a host control.
 *
 * A dialog that opens over the app counts as turning to the host as well, since
 * an app that takes focus back can keep the dialog from ever receiving it. The
 * dialog closing is no evidence that the user went back to the app: the server
 * behind the app can cancel its own prompt while the user is typing in it. So
 * the host cannot return focus to the frame, and a Tab meant for the next field
 * of a dialog that is gone does not lead there. After any dialog the user goes
 * back by clicking twice, or by tabbing on from a host control.
 *
 * That holds for the first Tab only. A second one, pressed without noticing that
 * the dialog is gone, can still enter the app. The dialogs a server can close
 * under the user are its own prompt and the "Edit and replay" editor of a log
 * entry, by flooding the log. What the user types in either was meant for that
 * server, which is the one the app belongs to.
 *
 * An app can also open in a dialog of its own, for a server's prompt, on top of
 * whatever the user was typing in. The first Tab skips such an app too, and so
 * does any Tab from a control in a dialog beneath it. That covers Inspector's
 * own secret fields, but not tool arguments and other fields outside dialogs:
 * in WebKit a second Tab from one of those can still lead into the app, as
 * skipping it there too would leave no way in by plain Tab.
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
const FIELDS = "input, textarea, select, [contenteditable], [role=combobox]";
const CONTROLS = `${FIELDS}, button, a[href], [role=option]`;

/** Mantine marks every open modal and drawer this way, and no popover. */
const MODAL = "[aria-modal=true]";

/**
 * How long an opening dialog gets to take focus by itself before the guard
 * asks for it. Mantine's focus trap does so in a timeout after mounting.
 */
const DIALOG_SETTLE_MS = 50;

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
  /** A press or an opening dialog is being handled: focus is not settled. */
  let settling = false;
  /**
   * The guard took focus out of the frame and nothing on the host has it yet.
   * In Firefox an app can take it straight back while <body> still counts as
   * focused, so the next Tab may be the app's doing rather than the user's.
   */
  let expelled = false;
  /**
   * A dialog was open since the user last chose a control themselves. Focus
   * that the host then returns to an earlier control is not their choice.
   */
  let afterDialog = false;

  const appFrame = () => container.querySelector("iframe");

  /** Whether Tab stops at the app, or skips it and everything inside. */
  const setTabStop = (stop: boolean) => {
    if (stop) appFrame()?.removeAttribute("tabindex");
    else appFrame()?.setAttribute("tabindex", "-1");
  };

  /** Pointer and Tab pass the frame by for as long as there is a control. */
  const setControl = (next: HTMLElement | null) => {
    control = next;
    const frame = appFrame();
    if (frame) frame.style.pointerEvents = next ? "none" : "";
    setTabStop(!next);
  };

  /** The top modal over the app, if any; one opened earlier is below it. */
  const coveringDialog = (): HTMLElement | undefined => {
    const own = container.closest(MODAL);
    return Array.from(document.querySelectorAll<HTMLElement>(MODAL))
      .filter(
        (dialog) =>
          own === null ||
          own.compareDocumentPosition(dialog) &
            Node.DOCUMENT_POSITION_FOLLOWING,
      )
      .at(-1);
  };

  /** What a dialog's own focus trap would focus first. */
  const firstIn = (dialog: HTMLElement): HTMLElement =>
    dialog.querySelector<HTMLElement>("[data-autofocus]") ??
    dialog.querySelector<HTMLElement>(CONTROLS) ??
    dialog;

  const stopApp = () => {
    const dialog = coveringDialog();
    const returnTo =
      dialog && !dialog.contains(control) ? firstIn(dialog) : control;
    appFrame()?.remove();
    returnTo?.focus();
    onStopped();
  };

  const check = () => {
    const frame = appFrame();
    if (!frame || !control || settling) return;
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
   * The user turned to `target`, which must hold focus once `delay` passed. An
   * app that takes focus back as it loses it can stop that from ever
   * happening, with no focusin to show for it.
   */
  const turnTo = (
    target: HTMLElement,
    delay: number,
    focusable = () => true,
  ) => {
    setControl(target);
    settling = true;
    setTimeout(() => {
      const frame = appFrame();
      const active = document.activeElement;
      if (frame && target.isConnected) {
        if (focusable() && (active === document.body || active === frame)) {
          // Not every press moves focus: Safari does not focus buttons, and a
          // control may cancel it. Ask before concluding the app prevents it.
          target.focus();
          if (document.activeElement !== target) stopApp();
        } else if (active === frame) {
          frame.blur();
          // WebKit applies the blur later, and would still report the frame.
          window.focus();
          expelled = true;
        }
      }
      settling = false;
      check();
    }, delay);
  };

  const onPress = (event: MouseEvent) => {
    // A touch moves focus only on release, when it is reported as a mousedown.
    if ("pointerType" in event && event.pointerType !== "mouse") return;
    if (event.target instanceof Node && container.contains(event.target)) {
      setControl(null);
      afterDialog = false;
      return;
    }
    const pressed = hostControl(event.target);
    if (!pressed || pressed.matches(":disabled")) return;
    afterDialog = false;
    // Focusing a control by hand is right only for a press that would have done
    // so: a tab cancels a right-click, and a label would lose its selection.
    const direct =
      event.target instanceof Element &&
      event.target.closest(CONTROLS) === pressed;
    turnTo(
      pressed,
      0,
      () =>
        direct &&
        // Ctrl+click is a right-click on macOS.
        ((event.button === 0 && !event.ctrlKey) ||
          (event.type === "mousedown" && !event.defaultPrevented)),
    );
  };

  // A label focuses its field only on release, once the click was handled.
  const onClick = () => {
    setTimeout(check, 0);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const typedIn = hostControl(event.target);
    if (typedIn) setControl(typedIn);
    // With a modifier, Tab mostly switches browser tabs or windows instead.
    const movesFocus =
      event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey;
    // The user tabs from the control they last used. If a dialog closed under
    // them, or is about to, they mean its next field and not the app.
    const dialog = coveringDialog();
    if (dialog) afterDialog = true;
    // From a dialog that this app's own one covers, they mean its next field.
    const from = control?.closest(MODAL);
    const below = !!from && from !== container.closest(MODAL);
    const trusted = !expelled && !afterDialog && !below && control?.isConnected;
    // Wherever this Tab leads, the user can see it and go on from there.
    if (movesFocus && !dialog) afterDialog = false;
    tab = movesFocus && trusted ? event : null;
    if (!movesFocus) return;
    // The browser moves focus only after this event.
    if (tab) setTabStop(true);
    // Focus has moved by then. Waiting for the keyup would leave Tab excusing
    // the app for as long as the user is away, if it is released elsewhere.
    setTimeout(() => {
      check();
      if (tab === event) tab = null;
      setTabStop(!control);
    }, 0);
  };

  const recheck = setInterval(() => {
    const dialog = coveringDialog();
    if (dialog) afterDialog = true;
    if (!control) {
      if (dialog) turnTo(firstIn(dialog), DIALOG_SETTLE_MS);
      return;
    }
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

  // Only host code can call this on the frame; an app cannot reach it. A
  // closing dialog does, to return focus to where it was: not to an app.
  const frame = appFrame();
  if (frame) {
    // Defined, not assigned: test tools give the prototype a setter, which
    // would replace `focus` on every element.
    Object.defineProperty(frame, "focus", {
      configurable: true,
      value: () => {},
    });
  }

  // The user may already be typing in a host field when the app opens. A
  // button is the one that opened it, and does not count: an app may well
  // focus itself on load.
  const focused = hostControl(document.activeElement);
  if (focused?.matches(FIELDS)) setControl(focused);

  // An app in a dialog of its own can open while the user is typing in some
  // other field. Their next Tab is meant for the field after that one.
  if (container.closest(MODAL)) {
    afterDialog = true;
    setTabStop(false);
  }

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
