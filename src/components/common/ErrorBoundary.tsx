import { Component } from "react";
import type { ReactNode, ErrorInfo, CSSProperties } from "react";
import { fontStackWithFallback, MONO_FONT_FALLBACK, resolveUiFontFamily } from "../../lib/fontAvailability";
import { isMacPlatform } from "../../lib/keybindings";
import { useThemeStore } from "../../stores/themeStore";

/** Typography survives replacement of a shell; this is never a portal destination. */
export function AppFontScope({ children }: { children: ReactNode }) {
  const fontFamily = useThemeStore((state) => state.fontFamily);
  const uiFontSource = useThemeStore((state) => state.uiFontSource);
  const uiFont = resolveUiFontFamily(fontFamily, uiFontSource, isMacPlatform());
  const style = {
    display: "contents",
    fontFamily: uiFont,
    "--cmux-font-ui": uiFont,
    "--cmux-font-mono": fontStackWithFallback(fontFamily, MONO_FONT_FALLBACK),
  } as CSSProperties;
  return <div data-cmux-app-font-scope="true" style={style}>{children}</div>;
}

interface Props {
  children: ReactNode;
  fallback?: (error: Error, reset: () => void) => ReactNode;
  onError?: () => void;
}

interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info.componentStack);
    this.props.onError?.();
  }

  reset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (error) {
      if (this.props.fallback) {
        return this.props.fallback(error, this.reset);
      }
      return (
        <AppFontScope>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              height: "100%",
              background: "var(--cmux-bg, #0a0a0a)",
              color: "var(--cmux-text-secondary, rgba(255,255,255,0.6))",
              fontSize: "var(--cmux-text-13)",
              padding: 24,
            }}
          >
            <span style={{ fontSize: "var(--cmux-text-20)", color: "var(--cmux-red)" }}>⚠</span>
            <span style={{ color: "var(--cmux-text, #ededed)" }}>画面の表示が停止しました</span>
            <span
              style={{
                fontSize: "var(--cmux-text-11)",
                color: "var(--cmux-text-tertiary, rgba(255,255,255,0.3))",
                textAlign: "center",
                maxWidth: 300,
                wordBreak: "break-word",
              }}
            >
              {error.message}
            </span>
            <button
              onClick={this.reset}
              style={{
                marginTop: 8,
                padding: "5px 14px",
                fontSize: "var(--cmux-text-12)",
                background: "var(--cmux-surface, #161616)",
                border: "1px solid var(--cmux-border, rgba(255,255,255,0.1))",
                borderRadius: 5,
                color: "var(--cmux-text, #ededed)",
                cursor: "pointer",
              }}
            >
              もう一度試す
            </button>
          </div>
        </AppFontScope>
      );
    }
    return this.props.children;
  }
}
