// A point-in-time view. Only direct peers can lead to the machine editor. Reports
// never create peers, change local observations or contribute to outgoing reports.
import { drawGraph } from "./graph.mjs";
import { readStatus } from "./status.mjs";
import { linkHealth, readTopology } from "./topology.mjs";
import { clock } from "./view.mjs";

const colors = { connected: "success", connecting: "warning", retrying: "warning", disconnected: "error", paused: "muted", off: "muted" };
const arrow = edge => `${edge.from} → ${edge.to}`;
const incident = (edge, name) => edge.from === name || edge.to === name;
const edgeOf = (self, name, connect, state) => ({ from: connect ? self : name, to: connect ? name : self, state });

function collect(config, dir, shared, now) {
  const { self, enabled, peers } = config;
  const direct = new Map();
  const reports = new Map();
  let sources = 0;
  let conflicts = 0;
  for (const [name, peer] of Object.entries(peers)) {
    const status = readStatus(dir, name, now);
    direct.set(name, edgeOf(self, name, peer.connect, linkHealth(enabled, peer, status, now)));
    if (!shared) continue;
    const links = readTopology(config, name, status, now);
    if (!links) continue;
    sources++;
    for (const link of links) {
      const key = name < link.name ? `${name} ${link.name}` : `${link.name} ${name}`;
      const edge = edgeOf(name, link.name, link.connect, link.state);
      const other = reports.get(key);
      if (!other) reports.set(key, { ...edge, source: name });
      else if (other.from === edge.from && other.state === edge.state) other.source += `, ${name}`;
      else {
        // Two endpoints disagree. Never invent a direction or a healthy link.
        reports.delete(key);
        conflicts++;
      }
    }
  }
  const edges = [...direct.values(), ...reports.values()];
  const names = new Set(direct.keys());
  for (const edge of reports.values()) {
    names.add(edge.from);
    names.add(edge.to);
  }
  return { self, direct, edges, names: [...names], sources, conflicts, now, shared };
}

function describe(edge) {
  return `${arrow(edge)} · ${edge.state}${edge.source ? ` · reported by ${edge.source}` : " · direct"}`;
}

const sharing = view => !view.shared ? "Local" : view.conflicts ? `Shared · ${view.conflicts} disputed` :
  view.sources ? `Shared · ${view.sources} reporting` : "Shared · no reports";
const guidance = "Both trusted ends must enable Network links.";

// RPC has selectors but no custom canvas. Page the directed links so even a large
// set of reports stays small. An indirect edge is informational, never a target.
async function selector(ctx, view, map) {
  const { self, edges, now } = view;
  const size = 24;
  map.page = Math.min(map.page ?? 0, Math.max(0, Math.ceil(edges.length / size) - 1));
  const start = map.page * size;
  const choices = edges.slice(start, start + size).map(edge => {
    const peer = edge.from === self ? edge.to : edge.from;
    return { label: `${edge.source ? "Report" : peer}  ·  ${describe(edge)}`, edge, peer };
  });
  const toggle = map.shared ? "Local only" : "Show shared";
  const rows = choices.map(({ label }) => ({ label }));
  if (start) rows.push({ label: "Previous page" });
  if (start + size < edges.length) rows.push({ label: "Next page" });
  rows.push({ label: toggle, description: guidance }, { label: "Refresh" }, { label: "Overview" });
  const title = `Network · ${self} · ${sharing(view)} · ${clock(now)}\nArrows point from the SSH dialler to the receiver.`;
  const choice = await ctx.ui.select(title, rows, { initialIndex: Math.max(0, choices.findIndex(item => !item.edge.source && item.peer === map.selected)) });
  if (choice == null || choice === "Overview") return;
  if (choice === toggle) {
    map.shared = !map.shared;
    map.page = 0;
  } else if (choice === "Previous page") map.page--;
  else if (choice === "Next page") map.page++;
  else {
    if (choice === "Refresh") return "Refresh";
    const item = choices.find(item => item.label === choice);
    if (item?.edge.source) await ctx.ui.select(`Reported link\n${describe(item.edge)}\nRead-only. No connection through this machine.`, ["Back"]);
    else if (item) return item.peer;
  }
  return "Refresh";
}

const span = (t, s) => ({ t, s });
const paint = ({ text, state, active, muted, local }) => {
  const tone = colors[state] ?? (local || active ? "accent" : muted ? "muted" : "");
  return span(text, active ? `${tone} strong` : state && muted ? `${tone} dim` : tone);
};

