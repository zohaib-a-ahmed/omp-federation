// The links between machines as a drawing: boxes and arrows where they fit, otherwise a list of the links. An arrow
// runs from the machine that dials SSH to the one that receives it. No I/O and no colors: each run of text says what
// it stands for, and the caller paints it. Machine names are ASCII, so a character is a column.

const DASHED = new Set(["paused", "off"]);
const WORD = "disconnected*".length; // the longest health word and its mark, so that nothing moves when one changes
const LINK = WORD + 6; // the shortest arrow that carries a health word
const COMFORT = 30; // the longest an arrow grows when there is room
const POINTER = "❯";
const PLAIN = {};

const other = (edge, name) => (edge.from === name ? edge.to : edge.from);
// A star marks a link that another machine reported.
const health = (edge) => (edge.source?.length ? `${edge.state}*` : edge.state);
const incident = (view, edge) => edge.from === view.selected || edge.to === view.selected;
const emphasis = (active) => (active ? { active: true } : { muted: true });
const linkStyle = (view, edge) => ({ state: edge.state, ...emphasis(incident(view, edge)) });
const nameStyle = (view, name) => ({ ...(name === view.selected && { active: true }), ...(name === view.self && { local: true }) });
const label = (view, name) => (name === view.self ? `● ${name}` : name);
const boxWidth = (view, name) => label(view, name).length + 6;
const horizontal = (edge) => (DASHED.has(edge.state) ? "╌" : "─");
const vertical = (edge) => (DASHED.has(edge.state) ? "╎" : "│");

/** `text` in at most `width` columns, keeping both of its ends. */
function cut(text, width) {
  if (text.length <= width) return text;
  const kept = Math.max(0, width - 1);
  return `${text.slice(0, Math.ceil(kept / 2))}…${text.slice(text.length - Math.floor(kept / 2))}`;
}

/**
 * `{ lines, total, offset }`: at most `height` lines of at most `width` columns, each an array of
 * `{ text, state?, active?, muted?, local? }`. `total` counts the rows before scrolling and `offset` is the first
 * one shown. `edges` are `{ from, to, state, source? }`, one per pair of machines, and join them all to `self`;
 * `source` names who reported a link that this machine does not see itself. Without an `offset`, a list that
 * scrolls has the first link of the selected machine in its middle.
 */
export function drawGraph({ self, edges, selected, width, height, offset }) {
  const view = { self, selected, width, height };
  // No drawing of the machines holds as many links as it has rows.
  const drawing = edges.length < height ? drawMachines(view, edges) : undefined;
  if (!drawing) return drawList(view, edges, offset);
  const lines = drawing.lines();
  return { lines, total: lines.length, offset: 0 };
}

/** A sparse grid, centred in the width that the drawing was given. */
class Canvas {
  rows = [];

  constructor(left) {
    this.left = left;
  }

  put(x, y, text, style = PLAIN) {
    const row = (this.rows[y] ??= []);
    for (let i = 0; i < text.length; i++) row[this.left + x + i] = { char: text[i], style };
  }

  lines() {
    return Array.from(this.rows, (row = []) => {
      const runs = [];
      let last;
      for (let x = 0; x < row.length; x++) {
        const { char, style } = row[x] ?? { char: " ", style: PLAIN };
        const run = runs.at(-1);
        if (run && ["state", "active", "muted", "local"].every((key) => style[key] === last[key])) run.text += char;
        else runs.push({ text: char, ...style });
        last = style;
      }
      return runs;
    });
  }
}

/** A canvas for a drawing of this size, or nothing when it does not fit. */
const canvas = (view, width, height) =>
  width <= view.width && height <= view.height ? new Canvas(Math.floor((view.width - width) / 2)) : undefined;

/** The box of a machine; the selected one has a double border and a pointer. */
function box(view, grid, x, y, name, width = boxWidth(view, name)) {
  const chosen = name === view.selected;
  const [topLeft, topRight, bottomLeft, bottomRight, flat, side] = chosen ? "╔╗╚╝═║" : "╭╮╰╯─│";
  const frame = emphasis(chosen);
  const text = label(view, name);
  grid.put(x, y, topLeft + flat.repeat(width - 2) + topRight, frame);
  grid.put(x, y + 1, side, frame);
  grid.put(x + 1, y + 1, chosen ? `${POINTER} ` : "  ", frame);
  grid.put(x + 3, y + 1, text, nameStyle(view, name));
  grid.put(x + 3 + text.length, y + 1, " ".repeat(width - 4 - text.length));
  grid.put(x + width - 1, y + 1, side, frame);
  grid.put(x, y + 2, bottomLeft + flat.repeat(width - 2) + bottomRight, frame);
}

/** A level arrow with the health of its link in the middle. */
function across(view, grid, x, y, length, edge, rightward) {
  const style = linkStyle(view, edge);
  const line = horizontal(edge).repeat(length - 1);
  const word = health(edge);
  grid.put(x, y, rightward ? `${line}▶` : `◀${line}`, style);
  grid.put(x + Math.floor((length - word.length - 2) / 2), y, ` ${word} `, style);
}

