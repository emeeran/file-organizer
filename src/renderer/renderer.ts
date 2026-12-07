// Renderer. All dynamic text goes through textContent (SEC-4: escape-by-construction).

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const api = window.organizer;

interface FileInfo {
  path: string; dir: string; name: string; ext: string; type: string;
  size: number; mtime: number; ctime: number; atime: number; isDir: boolean;
}
interface Rule { id: string; field: string; condition: string; value: string; dest: string; on: boolean }
interface RuleCfg { version: 1; combine: "or" | "and"; dirsFromRules: boolean; rules: Rule[] }
interface Settings {
  move: boolean; recursive: boolean; sameName: "suffix" | "keep" | "overwrite";
  previewLimit: number; multiLevel: boolean; theme: "light" | "dark" | "system";
  autostart: boolean; telemetry: boolean;
  googleBooksKey: string;
}

const state = {
  dir: "",
  files: [] as FileInfo[],
  groups: {} as Record<string, FileInfo[]>,
  mode: "type",
  settings: null as Settings | null,
  rules: null as RuleCfg | null,
  selectedGroup: "",
  recents: [] as string[],
};

const PALETTE = ["#2f6fed", "#e74c3c", "#27ae60", "#f39c12", "#8e44ad", "#16a085", "#d35400", "#2c3e50", "#c0392b", "#7f8c8d"];

function clearProgress(): void {
  $("progress-row").hidden = true;
}

// ---------- boot ----------

window.addEventListener("DOMContentLoaded", async () => {
  state.settings = (await api.getSettings()) as Settings;
  applyTheme(state.settings.theme);
  state.rules = (await api.getRules()) as RuleCfg;
  api.onClose(() => { void api.confirmClose(); }); // safe two-step close
  api.onDrop?.((path) => { if (path) void openDir(path); });
  api.onProgress((p) => {
    $("progress-row").hidden = false;
    $("progress-text").textContent = p.total ? `${p.label}… ${p.done}/${p.total}` : `${p.label}… ${p.done}`;
    const bar = $("progress") as HTMLProgressElement;
    bar.hidden = !p.total; // a count with no known total (scanning) has no bar to fill
    if (p.total) {
      bar.max = p.total;
      bar.value = p.done;
    }
  });

  wireToolbar();
  wireDragDrop();
  wireGutters();
  await renderStart();
});

// FR-1.1: drag-and-drop folder
function wireDragDrop(): void {
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const p = api.pathForFile(file);
    if (p) void openDir(p);
  });
}

function wireToolbar(): void {
  $("btn-back").addEventListener("click", () => void renderStart());
  $("btn-theme").addEventListener("click", async () => {
    const order: Settings["theme"][] = ["system", "light", "dark"];
    const next = order[(order.indexOf(state.settings!.theme) + 1) % order.length];
    applyTheme(next);
    await api.setSettings({ ...state.settings!, theme: next });
  });
}

// ---------- start screen ----------

async function renderStart(): Promise<void> {
  document.body.dataset.screen = "start";
  $("start-screen").hidden = false;
  $("app-screen").hidden = true;

  const quick = (await api.quickDirs()) as Record<string, string>;
  const grid = $("quick-dirs");
  grid.replaceChildren();
  for (const [label, dir] of Object.entries(quick)) {
    const b = document.createElement("button");
    b.textContent = label[0].toUpperCase() + label.slice(1);
    b.addEventListener("click", () => void openDir(dir));
    grid.appendChild(b);
  }

  const list = $("recent-dirs");
  list.replaceChildren();
  for (const dir of state.recents.slice(0, 8)) {
    const li = document.createElement("li");
    li.textContent = dir;
    li.addEventListener("click", () => void openDir(dir));
    list.appendChild(li);
  }

  $("btn-pick").onclick = async () => {
    const dir = (await api.pickFolder()) as string | null;
    if (dir) void openDir(dir);
  };
}

