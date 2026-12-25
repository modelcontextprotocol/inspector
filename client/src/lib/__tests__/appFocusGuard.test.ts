import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { installAppFocusGuard } from "../appFocusGuard";

let container: HTMLElement;
let frame: HTMLIFrameElement;
let field: HTMLInputElement;
let button: HTMLButtonElement;
let onStopped: jest.Mock<() => void>;
let uninstall: () => void;

const key = (type: "keydown" | "keyup", name: string) =>
  document.activeElement?.dispatchEvent(
    new KeyboardEvent(type, { key: name, bubbles: true }),
  );

/** The app frame taking focus, as the browser reports it to the host. */
const frameTakesFocus = () => {
  frame.focus();
  window.dispatchEvent(new Event("blur"));
};

/** Pressing a host element, without the focus that normally follows. */
const press = (element: Element) =>
  element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

/** The user clicks a control, and the browser focuses it. */
const click = (element: HTMLElement) => {
  press(element);
  element.focus();
  jest.advanceTimersByTime(0);
};

const shielded = () => frame.style.pointerEvents === "none";

const wasStopped = () => !frame.isConnected;

beforeEach(() => {
  jest.useFakeTimers();
  // jsdom does not implement it.
  jest.spyOn(window, "focus").mockImplementation(() => {});
  document.body.innerHTML = `
    <input id="field" type="password" />
    <button id="button">Open</button>
    <div id="panel" tabindex="0"></div>
    <div id="container"><iframe></iframe></div>`;
  container = document.getElementById("container")!;
  frame = container.querySelector("iframe")!;
  field = document.getElementById("field") as HTMLInputElement;
  button = document.getElementById("button") as HTMLButtonElement;
  onStopped = jest.fn<() => void>();
  uninstall = installAppFocusGuard(container, onStopped);
});

