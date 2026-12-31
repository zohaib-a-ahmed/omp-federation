// The terminal uses omp's own /settings widget. RPC has no custom views; give it the
// same rows and edits, with values in the labels even on clients that omit details.
const shown = value => typeof value === "boolean" ? (value ? "On" : "Off") : value;

function control(row) {
  if (typeof row.value === "boolean") return { k: "switch", on: row.value };
  if (row.choices) return { k: "choice", value: row.value, options: row.choices.map(value => ({ value, label: value })) };
  return { k: "action", act: "open", label: row.value ?? "" };
}

function sections(rows) {
  const groups = [];
  for (const row of rows) {
    if (groups.at(-1)?.title !== row.group) groups.push({ id: `group-${groups.length}`, title: row.group, rows: [] });
    groups.at(-1).rows.push({ id: row.label, label: row.label, hint: row.hint, control: control(row) });
  }
  return groups;
}

// A change edits only the caller's in-memory draft. Text fields and actions return to
// the caller; toggles and choices leave the table mounted and the cursor on that row.
export async function settings(ctx, { title, page, rows, focus, nextPage }) {
  const initial = rows();
  const selected = initial.find(row => row.label === focus) ?? initial[0];
  if (ctx.mode !== "tui") {
    const options = initial.map(row => ({
      label: row.value === undefined ? row.label : `${row.label}  ·  ${shown(row.value)}`,
      description: row.hint,
    }));
    const choice = await ctx.ui.select(title(), options, { initialIndex: initial.indexOf(selected) });
    const row = initial[options.findIndex(option => option.label === choice)];
    if (!row) return;
    if (row.choices) row.change(row.choices[(row.choices.indexOf(row.value) + 1) % row.choices.length]);
    else if (row.change) row.change(!row.value);
    return row.label;
  }

  // Resolve the host's copy only on the interactive path, never during plugin loading or in RPC.
  const { jsx, signal } = await import("@oh-my-pi/pi-tui");
  return ctx.ui.custom((host, _theme, _keys, done) => {
    const cursor = signal(selected.label);
    const model = signal({ title: title(), rows: initial });
    const activate = id => {
      const row = model().rows.find(row => row.label === id);
      if (row && !row.change) done(id);
    };
    const navigate = key => {
      if (key.kind === "release") return false;
      const list = model().rows;
      if (key.id === "home" || key.id === "end") {
        cursor.set(key.id === "home" ? list[0].label : list.at(-1).label);
        return true;
      }
      if (key.id !== "tab" && key.id !== "shift+tab") return false;
      const groups = list.filter((row, i) => row.group !== list[i - 1]?.group);
      const group = list.find(row => row.label === cursor())?.group;
      const index = groups.findIndex(row => row.group === group);
      const step = key.id === "tab" ? 1 : -1;
      cursor.set(groups[(index + step + groups.length) % groups.length].label);
      return true;
    };
    return jsx("prefs", {
      title: () => model().title,
      pages: [{ id: "federation", label: page }, ...(nextPage ? [{ id: nextPage, label: nextPage }] : [])], page: "federation",
      sections: () => sections(model().rows), focus: cursor, editing: null,
      term: () => ({
        hint: nextPage ? "↑↓ Move · Enter Edit · → Network · Esc Back"
          : host.size().columns < 48 ? "Enter Edit · Esc Back" : "↑↓ Move · Enter Edit · Tab Jump · Esc Back",
      }),
      onKey: navigate,
      onSelect: id => cursor.set(id),
      onActivate: activate,
      onAction: (act, event) => {
        if (act === "close") done();
        else if (act === "page" && nextPage && event.value === nextPage) done(nextPage);
        else if (act === "open") activate(event.value);
      },
      onChange: ({ item, value }) => {
        const row = model().rows.find(row => row.label === item);
        if (!row?.change || !(row.choices ? row.choices.includes(value) : typeof value === "boolean")) return;
        row.change(value);
        cursor.set(item);
        model.set({ title: title(), rows: rows() });
      },
    });
  }, { overlay: true, fullscreen: true });
}
