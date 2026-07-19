import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderPanel,
  sideBySide,
  stacked,
  layoutPanels,
  visibleLen,
  truncateVisible,
  fg,
  LILAC,
  TEAL,
  SIDE_BY_SIDE_MIN_WIDTH,
  type Panel,
} from "../src/core/panels.ts";

const status: Panel = { title: "status", color: LILAC, body: ["▶ core", "· shell"] };
const logs: Panel = { title: "builder", color: TEAL, body: ["builder: alive", "  ▶ write x.rs"] };

test("visibleLen ignores ANSI escapes", () => {
  assert.equal(visibleLen(fg(LILAC, "abc")), 3);
  assert.equal(visibleLen("plain"), 5);
});

test("truncateVisible cuts to the visible budget and adds an ellipsis", () => {
  const t = truncateVisible("hello world", 5);
  assert.ok(visibleLen(t) <= 5, `visible width ${visibleLen(t)} should be <= 5`);
  assert.ok(t.endsWith("…"), "truncated text ends with an ellipsis");
  assert.equal(truncateVisible("short", 10), "short"); // no change when it fits
});

test("visibleLen counts wide chars (CJK/emoji) as 2 columns", () => {
  // The pi TUI crashes if a rendered line exceeds the terminal width; a wide
  // glyph counted as 1 spills the padded line one column over. Count it as 2.
  assert.equal(visibleLen("中文"), 4); // two CJK ideographs
  assert.equal(visibleLen("a中b"), 4); // 1 + 2 + 1
  assert.equal(visibleLen("🚀"), 2); // emoji (surrogate pair, one glyph)
  assert.equal(visibleLen("é"), 1); // precomposed accent stays width 1
});

test("visibleLen: emoji-presentation symbols BELOW U+1F300 are width 2", () => {
  // These caused the live 201>200 crash: U+2705 ✅ (and its Dingbats/
  // Misc-Symbols neighbors) render as 2 columns in the terminal but were counted
  // as 1. Ground-truth widths — NOT compared against visibleLen itself, so a
  // regression in the width table actually fails here (the earlier tests were
  // self-referential and missed this).
  assert.equal(visibleLen("✅"), 2); // U+2705 — the exact crash character
  assert.equal(visibleLen("❌"), 2); // U+274C
  assert.equal(visibleLen("⚠"), 2); // U+26A0
  assert.equal(visibleLen("⭐"), 2); // U+2B50
  assert.equal(visibleLen("✔"), 2); // U+2714
  assert.equal(visibleLen("✨"), 2); // U+2728
  assert.equal(visibleLen("▶"), 2); // U+25B6
  // ASCII punctuation nearby must STAY width 1 (don't over-widen the world).
  assert.equal(visibleLen("-"), 1);
  assert.equal(visibleLen("`"), 1);
  assert.equal(visibleLen("*"), 1);
});

test("visibleLen: the exact crashing reviewer line measures wider now", () => {
  // The literal text from the crash log line 360. Undercounted by 3 (three ✅)
  // which pushed the assembled row to 201 columns.
  const s = "  - ✅ `list_boards` - ✅ `rename_board` - ✅ `add";
  assert.equal(visibleLen(s), 50); // 47 (buggy) + 3 = 50
});

test("truncateVisible never exceeds the budget even with wide chars", () => {
  // Budget 5, content all wide: must land at <= 5 including the ellipsis, and
  // must not split a surrogate pair.
  const t = truncateVisible("中文中文中文", 5);
  assert.ok(visibleLen(t) <= 5, `visible width ${visibleLen(t)} should be <= 5`);
  assert.ok(t.endsWith("…"));
  const e = truncateVisible("🚀🚀🚀🚀", 5);
  assert.ok(visibleLen(e) <= 5, `emoji width ${visibleLen(e)} should be <= 5`);
  // no lone surrogate left dangling before the ellipsis
  assert.ok(!/[\uD800-\uDBFF]…$/.test(e), "no split surrogate before the ellipsis");
});

test("renderPanel keeps a consistent border width when body has wide chars", () => {
  // This is the crash scenario: streamed model text with a CJK/emoji glyph in
  // the thinking region. Every line must still be exactly inner+2 columns.
  const wide: Panel = { title: "builder", color: TEAL, body: ["思考中… 🚀 building the parser now"] };
  const lines = renderPanel(wide, 20);
  const widths = lines.map(visibleLen);
  assert.ok(widths.every((w) => w === 22), `all lines inner+2=22, got ${widths.join(",")}`);
});

test("renderPanel draws a closed border of consistent width", () => {
  const lines = renderPanel(status, 20);
  const widths = lines.map(visibleLen);
  // Every line (top, body, bottom) has the same visible width: inner + 2.
  assert.ok(widths.every((w) => w === widths[0]));
  assert.equal(widths[0], 22);
  assert.match(lines[0], /╭/);
  assert.match(lines[0], /status/);
  assert.match(lines.at(-1)!, /╰.*╯/);
});

