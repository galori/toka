import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installDiagnostics } from "./diagnostics";

const sent: Array<[string, string]>[] = [];
let stop: (() => void) | undefined;

beforeEach(() => {
  sent.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  stop?.();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function install() {
  stop = installDiagnostics((entries) => void sent.push(entries));
}

function flushed() {
  vi.advanceTimersByTime(2_000);
  return sent.flat();
}

test("logs a player key that no shortcut used, by name only", () => {
  install();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }));
  const entries = flushed();
  expect(entries).toContainEqual([
    "key-unused",
    expect.stringContaining("key=letter"),
  ]);
});

test("does not log a key that a shortcut handled", () => {
  install();
  window.addEventListener("keydown", (event) => event.preventDefault());
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "l", cancelable: true }),
  );
  expect(flushed().filter(([kind]) => kind.startsWith("key"))).toEqual([]);
});

test("never logs keys typed into a text field", () => {
  install();
  const input = document.createElement("input");
  document.body.append(input);
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", bubbles: true }),
  );
  expect(flushed()).toEqual([]);
});

test("logs focus changes", () => {
  install();
  window.dispatchEvent(new Event("blur"));
  expect(flushed()).toContainEqual(["window-blur", expect.any(String)]);
});

test("sends nothing when nothing happened", () => {
  install();
  expect(flushed()).toEqual([]);
});

test("reports a letter key only as a class and skips auto-repeat", () => {
  install();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "q" }));
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "q", repeat: true }),
  );
  const unused = flushed().filter(([kind]) => kind === "key-unused");
  expect(unused).toHaveLength(1);
  expect(unused[0][1]).toContain("key=letter");
  expect(unused[0][1]).not.toContain("key=q");
});

test("logs window fullscreen, which only shows up as a resize", () => {
  vi.stubGlobal("screen", { width: 1920, height: 1080 });
  Object.assign(window, { innerWidth: 1000, innerHeight: 700 });
  install();
  Object.assign(window, { innerWidth: 1920, innerHeight: 1080 });
  window.dispatchEvent(new Event("resize"));
  expect(flushed()).toContainEqual([
    "fullscreenchange",
    expect.stringContaining("fullscreen=true"),
  ]);
  vi.unstubAllGlobals();
});
