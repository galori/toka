// Timing and focus facts for "my key press was not received" reports. It
// records a key's name only when it is a named key (Enter, PageDown, ...) and
// otherwise just its class (letter, digit, symbol), so nothing typed is
// recoverable; fields are skipped entirely. Entries go to the app's diagnostics log in batches.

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
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
    ) !== null
  );
}

// Toka goes fullscreen through the window, not the document, so the page is
// asked whether its window covers the screen as well.
function fullscreenState(): string {
  const document_ = Boolean(document.fullscreenElement);
  const window_ =
    window.innerWidth >= window.screen.width &&
    window.innerHeight >= window.screen.height;
  return `fullscreen=${document_ || window_}`;
}

function describeFocus(): string {
  const active = document.activeElement;
  const element =
    active instanceof Element
      ? `${active.tagName.toLowerCase()}${
          active.className ? `.${String(active.className).split(" ")[0]}` : ""
        }`
      : "none";
  return `hasFocus=${document.hasFocus()} active=${element} ${fullscreenState()}`;
}

// Letters, digits and symbols are reported as a class: a stray typing session
// must not be readable from the log. Shortcut letters are told apart by the
// unused/late verdict, not by which letter it was.
function keyClass(key: string): string {
  if (key.length > 1) return key;
  if (/^\p{L}$/u.test(key)) return "letter";
  if (/^\d$/.test(key)) return "digit";
  return key === " " ? "Space" : "symbol";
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
    unusedBudget = 20;
    send(entries);
  };

  // The capture listener notes when the key arrived. Shortcuts register after
  // this module does, so the verdict on whether one used the key waits until
  // every listener has run.
  // A few unused keys per flush say as much as hundreds.
  let unusedBudget = 20;
  const lateness = new WeakMap<Event, number>();
  const onKeyCapture = (event: KeyboardEvent) => {
    const late = performance.now() - event.timeStamp;
    // Synthetic events carry a clock that is not comparable; ignore those.
    lateness.set(event, late >= 0 && late < 600_000 ? late : 0);
  };
  const onKeyBubble = (event: KeyboardEvent) => {
    if (inTextField(event.target)) return;
    if (event.repeat) return;
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
    const late = lateness.get(event) ?? 0;
    const detail = `key=${keyClass(event.key)} lateMs=${Math.round(late)} ${describeFocus()}`;
    window.setTimeout(() => {
      if (late >= LATE_KEY_MS) add("key-late", detail);
      if (!event.defaultPrevented && unusedBudget > 0) {
        unusedBudget -= 1;
        add("key-unused", detail);
      }
    }, 0);
  };

  let expected = performance.now() + DRIFT_CHECK_MS;
  const drift = window.setInterval(() => {
    const now = performance.now();
    const late = now - expected;
    expected = now + DRIFT_CHECK_MS;
    // Hidden windows are throttled on purpose; that is not a stall.
    if (late >= DRIFT_REPORT_MS && document.visibilityState === "visible")
      add("page-lag", `${Math.round(late)} ms`);
  }, DRIFT_CHECK_MS);

  const focusEvents = ["focus", "blur"].map((name) => {
    const listener = () => add(`window-${name}`, describeFocus());
    window.addEventListener(name, listener);
    return [name, listener] as const;
  });
  const onFullscreen = () => add("fullscreenchange", describeFocus());
  // Window fullscreen shows up only as a resize.
  let wasFullscreen = fullscreenState();
  const onResize = () => {
    const now = fullscreenState();
    if (now === wasFullscreen) return;
    wasFullscreen = now;
    add("fullscreenchange", describeFocus());
  };
  window.addEventListener("resize", onResize);
  const onVisibility = () => {
    expected = performance.now() + DRIFT_CHECK_MS;
    add("visibility", document.visibilityState);
  };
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
    window.removeEventListener("resize", onResize);
    document.removeEventListener("fullscreenchange", onFullscreen);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function startDiagnostics(): () => void {
  return installDiagnostics((entries) => {
    void invoke("log_diagnostics", { entries }).catch(() => {});
  });
}