async function openDir(dir: string): Promise<void> {
  try {
    const res = (await api.scan(dir, state.settings?.recursive ?? false)) as {
      files: FileInfo[]; dirs: FileInfo[]; errors: { path: string; error: string }[];
    };
    state.dir = dir;
    state.files = res.files;
    if (!state.recents.includes(dir)) state.recents.unshift(dir);
    document.body.dataset.screen = "app";
    $("start-screen").hidden = true;
    $("app-screen").hidden = false;
    $("current-dir").textContent = dir;
    ($("toggle-recursive") as HTMLInputElement).checked = state.settings?.recursive ?? false;
    await rebuildGroups();
  } catch (e) {
    clearProgress();
    const err = $("start-error");
    err.textContent = `Cannot open folder: ${(e as Error).message}`;
    err.hidden = false;
  }
}

// ---------- grouping + preview ----------

($("group-mode") as HTMLSelectElement).addEventListener("change", () => void rebuildGroups());
($("toggle-recursive") as HTMLInputElement).addEventListener("change", (e) => {
  state.settings!.recursive = (e.target as HTMLInputElement).checked;
  void api.setSettings(state.settings);
  void openDir(state.dir);
});
($("photo-mode") as HTMLSelectElement).addEventListener("change", () => void rebuildGroups());
($("ebook-mode") as HTMLSelectElement).addEventListener("change", () => void rebuildGroups());

async function rebuildGroups(): Promise<void> {
  const mode = ($("group-mode") as HTMLSelectElement).value;
  state.mode = mode;
  $("photo-mode").hidden = mode !== "photo";
  $("ebook-mode").hidden = mode !== "ebook";

  if (mode === "rules") {
    const res = (await api.matchRules(state.files, state.rules)) as {
      matched: Record<string, { ruleId: string; dest: string }>; unmatched: FileInfo[];
    };
    const groups: Record<string, FileInfo[]> = {};
    const byPath = new Map(state.files.map((f) => [f.path, f]));
    for (const [p, m] of Object.entries(res.matched)) {
      const key = m.dest || "(no destination)";
      (groups[key] ??= []).push(byPath.get(p)!);
    }
    if (res.unmatched.length) groups["(no match)"] = res.unmatched;
    state.groups = groups;
  } else if (mode === "photo") {
    state.groups = (await api.photoGroup(($("photo-mode") as HTMLSelectElement).value, state.files)) as Record<string, FileInfo[]>;
  } else if (mode === "audio") {
    state.groups = (await api.audioGroup("artist-album", state.files)) as Record<string, FileInfo[]>;
  } else if (mode === "ebook") {
    state.groups = (await api.ebookGroup(($("ebook-mode") as HTMLSelectElement).value, state.files)) as Record<string, FileInfo[]>;
  } else if (mode === "tags") {
    state.groups = (await api.tagsGroup(state.files)) as Record<string, FileInfo[]>;
  } else if (mode === "content") {
    state.groups = (await api.contentGroup(state.files)) as Record<string, FileInfo[]>;
  } else {
    state.groups = (await api.group(mode, state.files)) as Record<string, FileInfo[]>;
  }
  clearProgress();
  renderChart();
  renderDestPreview();
}

const CHART_COLORS = (i: number) => PALETTE[i % PALETTE.length];

