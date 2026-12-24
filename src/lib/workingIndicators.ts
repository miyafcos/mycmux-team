// Screen text that only a running turn draws.
export const WORKING_INDICATOR_PATTERNS: readonly RegExp[] = [
  /esc to interrupt/i,
  // Grok: "... 35s \u219343.9k [stop]" on its status row.
  /(?:\ds|\u2193\s*[\d.]+[km]?)\s+\[stop\]\s*$/i,
  // agy's footer. Lowercase with a wide gap, so Claude's "Esc to cancel \u00b7" dialogs do not match.
  /^esc to cancel {2,}\S/,
];
