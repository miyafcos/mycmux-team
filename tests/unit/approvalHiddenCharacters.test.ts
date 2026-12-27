import { expect, it } from "vitest";
import { visibleApprovalText } from "../../src/lib/agentWireConversation";

it.each([0x00ad, 0x180e, 0x2028, 0x2029, 0x2061, 0x2062, 0x2063, 0x2064, 0x2065, 0x3164])(
  "shows the invisible character U+%i on an approval card", code => {
    const hex = code.toString(16).toUpperCase().padStart(4, "0");
    expect(visibleApprovalText(`rm${String.fromCodePoint(code)}x`)).toBe(`rm\\u{${hex}}x`);
  },
);
