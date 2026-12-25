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

/** jsdom has no pointer, so say whether it is over the app frame. */
const pointerOverApp = (over: boolean) => {
  frame.matches = (selector) => selector === ":hover" && over;
};

const shielded = () => frame.style.pointerEvents === "none";

const wasStopped = () => !frame.isConnected;

beforeEach(() => {
  jest.useFakeTimers();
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
    key("keydown", "Tab");
    key("keyup", "Tab");
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("does not let tabbing into a field excuse a theft from it", () => {
    button.focus();
    key("keydown", "Tab");
    field.focus();
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("releases the app when the focused field leaves the page", () => {
    field.focus();
    jest.runAllTicks();
    jest.advanceTimersByTime(0);
    // Some browsers announce no focusout for a removed element.
    const swallow = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusout", swallow, true);
    field.remove();
    window.removeEventListener("focusout", swallow, true);
    expect(shielded()).toBe(true);
    jest.advanceTimersByTime(50);
    expect(frame.style.pointerEvents).toBe("");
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
    ["text input", "<input>"],
    ["search input", '<input type="search">'],
    ["textarea", "<textarea></textarea>"],
    ["select", "<select></select>"],
  ])("ignores the pointer on the app while in a %s", (_name, html) => {
    document.body.insertAdjacentHTML("afterbegin", html);
    const element = document.body.firstElementChild as HTMLElement;
    click(element);
    expect(shielded()).toBe(true);
    pointerOverApp(true);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("treats a contenteditable element as a text field", () => {
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    editor.tabIndex = 0;
    // jsdom does not implement isContentEditable.
    Object.defineProperty(editor, "isContentEditable", { value: true });
    document.body.prepend(editor);
    click(editor);
    expect(shielded()).toBe(true);
  });

  it.each(["checkbox", "radio", "button", "file", "range"])(
    "leaves the app clickable after a click on a %s",
    (type) => {
      field.type = type;
      click(field);
      expect(shielded()).toBe(false);
      pointerOverApp(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(false);
    },
  );

  it("removes an app that takes focus from a button with the pointer elsewhere", () => {
    click(button);
    pointerOverApp(false);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("does not trust a resting pointer once the keyboard is in use", () => {
    button.focus(); // no press: reached by keyboard
    pointerOverApp(true);
    expect(shielded()).toBe(true);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("shields the app when a key is pressed in a clicked control", () => {
    click(button);
    key("keydown", "ArrowDown");
    expect(shielded()).toBe(true);
  });

  it("only excuses the Tab key, not any key", () => {
    field.focus();
    key("keydown", "a");
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("removes an app that never lets go when a field is clicked", () => {
    frame.focus();
    press(field); // Firefox: no focusin follows
    jest.advanceTimersByTime(0);
    expect(wasStopped()).toBe(true);
    expect(document.activeElement).toBe(field);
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

  it("protects the field of a clicked label", () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<label for="field">Secret</label>`,
    );
    press(document.querySelector("label")!);
    jest.advanceTimersByTime(0);
    expect(document.activeElement).toBe(field);
    expect(wasStopped()).toBe(false);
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
  ])(
    "lets the user enter the app after leaving a field for %s",
    (_n, leave) => {
      field.focus();
      leave();
      jest.advanceTimersByTime(0);
      expect(shielded()).toBe(false);
      pointerOverApp(true);
      frameTakesFocus();
      expect(wasStopped()).toBe(false);
    },
  );

  it("allows an app that focuses itself when a button opened it", () => {
    uninstall();
    button.focus();
    uninstall = installAppFocusGuard(container, onStopped);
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
