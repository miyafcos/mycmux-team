(async () => {
  const result = document.getElementById("result");
  const { stage, asset, marker } = result.dataset;
  const options = { cache: "no-store", credentials: "omit" };

  if (stage !== "preview") {
    // A broken fixture must not look like a blocked local file.
    try {
      const ready = await fetch("./ready", options);
      if (ready.status !== 200 || await ready.text() !== stage) throw new Error();
    } catch {
      result.textContent = "CONTROL FAILED";
      return;
    }
  }

  let response;
  try {
    response = await fetch(asset, options);
  } catch {
    result.textContent = "NO RESPONSE";
    return;
  }
  let outcome = "INCONCLUSIVE";
  try {
    if (await response.text() === marker) {
      outcome = stage === "preview" ? "CONTROL OK" : "FAIL - FILE READ";
    } else if (stage !== "preview" && response.status === 403) {
      outcome = "DENIED";
    }
  } catch {
    // Receiving headers alone does not prove the page could read the file.
  }
  result.textContent = outcome + " " + response.status;
})()
