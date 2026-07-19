// Pure. Renders two bordered, colored panels — a "status" panel (checkpoints)
// and a "logs" panel (live builder activity) — laid out side-by-side when the
// terminal is wide enough, stacked vertically when it's narrow. Output is an
// array of terminal lines with ANSI truecolor escapes and box-drawing borders.
//
// No pi dependency: this only produces strings. The shell hands the result to
// setWidget via a Component whose render(width) calls layoutPanels(width, ...).

// Truecolor foreground escape + reset. wrapTextWithAnsi/visibleWidth in pi-tui
// account for these when measuring width, so borders still align.
export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export const LILAC: Rgb = { r: 200, g: 170, b: 255 }; // status panel
export const TEAL: Rgb = { r: 90, g: 210, b: 200 }; // builder logs panel

const RESET = "\x1b[0m";

export function fg(color: Rgb, text: string): string {
  return `\x1b[38;2;${color.r};${color.g};${color.b}m${text}${RESET}`;
}

// Visible width of a string, ignoring ANSI escapes. Mirrors pi-tui's
// visibleWidth: SGR escapes are zero-width, and a character can occupy TWO
// terminal columns. pi crashes the whole TUI if any rendered line exceeds the
// terminal width, and body lines can carry arbitrary streamed model text
// (emoji, CJK) — so we must count wide characters as 2, or our padding/border
// math drifts and a "full-width" line spills one column over. Kept local so the
// core stays pure (no pi-tui import).
export function visibleLen(s: string): number {
  const plain = s.replace(/\x1b\[[0-9;]*m/g, "");
  let width = 0;
  for (const ch of plain) {
    width += charWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

// Terminal column width of a single code point: 0 for combining marks, 2 for
// wide/fullwidth ranges (CJK, Hangul, and the common emoji planes), 1
// otherwise. Approximates Unicode East_Asian_Width — enough to keep our layout
// from over-running the terminal; exactness isn't needed, only that we never
// UNDER-count (which is what spills a line past the edge).
function charWidth(cp: number): number {
  if (cp === 0) return 0;
  // Zero-width: combining marks, ZWJ/ZWNJ, variation selectors.
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    cp === 0x200d ||
    cp === 0x200c ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) {
    return 0;
  }
  // Wide / fullwidth ranges (subset that actually shows up in model output).
  if (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    // Emoji-presentation symbols that live BELOW the 0x1F300 plane and render as
    // TWO columns. Small local models sprinkle these through their reasoning
    // (✅ U+2705, ❌, ⚠️, ▶️, ⭐, …). Missing them undercounts the line width, so
    // a "full-width" panel row spills one column over and crashes pi's TUI (the
    // 201 > 200 crash). These are the Emoji_Presentation=Yes code points in the
    // Miscellaneous-Symbols / Dingbats / arrows-and-misc-technical area.
    cp === 0x203c || cp === 0x2049 || // ‼ ⁉
    cp === 0x2122 || cp === 0x2139 || // ™ ℹ
    (cp >= 0x2194 && cp <= 0x2199) || // arrows
    (cp >= 0x21a9 && cp <= 0x21aa) ||
    (cp >= 0x231a && cp <= 0x231b) || // ⌚ ⌛
    cp === 0x2328 || cp === 0x23cf ||
    (cp >= 0x23e9 && cp <= 0x23f3) || // media controls / clocks
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    cp === 0x24c2 ||
    (cp >= 0x25aa && cp <= 0x25ab) ||
    cp === 0x25b6 || cp === 0x25c0 ||
    (cp >= 0x25fb && cp <= 0x25fe) || // ◻ ◼ ◽ ◾
    (cp >= 0x2600 && cp <= 0x27bf) || // Misc Symbols + Dingbats (✅ ❌ ⚠ ⭐ ✔ ✨ …)
    cp === 0x2934 || cp === 0x2935 ||
    (cp >= 0x2b00 && cp <= 0x2bff) || // arrows / stars / geometric (⬅ ⭐ ⬛ …)
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals … symbols
    (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana … CJK compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compat ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compat forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji / symbols & pictographs
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Ext B+
  ) {
    return 2;
  }
  return 1;
}

// Truncate to a visible width, adding an ellipsis if cut. ANSI-aware (SGR
// escapes are preserved and count zero) and wide-char-aware (a CJK/emoji glyph
// costs 2 columns), so the result's visibleLen never exceeds `max` — the
// ellipsis reserves the final column. Iterates by code point so a surrogate
// pair (e.g. an emoji) is never split mid-character.
export function truncateVisible(s: string, max: number): string {
  if (visibleLen(s) <= max) return s;
  if (max <= 1) return "…";
  let out = "";
  let vis = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = s.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const w = charWidth(cp);
    if (vis + w > max - 1) break; // leave room for the ellipsis
    out += ch;
    vis += w;
    i += ch.length; // advance past the full code point (surrogate-safe)
  }
  return out + RESET + "…";
}

// Pad a visible string to exactly `width` with trailing spaces.
function padVisible(s: string, width: number): string {
  const pad = Math.max(0, width - visibleLen(s));
  return s + " ".repeat(pad);
}

export const YELLOW: Rgb = { r: 230, g: 200, b: 90 }; // reviewer panel

// A rough terminal background for dimming (blend toward it). Panels look right
// on the dark themes pi ships; exact value isn't critical since dimming just
// needs to visibly lower contrast.
const BG: Rgb = { r: 30, g: 34, b: 42 };

// Blend a color toward the background by `factor` (0 = unchanged, 1 = bg).
// Used to gray out panels whose agent is not currently active.
export function dim(color: Rgb, factor = 0.62): Rgb {
  const mix = (c: number, b: number) => Math.round(c + (b - c) * factor);
  return { r: mix(color.r, BG.r), g: mix(color.g, BG.g), b: mix(color.b, BG.b) };
}

export interface Panel {
  title: string;
  body: string[];
  color: Rgb;
  /** When false, the panel is rendered dimmed (its agent isn't running). When
   * omitted, treated as active (full color). */
  active?: boolean;
}

// The effective border/title color for a panel: dimmed when explicitly inactive.
function panelColor(p: Panel): Rgb {
  return p.active === false ? dim(p.color) : p.color;
}

// Render one panel as a bordered block of exactly `innerWidth` content columns
// (so the full block width is innerWidth + 2). Border + title are colored;
// body lines are passed through (they may carry their own color) and truncated
// to fit. If `bodyHeight` is given, the panel is padded/truncated to that many
// body rows so two side-by-side panels line up.
export function renderPanel(panel: Panel, innerWidth: number, bodyHeight?: number): string[] {
  const w = Math.max(4, innerWidth);
  const horiz = "─".repeat(w);
  const color = panelColor(panel); // dimmed when the agent isn't active

  const titleText = ` ${panel.title} `;
  const titleTrunc = truncateVisible(titleText, w);
  const titleFill = "─".repeat(Math.max(0, w - visibleLen(titleTrunc)));
  const top = fg(color, `╭${titleTrunc}${titleFill}╮`);
  const bottom = fg(color, `╰${horiz}╯`);
  const side = fg(color, "│");

  let body = panel.body.map((line) => padVisible(truncateVisible(line, w), w));
  if (bodyHeight !== undefined) {
    if (body.length > bodyHeight) body = body.slice(0, bodyHeight);
    while (body.length < bodyHeight) body.push(" ".repeat(w));
  }

  return [top, ...body.map((line) => `${side}${line}${side}`), bottom];
}

// Lay two panels side-by-side, separated by `gap` blank columns (justify-around
// feel: the gap sits between them, each taking ~half). Panels are height-matched
// to the taller of the two.
export function sideBySide(left: Panel, right: Panel, totalWidth: number, gap = 3): string[] {
  // Each panel gets (totalWidth - gap) / 2 outer columns; inner = outer - 2.
  const outer = Math.floor((totalWidth - gap) / 2);
  const innerWidth = Math.max(4, outer - 2);
  const height = Math.max(left.body.length, right.body.length);

  const l = renderPanel(left, innerWidth, height);
  const r = renderPanel(right, innerWidth, height);
  const spacer = " ".repeat(gap);

  const rows: string[] = [];
  for (let i = 0; i < Math.max(l.length, r.length); i++) {
    rows.push(`${l[i] ?? ""}${spacer}${r[i] ?? ""}`);
  }
  return rows;
}

// Stack two panels vertically, each full-width, with a blank line between.
export function stacked(left: Panel, right: Panel, totalWidth: number): string[] {
  const innerWidth = Math.max(4, totalWidth - 2);
  return [...renderPanel(left, innerWidth), "", ...renderPanel(right, innerWidth)];
}

// Choose layout by available width. Below the threshold, two half panels get
// too thin to read, so stack them.
export const SIDE_BY_SIDE_MIN_WIDTH = 76;

export function layoutPanels(status: Panel, logs: Panel, totalWidth: number): string[] {
  if (totalWidth >= SIDE_BY_SIDE_MIN_WIDTH) {
    return sideBySide(status, logs, totalWidth);
  }
  return stacked(status, logs, totalWidth);
}

// --- N-panel layout (orchestrator | builder | reviewer | …) ---

// Minimum inner columns a panel needs to stay readable. Below this per panel,
// we drop to fewer-across / stacked.
const MIN_PANEL_INNER = 22;

// Lay N panels in a single row, gap columns between each, height-matched to the
// tallest. Widths split evenly across the available space.
export function rowOfPanels(panels: Panel[], totalWidth: number, gap = 3): string[] {
  const n = panels.length;
  if (n === 0) return [];
  if (n === 1) return renderPanel(panels[0], Math.max(4, totalWidth - 2));

  const totalGap = gap * (n - 1);
  const outer = Math.floor((totalWidth - totalGap) / n);
  const innerWidth = Math.max(4, outer - 2);
  const height = Math.max(...panels.map((p) => p.body.length));

  const rendered = panels.map((p) => renderPanel(p, innerWidth, height));
  const spacer = " ".repeat(gap);
  const rowCount = Math.max(...rendered.map((r) => r.length));

  const rows: string[] = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push(rendered.map((r) => r[i] ?? "").join(spacer));
  }
  return rows;
}

// Stack all panels vertically, each full-width, blank line between.
export function stackAllPanels(panels: Panel[], totalWidth: number): string[] {
  const innerWidth = Math.max(4, totalWidth - 2);
  const out: string[] = [];
  panels.forEach((p, i) => {
    if (i > 0) out.push("");
    out.push(...renderPanel(p, innerWidth));
  });
  return out;
}

// Lay out N panels: one row if each panel would get at least MIN_PANEL_INNER
// inner columns; otherwise stack. (Keeps 3 narrow panels from becoming
// unreadable slivers on a small terminal.)
export function layoutAllPanels(panels: Panel[], totalWidth: number): string[] {
  const n = panels.length;
  if (n === 0) return [];
  const totalGap = 3 * (n - 1);
  const perPanelInner = Math.floor((totalWidth - totalGap) / n) - 2;
  if (perPanelInner >= MIN_PANEL_INNER) {
    return rowOfPanels(panels, totalWidth);
  }
  return stackAllPanels(panels, totalWidth);
}
