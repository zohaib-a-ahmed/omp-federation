import assert from "node:assert/strict";
import { test } from "node:test";
import { drawGraph } from "../src/graph.mjs";

const link = (from, to, state = "connected") => ({ from, to, state });
const draw = (edges, over = {}) => drawGraph({ self: "laptop", selected: "laptop", edges, width: 72, height: 15, ...over });
const text = ({ lines }) => lines.map((runs) => runs.map((run) => run.text).join("")).join("\n");
const runs = ({ lines }) => lines.flat();

const triangle = [link("laptop", "desktop"), link("laptop", "server", "retrying"), link("desktop", "server", "paused")];
const star = (count) => Array.from({ length: count }, (_, i) => link("laptop", `node${i}`));
const long = "a".repeat(31);

test("a pair is two boxes with the arrow from the dialler to the receiver", () => {
  for (const [from, to] of [["laptop", "server"], ["server", "laptop"]]) {
    const drawing = draw([link(from, to)]);
    assert.equal(drawing.total, 3);
    assert.match(text(drawing).split("\n")[1], new RegExp(`${from}.*─ connected ─+▶.*${to}`));
  }
  const stacked = text(draw([link("server", "laptop", "off")], { width: 24 })).split("\n");
  assert.match(stacked[1], /server/);
  assert.match(stacked[3], /╎ off/);
  assert.match(stacked[4], /▼/);
  assert.match(stacked[6], /● laptop/);
});

test("a triangle puts the machine that dials both on top and keeps every direction", () => {
  const drawn = text(draw(triangle)).split("\n");
  assert.equal(drawn.length, 8);
  assert.match(drawn[1], /┌─+.*● laptop.*─+┐/);
  assert.match(drawn[3], /connected +retrying/);
  assert.equal(drawn[4].match(/▼/g).length, 2);
  assert.match(drawn[6], /desktop.*╌ paused ╌+▶.*server/);
  assert.doesNotMatch(drawn[1], /[▶◀]/);
});

test("a circle of links points back into the top machine", () => {
  const drawn = text(draw([link("laptop", "desktop"), link("desktop", "server"), link("server", "laptop")])).split("\n");
  assert.match(drawn[1], /┌─+║.*● laptop.*║◀─+┐/);
  assert.equal(drawn[4].match(/▼/g).length, 1);
  assert.match(drawn[6], /desktop.*▶.*server/);
});

test("two links that share a machine are a row, and a column of branches when that is too wide", () => {
  const edges = [link("laptop", "desktop"), link("server", "laptop", "disconnected")];
  assert.match(text(draw(edges, { width: 80 })).split("\n")[1], /server.*disconnected.*▶.*laptop.*connected.*▶.*desktop/);
  const narrow = text(draw(edges, { width: 50 }));
  assert.match(narrow, /─ connected ─+▶│ +desktop/);
  assert.match(narrow, /◀─+ disconnected ─+│ +server/);
});

test("a star has boxes while they fit, then one row for each machine", () => {
  const edges = [...star(3), link("nas", "laptop", "off")];
  const boxed = draw(edges);
  assert.equal(boxed.total, 12);
  assert.match(text(boxed), /◀╌+ off ╌+│ +nas/);
  const compact = draw(edges, { height: 8 });
  assert.equal(compact.total, 5);
  assert.match(text(compact), /└◀╌+ off ╌+ +nas/);
  assert.match(text(compact), /┬─+ connected ─+▶ +node0/);
});

test("the selected machine is marked, and only its links are active", () => {
  for (const [edges, width] of [[triangle, 72], [triangle, 30], [[...star(3), link("server", "laptop")], 72]]) {
    const selected = edges === triangle ? "server" : "node1";
    const drawing = draw(edges, { selected, width, height: 30 });
    assert.match(text(drawing), /❯ +server|❯ +node1/);
    assert.doesNotMatch(text(drawing), /❯ +●/);
    for (const run of runs(drawing).filter((run) => run.state)) assert.notEqual(Boolean(run.active), Boolean(run.muted));
    const words = runs(drawing).filter((run) => run.state && /[a-z]{3}/.test(run.text));
    assert.equal(words.filter((run) => run.active).length, edges === triangle ? 2 : 1);
    assert(runs(drawing).filter((run) => run.text.includes("laptop")).every((run) => run.local && !run.active));
  }
});

