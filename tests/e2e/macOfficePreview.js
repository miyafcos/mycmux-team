(async () => {
  const frames = document.querySelectorAll(
    'iframe[title$="/preview-sample.xlsx"], iframe[title$="/preview-sample.pptx"]',
  );
  return Promise.all(Array.from(frames, async (frame) => {
    const result = {
      kind: frame.title.endsWith(".xlsx") ? "xlsx" : "pptx",
      view: frame.hasAttribute("data-browser-pane-tab-id") ? "tab" : "dashboard",
      status: null,
      hasMarker: false,
    };
    try {
      const url = new URL(frame.src);
      if (url.protocol !== "asset:" || url.hostname !== "localhost" ||
          !/\/sessions\/[^/]+\/artifacts\/previews\/[^/]+\.office\.preview\.html$/.test(decodeURIComponent(url.pathname))) {
        return result;
      }
      const response = await fetch(frame.src, { cache: "no-store" });
      result.status = response.status;
      if (response.status === 200) {
        const page = new DOMParser().parseFromString(await response.text(), "text/html");
        const body = page.querySelector("main.office-preview");
        result.hasMarker = !!body?.textContent.includes("OfficeSample42");
      }
    } catch {
      // A failed request is not evidence of a scope denial.
    }
    return result;
  }));
})()
