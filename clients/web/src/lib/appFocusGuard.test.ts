import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { installAppFocusGuard } from "./appFocusGuard";

let container: HTMLElement;
let frame: HTMLIFrameElement;
let field: HTMLInputElement;
let button: HTMLButtonElement;
let onStopped: Mock<() => void>;
let uninstall: () => void;

const key = (type: "keydown" | "keyup", name: string) =>
  document.activeElement?.dispatchEvent(
    new KeyboardEvent(type, { key: name, bubbles: true }),
  );

/** The app focusing itself: unlike the host, it cannot call `frame.focus`. */
const appFocus = () => HTMLElement.prototype.focus.call(frame);

/** The app frame taking focus, as the browser reports it to the host. */
const frameTakesFocus = () => {
  appFocus();
  window.dispatchEvent(new Event("blur"));
};

/** Pressing a host element, without the focus that normally follows. */
const press = (element: Element) =>
  element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

/** The user clicks a control, and the browser focuses it. */
const click = (element: HTMLElement) => {
  press(element);
  element.focus();
  vi.advanceTimersByTime(0);
};

const shielded = () => frame.style.pointerEvents === "none";

/** Whether Tab passes the frame by, with everything inside. */
const skipped = () => frame.getAttribute("tabindex") === "-1";

const wasStopped = () => !frame.isConnected;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "queueMicrotask",
    ],
  });
  vi.spyOn(window, "focus").mockImplementation(() => {});
  document.body.innerHTML = `
    <input id="field" type="password" />
    <button id="button">Open</button>
    <div id="panel" tabindex="0"></div>
    <div id="container"><iframe></iframe></div>`;
  container = document.getElementById("container")!;
  frame = container.querySelector("iframe")!;
  field = document.getElementById("field") as HTMLInputElement;
  button = document.getElementById("button") as HTMLButtonElement;
  onStopped = vi.fn<() => void>();
  uninstall = installAppFocusGuard(container, onStopped);
});

