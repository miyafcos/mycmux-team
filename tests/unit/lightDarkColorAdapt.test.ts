import { afterEach, describe, expect, it } from "vitest";
import {
  LightDarkColorAdapt,
  LightDarkColorAdaptController,
  shouldAdaptLightColors,
  shouldAdaptLightColorsForPane,
} from "../../src/lib/lightDarkColorAdapt";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { VT_SCAN_VECTORS } from "./vtScanVectors";

describe("LightDarkColorAdapt", () => {
  it("inverts truecolor lightness while retaining hue and saturation", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[38;2;32;33;36mtext")).toBe("\u001b[38;2;219;220;223mtext");
  });

  it("inverts the 256-color grayscale ramp without changing its representation", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[48;5;254m")).toBe("\u001b[48;5;233m");
  });

  it("rewrites only color fields in a compound SGR sequence", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[1;38;2;32;33;36;48;5;254m")).toBe(
      "\u001b[1;38;2;219;220;223;48;5;233m",
    );
  });

  it("converts 256-color cube values to inverted truecolor", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[38;5;110m")).toBe("\u001b[38;2;51;102;153m");
  });

  it("keeps a saturated blue recognizable after its lightness is inverted", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[38;2;66;133;244m")).toBe("\u001b[38;2;11;78;189m");
  });

  it("leaves ANSI, default, and non-color SGR parameters unchanged", () => {
    const adapter = new LightDarkColorAdapt();
    const source = "\u001b[1;30;37;90;97;39;49m";
    expect(adapter.transform(source)).toBe(source);
  });

  it("holds a split SGR sequence until the following chunk", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[38;2;3")).toBe("");
    expect(adapter.transform("2;33;36mテキスト")).toBe("\u001b[38;2;219;220;223mテキスト");
  });

  it("drops a pending escape sequence when reset", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[38;2;3")).toBe("");
    adapter.reset();
    expect(adapter.transform("2;33;36m")).toBe("2;33;36m");
  });

  it("hands back the pending escape sequence when flushed", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b[38;2;3")).toBe("");
    expect(adapter.flushPending()).toBe("\u001b[38;2;3");
    expect(adapter.flushPending()).toBe("");
    expect(adapter.transform("2;33;36m")).toBe("2;33;36m");
  });

  it("passes SGR-free chunks through unchanged", () => {
    const adapter = new LightDarkColorAdapt();
    const source = "plain テキスト\r\n";
    expect(adapter.transform(source)).toBe(source);
  });

  it("passes non-SGR escape sequences through unchanged across a boundary", () => {
    const adapter = new LightDarkColorAdapt();
    expect(adapter.transform("\u001b]0;title")).toBe("");
    expect(adapter.transform("\u0007text")).toBe("\u001b]0;title\u0007text");
  });

  it("handles a one-megabyte chunk", () => {
    const adapter = new LightDarkColorAdapt();
    const source = "x".repeat(1024 * 1024);
    expect(adapter.transform(source)).toBe(source);
  });
});

describe("a pane agy was started in", () => {
  const configured = ["agy"];
  const adapts = (launchTarget?: string) =>
    shouldAdaptLightColorsForPane("bash", "node", configured, { sessionId: "agy-pane", launchTarget });

  afterEach(() => usePaneMetadataStore.setState({ volatileMetadata: {} }));

  it("keeps adapting while the title names a child of agy", () => {
    for (const target of ["agy", "gemini", "antigravity"]) expect(adapts(target)).toBe(true);
    expect(adapts("codex")).toBe(false);
    expect(adapts(undefined)).toBe(false);
  });

  it("follows the observed CLI over the launch target", () => {
    usePaneMetadataStore.getState().setLiveAgent("agy-pane", "antigravity", true);
    expect(adapts(undefined)).toBe(true);
    usePaneMetadataStore.getState().setLiveAgent("agy-pane", "claude", true);
    expect(adapts("agy")).toBe(false);
  });

  it("stops adapting once agy has exited to the shell", () => {
    usePaneMetadataStore.getState().setLiveAgent("agy-pane", null, false);
    expect(adapts("agy")).toBe(true);
    usePaneMetadataStore.getState().setLiveAgent("agy-pane", null, true);
    expect(adapts("agy")).toBe(false);
  });

  it("adapts from the start, and again after the pane is attached to another window", () => {
    // A new or adopted PTY is alive before anything has looked at what it runs.
    const unobserved = () => usePaneMetadataStore.setState(state => ({ volatileMetadata: { ...state.volatileMetadata,
      "agy-pane": { liveAgentKind: null, ptyAlive: true, liveAgentObservationKnown: false } } }));
    unobserved();
    expect(adapts("agy")).toBe(true);
    expect(adapts(undefined)).toBe(false);
    usePaneMetadataStore.getState().setLiveAgent("agy-pane", "antigravity", true);
    unobserved();
    expect(adapts("agy")).toBe(true);
  });

  it("stays off when the user removed agy from the setting", () => {
    expect(shouldAdaptLightColorsForPane("bash", "node", [], { sessionId: "agy-pane", launchTarget: "agy" })).toBe(false);
  });
});

describe("shouldAdaptLightColors", () => {
  it("matches the configured command by executable name only", () => {
    expect(shouldAdaptLightColors("C:\\tools\\agy.exe", ["agy"])).toBe(true);
    expect(shouldAdaptLightColors("other", ["agy"])).toBe(false);
  });

  it("enables process-title matches alongside the launch command", () => {
    expect(shouldAdaptLightColorsForPane("bash", "agy", ["agy"])).toBe(true);
    expect(shouldAdaptLightColorsForPane("bash", "bash", ["agy"])).toBe(false);
    expect(shouldAdaptLightColorsForPane("agy", "bash", ["agy"])).toBe(true);
  });
});

describe("sequence boundary agreement with vtScanVectors", () => {
  it("holds each shared-vector sequence until its terminator", () => {
    for (const vector of VT_SCAN_VECTORS) {
      for (const [start, end] of vector.sequences) {
        const adapter = new LightDarkColorAdapt();
        const held = adapter.transform(vector.input.slice(0, end - 1));
        expect(held, vector.name).toBe(vector.input.slice(0, start));
        const rest = adapter.transform(vector.input.slice(end - 1));
        const full = new LightDarkColorAdapt().transform(vector.input);
        expect(held + rest, vector.name).toBe(full);
      }
    }
  });
});

describe("LightDarkColorAdaptController", () => {
  // Eligibility is decided per chunk from the pane's process title, which the
  // Rust monitor polls every 10 seconds, so it flips whenever the adapted CLI
  // spawns a child - in the middle of a sequence as often as not. This suite
  // used to assert that the held bytes were dropped there. They were not
  // dropped harmlessly: the tail reached the terminal alone and rendered as
  // literal text ("2;33;36m") until the TUI repainted over it, which is the
  // flash-and-reload agy panes showed (2026-09-03).
  it("carries the held sequence across an eligibility change instead of dropping it", () => {
    const adapter = new LightDarkColorAdaptController();
    const configuredCommands = ["agy"];
    expect(adapter.transform("\u001b[38;2;3", shouldAdaptLightColorsForPane("bash", "agy", configuredCommands))).toBe("");
    expect(adapter.transform("2;33;36m", shouldAdaptLightColorsForPane("bash", "bash", configuredCommands))).toBe("\u001b[38;2;32;33;36m");
    expect(adapter.transform("\u001b[38;2;32;33;36m", shouldAdaptLightColorsForPane("bash", "agy", configuredCommands))).toBe("\u001b[38;2;219;220;223m");
  });

  it("loses no bytes when eligibility flips off mid-sequence", () => {
    for (const vector of VT_SCAN_VECTORS) {
      for (const [, end] of vector.sequences) {
        const controller = new LightDarkColorAdaptController();
        const held = controller.transform(vector.input.slice(0, end - 1), true);
        const rest = controller.transform(vector.input.slice(end - 1), false);
        expect(held + rest, vector.name).toBe(vector.input);
      }
    }
  });
});