function renderChart(): void {
  const entries = Object.entries(state.groups).sort((a, b) => b[1].length - a[1].length);
  const total = entries.reduce((n, [, fs]) => n + fs.length, 0) || 1;
  const svg = $("chart");
  svg.replaceChildren();

  let angle = -Math.PI / 2;
  const cx = 100, cy = 100, r = 80, width = 28;
  entries.forEach(([key, files], i) => {
    const frac = files.length / total;
    const a0 = angle, a1 = angle + frac * 2 * Math.PI;
    angle = a1;
    if (frac <= 0.0001) return;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const arc = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
    const xi = cx + (r - width) * Math.cos(a1), yi = cy + (r - width) * Math.sin(a1);
    const xj = cx + (r - width) * Math.cos(a0), yj = cy + (r - width) * Math.sin(a0);
    arc.setAttribute("d", `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1} L ${xi} ${yi} A ${r - width} ${r - width} 0 ${large} 0 ${xj} ${yj} Z`);
    arc.setAttribute("fill", CHART_COLORS(i));
    arc.dataset.group = key;
    svg.appendChild(arc);
  });
  if (entries.length === 0) {
    const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
    t.setAttribute("x", "100"); t.setAttribute("y", "104"); t.setAttribute("text-anchor", "middle");
    t.setAttribute("fill", "var(--muted)"); t.textContent = "no files";
    svg.appendChild(t);
  }

  const legend = $("legend");
  legend.replaceChildren();
  entries.forEach(([key, files], i) => {
    const li = document.createElement("li");
    li.className = state.selectedGroup === key ? "active" : "";
    const name = document.createElement("span");
    const sw = document.createElement("span");
    sw.className = "swatch";
    sw.style.background = CHART_COLORS(i);
    name.append(sw, document.createTextNode(key));
    const count = document.createElement("span");
    count.textContent = String(files.length);
    li.append(name, count);
    const open = () => { state.selectedGroup = key; renderFileList(); renderChart(); };
    li.addEventListener("click", open);
    arcBind(key, open);
    legend.appendChild(li);
  });
}

function arcBind(key: string, fn: () => void): void {
  requestAnimationFrame(() => {
    const arc = $("chart").querySelector(`[data-group="${cssEscape(key)}"]`);
    if (arc) arc.addEventListener("click", fn);
  });
}

