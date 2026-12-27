import { useEffect, type RefObject } from "react";

const NAME = "conversation-search";
const ROWS = '[data-transcript-search-match="true"], .cmux-archive-search-active';

/** Paints the searched words inside the matching rows on screen, without touching their text, links or selection. */
export function useSearchWordHighlight(host: RefObject<HTMLElement | null>, query: string): void {
  useEffect(() => {
    const root = host.current;
    const needle = query.toLowerCase();
    if (!root || !needle || typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
    // One name for the whole window: each panel adds and removes only its own ranges.
    const all = CSS.highlights.get(NAME) ?? new Highlight();
    CSS.highlights.set(NAME, all);
    let own: Range[] = [];
    let frame = 0;
    const clear = () => { for (const range of own) all.delete(range); own = []; };
    const draw = () => {
      frame = 0;
      clear();
      for (const row of root.querySelectorAll(ROWS)) {
        const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          const text = node.nodeValue!.toLowerCase();
          if (text.length !== node.nodeValue!.length) continue;
          for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
            const range = new Range();
            range.setStart(node, at);
            range.setEnd(node, at + needle.length);
            own.push(range);
            all.add(range);
          }
        }
      }
    };
    // Rows mount and unmount while scrolling.
    const observer = new MutationObserver(() => { frame ||= requestAnimationFrame(draw); });
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-transcript-search-match"] });
    draw();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); clear(); };
  }, [host, query]);
}