afterEach(() => {
  uninstall();
  jest.restoreAllMocks();
  jest.useRealTimers();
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
    frame.focus();
    jest.runAllTicks(); // the fake timers also fake queueMicrotask
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(field);
  });

  it("catches focus taken while the window is in the background", () => {
    field.focus();
    // Settle what focusing the field queued, so only the timer is left.
    jest.runAllTicks();
    jest.advanceTimersByTime(0);
    // A background window announces neither a blur nor a focusout.
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    frame.focus();
    window.removeEventListener("focusout", swallow, true);
    expect(wasStopped()).toBe(false);
    jest.advanceTimersByTime(50);
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(field);
  });

  it("allows the user to Tab from a text field into the app", () => {
    field.focus();
    key("keydown", "Tab");
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
  });

  it("does not let an earlier Tab press excuse a later theft", () => {
    field.focus();
    key("keydown", "Tab"); // released in another window: no keyup
    jest.advanceTimersByTime(0);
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
    jest.runAllTicks();
    jest.advanceTimersByTime(0);
    key("keydown", "Tab");
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    frame.focus();
    window.removeEventListener("focusout", swallow, true);
    jest.advanceTimersByTime(50);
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
    jest.advanceTimersByTime(50);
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
    jest.advanceTimersByTime(50);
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
    jest.advanceTimersByTime(0);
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
    frame.focus();
    press(field);
    // Firefox reports both of these while the frame still counts as focused.
    frame.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    window.dispatchEvent(new Event("focus"));
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
    jest.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it("does not take the frame losing focus for the app gaining it", () => {
    field.focus();
    jest.runAllTicks();
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    frame.focus();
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
    const focus = jest.spyOn(field, "focus").mockImplementation(() => {});
    press(field);
    jest.advanceTimersByTime(0);
    expect(focus).toHaveBeenCalled();
    expect(wasStopped()).toBe(true);
  });

  it("focuses a clicked control the browser does not, and keeps the app", () => {
    press(button); // Safari does not focus buttons
    jest.advanceTimersByTime(0);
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
    frame.focus();
    document
      .querySelector(tag)!
      .dispatchEvent(
        Object.assign(
          new MouseEvent(type, { bubbles: true, cancelable: true, button: b }),
          type === "pointerdown" ? { pointerType: "mouse" } : {},
        ),
      );
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(document.body);
    expect(shielded()).toBe(true);
    jest.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  describe("after a right-click on a tab, which cancels it", () => {
    const pressTab = (init: MouseEventInit) => {
      button.addEventListener("mousedown", (e) => e.preventDefault());
      frame.focus();
      button.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
      jest.advanceTimersByTime(0);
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
    frame.focus();
    // WebKit: only focusing the window moves focus at once.
    const blur = frame.blur.bind(frame);
    frame.blur = () => {};
    jest.mocked(window.focus).mockImplementation(blur);
    button.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 2,
      }),
    );
    jest.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it("focuses a clicked control that cancels the press", () => {
    button.addEventListener("mousedown", (e) => e.preventDefault());
    frame.focus();
    button.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(button);
    expect(wasStopped()).toBe(false);
  });

  it("focuses a right-clicked button that does not cancel the press", () => {
    frame.focus();
    button.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 2 }),
    );
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(button);
    expect(wasStopped()).toBe(false);
  });

  it("returns focus to the field of a pressed label", () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<label for="field">Secret</label>`,
    );
    press(document.querySelector("label")!);
    jest.advanceTimersByTime(0);
    frameTakesFocus();
    expect(document.activeElement).toBe(field);
  });

  it("checks as soon as a click was handled", () => {
    field.focus();
    jest.runAllTicks();
    jest.advanceTimersByTime(0);
    const swallow = (e: Event) => e.stopImmediatePropagation();
    document.body.click();
    window.addEventListener("focusout", swallow, true);
    frame.focus();
    window.removeEventListener("focusout", swallow, true);
    expect(wasStopped()).toBe(false);
    jest.advanceTimersByTime(0);
    expect(wasStopped()).toBe(true);
  });

  it("focuses a right-clicked field, where the user may paste", () => {
    frame.focus();
    field.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 2 }),
    );
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
  });

  it("ignores a press on a disabled control or on blank space", () => {
    button.disabled = true;
    press(button);
    press(document.getElementById("panel")!);
    jest.advanceTimersByTime(0);
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
  });

  it("leaves focus alone when a press puts it on another host element", () => {
    field.focus();
    press(button); // for example an option that keeps focus in its text field
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
    expect(wasStopped()).toBe(false);
  });

  it.each([
    ["nothing", () => field.blur()],
    ["a focusable panel", () => document.getElementById("panel")!.focus()],
  ])("still guards after the user leaves a field for %s", (_n, leave) => {
    field.focus();
    leave();
    jest.advanceTimersByTime(50);
    expect(shielded()).toBe(true);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("lets the user into the app once they click it", () => {
    click(field);
    press(container); // the shielded frame lets the click through to this
    expect(shielded()).toBe(false);
    frameTakesFocus();
    jest.advanceTimersByTime(50);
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
    jest.advanceTimersByTime(50);
    expect(wasStopped()).toBe(false);
  });

  it.each([
    ["the tab is shown again", () => document],
    ["the window regains focus", () => window],
  ])("checks at once when %s", (name, target) => {
    field.focus();
    jest.runAllTicks();
    jest.advanceTimersByTime(0);
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    frame.focus();
    window.removeEventListener("focusout", swallow, true);
    target().dispatchEvent(
      new Event(name.startsWith("the tab") ? "visibilitychange" : "focus"),
    );
    expect(wasStopped()).toBe(true);
  });

  it("does nothing once uninstalled", () => {
    field.focus();
    jest.runAllTicks();
    jest.advanceTimersByTime(0);
    uninstall();
    expect(jest.getTimerCount()).toBe(0);
    frameTakesFocus();
    press(field);
    jest.advanceTimersByTime(100);
    expect(wasStopped()).toBe(false);
  });
});