function cssEscape(s: string): string {
  return s.replace(/["\\]/g, "\\$&");
}

function renderFileList(): void {
  const files = state.groups[state.selectedGroup] ?? [];
  $("group-title").textContent = `${state.selectedGroup} (${files.length})`;
  const ul = $("file-list");
  ul.replaceChildren();
  const limit = state.settings?.previewLimit ?? 100;
  for (const f of files.slice(0, limit)) {
    const li = document.createElement("li");
    li.textContent = f.name + (f.ext ? "." + f.ext : "");
    li.title = f.path;
    ul.appendChild(li);
  }
  const more = $("list-more");
  if (files.length > limit) {
    more.textContent = `…and ${files.length - limit} more`;
    more.hidden = false;
  } else more.hidden = true;
}

function renderDestPreview(): void {
  const ul = $("dest-list");
  ul.replaceChildren();
  const base = state.dir;
  const move = ($("mv-move") as HTMLInputElement).checked;
  const entries = Object.entries(state.groups).filter(([k]) => !k.startsWith("(")); // "(…)" groups are never moved
  for (const [key, files] of entries) {
    const dest = destFor(key);
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${files.length} → `;
    const b = document.createElement("b");
    b.textContent = dest.replace(base, "~");
    li.append(label, b);
    ul.appendChild(li);
  }
  ($("mv-move") as HTMLInputElement).checked = state.settings?.move ?? true;
  ($("mv-copy") as HTMLInputElement).checked = !(state.settings?.move ?? true);
}

function destFor(groupKey: string): string {
  if (groupKey.startsWith("(")) return ""; // unmatched / none
  if (/^([a-zA-Z]:[\\/]|\/)/.test(groupKey)) return groupKey; // absolute rule dest
  return joinDest(state.dir, groupKey);
}

function joinDest(base: string, key: string): string {
  // multi-segment keys (artist/album, year/month) become nested dirs; each segment sanitized
  return [base, ...key.split("/").map((s) => s.trim()).filter(Boolean)].join("/");
}

$("mv-move")?.addEventListener("change", () => { state.settings!.move = true; void api.setSettings(state.settings); renderDestPreview(); });
$("mv-copy")?.addEventListener("change", () => { state.settings!.move = false; void api.setSettings(state.settings); renderDestPreview(); });

// ---------- organize ----------

$("btn-organize")?.addEventListener("click", () => {
  const plan = Object.entries(state.groups)
    .filter(([k, files]) => files.length > 0 && !k.startsWith("("))
    .map(([k, files]) => ({ dest: destFor(k), files }));
  const total = plan.reduce((n, p) => n + p.files.length, 0);
  if (total === 0) return;

  const list = $("confirm-list");
  list.replaceChildren();
  for (const p of plan) {
    const li = document.createElement("li");
    const n = document.createElement("b");
    n.textContent = `${p.files.length}`;
    const path_ = document.createElement("span");
    path_.textContent = ` → ${p.dest.replace(state.dir, "~")}`;
    li.append(n, path_);
    list.appendChild(li);
  }
  ($("confirm-dialog") as HTMLDialogElement).showModal();
});

$("btn-confirm-cancel")?.addEventListener("click", () => ($("confirm-dialog") as HTMLDialogElement).close());
$("btn-confirm-go")?.addEventListener("click", async () => {
  ($("confirm-dialog") as HTMLDialogElement).close();
  const plan = Object.entries(state.groups)
    .filter(([k, files]) => files.length > 0 && !k.startsWith("("))
    .map(([k, files]) => ({ dest: destFor(k), files }));
  $("status-line").textContent = "Organizing…";
  const res = (await api.organize(state.dir, plan)) as {
    organized: number; copied: number; failed: { path: string; error: string }[];
  };
  clearProgress();
  $("status-line").textContent =
    `${res.organized + res.copied} organized (${res.copied} copied)` +
    (res.failed.length ? `, ${res.failed.length} failed` : "") +
    ". Undo is available.";
  await openDir(state.dir); // rescan
});

// ---------- undo ----------

$("btn-undo")?.addEventListener("click", async () => {
  const files = (await api.historyList(state.dir)) as string[];
  const ul = $("undo-list");
  ul.replaceChildren();
  if (files.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No history for this folder yet.";
    ul.appendChild(li);
  }
  for (const file of files.slice(0, 20)) {
    const h = (await api.historyRead(file)) as { ops: { kind: string; src: string; dest: string }[]; undone: string[] };
    const moves = h.ops.filter((o) => o.kind === "ORGANIZED" || o.kind === "COPIED");
    const undoneCount = h.undone.length;
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.className = "file";
    label.textContent = `${file.split("/").pop()} — ${moves.length} ops, ${undoneCount} undone`;
    const undoBtn = document.createElement("button");
    undoBtn.textContent = undoneCount >= moves.length ? "Undo again" : "Undo";
    undoBtn.disabled = moves.length === 0 || undoneCount >= moves.length;
    undoBtn.addEventListener("click", async () => {
      const res = (await api.historyUndo(file)) as { reverted: number; failed: unknown[] };
      clearProgress();
      $("status-line").textContent = `Reverted ${res.reverted} files.`;
      ($("undo-dialog") as HTMLDialogElement).close();
      await openDir(state.dir);
    });
    const delBtn = document.createElement("button");
    delBtn.textContent = "🗑";
    delBtn.title = "Delete this history entry";
    delBtn.addEventListener("click", async () => {
      await api.historyDelete(file);
      ($("undo-dialog") as HTMLDialogElement).close();
      void ($("btn-undo") as HTMLButtonElement).click();
    });
    li.append(label, undoBtn, delBtn);
    ul.appendChild(li);
  }
  $("btn-undo-clear").onclick = async () => {
    await api.historyClear(state.dir);
    ($("undo-dialog") as HTMLDialogElement).close();
  };
  $("btn-undo-close").onclick = () => ($("undo-dialog") as HTMLDialogElement).close();
  ($("undo-dialog") as HTMLDialogElement).showModal();
});

// ---------- rules dialog ----------

function ruleConditionsFor(field: string): string[] {
  switch (field) {
    case "name": case "path": return ["contains", "starts", "ends", "is", "not-contains", "regex"];
    case "type": case "ext": return ["is", "is-not"];
    case "size": return ["gt", "lt", "equals", "not-equals"];
    case "content": return ["contains", "not-contains"];
    case "tag": return ["contains", "starts", "ends", "is", "regex", "not-contains"];
    case "photo": return ["has-gps", "no-gps", "taken-before", "taken-after"];
    case "audio": return ["artist-is", "album-is"];
    default: return ["last-days", "exactly", "before", "after", "today", "yesterday", "this-month", "this-year"];
  }
}

const FIELDS = ["name", "type", "ext", "size", "path", "content", "tag", "photo", "audio", "created", "modified", "accessed"];

function ruleRow(rule: Rule, container: HTMLElement): void {
  const row = document.createElement("div");
  row.className = "rule-row";
  const fieldSel = document.createElement("select");
  for (const f of FIELDS) {
    const o = document.createElement("option");
    o.value = f; o.textContent = f;
    fieldSel.appendChild(o);
  }
  fieldSel.value = rule.field;
  const condSel = document.createElement("select");
  const fill = () => {
    condSel.replaceChildren();
    for (const c of ruleConditionsFor(fieldSel.value)) {
      const o = document.createElement("option");
      o.value = c; o.textContent = c;
      condSel.appendChild(o);
    }
    condSel.value = rule.condition;
  };
  fill();
  fieldSel.addEventListener("change", () => { rule.field = fieldSel.value; fill(); rule.condition = condSel.value ?? ""; });
  condSel.addEventListener("change", () => { rule.condition = condSel.value ?? ""; });

  const value = document.createElement("input");
  value.type = "text"; value.placeholder = "value"; value.value = rule.value;
  value.addEventListener("input", () => { rule.value = value.value; });

  const dest = document.createElement("input");
  dest.type = "text"; dest.placeholder = "dest or template ({year}/{month})"; dest.value = rule.dest;
  dest.addEventListener("input", () => { rule.dest = dest.value; });

  const on = document.createElement("input");
  on.type = "checkbox"; on.checked = rule.on; on.title = "enabled";
  on.addEventListener("change", () => { rule.on = on.checked; });

  const del = document.createElement("button");
  del.textContent = "×"; del.title = "remove";
  del.addEventListener("click", () => row.remove());

  row.append(fieldSel, condSel, value, dest, on, del);
  container.appendChild(row);
}

$("btn-rules")?.addEventListener("click", async () => {
  state.rules = (await api.getRules()) as RuleCfg;
  renderRulesDialog();
  ($("rules-dialog") as HTMLDialogElement).showModal();
});

function renderRulesDialog(): void {
  const cfg = state.rules!;
  ($("combine-or") as HTMLInputElement).checked = cfg.combine === "or";
  ($("combine-and") as HTMLInputElement).checked = cfg.combine === "and";
  ($("dirs-from-rules") as HTMLInputElement).checked = cfg.dirsFromRules;
  const list = $("rules-list");
  list.replaceChildren();
  for (const rule of cfg.rules) ruleRow(rule, list);
}

$("btn-add-rule")?.addEventListener("click", () => {
  state.rules!.rules.push({ id: `r${Date.now()}`, field: "ext", condition: "is", value: "", dest: "", on: true });
  renderRulesDialog();
});

$("btn-rules-save")?.addEventListener("click", async () => {
  const rows = [...document.querySelectorAll("#rules-list .rule-row")];
  const cfg: RuleCfg = {
    version: 1,
    combine: ($("combine-and") as HTMLInputElement).checked ? "and" : "or",
    dirsFromRules: ($("dirs-from-rules") as HTMLInputElement).checked,
    rules: rows.map((row, i) => {
      const [field, cond, value, dest, on] = [...row.querySelectorAll("select, input")];
      const original = state.rules!.rules[i];
      return {
        id: original?.id ?? `r${i}-${Date.now()}`,
        field: (field as HTMLSelectElement).value,
        condition: (cond as HTMLSelectElement).value,
        value: (value as HTMLInputElement).value,
        dest: (dest as HTMLInputElement).value,
        on: (on as HTMLInputElement).checked,
      };
    }),
  };
  await api.setRules(cfg);
  state.rules = cfg;
  ($("rules-dialog") as HTMLDialogElement).close();
  if (state.dir) void openDir(state.dir);
});
$("btn-rules-cancel")?.addEventListener("click", () => ($("rules-dialog") as HTMLDialogElement).close());
$("btn-rules-export")?.addEventListener("click", () => {
  const data = JSON.stringify(state.rules, null, 2);
  const blob = new Blob([data], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "file-organizer-rules.json";
  a.click();
  URL.revokeObjectURL(a.href);
});
$("btn-rules-import")?.addEventListener("click", () => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/json";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const cfg = JSON.parse(await file.text()) as RuleCfg;
      if (cfg.version === 1 && Array.isArray(cfg.rules)) {
        state.rules = cfg;
        renderRulesDialog();
      }
    } catch { /* invalid file — ignore */ }
  };
  input.click();
});

// ---------- auto rules ----------

$("btn-auto")?.addEventListener("click", async () => {
  const res = (await api.autoGet()) as { rules: { id: string; src: string; dest: string; on: boolean }[]; exifAvailable: boolean };
  renderAutoList(res.rules);
  ($("auto-dialog") as HTMLDialogElement).showModal();
});

function renderAutoList(rules: { id: string; src: string; dest: string; on: boolean }[]): void {
  const list = $("auto-list");
  list.replaceChildren();
  for (const rule of rules) autoRow(rule, list);
}

function autoRow(rule: { id: string; src: string; dest: string; on: boolean; rules?: unknown[] }, container: HTMLElement): void {
  const row = document.createElement("div");
  row.className = "auto-row";
  row.dataset.autoId = rule.id;
  // the dialog edits src/dest/on only — keep the rule conditions (and id) so saving
  // a row does not silently erase what the watcher matches on
  row.dataset.rules = JSON.stringify(rule.rules ?? []);
  const src = document.createElement("input");
  src.type = "text"; src.placeholder = "watch folder"; src.value = rule.src;
  src.addEventListener("input", () => { rule.src = src.value; });
  const dest = document.createElement("input");
  dest.type = "text"; dest.placeholder = "destination"; dest.value = rule.dest;
  dest.addEventListener("input", () => { rule.dest = dest.value; });
  const on = document.createElement("input");
  on.type = "checkbox"; on.checked = rule.on; on.title = "enabled";
  on.addEventListener("change", () => { rule.on = on.checked; });
  const pick = document.createElement("button");
  pick.textContent = "…";
  pick.title = "pick folder";
  pick.addEventListener("click", async () => {
    const dir = (await api.pickFolder()) as string | null;
    if (dir) { rule.src = dir; src.value = dir; }
  });
  const del = document.createElement("button");
  del.textContent = "×";
  del.addEventListener("click", () => row.remove());
  row.append(src, dest, on, pick, del);
  container.appendChild(row);
}

$("btn-add-auto")?.addEventListener("click", async () => {
  const dir = (await api.pickFolder()) as string | null;
  if (!dir) return;
  const rules = collectAutoRules();
  rules.push({ id: `a${Date.now()}`, src: dir, dest: dir + "/organized", on: true, rules: [] });
  renderAutoList(rules);
});
$("btn-auto-cancel")?.addEventListener("click", () => ($("auto-dialog") as HTMLDialogElement).close());
$("btn-auto-save")?.addEventListener("click", async () => {
  await api.autoSet(collectAutoRules());
  ($("auto-dialog") as HTMLDialogElement).close();
  $("status-line").textContent = "Auto rules saved. Matching watchers are running.";
});

function collectAutoRules(): { id: string; src: string; dest: string; on: boolean; rules: unknown[] }[] {
  return [...document.querySelectorAll("#auto-list .auto-row")].map((row, i) => {
    const el = row as HTMLElement;
    const [src, dest, on] = [...el.querySelectorAll("input")];
    let rules: unknown[] = [];
    try { rules = JSON.parse(el.dataset.rules ?? "[]") as unknown[]; } catch { /* corrupted state — start empty */ }
    return {
      id: el.dataset.autoId ?? `a${i}-${Date.now()}`,
      src: (src as HTMLInputElement).value,
      dest: (dest as HTMLInputElement).value,
      on: (on as HTMLInputElement).checked,
      rules,
    };
  });
}

// ---------- settings ----------

$("btn-settings")?.addEventListener("click", async () => {
  state.settings = (await api.getSettings()) as Settings;
  ($("set-theme") as HTMLSelectElement).value = state.settings.theme;
  ($("set-same-name") as HTMLSelectElement).value = state.settings.sameName;
  ($("set-move") as HTMLInputElement).checked = state.settings.move;
  ($("set-multi") as HTMLInputElement).checked = state.settings.multiLevel;
  ($("set-autostart") as HTMLInputElement).checked = state.settings.autostart;
  ($("set-preview-limit") as HTMLInputElement).value = String(state.settings.previewLimit);
  ($("set-telemetry") as HTMLInputElement).checked = state.settings.telemetry;
  ($("set-google-key") as HTMLInputElement).value = state.settings.googleBooksKey;
  ($("settings-dialog") as HTMLDialogElement).showModal();
});

$("set-theme")?.addEventListener("change", async (e) => {
  const theme = (e.target as HTMLSelectElement).value as Settings["theme"];
  applyTheme(theme);
  await api.setSettings({ ...state.settings!, theme });
});
$("set-same-name")?.addEventListener("change", async (e) => {
  await api.setSettings({ ...state.settings!, sameName: (e.target as HTMLSelectElement).value as Settings["sameName"] });
});
$("set-move")?.addEventListener("change", async (e) => {
  await api.setSettings({ ...state.settings!, move: (e.target as HTMLInputElement).checked });
});
$("set-multi")?.addEventListener("change", async (e) => {
  await api.setSettings({ ...state.settings!, multiLevel: (e.target as HTMLInputElement).checked });
});
$("set-autostart")?.addEventListener("change", async (e) => {
  await api.setSettings({ ...state.settings!, autostart: (e.target as HTMLInputElement).checked });
});
$("set-preview-limit")?.addEventListener("change", async (e) => {
  const n = parseInt((e.target as HTMLInputElement).value, 10);
  if (n >= 10) {
    await api.setSettings({ ...state.settings!, previewLimit: n });
    renderFileList();
  }
});
$("set-telemetry")?.addEventListener("change", async (e) => {
  await api.telemetrySet((e.target as HTMLInputElement).checked);
});
$("set-google-key")?.addEventListener("change", async (e) => {
  await api.setSettings({ ...state.settings!, googleBooksKey: (e.target as HTMLInputElement).value.trim() });
});
$("btn-settings-close")?.addEventListener("click", () => ($("settings-dialog") as HTMLDialogElement).close());

// ---------- theme ----------

function applyTheme(theme: "light" | "dark" | "system"): void {
  document.documentElement.dataset.theme = theme;
}

// ---------- resizable gutters (no dependency) ----------

function wireGutters(): void {
  makeResizable($("gutter"), $("pane-chart"), 220, 520);
  makeResizable($("gutter2"), $("pane-dest"), 180, 460);
}

function makeResizable(gutter: HTMLElement, pane: HTMLElement, min: number, max: number): void {
  let startX = 0, startW = 0, dragging = false;
  gutter.addEventListener("mousedown", (e) => {
    dragging = true; startX = e.clientX; startW = pane.getBoundingClientRect().width;
    document.body.style.cursor = "col-resize";
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const dir = pane.id === "pane-chart" ? 1 : -1;
    const w = Math.min(max, Math.max(min, startW + (e.clientX - startX) * dir));
    pane.style.width = `${w}px`;
  });
  window.addEventListener("mouseup", () => { dragging = false; document.body.style.cursor = ""; });
}

function wireDialogs(): void {
  // cancel dialogs with Escape default behavior — no extra wiring needed
}
