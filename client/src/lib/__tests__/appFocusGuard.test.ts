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

const wasStopped = () => !frame.isConnected;

beforeEach(() => {
  jest.useFakeTimers();
  document.body.innerHTML = `
    <input id="field" type="password" />
    <button id="button">Open</button>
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

  it("removes an app that takes focus while a dialog is open", () => {
    button.focus();
    document.body.insertAdjacentHTML("beforeend", `<div role="dialog"></div>`);
    frameTakesFocus();
    expect(wasStopped()).toBe(true);
  });

  it("allows an app that is itself inside the dialog", () => {
    button.focus();
    container.setAttribute("role", "dialog");
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
  });

  it("allows focus arriving from a control that takes no text", () => {
    button.focus();
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
    expect(onStopped).not.toHaveBeenCalled();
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

  it("ignores the pointer on the app only while a text field is focused", () => {
    field.focus();
    expect(frame.style.pointerEvents).toBe("none");
    button.focus();
    expect(frame.style.pointerEvents).toBe("");
    field.focus();
    field.blur();
    jest.advanceTimersByTime(0);
    expect(frame.style.pointerEvents).toBe("");
    frameTakesFocus();
    expect(wasStopped()).toBe(false);
  });

  it("releases the app when the focused field leaves the page", () => {
    field.focus();
    field.remove();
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

  it("does nothing once uninstalled", () => {
    uninstall();
    field.focus();
    frameTakesFocus();
    jest.advanceTimersByTime(100);
    expect(wasStopped()).toBe(false);
  });
});