function drawMachines(view, edges) {
  if (edges.length === 0) {
    const grid = canvas(view, boxWidth(view, view.self), 3);
    if (grid) box(view, grid, 0, 0, view.self);
    return grid;
  }
  if (edges.length === 1) return drawPair(view, edges[0]);
  const names = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  if (names.size === 3 && edges.length === 3) return drawTriangle(view, edges);
  // A star: one machine is on every link.
  const [first, second] = edges;
  const hub = first.from === second.from || first.from === second.to ? first.from : first.to;
  if (!edges.every((edge) => edge.from === hub || edge.to === hub)) return undefined;
  return (
    (edges.length === 2 ? drawChain(view, hub, edges) : undefined) ??
    drawFan(view, hub, edges, true) ??
    drawFan(view, hub, edges, false)
  );
}

/** Two machines side by side, or one above the other when that is too wide. */
function drawPair(view, edge) {
  const from = boxWidth(view, edge.from);
  const to = boxWidth(view, edge.to);
  const gap = Math.min(COMFORT, view.width - from - to);
  const level = gap >= LINK ? canvas(view, from + gap + to, 3) : undefined;
  if (level) {
    box(view, level, 0, 0, edge.from);
    across(view, level, from, 1, gap, edge, true);
    box(view, level, from + gap, 0, edge.to);
    return level;
  }
  const centre = Math.floor(Math.max(from, to) / 2);
  const stacked = canvas(view, Math.max(from, to, centre + 2 + WORD), 8);
  if (stacked) {
    const style = linkStyle(view, edge);
    box(view, stacked, centre - Math.floor(from / 2), 0, edge.from);
    stacked.put(centre, 3, vertical(edge), style);
    stacked.put(centre + 2, 3, health(edge), style);
    stacked.put(centre, 4, "▼", style);
    box(view, stacked, centre - Math.floor(to / 2), 5, edge.to);
  }
  return stacked;
}

/** Two links in a row, pointing rightward where their directions allow it. */
function drawChain(view, hub, [first, second]) {
  const [left, right] = first.from === hub && second.to === hub ? [second, first] : [first, second];
  const start = other(left, hub);
  const end = other(right, hub);
  const [a, b, c] = [start, hub, end].map((name) => boxWidth(view, name));
  const gap = Math.min(COMFORT, Math.floor((view.width - a - b - c) / 2));
  if (gap < LINK) return undefined;
  const grid = canvas(view, a + b + c + 2 * gap, 3);
  if (!grid) return undefined;
  box(view, grid, 0, 0, start);
  across(view, grid, a, 1, gap, left, left.to === hub);
  box(view, grid, a + gap, 0, hub);
  across(view, grid, a + gap + b, 1, gap, right, right.to === end);
  box(view, grid, a + gap + b + gap, 0, end);
  return grid;
}

/** Three machines that all link to each other: one on top, two below. */
function drawTriangle(view, edges) {
  // On top: the machine that dials both others. When the links run in a circle, this one.
  const top = edges.find((edge) => edges.some((next) => next !== edge && next.from === edge.from))?.from ?? view.self;
  const base = edges.find((edge) => edge.from !== top && edge.to !== top);
  const legs = [base.from, base.to].map((name) =>
    edges.find((edge) => edge !== base && (edge.from === name || edge.to === name)),
  );
  const [a, b, c] = [base.from, top, base.to].map((name) => boxWidth(view, name));
  // A health word is centred on each leg and may stick out past a narrow box.
  const before = Math.max(0, Math.floor(WORD / 2) - Math.floor(a / 2));
  const after = Math.max(0, Math.ceil(WORD / 2) - Math.ceil(c / 2));
  const fixed = before + a + c + after;
  const least = Math.max(LINK, b + 6 - Math.ceil(a / 2) - Math.floor(c / 2));
  const gap = Math.max(least, Math.min(COMFORT, view.width - fixed));
  const grid = canvas(view, fixed + gap, 8);
  if (!grid) return undefined;

  const left = before + Math.floor(a / 2);
  const right = before + a + gap + Math.floor(c / 2);
  const x = Math.floor((left + right + 1 - b) / 2);
  box(view, grid, x, 0, top);
  box(view, grid, before, 5, base.from);
  box(view, grid, before + a + gap, 5, base.to);
  across(view, grid, before + a, 6, gap, base, true);

  for (const [index, edge] of legs.entries()) {
    const style = linkStyle(view, edge);
    const column = index === 0 ? left : right;
    const flat = horizontal(edge);
    const inward = edge.to === top;
    if (index === 0) {
      grid.put(column, 1, `┌${flat.repeat(x - column - 1)}`, style);
      if (inward) grid.put(x - 1, 1, "▶", style);
    } else {
      grid.put(x + b, 1, `${flat.repeat(column - x - b)}┐`, style);
      if (inward) grid.put(x + b, 1, "◀", style);
    }
    grid.put(column, 2, vertical(edge), style);
    grid.put(column - Math.floor(health(edge).length / 2), 3, health(edge), style);
    grid.put(column, 4, inward ? vertical(edge) : "▼", style);
  }
  return grid;
}

