import { useId } from "react";
import type { CSSProperties, SVGProps } from "react";

import hermesMarkUrl from "../../assets/agents/hermes.webp";
import { ARTIFACT_MARK_COLORS } from "../../lib/tabMark";

type AgentIconProps = Omit<SVGProps<SVGSVGElement>, "height" | "width"> & {
  size?: number;
};

type AgentKindIconProps = {
  kind?: string | null;
  size?: number;
  chip?: boolean;
};

const iconProps = (size: number): SVGProps<SVGSVGElement> => ({
  "aria-hidden": true,
  focusable: "false",
  width: size,
  height: size,
  viewBox: "0 0 24 24",
});

export function ClaudeAgentIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <path fill={props.fill ?? "#d97757"} fillRule="evenodd" clipRule="evenodd" d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0v-3.1h3V5h17.998zM6 10.949h1.488V8.102H6zm10.51 0H18V8.102h-1.49z" />
    </svg>
  );
}

export function CodexAgentIcon({ size = 12, ...props }: AgentIconProps) {
  const gradientId = useId();
  return (
    <svg {...iconProps(size)} {...props}>
      <defs>
        <linearGradient id={gradientId} x1="12" x2="12" y1="3" y2="21" gradientUnits="userSpaceOnUse">
          <stop stopColor="#b1a7ff" />
          <stop offset="50%" stopColor="#7a9dff" />
          <stop offset="100%" stopColor="#3941ff" />
        </linearGradient>
      </defs>
      <path fill="#fff" d="M19.503 0H4.496A4.496 4.496 0 0 0 0 4.496v15.007A4.496 4.496 0 0 0 4.496 24h15.007A4.496 4.496 0 0 0 24 19.503V4.496A4.496 4.496 0 0 0 19.503 0" />
      <path fill={`url(#${gradientId})`} d="M9.064 3.344a4.6 4.6 0 0 1 2.285-.312q1.5.173 2.673 1.275.016.015.037.021a.1.1 0 0 0 .043 0 4.55 4.55 0 0 1 3.046.275l.047.022.116.057a4.58 4.58 0 0 1 2.188 2.399q.313.765.315 1.595a4.2 4.2 0 0 1-.134 1.223.12.12 0 0 0 .03.115q.89.91 1.183 2.17.433 2.138-.887 3.854l-.136.166a4.55 4.55 0 0 1-2.201 1.388.12.12 0 0 0-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838q-1.78-.009-3.157-1.302a.11.11 0 0 0-.105-.024c-.388.125-.78.143-1.204.138a4.44 4.44 0 0 1-1.945-.466 4.54 4.54 0 0 1-1.61-1.335c-.152-.202-.303-.392-.414-.617a6 6 0 0 1-.37-.961 4.6 4.6 0 0 1-.014-2.298.1.1 0 0 0 .006-.056.1.1 0 0 0-.027-.048 4.5 4.5 0 0 1-1.034-1.651 3.9 3.9 0 0 1-.251-1.192 5.2 5.2 0 0 1 .141-1.6Q3.659 7.92 5.086 6.97q.318-.212.601-.33a6 6 0 0 1 .646-.227.1.1 0 0 0 .065-.066 4.5 4.5 0 0 1 .829-1.615 4.54 4.54 0 0 1 1.837-1.388m3.482 10.565a.637.637 0 0 0 0 1.272h3.636a.637.637 0 1 0 0-1.272zM8.462 9.23a.637.637 0 0 0-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 1 0 1.095.649l1.454-2.455a.64.64 0 0 0 .005-.64z" />
    </svg>
  );
}

// Official Grok mark on a white plate, the same treatment the Codex icon uses so
// the black glyph stays readable in both themes.
export function GrokAgentIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4.5" fill="#fff" />
      <g transform="translate(2.4 2.4) scale(.8)">
        <path fill="#000" fillRule="evenodd" clipRule="evenodd" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
      </g>
    </svg>
  );
}

export function AntigravityAgentIcon({ size = 14 }: { size?: number }) {
  const gid = useId();
  const d = "M3 20.5 C8.5 19.5 9.5 6.5 12 6.5 C14.5 6.5 15.5 19.5 21 20.5";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={`${gid}-x`} x1="3" y1="12" x2="21" y2="12" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3087fa" />
          <stop offset="0.35" stopColor="#57b657" />
          <stop offset="0.6" stopColor="#f6863a" />
          <stop offset="0.8" stopColor="#e25652" />
          <stop offset="1" stopColor="#7b7bcc" />
        </linearGradient>
        <linearGradient id={`${gid}-y`} x1="12" y1="22" x2="12" y2="8" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3087fa" />
          <stop offset="0.45" stopColor="#3087fa" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={d} stroke={`url(#${gid}-x)`} strokeWidth="4.6" strokeLinecap="round" />
      <path d={d} stroke={`url(#${gid}-y)`} strokeWidth="4.6" strokeLinecap="round" />
    </svg>
  );
}