function screen(view, selected, offset, { columns, rows }) {
  const { self, edges, direct, shared, sources, now } = view;
  const width = Math.max(1, columns - 4);
  const small = width < 60;
  const height = Math.max(1, rows - (small ? 8 : 7));
  const graph = drawGraph({ self, edges, selected, offset, width, height });
  const page = graph.total > height ? ` · ${graph.offset + 1}–${graph.offset + graph.lines.length}/${graph.total}` : "";
  const focused = direct.get(selected) ?? edges.find(edge => incident(edge, selected));
  const lines = [
    [span(`Federation · ${self}`, "strong"), span(`  ${clock(now)}`, "muted")],
    [span("Overview   ", "muted"), span("Network", "accent strong"), span(`   ${sharing(view)}${page}`, "muted")],
    [span("─".repeat(width), "dim")],
  ];
  const gap = Math.max(0, Math.floor((height - graph.lines.length) / 2));
  for (let i = 0; i < height; i++) lines.push(graph.lines[i - gap]?.map(paint) ?? []);
  lines.push([span("─".repeat(width), "dim")]);
  if (focused) {
    lines.push([span(arrow(focused), "strong"), span(` · ${focused.state}${focused.source ? "*" : ""}`, colors[focused.state])]);
  } else lines.push([span("No links yet. Add a machine in Overview.", "muted")]);
  if (shared && !sources) lines.push([span(guidance, "warning")]);
  else lines.push([span(`● Here  → SSH${shared ? "  * Reported" : ""}`, "muted"), span("  i Details", "accent")]);
  const action = direct.has(selected) ? "Edit" : "Info";
  const toggle = shared ? "Local" : "Shared";
  if (small) {
    lines.push([span(`↑↓ Select · Enter ${action} · S ${toggle}`, "accent")]);
    lines.push([span(`R Refresh · Esc Back${page ? " · PgUp/Dn" : ""}`, "muted")]);
  } else {
    lines.push([span(`↑↓ Select · Enter ${action} · S ${toggle} · R Refresh · Esc Back`, "accent"), span(page ? " · PgUp/Dn" : "", "muted")]);
  }
  return { lines, graph, height };
}

async function terminal(ctx, view, map) {
  const { jsx, signal } = await import("@oh-my-pi/pi-tui");
  return ctx.ui.custom((host, _theme, _keys, done) => {
    const { names } = view;
    const index = signal(Math.max(0, names.indexOf(map.selected)));
    const offset = signal(undefined);
    let current;
    const keypress = key => {
      if (key.kind === "release") return false;
      const id = key.text?.toLowerCase() || key.id;
      const selected = names[index()];
      const finish = result => { map.selected = selected; done(result); };
      if (id === "escape" || id === "left" || id === "right") finish();
      else if (id === "r") finish("Refresh");
      else if (id === "s") {
        map.shared = !map.shared;
        finish("Refresh");
      } else if ((id === "enter" || id === "i") && selected) {
        finish(id === "i" || !view.direct.has(selected) ? "Details" : selected);
      } else if (id === "pageUp" || id === "pageDown") {
        const { graph, height } = current;
        if (graph.total <= height) return true;
        const start = graph.offset + (id === "pageUp" ? -height : height);
        const first = Math.max(0, Math.min(start, graph.total - height));
        if (first === graph.offset) return true;
        // Keep Enter aimed at a visible machine, including on multi-line rows.
        const rowHeight = graph.total / view.edges.length;
        const edge = view.edges[Math.floor(first / rowHeight)];
        index.set(names.indexOf(edge.to === view.self ? edge.from : edge.to));
        offset.set(first);
      } else if (names.length && ["up", "down", "home", "end"].includes(id)) {
        const step = id === "down" ? 1 : -1;
        index.set(id === "home" ? 0 : id === "end" ? names.length - 1 : (index() + step + names.length) % names.length);
        offset.set(undefined);
      } else return false;
      return true;
    };
    return jsx("col", {
      onKey: keypress,
      children: () => {
        current = screen(view, names[index()], offset(), host.size());
        return current.lines.map(line => jsx("text", { wrap: "none", truncate: "end", spans: [span("  "), ...line] }));
      },
    });
  }, { overlay: true, fullscreen: true });
}

export async function network(ctx, config, dir, map, focus) {
  const view = collect(config, dir, map.shared, Date.now());
  map.selected ??= focus;
  const choice = ctx.mode === "tui" ? await terminal(ctx, view, map) : await selector(ctx, view, map);
  if (choice === "Details") {
    const links = view.edges.filter(edge => incident(edge, map.selected)).map(describe);
    const title = view.direct.has(map.selected) ? map.selected : `${map.selected} · reported only`;
    await ctx.ui.select(`SSH links · ${title}\n${links.join("\n")}`, ["Back"]);
    return "Refresh";
  }
  if (choice && choice !== "Refresh") map.selected = choice;
  return choice;
}
