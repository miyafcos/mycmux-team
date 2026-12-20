// Only fixed categories cross IPC. Even a tag, role, class or data attribute
// can contain document or user data, so never forward the original string.
type ActiveControl =
  | "none" | "xterm" | "composer" | "searchbox" | "textbox" | "body" | "input"
  | "textarea" | "button" | "select" | "iframe" | "embed" | "editable" | "other";

function activeControl(element: Element | null): ActiveControl {
  if (!element) return "none";
  if (element.matches("textarea.xterm-helper-textarea")) return "xterm";
  if (element.matches("textarea.cmux-composer-field")) return "composer";
  if (element.matches('[role="searchbox"]')) return "searchbox";
  if (element.matches('[role="textbox"]')) return "textbox";
  switch (element.tagName) {
    case "BODY": return "body";
    case "INPUT": return "input";
    case "TEXTAREA": return "textarea";
    case "BUTTON": return "button";
    case "SELECT": return "select";
    case "IFRAME": return "iframe";
    case "EMBED": return "embed";
    default: return element instanceof HTMLElement && element.isContentEditable ? "editable" : "other";
  }
}

function emptyCounts() {
  return {
    keydown: 0, prevented: 0, synthetic: 0, docKeydown: 0,
    pointerdown: 0, beforeinput: 0, fieldClicks: 0, unfocusedFieldClicks: 0,
  };
}

function clickedActiveField(target: EventTarget | null): boolean {
  const active = document.activeElement;
  if (!(target instanceof Element) || !(active instanceof HTMLElement)) return false;
  if (active.matches("textarea.xterm-helper-textarea")) {
    return target === active || target.closest(".xterm")?.contains(active) === true;
  }
  if (!active.contains(target)) return false;
  if (active instanceof HTMLInputElement) {
    return ["text", "search", "url", "email", "tel", "number", "password"].includes(active.type);
  }
  return active instanceof HTMLTextAreaElement || active.isContentEditable;
}

// Installed before the application mounts. A window capture listener cannot
// see a later cancellation. Compare document capture too: ordinary xterm
// input stops bubbling, and forwarded Web shortcuts can target window alone.
export function observeRendererInput() {
  if (typeof window === "undefined" || !document.documentElement) return;
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let counts = emptyCounts();
  let composing = false;
  try {
    window.addEventListener("keydown", event => {
      counts.keydown++;
      if (event.defaultPrevented) counts.prevented++;
      if (!event.isTrusted) counts.synthetic++;
    }, options);
    document.addEventListener("keydown", () => { counts.docKeydown++; }, options);
    window.addEventListener("pointerdown", () => { counts.pointerdown++; }, options);
    window.addEventListener("click", event => {
      if (event.detail <= 0 || event.button !== 0 || !clickedActiveField(event.target)) return;
      counts.fieldClicks++;
      if (!document.hasFocus()) counts.unfocusedFieldClicks++;
    }, options);
    window.addEventListener("beforeinput", () => { counts.beforeinput++; }, options);
    window.addEventListener("compositionstart", () => { composing = true; }, options);
    window.addEventListener("compositionend", () => { composing = false; }, options);
  } catch {
    controller.abort();
    return;
  }

  return {
    take() {
      const interval = counts;
      counts = emptyCounts();
      try {
        return {
          ...interval,
          active: activeControl(document.activeElement),
          composing,
          grouping: document.documentElement.hasAttribute("data-cmux-grouping-drag"),
          bodyInert: document.body?.hasAttribute("inert") ?? false,
          modal: !!document.querySelector('[aria-modal="true"]'),
        };
      } catch {
        // A missing DOM snapshot must not suppress the watchdog heartbeat.
        return undefined;
      }
    },
    stop: () => controller.abort(),
  };
}