test("a reported link has a star beside its health, in every layout", () => {
  const reported = (edge) => ({ ...edge, source: "desktop" });
  for (const [edges, width] of [[triangle, 72], [triangle, 30], [[link("laptop", "server", "disconnected")], 72]]) {
    const marked = edges.map((edge, index) => (index === edges.length - 1 ? reported(edge) : edge));
    const drawn = text(draw(marked, { width, height: 30 }));
    assert.equal(drawn.match(/\*/g).length, 1, drawn);
    assert.match(drawn, new RegExp(`${edges.at(-1).state}\\*`));
    assert.doesNotMatch(text(draw(edges, { width, height: 30 })), /\*/);
  }
});

test("a graph that is neither a star nor a triangle is listed with every link and its health", () => {
  const edges = [link("laptop", "desktop"), link("desktop", "server", "retrying"), link("server", "nas", "off")];
  const drawn = text(draw(edges)).split("\n");
  assert.equal(drawn.length, 3);
  assert.match(drawn[0], /● laptop +──▶ +desktop +connected$/);
  assert.match(drawn[1], /desktop +──▶ +server +retrying$/);
  assert.match(drawn[2], /server +╌╌▶ +nas +off$/);
});

test("no size is exceeded, and every link keeps a whole arrow", () => {
  const graphs = [
    [link("laptop", "server")],
    [link("laptop", long), link(long, "laptop".padEnd(32, "x"))],
    [link("laptop", "a"), link("laptop", "b")],
    triangle,
    [link("a", "laptop"), link("a", "b"), link("laptop", "b", "disconnected")],
    star(6),
  ];
  for (const edges of graphs) {
    for (let width = 8; width <= 120; width++) {
      for (const height of [1, 3, 8, 15, 40]) {
        const drawing = draw(edges, { width, height });
        assert(drawing.lines.length <= height);
        for (const line of text(drawing).split("\n")) assert(line.length <= width, `${width}x${height}: ${line}`);
        if (drawing.total <= height) {
          assert.equal(text(drawing).match(/[▶◀▼]/g).length, edges.length, `${width}x${height}\n${text(drawing)}`);
        }
      }
    }
  }
});

test("a list scrolls through every link and clamps the offset", () => {
  const edges = star(20);
  for (const width of [72, 36, 20]) {
    const first = draw(edges, { width, height: 6, offset: -3 });
    assert.equal(first.offset, 0);
    const last = draw(edges, { width, height: 6, offset: 1000 });
    assert.equal(last.offset, first.total - 6);
    const seen = [];
    for (let offset = 0; offset < first.total; offset += 6) {
      const page = draw(edges, { width, height: 6, offset });
      seen.push(...text(page).split("\n").slice(offset - page.offset));
    }
    assert.equal(seen.length, first.total);
    assert.equal(seen.join("\n").match(/▶/g).length, 20);
    assert.equal(seen.join("\n").match(/connected/g).length, 20);
  }
});

test("without an offset a list follows the selected machine; an offset wins over it", () => {
  const edges = star(20);
  for (const width of [72, 36]) {
    const followed = draw(edges, { width, height: 7, selected: "node12" });
    const rows = text(followed).split("\n");
    assert(rows.slice(2, 5).some((row) => /❯ +node12/.test(row)), rows.join("\n"));
    assert.equal(draw(edges, { width, height: 7, selected: "node12", offset: 0 }).offset, 0);
  }
  assert.equal(draw(edges, { height: 7, selected: "node19" }).offset, 13);
  assert.equal(draw(edges, { height: 7 }).offset, 0);
});

test("9801 links are listed one screen at a time", () => {
  const edges = Array.from({ length: 9801 }, (_, i) => link(`m${i % 99}`, `n${Math.floor(i / 99)}`));
  const drawing = draw(edges, { offset: 9000 });
  assert.deepEqual([drawing.total, drawing.offset, drawing.lines.length], [9801, 9000, 15]);
  assert.match(text(drawing), /^ +m90 +──▶ +n90 /);
});
