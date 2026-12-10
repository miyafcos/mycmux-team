import { useCallback, useRef, type KeyboardEvent, type PointerEvent, type TouchEvent, type WheelEvent } from "react";

export function atTranscriptBottom(node: HTMLElement): boolean {
  // scrollTop can be fractional while the other two CSSOM measurements are integers.
  return node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
}

export function useTranscriptScrollIntent(setFollowing: (following: boolean) => void) {
  const previous = useRef<{ top: number; viewport: number; extent: number } | null>(null);
  const direction = useRef(0);
  const pointerY = useRef<number | null>(null);
  const touchY = useRef<number | null>(null);

  const rememberPosition = useCallback((node: HTMLElement) => {
    previous.current = { top: node.scrollTop, viewport: node.clientHeight, extent: node.scrollHeight };
    direction.current = 0;
  }, []);

  function input(node: HTMLElement, delta: number) {
    if (!delta) return;
    if (!previous.current) rememberPosition(node);
    direction.current = Math.sign(delta);
    if (delta < 0 || atTranscriptBottom(node)) setFollowing(delta > 0);
  }

  function readScroll(node: HTMLElement) {
    const last = previous.current;
    if (last?.top === node.scrollTop) return false; // Includes delayed events from our own positioning.
    // Some native scrollbars report pointerdown and scroll but no pointermove.
    const intent = direction.current || (pointerY.current !== null && last ? Math.sign(node.scrollTop - last.top) : 0);
    rememberPosition(node);
    // Native scrollbars and accessibility actions can deliver only a scroll.
    // A resize can also clamp the offset without any input.
    if (!intent && last?.viewport && (last.viewport !== node.clientHeight || last.extent !== node.scrollHeight)) return false;
    if (!atTranscriptBottom(node)) setFollowing(false);
    else if (intent > 0 || (!intent && (!last || node.scrollTop > last.top))) setFollowing(true);
    return true;
  }

  return {
    rememberPosition,
    readScroll,
    inputProps: {
      onWheel(event: WheelEvent<HTMLElement>) {
        if (!event.ctrlKey && !event.defaultPrevented) input(event.currentTarget, event.deltaY);
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.defaultPrevented || event.altKey || event.metaKey) return;
        const target = event.target as HTMLElement;
        if (target.closest("input,textarea,select,[contenteditable=true]")) return;
        switch (event.key) {
          case "ArrowUp": case "PageUp": case "Home": input(event.currentTarget, -1); break;
          case "ArrowDown": case "PageDown": case "End": input(event.currentTarget, 1); break;
          case " ":
            if (!target.closest("button,summary,a[href]")) input(event.currentTarget, event.shiftKey ? -1 : 1);
        }
      },
      onPointerDown(event: PointerEvent<HTMLElement>) {
        pointerY.current = null;
        const node = event.currentTarget;
        if (event.target !== node || event.button !== 0 || event.pointerType === "touch") return;
        const left = node.getBoundingClientRect().left + node.clientLeft;
        if (event.clientX < left || event.clientX >= left + node.clientWidth) pointerY.current = event.clientY;
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        if (!(event.buttons & 1)) { pointerY.current = null; return; }
        if (pointerY.current !== null) {
          input(event.currentTarget, event.clientY - pointerY.current);
          pointerY.current = event.clientY;
        }
      },
      onPointerUp() { pointerY.current = null; },
      onPointerCancel() { pointerY.current = null; },
      onTouchStart(event: TouchEvent<HTMLElement>) {
        touchY.current = event.touches.length === 1 ? event.touches[0].clientY : null;
      },
      onTouchMove(event: TouchEvent<HTMLElement>) {
        const y = event.touches.length === 1 ? event.touches[0].clientY : null;
        if (y !== null && touchY.current !== null) input(event.currentTarget, touchY.current - y);
        touchY.current = y;
      },
    },
  };
}
