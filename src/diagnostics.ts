// Timing and focus facts for "my key press was not received" reports. It
// records key names only for keys outside text fields, and only when no
// shortcut used them or the page was slow to run them; what is typed into a
// field is never recorded. Entries go to the app's diagnostics log in batches.

import { invoke } from "@tauri-apps/api/core";

type Entry = [kind: string, detail: string];
type Send = (entries: Entry[]) => void;

const FLUSH_MS = 2_000;
const LATE_KEY_MS = 150;
const DRIFT_CHECK_MS = 100;
const DRIFT_REPORT_MS = 200;
const MAX_QUEUED = 200;

function inTextField(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest("input, textarea, select, [contenteditable]") !== null
  );
}

function describeFocus(): string {
  const active = document.activeElement;
  const element =
    active instanceof Element
      ? `${active.tagName.toLowerCase()}${
          active.className ? `.${String(active.className).split(" ")[0]}` : ""
        }`
      : "none";
  return `hasFocus=${document.hasFocus()} active=${element} fullscreen=${
    document.fullscreenElement !== null
  }`;
}

export function installDiagnostics(send: Send): () => void {
  let queue: Entry[] = [];
  const add = (kind: string, detail: string) => {
    if (queue.length < MAX_QUEUED) queue.push([kind, detail]);
  };
  const flush = () => {
    if (queue.length === 0) return;
    const entries = queue;
    queue = [];
    send(entries);
  };

  // The capture listener notes when the key arrived. Shortcuts register after
  // this module does, so the verdict on whether one used the key waits until
  // every listener has run.
  const lateness = new WeakMap<Event, number>();
  const onKeyCapture = (event: KeyboardEvent) => {
    const late = performance.now() - event.timeStamp;
    // Synthetic events carry a clock that is not comparable; ignore those.
    lateness.set(event, late >= 0 && late < 600_000 ? late : 0);
  };
  const onKeyBubble = (event: KeyboardEvent) => {
    if (inTextField(event.target)) return;
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
    const late = lateness.get(event) ?? 0;
    const detail = `key=${event.key} lateMs=${Math.round(late)} ${describeFocus()}`;
    window.setTimeout(() => {
      if (late >= LATE_KEY_MS) add("key-late", detail);
      if (!event.defaultPrevented) add("key-unused", detail);
    }, 0);
  };

  let expected = performance.now() + DRIFT_CHECK_MS;
  const drift = window.setInterval(() => {
    const now = performance.now();
    const late = now - expected;
    expected = now + DRIFT_CHECK_MS;
    if (late >= DRIFT_REPORT_MS) add("page-lag", `${Math.round(late)} ms`);
  }, DRIFT_CHECK_MS);

  const focusEvents = ["focus", "blur"].map((name) => {
    const listener = () => add(`window-${name}`, describeFocus());
    window.addEventListener(name, listener);
    return [name, listener] as const;
  });
  const onFullscreen = () => add("fullscreenchange", describeFocus());
  const onVisibility = () => add("visibility", document.visibilityState);
  document.addEventListener("fullscreenchange", onFullscreen);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("keydown", onKeyCapture, true);
  window.addEventListener("keydown", onKeyBubble);
  const flushTimer = window.setInterval(flush, FLUSH_MS);

  return () => {
    window.clearInterval(drift);
    window.clearInterval(flushTimer);
    window.removeEventListener("keydown", onKeyCapture, true);
    window.removeEventListener("keydown", onKeyBubble);
    for (const [name, listener] of focusEvents)
      window.removeEventListener(name, listener);
    document.removeEventListener("fullscreenchange", onFullscreen);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function startDiagnostics(): () => void {
  return installDiagnostics((entries) => {
    void invoke("log_diagnostics", { entries }).catch(() => {});
  });
}