/** One machine on the left and the others down the right, in boxes or one to a row. */
function drawFan(view, hub, edges, boxed) {
  const names = edges.map((edge) => other(edge, hub));
  const hubWidth = boxWidth(view, hub);
  const trunk = hubWidth + 2;
  // A name without a box has its pointer and a space on either side of the arrow's end.
  const leafWidth = names.reduce((most, name) => Math.max(most, boxed ? boxWidth(view, name) : label(view, name).length + 3), 0);
  const length = Math.min(COMFORT, view.width - trunk - 1 - leafWidth);
  if (length < LINK) return undefined;
  const step = boxed ? 3 : 1;
  const grid = canvas(view, trunk + 1 + length + leafWidth, boxed ? 3 * edges.length : edges.length + 1);
  if (!grid) return undefined;

  const rows = edges.map((_, index) => index * step + 1);
  const hubRow = boxed ? Math.floor((3 * edges.length - 1) / 2) : 1;
  // The shared line is lit from the hub to the farthest lit branch on each side.
  const lit = rows.filter((_, index) => incident(view, edges[index]));
  const from = Math.min(hubRow, ...lit);
  const to = Math.max(hubRow, ...lit);
  box(view, grid, 0, hubRow - 1, hub);
  grid.put(hubWidth, hubRow, "──", emphasis(lit.length > 0));
  for (let y = rows[0]; y <= rows.at(-1); y++) {
    const branch = (y - 1) % step === 0;
    let join = "│";
    if (y === rows[0]) join = boxed ? "┌" : "┬";
    else if (y === rows.at(-1)) join = "└";
    else if (branch) join = y === hubRow ? "┼" : "├";
    else if (y === hubRow) join = "┤";
    grid.put(trunk, y, join, emphasis(lit.length > 0 && y >= from && y <= to));
  }
  for (const [index, edge] of edges.entries()) {
    const name = names[index];
    const x = trunk + 1 + length;
    across(view, grid, trunk + 1, rows[index], length, edge, edge.from === hub);
    if (boxed) box(view, grid, x, rows[index] - 1, name, leafWidth);
    else {
      grid.put(x, rows[index], name === view.selected ? `${POINTER} ` : "  ", emphasis(name === view.selected));
      grid.put(x + 2, rows[index], label(view, name), nameStyle(view, name));
    }
  }
  return grid;
}

/**
 * Every link in the given order, dialler first: on one row, or on two or three when the names need it. Only the
 * rows on screen are built.
 */
function drawList(view, edges, offset) {
  let from = 0;
  let to = 0;
  let chosen = -1;
  for (const [index, edge] of edges.entries()) {
    // The pointer stands before each name.
    from = Math.max(from, label(view, edge.from).length + 2);
    to = Math.max(to, label(view, edge.to).length + 2);
    if (chosen < 0 && incident(view, edge)) chosen = index;
  }
  const tail = 2 + WORD;
  const each = from + 5 + to + tail <= view.width ? 1 : Math.max(from, 6 + to + tail) <= view.width ? 2 : 3;
  const total = edges.length * each;
  const height = Math.max(0, view.height);
  const follow = chosen < 0 ? 0 : chosen * each - Math.max(0, Math.floor((height - each) / 2));
  const first = Math.max(0, Math.min(offset ?? follow, total - height));
  const lines = [];

  for (let row = first; row < Math.min(total, first + height); row++) {
    const edge = edges[Math.floor(row / each)];
    const part = row % each;
    const style = linkStyle(view, edge);
    const arrow = `${horizontal(edge).repeat(2)}▶`;
    const word = { text: health(edge), ...style };
    const machine = (name, room, pad = 0) => {
      const mark = label(view, name).slice(0, -name.length);
      return [
        { text: name === view.selected ? `${POINTER} ` : "  ", ...emphasis(name === view.selected) },
        { text: mark + cut(name, Math.max(1, room - 2 - mark.length)), ...nameStyle(view, name) },
        { text: " ".repeat(Math.max(0, pad - 2 - mark.length - name.length)) },
      ];
    };
    let runs;
    if (each === 1) {
      runs = [...machine(edge.from, from, from), { text: ` ${arrow} `, ...style }, ...machine(edge.to, to, to), { text: "  " }, word];
    } else if (part === 0) {
      runs = machine(edge.from, view.width);
    } else if (each === 2) {
      runs = [{ text: `  ${arrow} `, ...style }, ...machine(edge.to, to, to), { text: "  " }, word];
    } else if (part === 1) {
      runs = [{ text: `${arrow} `, ...style }, ...machine(edge.to, view.width - 4)];
    } else {
      runs = [{ text: "    " }, word];
    }
    lines.push(clip(runs, view.width));
  }
  return { lines, total, offset: first };
}

/** The runs that are not empty, cut off at `width` columns. */
function clip(runs, width) {
  const kept = [];
  let room = width;
  for (const run of runs) {
    const text = run.text.slice(0, Math.max(0, room));
    if (text) kept.push({ ...run, text });
    room -= text.length;
  }
  return kept;
}