afterEach(() => {
  uninstall();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("installAppFocusGuard", () => {
  it("removes an app that takes focus from a text field, and gives it back", () => {
    field.focus();
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(onStopped).toHaveBeenCalledTimes(1);
  });

  it("does not depend on a window blur, which Firefox can omit", () => {
    field.focus();
    appFocus();
    vi.runAllTicks(); // the fake timers also fake queueMicrotask
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(field);
  });

  it("catches focus taken while the window is in the background", () => {
    field.focus();
    // Settle what focusing the field queued, so only the timer is left.
    vi.runAllTicks();
    vi.advanceTimersByTime(0);
    // A background window announces neither a blur nor a focusout.
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    appFocus();
    window.removeEventListener("focusout", swallow, true);
    expect(wasStopped()).toBe(false);
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(field);
  });

  it("allows the user to Tab from a text field into the app", () => {
    field.focus();
    key("keydown", "Tab");
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
  });

  it("has Tab skip the app, except from the control the user is in", () => {
    expect(skipped()).toBe(false);
    click(field);
    expect(skipped()).toBe(true);
    key("keydown", "a");
    expect(skipped()).toBe(true);
    key("keydown", "Tab");
    expect(skipped()).toBe(false); // the browser moves focus now
    button.focus(); // not into the app
    expect(skipped()).toBe(true);
  });

  it("has Tab skip the app again after one that moved no focus", () => {
    click(field);
    key("keydown", "Tab");
    vi.advanceTimersByTime(0);
    expect(skipped()).toBe(true);
  });

  it("has Tab skip the app once the control the user was in is gone", () => {
    click(button);
    button.remove();
    key("keydown", "Tab");
    expect(skipped()).toBe(true);
  });

  it("leaves the app in the tab order once the user is in it", () => {
    click(field);
    key("keydown", "Tab");
    frameTakesFocus();
    vi.advanceTimersByTime(100);
    expect(skipped()).toBe(false);
    expect(wasStopped()).toBe(false);
  });

  it("does not let an earlier Tab press excuse a later theft", () => {
    field.focus();
    key("keydown", "Tab"); // released in another window: no keyup
    vi.advanceTimersByTime(0);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it.each(["ctrlKey", "altKey", "metaKey"])(
    "does not excuse a Tab press with %s, which moves no focus",
    (modifier) => {
      field.focus();
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          [modifier]: true,
        }),
      );
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    },
  );

  it("lets the user into the app when Tab reports nothing but the result", () => {
    field.focus();
    vi.runAllTicks();
    vi.advanceTimersByTime(0);
    key("keydown", "Tab");
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    appFocus();
    window.removeEventListener("focusout", swallow, true);
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
    expect(shielded()).toBe(false);
  });

  it("does not let tabbing into a field excuse a theft from it", () => {
    button.focus();
    key("keydown", "Tab");
    field.focus();
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("still guards after the control the user was in leaves the page", () => {
    field.focus();
    field.remove();
    vi.advanceTimersByTime(50);
    expect(shielded()).toBe(true);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("covers a field focused before the app opened, and a frame added later", () => {
    uninstall();
    field.focus();
    frame.remove();
    uninstall = installAppFocusGuard(container, onStopped);
    container.appendChild(frame);
    vi.advanceTimersByTime(50);
    expect(frame.style.pointerEvents).toBe("none");
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it.each([
    ["input", "<input>"],
    ["textarea", "<textarea></textarea>"],
    ["select", "<select></select>"],
    ["button", "<button></button>"],
    ["link", '<a href="#x">x</a>'],
    ["option", '<div role="option" tabindex="0"></div>'],
    ["combobox", '<div role="combobox" tabindex="0"></div>'],
    ["contenteditable", '<div contenteditable="true" tabindex="0"></div>'],
  ])(
    "keeps the app from the pointer and focus after a %s is used",
    (_n, html) => {
      document.body.insertAdjacentHTML("afterbegin", html);
      const element = document.body.firstElementChild as HTMLElement;
      click(element);
      expect(shielded()).toBe(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
      expect(document.activeElement).toBe(element);
    },
  );

  it("counts a key pressed in a host control", () => {
    field.focus();
    press(container);
    expect(shielded()).toBe(false);
    key("keydown", "ArrowDown");
    expect(shielded()).toBe(true);
  });

  it("does not excuse a Tab press that the page cancelled", () => {
    field.focus();
    field.addEventListener("keydown", (e) => e.preventDefault());
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("forgets a Tab press when the user clicks instead", () => {
    field.focus();
    key("keydown", "Tab");
    press(field);
    vi.advanceTimersByTime(0);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("only excuses the Tab key, not any key", () => {
    field.focus();
    key("keydown", "a");
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("keeps an app the user leaves by clicking a host control", () => {
    appFocus();
    press(field);
    // Firefox reports both of these while the frame still counts as focused.
    frame.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it("does not take the frame losing focus for the app gaining it", () => {
    field.focus();
    vi.runAllTicks();
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    appFocus();
    window.removeEventListener("focusout", swallow, true);
    frame.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(wasStopped()).toBe(false);
  });

  it("counts a press on a control that cancels the mousedown", () => {
    const pointerDown = (pointerType: string) =>
      button.dispatchEvent(
        Object.assign(new MouseEvent("pointerdown", { bubbles: true }), {
          pointerType,
        }),
      );
    pointerDown("touch"); // its mousedown comes later, with the focus change
    expect(shielded()).toBe(false);
    pointerDown("mouse");
    expect(shielded()).toBe(true);
  });

  it("removes an app that leaves a clicked control unfocusable", () => {
    const focus = vi.spyOn(field, "focus").mockImplementation(() => {});
    press(field);
    vi.advanceTimersByTime(0);
    expect(focus).toHaveBeenCalled();
    expect(wasStopped()).toBe(true);
  });

  it("keeps the app when the pressed control leaves the page", () => {
    press(button); // a menu item, for one, closes its menu
    button.remove();
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it("focuses a clicked control the browser does not, and keeps the app", () => {
    press(button); // Safari does not focus buttons
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(button);
    expect(wasStopped()).toBe(false);
  });

  it.each([
    ["a label", "label", "mousedown", 0],
    ["a tab, which cancels a right-click", "button", "mousedown", 2],
    ["a button before its mousedown is seen", "button", "pointerdown", 2],
  ])("only takes focus out of the app on a press on %s", (_n, tag, type, b) => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<label for="field">Secret</label>`,
    );
    button.addEventListener("mousedown", (e) => e.preventDefault());
    appFocus();
    document
      .querySelector(tag)!
      .dispatchEvent(
        Object.assign(
          new MouseEvent(type, { bubbles: true, cancelable: true, button: b }),
          type === "pointerdown" ? { pointerType: "mouse" } : {},
        ),
      );
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(document.body);
    expect(shielded()).toBe(true);
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  describe("after a right-click on a tab, which cancels it", () => {
    const pressTab = (init: MouseEventInit) => {
      button.addEventListener("mousedown", (e) => e.preventDefault());
      appFocus();
      button.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
      vi.advanceTimersByTime(0);
      expect(document.activeElement).toBe(document.body);
    };

    it.each([
      ["button 2", { button: 2 }],
      ["Ctrl+click", { ctrlKey: true }],
    ])("does not trust the next Tab (%s)", (_n, init) => {
      pressTab(init);
      key("keydown", "Tab");
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    });

    it("trusts Tab again once a host control has focus", () => {
      pressTab({ button: 2 });
      field.focus();
      key("keydown", "Tab");
      frameTakesFocus();
      expect(wasStopped()).toBe(false);
    });
  });

  it("keeps the app where blurring the frame takes effect late", () => {
    button.addEventListener("mousedown", (e) => e.preventDefault());
    appFocus();
    // WebKit: only focusing the window moves focus at once.
    const blur = frame.blur.bind(frame);
    frame.blur = () => {};
    vi.mocked(window.focus).mockImplementation(blur);
    button.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 2,
      }),
    );
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it("focuses a clicked control that cancels the press", () => {
    button.addEventListener("mousedown", (e) => e.preventDefault());
    appFocus();
    button.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(button);
    expect(wasStopped()).toBe(false);
  });

  it("focuses a right-clicked button that does not cancel the press", () => {
    appFocus();
    button.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 2 }),
    );
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(button);
    expect(wasStopped()).toBe(false);
  });

  it("returns focus to the field of a pressed label", () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<label for="field">Secret</label>`,
    );
    press(document.querySelector("label")!);
    vi.advanceTimersByTime(0);
    frameTakesFocus();
    expect(document.activeElement).toBe(field);
  });

  it("checks as soon as a click was handled", () => {
    field.focus();
    vi.runAllTicks();
    vi.advanceTimersByTime(0);
    const swallow = (e: Event) => e.stopImmediatePropagation();
    document.body.click();
    window.addEventListener("focusout", swallow, true);
    appFocus();
    window.removeEventListener("focusout", swallow, true);
    expect(wasStopped()).toBe(false);
    vi.advanceTimersByTime(0);
    expect(wasStopped()).toBe(true);
  });

  it("focuses a right-clicked field, where the user may paste", () => {
    appFocus();
    field.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 2 }),
    );
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
  });

  it("ignores a press on a disabled control or on blank space", () => {
    button.disabled = true;
    press(button);
    press(document.getElementById("panel")!);
    vi.advanceTimersByTime(0);
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
  });

  it("leaves focus alone when a press puts it on another host element", () => {
    field.focus();
    press(button); // for example an option that keeps focus in its text field
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
    expect(wasStopped()).toBe(false);
  });

  it.each([
    ["nothing", () => field.blur()],
    ["a focusable panel", () => document.getElementById("panel")!.focus()],
  ])("still guards after the user leaves a field for %s", (_n, leave) => {
    field.focus();
    leave();
    vi.advanceTimersByTime(50);
    expect(shielded()).toBe(true);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("lets the user into the app once they click it", () => {
    click(field);
    press(container); // the shielded frame lets the click through to this
    expect(shielded()).toBe(false);
    frameTakesFocus();
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it("guards again when the user returns from the app", () => {
    click(field);
    press(container);
    frameTakesFocus();
    click(button);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("allows an app that focuses itself as it opens", () => {
    frameTakesFocus();
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it.each([
    ["the tab is shown again", () => document],
    ["the window regains focus", () => window],
  ])("checks at once when %s", (name, target) => {
    field.focus();
    vi.runAllTicks();
    vi.advanceTimersByTime(0);
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    appFocus();
    window.removeEventListener("focusout", swallow, true);
    target().dispatchEvent(
      new Event(name.startsWith("the tab") ? "visibilitychange" : "focus"),
    );
    expect(wasStopped()).toBe(true);
  });

  it("does nothing once uninstalled", () => {
    field.focus();
    vi.runAllTicks();
    vi.advanceTimersByTime(0);
    uninstall();
    expect(vi.getTimerCount()).toBe(0);
    frameTakesFocus();
    press(field);
    vi.advanceTimersByTime(100);
    expect(wasStopped()).toBe(false);
  });

  describe("with a dialog", () => {
    /** Mantine renders each open modal at the end of the body. */
    const openDialog = (html: string) => {
      const dialog = document.createElement("section");
      dialog.setAttribute("aria-modal", "true");
      dialog.tabIndex = -1;
      dialog.innerHTML = html;
      document.body.append(dialog);
      return dialog;
    };
    const active = () => document.activeElement as HTMLElement;

    beforeEach(() => {
      appFocus(); // the user is in the app
    });

    it("moves the user from the app into a dialog that opens over it", () => {
      openDialog("<button>OK</button>");
      vi.advanceTimersByTime(100);
      expect(active().textContent).toBe("OK");
      expect(shielded()).toBe(true);
      expect(wasStopped()).toBe(false);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
      expect(active().textContent).toBe("OK");
    });

    it("gives the dialog time to take focus by itself", () => {
      const dialog = openDialog("<button>OK</button><input>");
      vi.advanceTimersByTime(90); // found after 50
      expect(document.activeElement).toBe(frame);
      expect(wasStopped()).toBe(false);
      dialog.querySelector("input")!.focus();
      vi.advanceTimersByTime(100);
      expect(document.activeElement).toBe(dialog.querySelector("input"));
      expect(wasStopped()).toBe(false);
    });

    it.each([
      [
        "what it marks",
        '<button>A</button><p data-autofocus tabindex="-1">B</p>',
        "B",
      ],
      ["itself, if it has no control", "Hello", "Hello"],
    ])("focuses %s in the dialog", (_n, html, text) => {
      openDialog(html);
      vi.advanceTimersByTime(100);
      expect(active().textContent).toBe(text);
    });

    it("removes an app that keeps a dialog from taking focus", () => {
      const ok = openDialog("<button>OK</button>").querySelector("button")!;
      const focus = vi.spyOn(ok, "focus").mockImplementation(() => {});
      vi.advanceTimersByTime(100);
      expect(focus).toHaveBeenCalled();
      expect(wasStopped()).toBe(true);
    });

    it("returns focus to the control the user was in within the dialog", () => {
      const dialog = openDialog("<button>OK</button><input>");
      const input = dialog.querySelector("input")!;
      click(input);
      frameTakesFocus();
      expect(document.activeElement).toBe(input);
    });

    it("returns focus to the top dialog, not to a control below it", () => {
      click(field);
      openDialog("<button>Below</button>");
      openDialog("<button>Top</button>");
      frameTakesFocus();
      expect(active().textContent).toBe("Top");
    });

    /** The user works in a dialog, and the host then closes it. */
    const closeDialog = () => {
      const dialog = openDialog("<input>");
      vi.advanceTimersByTime(100);
      frame.focus(); // the dialog's focus return, while it is still fading out
      return dialog;
    };

    it("does not return the user to the app when the host closes the dialog", () => {
      const dialog = closeDialog();
      expect(active()).toBe(dialog.querySelector("input"));
      dialog.remove();
      vi.advanceTimersByTime(50);
      expect(active()).toBe(document.body);
      expect(shielded()).toBe(true);
      expect(wasStopped()).toBe(false);
    });

    it("removes an app that takes focus as the host closes the dialog", () => {
      closeDialog();
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    });

    it("guards a second prompt that reuses the dialog as it fades out", () => {
      const dialog = closeDialog();
      vi.advanceTimersByTime(80);
      dialog.innerHTML = "<input id='second'>";
      vi.advanceTimersByTime(200);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
      expect(active().id).toBe("second");
    });

    it("does not trust a Tab while the dialog is fading out", () => {
      closeDialog();
      key("keydown", "Tab");
      expect(skipped()).toBe(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    });

    it("does not trust a Tab once the dialog closed under the user", () => {
      closeDialog().remove();
      key("keydown", "Tab");
      expect(skipped()).toBe(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    });

    it("does not trust a Tab from a control below an open dialog", () => {
      click(field);
      openDialog("<button>OK</button>");
      key("keydown", "Tab");
      expect(skipped()).toBe(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    });

    it("trusts a Tab from the next control the user reaches", () => {
      closeDialog().remove();
      key("keydown", "Tab");
      vi.advanceTimersByTime(0);
      field.focus();
      key("keydown", "Tab");
      frameTakesFocus();
      expect(wasStopped()).toBe(false);
      expect(shielded()).toBe(false);
    });

    /** The user was in `field`, and the dialog returns focus there. */
    const returnToField = () => {
      closeDialog().remove();
      field.focus();
    };

    it("does not trust a Tab from where the dialog returned focus", () => {
      returnToField();
      key("keydown", "x"); // typing on does not make it their choice
      key("keydown", "Tab");
      expect(skipped()).toBe(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(true);
    });

    it("does not count a Tab within the dialog as leaving it", () => {
      const dialog = openDialog("<input>");
      dialog.querySelector("input")!.focus();
      key("keydown", "Tab");
      dialog.remove(); // before the guard looked for a dialog by itself
      field.focus();
      key("keydown", "Tab");
      expect(skipped()).toBe(true);
    });

    it.each([
      ["a host control", () => press(field)],
      ["the app", () => press(container)],
    ])("trusts Tab again once the user pressed %s", (_n, pressIt) => {
      returnToField();
      pressIt();
      vi.advanceTimersByTime(0);
      button.focus();
      key("keydown", "Tab");
      expect(skipped()).toBe(false);
    });

    it("changes how the frame is focused, and no other element", () => {
      uninstall();
      Reflect.deleteProperty(frame, "focus"); // as on a frame never guarded
      const native = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        "focus",
      )!;
      let focus = native.value;
      Object.defineProperty(HTMLElement.prototype, "focus", {
        configurable: true,
        get: () => focus,
        set: (next) => (focus = next), // as Storybook does
      });
      try {
        uninstall = installAppFocusGuard(container, onStopped);
        click(field);
        expect(document.activeElement).toBe(field);
        frame.focus();
        expect(document.activeElement).toBe(field);
      } finally {
        Object.defineProperty(HTMLElement.prototype, "focus", native);
      }
    });

    it.each([
      ["inside", 0],
      ["above", 1],
    ])("leaves an app alone in a dialog %s another", (_n, below) => {
      uninstall();
      const other = below ? openDialog("<button>Other</button>") : null;
      const own = openDialog("");
      own.append(container);
      uninstall = installAppFocusGuard(container, onStopped);
      appFocus();
      vi.advanceTimersByTime(200);
      expect(document.activeElement).toBe(frame);
      expect(shielded()).toBe(false);
      expect(other?.isConnected ?? true).toBe(true);
    });
  });

  describe("in a dialog of its own", () => {
    beforeEach(() => {
      uninstall();
      const dialog = document.createElement("section");
      dialog.setAttribute("aria-modal", "true");
      dialog.innerHTML = "<span tabindex='-1'></span>";
      dialog.append(container);
      document.body.append(dialog);
      dialog.querySelector("span")!.focus(); // where the dialog puts the user
      uninstall = installAppFocusGuard(container, onStopped);
    });

    it("has the first Tab skip the app, and later ones find it", () => {
      expect(skipped()).toBe(true);
      key("keydown", "a");
      vi.advanceTimersByTime(100);
      expect(skipped()).toBe(true);
      key("keydown", "Tab");
      expect(skipped()).toBe(true); // the browser moves focus now
      vi.advanceTimersByTime(0);
      expect(skipped()).toBe(false);
    });

    it("does not trust that Tab from a field below the dialog", () => {
      field.focus();
      key("keydown", "Tab");
      expect(skipped()).toBe(true);
    });

    describe("after that first Tab", () => {
      const tabFrom = (control: HTMLElement) => {
        key("keydown", "Tab");
        vi.advanceTimersByTime(0);
        control.focus();
        expect(skipped()).toBe(true);
        key("keydown", "Tab");
      };

      it("still skips the app from a field in a dialog below", () => {
        const below = document.createElement("section");
        below.setAttribute("aria-modal", "true");
        below.innerHTML = "<input>";
        document.body.prepend(below);
        tabFrom(below.querySelector("input")!);
        expect(skipped()).toBe(true);
        vi.advanceTimersByTime(0);
        expect(skipped()).toBe(true);
      });

      it("leads into the app from a control in its own dialog", () => {
        const close = document.createElement("button");
        container.before(close);
        tabFrom(close);
        expect(skipped()).toBe(false);
      });

      it("leads into the app from a control outside any dialog", () => {
        tabFrom(field);
        expect(skipped()).toBe(false);
      });
    });

    it("lets the app focus itself, and the user click it", () => {
      expect(shielded()).toBe(false);
      frameTakesFocus();
      vi.advanceTimersByTime(100);
      expect(wasStopped()).toBe(false);
    });
  });

  it("leaves an app outside a dialog in the tab order", () => {
    expect(skipped()).toBe(false);
  });

  it("does not count the button that opened the app", () => {
    uninstall();
    button.focus();
    uninstall = installAppFocusGuard(container, onStopped);
    frameTakesFocus();
    vi.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });
});
