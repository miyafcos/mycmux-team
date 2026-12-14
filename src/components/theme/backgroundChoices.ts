import type { KeyboardEvent } from "react";

/** Follow the visible catalog order even when the grid wraps. */
export function moveBackgroundChoice(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  const choices = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button[role="radio"], input[type="radio"]'));
  const index = choices.findIndex(choice => choice === document.activeElement);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case "ArrowRight": case "ArrowDown": next = (index + 1) % choices.length; break;
    case "ArrowLeft": case "ArrowUp": next = (index + choices.length - 1) % choices.length; break;
    case "Home": next = 0; break;
    case "End": next = choices.length - 1; break;
    default: return;
  }
  event.preventDefault();
  choices[next].focus();
  choices[next].click();
}
