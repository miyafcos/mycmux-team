// In a 600px child window with menu text at 150%, open the features tab
// with AI and idle time enabled. Only expand details, never change a setting.
(async () => {
  const screen = document.querySelector('[data-settings-tab-body="features"]');
  const card = screen?.querySelector(".cmux-set-features");
  const nextPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (!card || card.clientWidth > 344 || innerWidth > 600 ||
      parseFloat(getComputedStyle(card.querySelector(".cmux-set-name")).fontSize) < 19) {
    throw new Error("Open the features tab at minimum width with 150% menu text");
  }
  const open = async button => {
    if (!button || button.closest("[inert]")) throw new Error("Enable AI and choose an idle timeout");
    if (button.getAttribute("aria-expanded") !== "true") button.click();
    await nextPaint();
    if (button.getAttribute("aria-expanded") !== "true") throw new Error("Detail did not open");
  };
  await open(card.querySelector(".cmux-set-card:last-child .cmux-set-opener"));
  const cells = card.querySelectorAll("#cmux-memory-conditions td");
  if (cells.length !== 6 || [...cells].some(cell =>
    getComputedStyle(cell).display !== "block" || getComputedStyle(cell, "::before").content === "none"
  )) throw new Error("Missing stacked memory headings");
  const features = card.querySelectorAll("[data-ai-feature]");
  if (features.length !== 6) throw new Error("Missing feature");
  for (const row of features) {
    await open(row.querySelector(".cmux-set-opener"));
    const detail = row.querySelector("details");
    if (detail) detail.open = true;
    await nextPaint();
    const bounds = card.getBoundingClientRect();
    for (const node of [screen, card, ...card.querySelectorAll("*")]) {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !node.clientWidth) continue;
      if (node.scrollWidth > node.clientWidth + 1 ||
          (node !== screen && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1))) {
        throw new Error("Overflow in " + row.dataset.aiFeature + " at " + node.tagName + "." + node.className);
      }
    }
  }
  return { width: card.clientWidth, features: features.length, cells: cells.length };
})()
