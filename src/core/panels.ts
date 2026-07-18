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

// Visible width of a string, ignoring ANSI escapes. (Mirrors pi-tui's
// visibleWidth closely enough for our layout; kept local so the core is pure.)
export function visibleLen(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

// Truncate to a visible width, adding an ellipsis if cut. ANSI-aware: it walks
// visible characters and preserves any escapes it passes.
export function truncateVisible(s: string, max: number): string {
  if (visibleLen(s) <= max) return s;
  if (max <= 1) return "…";
  let out = "";
  let vis = 0;
  let i = 0;
  while (i < s.length && vis < max - 1) {
    if (s[i] === "\x1b") {
      const m = s.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += s[i];
    vis++;
    i++;
  }
  return out + RESET + "…";
}

// Pad a visible string to exactly `width` with trailing spaces.
function padVisible(s: string, width: number): string {
  const pad = Math.max(0, width - visibleLen(s));
  return s + " ".repeat(pad);
}

export interface Panel {
  title: string;
  body: string[];
  color: Rgb;
}

// Render one panel as a bordered block of exactly `innerWidth` content columns
// (so the full block width is innerWidth + 2). Border + title are colored;
// body lines are passed through (they may carry their own color) and truncated
// to fit. If `bodyHeight` is given, the panel is padded/truncated to that many
// body rows so two side-by-side panels line up.
export function renderPanel(panel: Panel, innerWidth: number, bodyHeight?: number): string[] {
  const w = Math.max(4, innerWidth);
  const horiz = "─".repeat(w);

  const titleText = ` ${panel.title} `;
  const titleTrunc = truncateVisible(titleText, w);
  const titleFill = "─".repeat(Math.max(0, w - visibleLen(titleTrunc)));
  const top = fg(panel.color, `╭${titleTrunc}${titleFill}╮`);
  const bottom = fg(panel.color, `╰${horiz}╯`);
  const side = fg(panel.color, "│");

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