test("renderPanel colors the border with the panel color (ANSI present)", () => {
  const lines = renderPanel(status, 20);
  // lilac = 200;170;255
  assert.match(lines[0], /\x1b\[38;2;200;170;255m/);
});

test("renderPanel pads/truncates body to bodyHeight so panels align", () => {
  const short = renderPanel({ ...status, body: ["one"] }, 10, 3);
  // top + 3 body rows + bottom = 5
  assert.equal(short.length, 5);
  const tall = renderPanel({ ...status, body: ["a", "b", "c", "d", "e"] }, 10, 2);
  assert.equal(tall.length, 4); // top + 2 + bottom
});

test("sideBySide produces rows containing both panels' borders", () => {
  const rows = sideBySide(status, logs, 110);
  // Top row has both top-borders; each row is one visual line.
  assert.match(rows[0], /╭.*status.*╭.*builder/s);
  // A gap of spaces separates them.
  assert.ok(rows[0].includes("   "));
  // Both colors appear on the same row.
  assert.match(rows[0], /38;2;200;170;255/);
  assert.match(rows[0], /38;2;90;210;200/);
});

test("sideBySide height-matches the two panels (equal row count)", () => {
  const tallStatus: Panel = { ...status, body: ["a", "b", "c", "d"] };
  const rows = sideBySide(tallStatus, logs, 110);
  // top + 4 (max body) + bottom = 6 rows
  assert.equal(rows.length, 6);
});

test("stacked places status above logs with a blank separator", () => {
  const lines = stacked(status, logs, 64);
  const blankIdx = lines.findIndex((l) => l === "");
  assert.ok(blankIdx > 0 && blankIdx < lines.length - 1);
  const statusIdx = lines.findIndex((l) => l.includes("status"));
  const builderIdx = lines.findIndex((l) => l.includes("builder") && l.includes("╭"));
  assert.ok(statusIdx < builderIdx);
});

test("layoutPanels goes side-by-side when wide, stacked when narrow", () => {
  const wide = layoutPanels(status, logs, SIDE_BY_SIDE_MIN_WIDTH + 10);
  // Side-by-side: the top row contains BOTH titles.
  assert.match(wide[0], /status.*builder/s);

  const narrow = layoutPanels(status, logs, SIDE_BY_SIDE_MIN_WIDTH - 10);
  // Stacked: no single row has both titles.
  assert.ok(!narrow.some((l) => /status/.test(l) && /builder/.test(l)));
});

test("both context percentages render (orchestrator + builder)", async () => {
  const { renderWidgetPanels } = await import("../src/core/render.ts");
  const lines = renderWidgetPanels(
    {
      state: { kind: "builder_running", checkpointId: "core", attempt: 1, startedAtMs: 0 },
      checkpoints: [{ id: "core", goal: "", requirements: "", validation: [] }],
      outcomes: [{ id: "core", status: "active", attempts: 1 }],
      orchestratorPct: 34,
      activeRole: "builder",
      builder: { info: { alive: true, turn: 3, contextPct: 47 } },
    },
    1000,
    130,
  );
  const flat = lines.join("\n");
  assert.match(flat, /ctx 34%/); // orchestrator
  assert.match(flat, /ctx 47%/); // builder
});

test("reviewer panel ALWAYS renders (dimmed 'not running' until it has a slot)", async () => {
  const { renderWidgetPanels } = await import("../src/core/render.ts");
  const base = {
    state: { kind: "validating" as const, checkpointId: "core", attempt: 1 },
    checkpoints: [{ id: "core", goal: "", requirements: "", validation: [] }],
    outcomes: [{ id: "core", status: "active" as const, attempts: 1 }],
    activeRole: null,
    builder: { info: { alive: false } },
  };
  // Even with NO reviewer model, the panel shows as "not running".
  const without = renderWidgetPanels(base, 0, 160).join("\n");
  assert.match(without, /reviewer/);
  assert.match(without, /reviewer: not running/);

  // Once active, the reviewer panel is full yellow with its data.
  const withRev = renderWidgetPanels(
    { ...base, activeRole: "reviewer", reviewer: { info: { alive: true, contextPct: 12 } } },
    0,
    160,
  ).join("\n");
  assert.match(withRev, /reviewer: alive · ctx 12%/);
  assert.match(withRev, /230;200;90/); // YELLOW ansi = reviewer active (full color)
});

test("inactive agent panels are dimmed (active one keeps full color)", async () => {
  const { renderWidgetPanels } = await import("../src/core/render.ts");
  // builder active -> builder teal full (90;210;200), orchestrator dimmed
  const flat = renderWidgetPanels(
    {
      state: { kind: "builder_running", checkpointId: "core", attempt: 1, startedAtMs: 0 },
      checkpoints: [{ id: "core", goal: "", requirements: "", validation: [] }],
      outcomes: [],
      activeRole: "builder",
      builder: { info: { alive: true } },
    },
    0,
    130,
  ).join("\n");
  assert.match(flat, /90;210;200/); // builder full teal (active)
  assert.doesNotMatch(flat, /200;170;255/); // orchestrator NOT full lilac (it's dimmed)
});

test("no rendered line exceeds the requested total width", () => {
  for (const width of [60, 80, 110, 140]) {
    const rows = layoutPanels(status, logs, width);
    for (const row of rows) {
      assert.ok(visibleLen(row) <= width, `row width ${visibleLen(row)} > ${width}`);
    }
  }
});
