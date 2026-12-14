import type { NightRect } from "./hanabiScene";

// Use the viewport of a scrolling transcript, not the individual virtual rows.
// Whole terminal surfaces are protected without inspecting a single byte of output.
const transcript = ".cmux-dashboard-chat, .cmux-archive-log";
const targets = `[data-hanabi-terminal-surface], .cmux-composer-shell, .input, ${transcript}, .message, .cmux-dashboard-msg,
  .agent-tab-live-strip, .agent-tab-conversation-question`;

// Live and archived full-tab conversations use the same centered column. A log
// can mount empty. Re-measure when the first row arrives, not on every output.
const tabLog = ".terminal-transcript-panel--tab :is(.cmux-archive-log, .cmux-dashboard-chat)";
const firstRow = ":scope > :is(.cmux-archive-row, .cmux-dashboard-msg)";
function readingWidth(node: Element, viewport: DOMRect, pending: WeakSet<Element>) {
  if (!node.matches(tabLog)) return viewport;
  const row = node.querySelector(firstRow)?.getBoundingClientRect();
  if (row && row.width > 0 && row.left >= viewport.left && row.right <= viewport.right) {
    pending.delete(node);
    return row;
  }
  pending.add(node);
  return viewport;
}

export function watchNightReading(root: Element, host: Element) {
  let dirty = true, observed = new Set<Element>(), rects: NightRect[] = [];
  let terminals: NightRect[] = [], text: NightRect[] = [];
  const pending = new WeakSet<Element>();
  const invalidate = () => { dirty = true; };
  const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(invalidate);
  const containsTarget = (node: Node) => node instanceof Element && (node.matches(targets) || !!node.querySelector(targets));
  const changes = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(records => {
    if (dirty) return;
    for (const record of records) {
      const target = record.target;
      if (record.type === "attributes") {
        if (containsTarget(target)) { invalidate(); break; }
      } else if (target instanceof Element && pending.has(target) && target.querySelector(firstRow)) {
        invalidate(); break;
      } else if (target instanceof Element && !target.closest(`[data-hanabi-terminal-surface], ${transcript}`)) {
        if ([...record.addedNodes, ...record.removedNodes].some(containsTarget)) { invalidate(); break; }
      }
    }
  });
  changes?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-hidden", "hidden", "data-terminal-pane-hidden"] });
  const onScroll = (event: Event) => {
    if (event.target instanceof Element && !event.target.closest(`[data-hanabi-terminal-surface], ${transcript}`)) invalidate();
  };
  root.addEventListener("scroll", onScroll, true);
  window.addEventListener("mycmux:workspace-visibility-change", invalidate);
  return {
    invalidate,
    get terminals(): readonly NightRect[] { return terminals; },
    get text(): readonly NightRect[] { return text; },
    read() {
      if (!dirty) return rects;
      const origin = host.getBoundingClientRect();
      const current = new Set<Element>();
      rects = []; terminals = []; text = [];
      for (const node of root.querySelectorAll(targets)) {
        if (node.matches(".message, .cmux-dashboard-msg") && node.closest(transcript)) continue;
        if (node.closest('[aria-hidden="true"], [hidden], [data-terminal-pane-hidden]')) continue;
        current.add(node);
        if (!observed.has(node)) resize?.observe(node);
        const r = node.getBoundingClientRect();
        if (!r.width || !r.height || r.right <= origin.left || r.left >= origin.right ||
          r.bottom <= origin.top || r.top >= origin.bottom || getComputedStyle(node).visibility === "hidden") continue;
        const band = readingWidth(node, r, pending);
        const rect = { left: band.left - origin.left, right: band.right - origin.left,
          top: r.top - origin.top, bottom: r.bottom - origin.top };
        rects.push(rect);
        if (node.hasAttribute("data-hanabi-terminal-surface")) terminals.push(rect);
        else text.push(rect);
      }
      for (const node of observed) if (!current.has(node)) resize?.unobserve(node);
      observed = current;
      dirty = false;
      return rects;
    },
    dispose() {
      changes?.disconnect();
      resize?.disconnect();
      root.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("mycmux:workspace-visibility-change", invalidate);
    },
  };
}