// Google's four-point spark. Antigravity ships its own mark (the arch above),
// so the web Gemini row cannot borrow it — the two products read as one brand
// otherwise. Drawn on the transparent ground the spark is designed for; its own
// gradient carries enough contrast for both themes.
export function GeminiAgentIcon({ size = 12, ...props }: AgentIconProps) {
  const gradientId = useId();
  return (
    <svg {...iconProps(size)} {...props}>
      <defs>
        <linearGradient id={gradientId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4285f4" />
          <stop offset="50%" stopColor="#9b72cb" />
          <stop offset="100%" stopColor="#d96570" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradientId})`}
        d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"
      />
    </svg>
  );
}

// The vendors' own marks, path data from lobe-icons (MIT; provenance in
// src/assets/agents/SOURCES.md). The one-colour ones sit on a white plate, as
// Grok does, so they read in a dark and in a light theme.
function PlatedMark({ d, size = 12, ...props }: AgentIconProps & { d: string }) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="5" fill="#fff" />
      <path transform="translate(3.4 3.4) scale(.717)" fill="#000" fillRule="evenodd" d={d} />
    </svg>
  );
}

const OPENAI_PATH = "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z";
const NOTEBOOKLM_PATH = "M11.999 3.14C5.372 3.14 0 8.588 0 15.312v5.828h2.212v-.58c0-2.728 2.178-4.938 4.866-4.938 2.688 0 4.866 2.21 4.866 4.937v.581h2.212v-.58c0-3.967-3.17-7.18-7.078-7.18a6.966 6.966 0 00-4.086 1.318C4.2 12.262 6.687 10.59 9.56 10.59c4.057 0 7.347 3.338 7.347 7.453v3.097h2.212v-3.097c0-5.355-4.28-9.698-9.56-9.698a9.438 9.438 0 00-6.217 2.332C4.984 7.528 8.244 5.383 12 5.383c5.406 0 9.788 4.446 9.788 9.93v5.827H24v-5.828C23.999 8.588 18.627 3.14 11.999 3.14z";
const CLAUDE_PATH = "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z";

export function ChatGptIcon(props: AgentIconProps) {
  return <PlatedMark d={OPENAI_PATH} {...props} />;
}

export function NotebookLmAgentIcon(props: AgentIconProps) {
  return <PlatedMark d={NOTEBOOKLM_PATH} {...props} />;
}

/** Claude.ai, which is not the Claude Code mark. */
export function ClaudeWebIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <path fill="#d97757" d={CLAUDE_PATH} />
    </svg>
  );
}

export function BrowserAgentIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <circle cx="12" cy="12" r="9" />
      <ellipse cx="12" cy="12" rx="4" ry="9" />
      <path d="M4 8h16" />
      <path d="M4 16h16" />
    </svg>
  );
}

// The official Hermes mark is an illustration, not a glyph: NousResearch ships
// it as raster art only (website/static/img/logo.png, the drawing its favicon.ico
// downscales), so the row carries a bundled 128px copy instead of a traced path.
// Provenance is recorded in src/assets/agents/SOURCES.md.
export function HermesAgentIcon({ size = 12 }: Pick<AgentIconProps, "size">) {
  return (
    <img
      src={hermesMarkUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      width={size}
      height={size}
      // The art is a white plate with its own black frame, so it keeps its
      // contrast in both themes; the corner radius only softens it into the chip.
      style={{ display: "block", borderRadius: Math.max(2, Math.round(size * 0.16)), flexShrink: 0 }}
    />
  );
}

export function OmpAgentIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="5" fill="#915ccf" />
      <path d="M5 8h14M8.5 8v9.5M15.5 8v7.5c0 1.4.6 2 2 2" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function HybridAgentIcon({ size = 12 }: Pick<AgentIconProps, "size">) {
  return <ClaudeAgentIcon size={size} fill="#7a9dff" />;
}

// Document glyphs use a solid plate and at least one pixel of ink at 12px.
export function HtmlArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.html.fg} />
      <path d="M10 4H6L2 12l4 8h4l-4-8ZM14 4h4l4 8-4 8h-4l4-8Z" fill="#fff" />
    </svg>
  );
}

export function MarkdownArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.markdown.fg} />
      <path d="M3 18V6l5 6 5-6v12M19 6v12m-3-3 3 3 3-3" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function TextArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.text.fg} />
      <path d="M6 6h12M6 10h12M6 14h12M6 18h7" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function PdfArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.pdf.fg} />
      <path d="M6 3h8l4 4v14H6ZM14 3v5h4M10 13h4M10 17h4" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function WordArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.word.fg} />
      <path d="M2 4h4l2 10 2-8h4l2 8 2-10h4l-4 16h-4l-2-8-2 8H6Z" fill="#fff" />
    </svg>
  );
}

export function ExcelArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.excel.fg} />
      <path d="M4 4h5l3 5 3-5h5l-5 8 5 8h-5l-3-5-3 5H4l5-8Z" fill="#fff" />
    </svg>
  );
}

export function PowerPointArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.powerpoint.fg} />
      <path d="M7 20V5h7a5 5 0 0 1 0 10H7" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function OfficeArtifactIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4" fill={ARTIFACT_MARK_COLORS.office.fg} />
      <path d="M4 4h5v5H4ZM15 4h5v5h-5ZM4 15h5v5H4ZM15 15h5v5h-5Z" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const chipStyles: Record<string, CSSProperties> = {
  html: { background: ARTIFACT_MARK_COLORS.html.bg, borderColor: ARTIFACT_MARK_COLORS.html.fg },
  markdown: { background: ARTIFACT_MARK_COLORS.markdown.bg, borderColor: ARTIFACT_MARK_COLORS.markdown.fg },
  text: { background: ARTIFACT_MARK_COLORS.text.bg, borderColor: ARTIFACT_MARK_COLORS.text.fg },
  pdf: { background: ARTIFACT_MARK_COLORS.pdf.bg, borderColor: ARTIFACT_MARK_COLORS.pdf.fg },
  word: { background: ARTIFACT_MARK_COLORS.word.bg, borderColor: ARTIFACT_MARK_COLORS.word.fg },
  excel: { background: ARTIFACT_MARK_COLORS.excel.bg, borderColor: ARTIFACT_MARK_COLORS.excel.fg },
  powerpoint: { background: ARTIFACT_MARK_COLORS.powerpoint.bg, borderColor: ARTIFACT_MARK_COLORS.powerpoint.fg },
  office: { background: ARTIFACT_MARK_COLORS.office.bg, borderColor: ARTIFACT_MARK_COLORS.office.fg },
  claude: { background: "rgba(217,119,87,.12)", borderColor: "rgba(217,119,87,.30)" },
  codex: { background: "rgba(122,157,255,.10)", borderColor: "rgba(122,157,255,.30)" },
  "claude-codex": { background: "rgba(122,157,255,.10)", borderColor: "rgba(122,157,255,.30)" },
  grok: { background: "rgba(243,139,168,.10)", borderColor: "rgba(243,139,168,.30)" },
  antigravity: { background: "rgba(66,133,244,.10)", borderColor: "rgba(66,133,244,.30)" },
  gemini: { background: "rgba(155,114,203,.12)", borderColor: "rgba(155,114,203,.30)" },
  notebooklm: { background: "rgba(66,133,244,.10)", borderColor: "rgba(66,133,244,.30)" },
  chatgpt: { background: "rgba(122,157,255,.10)", borderColor: "rgba(122,157,255,.30)" },
  "claude-web": { background: "rgba(217,119,87,.12)", borderColor: "rgba(217,119,87,.30)" },
  hermes: { background: "rgba(198,152,26,.12)", borderColor: "rgba(198,152,26,.32)" },
  omp: { background: "rgba(145,92,207,.12)", borderColor: "rgba(145,92,207,.32)" },
  cursor: { background: "rgba(184,196,212,.12)", borderColor: "rgba(184,196,212,.32)" },
};

export function CursorAgentIcon({ size = 12, ...props }: AgentIconProps) {
  return (
    <svg {...iconProps(size)} {...props}>
      <rect width="24" height="24" rx="4.5" fill="#fff" />
      <path d="M5 3 19 12 12 14 9 21Z" fill="#20252b" />
      <path d="M5 3 12 14 9 21Z" fill="#798696" />
    </svg>
  );
}

export function AgentKindIcon({ kind, size = 14, chip = true }: AgentKindIconProps) {
  if (kind === "shell") return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="3" width="16" height="14" rx="2" />
      <path d="m5 7 3 3-3 3m5 0h5" />
    </svg>
  );
  const Icon = kind === "claude"
    ? ClaudeAgentIcon
    : kind === "codex"
      ? CodexAgentIcon
      : kind === "claude-codex"
        ? HybridAgentIcon
        : kind === "grok"
          ? GrokAgentIcon
        : kind === "antigravity"
          ? AntigravityAgentIcon
        : kind === "gemini"
          ? GeminiAgentIcon
        : kind === "notebooklm"
          ? NotebookLmAgentIcon
        : kind === "chatgpt"
          ? ChatGptIcon
        : kind === "claude-web"
          ? ClaudeWebIcon
        : kind === "browser"
          ? BrowserAgentIcon
        : kind === "hermes"
          ? HermesAgentIcon
        : kind === "cursor"
          ? CursorAgentIcon
        : kind === "omp"
          ? OmpAgentIcon
        : kind === "html"
          ? HtmlArtifactIcon
        : kind === "markdown"
          ? MarkdownArtifactIcon
        : kind === "text"
          ? TextArtifactIcon
        : kind === "pdf"
          ? PdfArtifactIcon
        : kind === "word"
          ? WordArtifactIcon
        : kind === "excel"
          ? ExcelArtifactIcon
        : kind === "powerpoint"
          ? PowerPointArtifactIcon
        : kind === "office"
          ? OfficeArtifactIcon
          : null;

  if (!Icon) return null;
  if (!chip) return <Icon size={size} />;
  const chipStyle = chipStyles[kind ?? ""];

  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        boxSizing: "border-box",
        border: "1px solid transparent",
        borderRadius: 5,
        flexShrink: 0,
        lineHeight: 0,
        ...chipStyle,
      }}
    >
      <Icon size={Math.max(1, Math.round(size * 0.82))} />
    </span>
  );
}
