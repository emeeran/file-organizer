// Renderer. All dynamic text goes through textContent (SEC-4: escape-by-construction).

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const api = window.organizer;

interface Rule { id: string; field: string; condition: string; value: string; dest: string; on: boolean }
interface RuleCfg { version: 1; combine: "or" | "and"; dirsFromRules: boolean; rules: Rule[] }
interface AutoRule { id: string; src: string; dest: string; on: boolean; rules: Rule[] }
interface Settings {
  move: boolean; recursive: boolean; sameName: "suffix" | "keep" | "overwrite";
  previewLimit: number; multiLevel: boolean; theme: "light" | "dark" | "system";
  autostart: boolean; telemetry: boolean; googleBooksKey: string; onlineLookup: boolean;
  removeEmptyDirs: boolean; sanitizeNames: boolean;
}
interface PreviewEntry { path: string; action: "move" | "copy" | "rename" | "replace" | "skip" | "in-place"; target?: string }

const state = {
  dir: "",
  files: [] as FileInfo[],
  byPath: new Map<string, FileInfo>(),
  groups: {} as Groups,
  mode: "type",
  settings: null as Settings | null,
  rules: null as RuleCfg | null,
  selectedGroup: "",
  busy: false,
};

const PALETTE = ["#2f6fed", "#e74c3c", "#27ae60", "#f39c12", "#8e44ad", "#16a085", "#d35400", "#2c3e50", "#c0392b", "#7f8c8d"];
const ROW_HEIGHT = 24; // file list rows (virtualized)

// apply the last theme before anything renders (no light flash on dark systems)
applyTheme((localStorage.getItem("theme") as Settings["theme"] | null) ?? "system");

// ---------- status, errors, progress ----------

/** "Error invoking remote method 'scan': Error: EACCES…" → "EACCES…" */
function message(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  return m.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "");
}

function showStatus(text: string, kind: "info" | "error" = "info"): void {
  const line = $("status-line");
  line.textContent = text;
  line.classList.toggle("error", kind === "error");
}

function clearProgress(): void {
  $("progress-row").hidden = true;
}

/** Run a user action: one at a time, errors shown instead of swallowed, progress cleared. */
async function guarded(fn: () => Promise<void>): Promise<void> {
  if (state.busy) {
    showStatus("Still working on the previous step — wait for it to finish or press Cancel.");
    return;
  }
  state.busy = true;
  document.body.classList.add("busy");
  try {
    await fn();
  } catch (e) {
    const msg = message(e);
    showStatus(msg === "Cancelled" ? "Cancelled." : msg, msg === "Cancelled" ? "info" : "error");
  } finally {
    state.busy = false;
    document.body.classList.remove("busy");
    clearProgress();
  }
}

async function saveSettings(patch: Partial<Settings>): Promise<void> {
  state.settings = { ...state.settings!, ...patch }; // always from the latest values: no stale overwrite
  await api.setSettings(state.settings);
}

// ---------- boot ----------

window.addEventListener("DOMContentLoaded", async () => {
  state.settings = (await api.getSettings()) as Settings;
  applyTheme(state.settings.theme);
  state.rules = (await api.getRules()) as RuleCfg;
  api.onClose(() => { void api.confirmClose(); }); // safe two-step close
  api.onDrop?.((path) => { if (path) void guarded(() => openDir(path)); });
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
  api.onAutoEvent?.((ev) => {
    const name = ev.file?.split(/[\\/]/).pop() ?? "";
    if (ev.type === "stopped") showStatus(`Auto organize stopped: ${ev.error ?? "watch folder unavailable"}`, "error");
    else if (ev.error) showStatus(`Auto organize could not file ${name}: ${ev.error}`, "error");
    else showStatus(`Auto organized ${name}.`);
  });

  wireToolbar();
  wireDragDrop();
  wireGutters();
  wireFileList();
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
    if (p) void guarded(() => openDir(p));
  });
}

function wireToolbar(): void {
  $("btn-back").addEventListener("click", () => void renderStart());
  $("btn-theme").addEventListener("click", async () => {
    const order: Settings["theme"][] = ["system", "light", "dark"];
    const next = order[(order.indexOf(state.settings!.theme) + 1) % order.length];
    applyTheme(next);
    await saveSettings({ theme: next });
  });
  $("btn-cancel").addEventListener("click", () => void api.cancel());
}

// ---------- start screen ----------

function recents(): string[] {
  try {
    const r = JSON.parse(localStorage.getItem("recents") ?? "[]");
    return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rememberRecent(dir: string): void {
  localStorage.setItem("recents", JSON.stringify([dir, ...recents().filter((d) => d !== dir)].slice(0, 8)));
}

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
    b.addEventListener("click", () => void guarded(() => openDir(dir)));
    grid.appendChild(b);
  }

  const list = $("recent-dirs");
  list.replaceChildren();
  for (const dir of recents()) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.className = "link";
    b.textContent = dir;
    b.addEventListener("click", () => void guarded(() => openDir(dir)));
    li.appendChild(b);
    list.appendChild(li);
  }
  $("recent-heading").hidden = list.childElementCount === 0;

  $("btn-pick").onclick = async () => {
    const dir = (await api.pickFolder()) as string | null;
    if (dir) void guarded(() => openDir(dir));
  };
  ($("path-input") as HTMLInputElement).onkeydown = (e) => {
    const v = (e.target as HTMLInputElement).value.trim();
    if (e.key === "Enter" && v) void guarded(() => openDir(v));
  };
}

async function openDir(dir: string): Promise<void> {
  const onStart = document.body.dataset.screen === "start";
  let res: { files: FileInfo[]; dirs: FileInfo[]; errors: { path: string; error: string }[] };
  try {
    res = (await api.scan(dir, state.settings?.recursive ?? false)) as typeof res;
  } catch (e) {
    clearProgress();
    if (!onStart) throw e; // app screen: the status line shows it
    const err = $("start-error");
    err.textContent = `Cannot open folder: ${message(e)}`;
    err.hidden = false;
    return;
  }
  $("start-error").hidden = true;
  state.dir = dir;
  state.files = res.files;
  state.byPath = new Map(res.files.map((f) => [f.path, f]));
  rememberRecent(dir);
  document.body.dataset.screen = "app";
  $("start-screen").hidden = true;
  $("app-screen").hidden = false;
  $("current-dir").textContent = dir;
  ($("toggle-recursive") as HTMLInputElement).checked = state.settings?.recursive ?? false;
  if (res.errors.length) {
    showStatus(`${res.errors.length} item(s) could not be read, e.g. ${res.errors[0].path}: ${res.errors[0].error}`, "error");
  }
  await rebuildGroups();
}

// ---------- grouping + preview ----------

const regroup = () => void guarded(rebuildGroups);
($("group-mode") as HTMLSelectElement).addEventListener("change", regroup);
($("photo-mode") as HTMLSelectElement).addEventListener("change", regroup);
($("audio-mode") as HTMLSelectElement).addEventListener("change", regroup);
($("ebook-mode") as HTMLSelectElement).addEventListener("change", regroup);
($("toggle-recursive") as HTMLInputElement).addEventListener("change", (e) => {
  const recursive = (e.target as HTMLInputElement).checked;
  void guarded(async () => {
    await saveSettings({ recursive });
    await openDir(state.dir);
  });
});

async function rebuildGroups(): Promise<void> {
  const mode = ($("group-mode") as HTMLSelectElement).value;
  state.mode = mode;
  $("photo-mode").hidden = mode !== "photo";
  $("audio-mode").hidden = mode !== "audio";
  $("ebook-mode").hidden = mode !== "ebook";
  const sub = (id: string) => ($(id) as HTMLSelectElement).value;

  let groups: Groups;
  if (mode === "rules") {
    const res = (await api.matchRules(state.rules)) as {
      matched: Record<string, { ruleId: string; dest: string }>; unmatched: string[];
    };
    groups = {};
    for (const [p, m] of Object.entries(res.matched)) (groups[m.dest || "(no destination)"] ??= []).push(p);
    if (res.unmatched.length) groups["(no match)"] = res.unmatched;
  } else if (mode === "photo") groups = await api.photoGroup(sub("photo-mode"));
  else if (mode === "audio") groups = await api.audioGroup(sub("audio-mode"));
  else if (mode === "ebook") groups = await api.ebookGroup(sub("ebook-mode"));
  else if (mode === "tags") groups = await api.tagsGroup();
  else if (mode === "content") groups = await api.contentGroup();
  else groups = await api.group(mode);

  state.groups = groups;
  const keys = Object.keys(groups);
  if (!keys.includes(state.selectedGroup)) {
    state.selectedGroup = keys.sort((a, b) => groups[b].length - groups[a].length)[0] ?? "";
  }
  renderChart();
  renderFileList();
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
    const arc = document.createElementNS("http://www.w3.org/2000/svg", "path");
    if (frac >= 0.9999) {
      // a single group: two half arcs (one arc command cannot draw a full circle)
      arc.setAttribute("d", `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx} ${cy + r} A ${r} ${r} 0 1 1 ${cx} ${cy - r} Z M ${cx} ${cy - r + width} A ${r - width} ${r - width} 0 1 0 ${cx} ${cy + r - width} A ${r - width} ${r - width} 0 1 0 ${cx} ${cy - r + width} Z`);
      arc.setAttribute("fill-rule", "evenodd");
    } else {
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
      const xi = cx + (r - width) * Math.cos(a1), yi = cy + (r - width) * Math.sin(a1);
      const xj = cx + (r - width) * Math.cos(a0), yj = cy + (r - width) * Math.sin(a0);
      arc.setAttribute("d", `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1} L ${xi} ${yi} A ${r - width} ${r - width} 0 ${large} 0 ${xj} ${yj} Z`);
    }
    arc.setAttribute("fill", CHART_COLORS(i));
    arc.addEventListener("click", () => selectGroup(key));
    svg.appendChild(arc);
  });
  if (entries.length === 0) {
    const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
    t.setAttribute("x", "100"); t.setAttribute("y", "104"); t.setAttribute("text-anchor", "middle");
    t.setAttribute("class", "chart-empty"); t.textContent = "no files";
    svg.appendChild(t);
  }

  const legend = $("legend");
  legend.replaceChildren();
  entries.forEach(([key, files], i) => {
    const li = document.createElement("li");
    li.className = state.selectedGroup === key ? "active" : "";
    li.tabIndex = 0;
    li.setAttribute("role", "button");
    li.setAttribute("aria-pressed", String(state.selectedGroup === key));
    const name = document.createElement("span");
    const sw = document.createElement("span");
    sw.className = "swatch";
    sw.style.background = CHART_COLORS(i);
    name.append(sw, document.createTextNode(key));
    const count = document.createElement("span");
    count.textContent = String(files.length);
    li.append(name, count);
    li.addEventListener("click", () => selectGroup(key));
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectGroup(key);
      }
    });
    legend.appendChild(li);
  });
}

function selectGroup(key: string): void {
  state.selectedGroup = key;
  ($("file-scroll") as HTMLElement).scrollTop = 0;
  renderFileList();
  renderChart();
}

// virtualized: only the rows in view are in the DOM, so 50k-file groups stay responsive
function wireFileList(): void {
  $("file-scroll").addEventListener("scroll", () => renderFileRows());
  window.addEventListener("resize", () => renderFileRows());
}

function renderFileList(): void {
  const files = state.groups[state.selectedGroup] ?? [];
  $("group-title").textContent = state.selectedGroup ? `${state.selectedGroup} (${files.length})` : "No files in this folder";
  renderFileRows();
}

function renderFileRows(): void {
  const paths = state.groups[state.selectedGroup] ?? [];
  const scroller = $("file-scroll");
  const ul = $("file-list");
  ul.style.height = `${paths.length * ROW_HEIGHT}px`;
  const first = Math.max(0, Math.floor(scroller.scrollTop / ROW_HEIGHT) - 10);
  const last = Math.min(paths.length, first + Math.ceil(scroller.clientHeight / ROW_HEIGHT) + 20);
  ul.replaceChildren();
  for (let i = first; i < last; i++) {
    const f = state.byPath.get(paths[i]);
    const li = document.createElement("li");
    li.style.top = `${i * ROW_HEIGHT}px`;
    li.textContent = f ? f.name + (f.ext ? "." + f.ext : "") : paths[i];
    li.title = paths[i];
    ul.appendChild(li);
  }
}

/** Show a destination relative to the folder ("~/pdf") only when it really is inside it. */
function shortPath(p: string): string {
  return p === state.dir ? "~" : p.startsWith(state.dir + "/") ? "~" + p.slice(state.dir.length) : p;
}

function movableGroups(): [string, string[]][] {
  return Object.entries(state.groups).filter(([k, files]) => files.length > 0 && !k.startsWith("(")); // "(…)" groups never move
}

function renderDestPreview(): void {
  const ul = $("dest-list");
  ul.replaceChildren();
  for (const [key, files] of movableGroups()) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${files.length} → `;
    const b = document.createElement("b");
    b.textContent = shortPath(destFor(key));
    li.append(label, b);
    ul.appendChild(li);
  }
  ($("mv-move") as HTMLInputElement).checked = state.settings?.move ?? true;
  ($("mv-copy") as HTMLInputElement).checked = !(state.settings?.move ?? true);
}

/** Destination folder for a group key. Only rule destinations may be absolute; every
 *  other key (from file metadata) is relative to the folder, without "." or ".." steps. */
function destFor(groupKey: string): string {
  if (groupKey.startsWith("(")) return ""; // unmatched / none
  if (state.mode === "rules" && /^([a-zA-Z]:[\\/]|[\\/])/.test(groupKey)) return groupKey;
  const parts = groupKey.split(/[\\/]/).map((s) => s.trim()).filter((s) => s && s !== "." && s !== "..");
  return [state.dir, ...parts].join("/");
}

$("mv-move")?.addEventListener("change", () => void saveSettings({ move: true }).then(renderDestPreview));
$("mv-copy")?.addEventListener("change", () => void saveSettings({ move: false }).then(renderDestPreview));

// ---------- organize: per-file preview, then confirm ----------

const ACTION_TEXT: Record<PreviewEntry["action"], string> = {
  move: "move", copy: "copy", rename: "renamed", replace: "replaces an existing file (old one kept for undo)",
  skip: "skipped (name taken, keep policy)", "in-place": "already in place",
};

function currentPlan(): { dest: string; paths: string[] }[] {
  return movableGroups().map(([k, paths]) => ({ dest: destFor(k), paths }));
}

$("btn-organize")?.addEventListener("click", () => void guarded(async () => {
  const plan = currentPlan();
  const total = plan.reduce((n, p) => n + p.paths.length, 0);
  if (total === 0) {
    showStatus("Nothing to organize: every file is in a group that stays where it is.");
    return;
  }
  const preview = (await api.previewOrganize(plan)) as PreviewEntry[];

  const list = $("confirm-list");
  list.replaceChildren();
  for (const p of plan) {
    const li = document.createElement("li");
    const n = document.createElement("b");
    n.textContent = `${p.paths.length}`;
    const path_ = document.createElement("span");
    path_.textContent = ` → ${shortPath(p.dest)}`;
    li.append(n, path_);
    list.appendChild(li);
  }

  const counts = new Map<string, number>();
  for (const e of preview) counts.set(e.action, (counts.get(e.action) ?? 0) + 1);
  const summary = [...counts].map(([a, n]) => `${n} ${ACTION_TEXT[a as PreviewEntry["action"]]}`).join(", ");
  $("confirm-summary").textContent = summary;
  $("confirm-warning").hidden = !counts.get("replace");

  const details = $("confirm-details");
  details.replaceChildren();
  const notable = preview.filter((e) => e.action === "rename" || e.action === "replace" || e.action === "skip");
  for (const e of notable.slice(0, 200)) {
    const li = document.createElement("li");
    const name = e.path.split(/[\\/]/).pop()!;
    li.textContent = e.action === "rename"
      ? `${name} → ${e.target!.split(/[\\/]/).pop()}`
      : `${name}: ${ACTION_TEXT[e.action]}`;
    details.appendChild(li);
  }
  if (notable.length > 200) {
    const li = document.createElement("li");
    li.textContent = `…and ${notable.length - 200} more`;
    details.appendChild(li);
  }
  $("confirm-details-wrap").hidden = notable.length === 0;
  ($("confirm-dialog") as HTMLDialogElement).showModal();
}));

$("btn-confirm-cancel")?.addEventListener("click", () => ($("confirm-dialog") as HTMLDialogElement).close());
$("btn-confirm-go")?.addEventListener("click", () => void guarded(async () => {
  ($("confirm-dialog") as HTMLDialogElement).close();
  showStatus("Organizing…");
  const res = (await api.organize(currentPlan())) as {
    organized: number; copied: number; skipped: number; unchanged: number; cancelled?: boolean;
    removedDirs?: string[];
    failed: { path: string; error: string }[];
  };
  await openDir(state.dir); // rescan first: the result line is the last thing to appear
  const extra = [
    res.unchanged ? `${res.unchanged} already in place` : "",
    res.skipped ? `${res.skipped} skipped` : "",
    res.removedDirs?.length ? `${res.removedDirs.length} empty folder(s) removed` : "",
    res.failed.length ? `${res.failed.length} failed (first: ${res.failed[0].path.split(/[\\/]/).pop()}: ${res.failed[0].error})` : "",
  ].filter(Boolean).join(", ");
  showStatus(
    `${res.cancelled ? "Cancelled after " : ""}${res.organized + res.copied} organized (${res.copied} copied)` +
      (extra ? `, ${extra}` : "") + ". Undo is available.",
    res.failed.length ? "error" : "info"
  );
}));

// ---------- undo ----------

$("btn-undo")?.addEventListener("click", () => void guarded(renderUndoDialog));

async function renderUndoDialog(): Promise<void> {
  const files = await api.historyList(state.dir);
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
    const moveDests = new Set(moves.map((m) => m.dest));
    const undoneCount = h.undone.filter((d) => moveDests.has(d)).length;
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.className = "file";
    label.textContent = `${file.split(/[\\/]/).pop()} — ${moves.length} ops, ${undoneCount} undone`;
    const undoBtn = document.createElement("button");
    const allUndone = moves.length > 0 && undoneCount >= moves.length;
    undoBtn.textContent = allUndone ? "Undone" : "Undo";
    undoBtn.disabled = moves.length === 0 || allUndone;
    undoBtn.addEventListener("click", () => void guarded(async () => {
      const res = (await api.historyUndo(file)) as {
        reverted: number; failed: { path: string; error: string }[]; restoredAs: { path: string; as: string }[];
      };
      ($("undo-dialog") as HTMLDialogElement).close();
      await openDir(state.dir);
      const notes = [
        res.restoredAs.length ? `${res.restoredAs.length} restored under a new name because the original name was taken` : "",
        res.failed.length ? `${res.failed.length} could not be reverted (first: ${res.failed[0].error})` : "",
      ].filter(Boolean).join("; ");
      showStatus(`Reverted ${res.reverted} files.${notes ? " " + notes + "." : ""}`, res.failed.length ? "error" : "info");
    }));
    li.append(label, undoBtn);
    if (api.historyOpen) {
      const open = document.createElement("button");
      open.textContent = "Log";
      open.title = "Open this run's log in your editor";
      open.addEventListener("click", () => void api.historyOpen!(file).catch((e) => showStatus(message(e), "error")));
      li.append(open);
    }
    const delBtn = document.createElement("button");
    delBtn.textContent = "🗑";
    delBtn.title = "Delete this history entry";
    delBtn.setAttribute("aria-label", "Delete this history entry");
    delBtn.addEventListener("click", () => void guarded(async () => {
      if (!confirm("Delete this history entry? This run can no longer be undone.")) return;
      await api.historyDelete(file);
      await renderUndoDialog();
    }));
    li.append(delBtn);
    ul.appendChild(li);
  }
  ($("btn-undo-clear") as HTMLButtonElement).disabled = files.length === 0;
  $("btn-undo-clear").onclick = () => void guarded(async () => {
    if (!confirm(`Delete all ${files.length} history entries for this folder? None of these runs can be undone afterwards.`)) return;
    await api.historyClear(state.dir);
    ($("undo-dialog") as HTMLDialogElement).close();
    showStatus("History cleared.");
  });
  $("btn-undo-close").onclick = () => ($("undo-dialog") as HTMLDialogElement).close();
  const dlg = $("undo-dialog") as HTMLDialogElement;
  if (!dlg.open) dlg.showModal();
}

// ---------- rule editor (shared by the rules and auto dialogs) ----------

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
const NO_VALUE = new Set(["today", "yesterday", "this-month", "this-year", "has-gps", "no-gps"]);

/** Why a rule's value can't work, or null. */
function ruleProblem(r: Rule): string | null {
  if (!ruleConditionsFor(r.field).includes(r.condition)) return "pick a condition";
  if (NO_VALUE.has(r.condition)) return null;
  const v = r.value.trim();
  if (!v) return "needs a value";
  if (r.condition === "regex") {
    try {
      new RegExp(v);
    } catch {
      return "invalid regular expression";
    }
  }
  if (r.field === "size" && !/^\s*[\d.]+\s*([kmgtp]?i?b?)\s*$/i.test(v)) return "size like 10MB";
  if (["exactly", "before", "after", "taken-before", "taken-after"].includes(r.condition) && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return "date like 2024-01-31";
  }
  if (r.condition === "last-days" && !/^\d+$/.test(v)) return "number of days";
  return null;
}

/** One editable rule row bound to `rule` (a draft object: nothing is saved until Save). */
function ruleRow(rule: Rule, container: HTMLElement, actions: { remove: () => void; move?: (dir: -1 | 1) => void }, destHint: string): void {
  const row = document.createElement("div");
  row.className = "rule-row";
  const labelled = <T extends HTMLElement>(el: T, label: string): T => {
    el.setAttribute("aria-label", label);
    return el;
  };
  const fieldSel = labelled(document.createElement("select"), "Field");
  for (const f of FIELDS) {
    const o = document.createElement("option");
    o.value = f; o.textContent = f;
    fieldSel.appendChild(o);
  }
  fieldSel.value = rule.field;
  const condSel = labelled(document.createElement("select"), "Condition");
  const problem = document.createElement("span");
  problem.className = "rule-problem error";
  const check = () => {
    const p = ruleProblem(rule);
    problem.textContent = p ?? "";
    row.classList.toggle("invalid", !!p && rule.on);
  };
  const fill = () => {
    condSel.replaceChildren();
    for (const c of ruleConditionsFor(fieldSel.value)) {
      const o = document.createElement("option");
      o.value = c; o.textContent = c;
      condSel.appendChild(o);
    }
    if (!ruleConditionsFor(fieldSel.value).includes(rule.condition)) rule.condition = condSel.options[0]?.value ?? "";
    condSel.value = rule.condition;
  };
  fill();
  fieldSel.addEventListener("change", () => { rule.field = fieldSel.value; fill(); check(); });
  condSel.addEventListener("change", () => { rule.condition = condSel.value; check(); });

  const value = labelled(document.createElement("input"), "Value");
  value.type = "text"; value.placeholder = "value"; value.value = rule.value;
  value.addEventListener("input", () => { rule.value = value.value; check(); });

  const dest = labelled(document.createElement("input"), "Destination");
  dest.type = "text"; dest.placeholder = destHint; dest.value = rule.dest;
  dest.addEventListener("input", () => { rule.dest = dest.value; });

  const on = labelled(document.createElement("input"), "Enabled");
  on.type = "checkbox"; on.checked = rule.on; on.title = "enabled";
  on.addEventListener("change", () => { rule.on = on.checked; check(); });

  const tools = document.createElement("span");
  tools.className = "row-tools";
  if (actions.move) {
    for (const [dir, glyph, label] of [[-1, "↑", "Move up"], [1, "↓", "Move down"]] as const) {
      const b = labelled(document.createElement("button"), label);
      b.textContent = glyph; b.title = label;
      b.addEventListener("click", () => actions.move!(dir));
      tools.appendChild(b);
    }
  }
  const del = labelled(document.createElement("button"), "Remove rule");
  del.textContent = "×"; del.title = "remove";
  del.addEventListener("click", actions.remove);
  tools.appendChild(del);

  row.append(fieldSel, condSel, value, dest, on, tools, problem);
  container.appendChild(row);
  check();
}

const newRule = (): Rule => ({ id: `r${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, field: "ext", condition: "is", value: "", dest: "", on: true });
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// ---------- rules dialog ----------

let rulesDraft: RuleCfg | null = null;

$("btn-rules")?.addEventListener("click", () => void guarded(async () => {
  state.rules = (await api.getRules()) as RuleCfg;
  rulesDraft = clone(state.rules); // edits stay in the draft until Save; Cancel drops them
  $("rules-error").hidden = true;
  renderRulesDialog();
  ($("rules-dialog") as HTMLDialogElement).showModal();
}));

function renderRulesDialog(): void {
  const cfg = rulesDraft!;
  ($("combine-or") as HTMLInputElement).checked = cfg.combine === "or";
  ($("combine-and") as HTMLInputElement).checked = cfg.combine === "and";
  ($("dirs-from-rules") as HTMLInputElement).checked = cfg.dirsFromRules;
  const list = $("rules-list");
  list.replaceChildren();
  cfg.rules.forEach((rule, i) => ruleRow(rule, list, {
    remove: () => { cfg.rules.splice(i, 1); renderRulesDialog(); },
    move: (dir) => {
      const j = i + dir;
      if (j < 0 || j >= cfg.rules.length) return;
      [cfg.rules[i], cfg.rules[j]] = [cfg.rules[j], cfg.rules[i]]; // first match wins: order matters
      renderRulesDialog();
    },
  }, "dest: folder, template ({year}/{month}) or /absolute/path"));
}

$("combine-or")?.addEventListener("change", () => { rulesDraft!.combine = "or"; });
$("combine-and")?.addEventListener("change", () => { rulesDraft!.combine = "and"; });
$("dirs-from-rules")?.addEventListener("change", (e) => { rulesDraft!.dirsFromRules = (e.target as HTMLInputElement).checked; });

$("btn-add-rule")?.addEventListener("click", () => {
  rulesDraft!.rules.push(newRule());
  renderRulesDialog();
});

$("btn-rules-save")?.addEventListener("click", () => void guarded(async () => {
  const bad = rulesDraft!.rules.filter((r) => r.on && ruleProblem(r));
  if (bad.length) {
    $("rules-error").textContent = `${bad.length} enabled rule(s) need fixing before saving.`;
    $("rules-error").hidden = false;
    return;
  }
  await api.setRules(rulesDraft);
  state.rules = rulesDraft;
  ($("rules-dialog") as HTMLDialogElement).close();
  if (state.dir) await openDir(state.dir);
}));
$("btn-rules-cancel")?.addEventListener("click", () => ($("rules-dialog") as HTMLDialogElement).close());
$("btn-rules-export")?.addEventListener("click", () => {
  const data = JSON.stringify(rulesDraft, null, 2);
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
    const err = $("rules-error");
    try {
      const cfg = JSON.parse(await file.text()) as RuleCfg;
      if (cfg?.version !== 1 || !Array.isArray(cfg.rules)) throw new Error("not a File Organizer rules file");
      rulesDraft = { version: 1, combine: cfg.combine === "and" ? "and" : "or", dirsFromRules: !!cfg.dirsFromRules, rules: cfg.rules.filter((r) => r && FIELDS.includes(r.field)) };
      err.hidden = true;
      renderRulesDialog();
    } catch (e) {
      err.textContent = `Import failed: ${message(e)}`;
      err.hidden = false;
    }
  };
  input.click();
});

// ---------- auto rules dialog ----------

let autoDraft: AutoRule[] = [];
let autoRunning = new Set<string>();

$("btn-auto")?.addEventListener("click", () => void guarded(async () => {
  const res = (await api.autoGet()) as { rules: AutoRule[]; running?: string[] };
  autoDraft = clone(res.rules).map((r) => ({ ...r, rules: r.rules ?? [] }));
  autoRunning = new Set(res.running ?? []);
  $("auto-error").hidden = true;
  renderAutoList();
  ($("auto-dialog") as HTMLDialogElement).showModal();
}));

function renderAutoList(errors: Map<string, string> = new Map()): void {
  const list = $("auto-list");
  list.replaceChildren();
  autoDraft.forEach((rule, i) => {
    const card = document.createElement("fieldset");
    card.className = "auto-card";
    const legend = document.createElement("legend");
    legend.textContent = `Watch ${i + 1}` + (autoRunning.has(rule.id) ? " — running" : rule.on ? " — not running" : " — off");
    card.appendChild(legend);

    const pathRow = (label: string, value: string, set: (v: string) => void) => {
      const wrap = document.createElement("label");
      wrap.className = "auto-path";
      wrap.append(document.createTextNode(label));
      const input = document.createElement("input");
      input.type = "text"; input.value = value;
      input.addEventListener("input", () => set(input.value));
      const pick = document.createElement("button");
      pick.textContent = "…"; pick.title = `Pick ${label.toLowerCase()}`;
      pick.setAttribute("aria-label", `Pick ${label.toLowerCase()}`);
      pick.addEventListener("click", async (e) => {
        e.preventDefault();
        const dir = (await api.pickFolder()) as string | null;
        if (dir) { set(dir); input.value = dir; }
      });
      wrap.append(input, pick);
      return wrap;
    };
    card.append(
      pathRow("Watch folder", rule.src, (v) => { rule.src = v; }),
      pathRow("Destination", rule.dest, (v) => { rule.dest = v; }),
    );

    const conds = document.createElement("div");
    const heading = document.createElement("p");
    heading.className = "muted";
    heading.textContent = "Organize new files that match any of these (leave a row's destination empty to use the folder above, or give a subfolder/template):";
    conds.appendChild(heading);
    rule.rules.forEach((r, j) => ruleRow(r, conds, { remove: () => { rule.rules.splice(j, 1); renderAutoList(); } }, "subfolder (optional)"));
    const addCond = document.createElement("button");
    addCond.textContent = "+ Add condition";
    addCond.addEventListener("click", () => { rule.rules.push(newRule()); renderAutoList(); });

    const footer = document.createElement("div");
    footer.className = "auto-footer";
    const onLabel = document.createElement("label");
    const on = document.createElement("input");
    on.type = "checkbox"; on.checked = rule.on;
    on.addEventListener("change", () => { rule.on = on.checked; });
    onLabel.append(on, document.createTextNode(" Enabled"));
    const del = document.createElement("button");
    del.textContent = "Remove watch";
    del.className = "danger";
    del.addEventListener("click", () => { autoDraft.splice(i, 1); renderAutoList(); });
    footer.append(onLabel, addCond, del);

    card.append(conds, footer);
    const err = errors.get(rule.id);
    if (err) {
      const p = document.createElement("p");
      p.className = "error";
      p.textContent = `Not running: ${err}`;
      card.appendChild(p);
    }
    list.appendChild(card);
  });
}

$("btn-add-auto")?.addEventListener("click", async () => {
  const dir = (await api.pickFolder()) as string | null;
  if (!dir) return;
  autoDraft.push({ id: `a${Date.now()}`, src: dir, dest: `${dir}/Organized`, on: true, rules: [newRule()] });
  renderAutoList();
});
$("btn-auto-cancel")?.addEventListener("click", () => ($("auto-dialog") as HTMLDialogElement).close());
$("btn-auto-save")?.addEventListener("click", () => void guarded(async () => {
  const bad = autoDraft.filter((a) => a.on && a.rules.some((r) => r.on && ruleProblem(r)));
  if (bad.length) {
    $("auto-error").textContent = "Fix the highlighted conditions before saving.";
    $("auto-error").hidden = false;
    return;
  }
  const res = (await api.autoSet(autoDraft)) as { errors: { id: string; error: string }[]; running: string[] };
  autoRunning = new Set(res.running);
  const enabled = autoDraft.filter((a) => a.on).length;
  if (res.errors.length) {
    renderAutoList(new Map(res.errors.map((e) => [e.id, e.error])));
    $("auto-error").textContent = `${res.errors.length} of ${enabled} enabled watch(es) could not start — see below.`;
    $("auto-error").hidden = false;
    return;
  }
  ($("auto-dialog") as HTMLDialogElement).close();
  showStatus(enabled ? `Auto rules saved. ${res.running.length} watch folder(s) running.` : "Auto rules saved. No watch folders enabled.");
}));

// ---------- settings ----------

$("btn-settings")?.addEventListener("click", () => void guarded(async () => {
  state.settings = (await api.getSettings()) as Settings;
  const s = state.settings;
  ($("set-theme") as HTMLSelectElement).value = s.theme;
  ($("set-same-name") as HTMLSelectElement).value = s.sameName;
  ($("set-move") as HTMLInputElement).checked = s.move;
  ($("set-remove-empty") as HTMLInputElement).checked = s.removeEmptyDirs;
  ($("set-sanitize") as HTMLInputElement).checked = s.sanitizeNames;
  ($("set-autostart") as HTMLInputElement).checked = s.autostart;
  ($("set-telemetry") as HTMLInputElement).checked = s.telemetry;
  ($("set-online") as HTMLInputElement).checked = s.onlineLookup;
  ($("set-google-key") as HTMLInputElement).value = s.googleBooksKey;
  $("overwrite-note").hidden = s.sameName !== "overwrite";
  ($("settings-dialog") as HTMLDialogElement).showModal();
}));

$("set-theme")?.addEventListener("change", async (e) => {
  const theme = (e.target as HTMLSelectElement).value as Settings["theme"];
  applyTheme(theme);
  await saveSettings({ theme });
});
$("set-same-name")?.addEventListener("change", async (e) => {
  const sameName = (e.target as HTMLSelectElement).value as Settings["sameName"];
  $("overwrite-note").hidden = sameName !== "overwrite";
  await saveSettings({ sameName });
});
$("set-move")?.addEventListener("change", async (e) => {
  await saveSettings({ move: (e.target as HTMLInputElement).checked });
  renderDestPreview();
});
$("set-remove-empty")?.addEventListener("change", async (e) => {
  await saveSettings({ removeEmptyDirs: (e.target as HTMLInputElement).checked });
});
$("set-sanitize")?.addEventListener("change", async (e) => {
  await saveSettings({ sanitizeNames: (e.target as HTMLInputElement).checked });
});
$("set-autostart")?.addEventListener("change", async (e) => {
  await saveSettings({ autostart: (e.target as HTMLInputElement).checked });
});
$("set-telemetry")?.addEventListener("change", async (e) => {
  await saveSettings({ telemetry: (e.target as HTMLInputElement).checked });
});
$("set-online")?.addEventListener("change", async (e) => {
  await saveSettings({ onlineLookup: (e.target as HTMLInputElement).checked });
});
$("set-google-key")?.addEventListener("change", async (e) => {
  await saveSettings({ googleBooksKey: (e.target as HTMLInputElement).value.trim() });
});
$("btn-settings-close")?.addEventListener("click", () => ($("settings-dialog") as HTMLDialogElement).close());

// ---------- theme ----------

function applyTheme(theme: "light" | "dark" | "system"): void {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
}

// ---------- resizable gutters (mouse and keyboard) ----------

function wireGutters(): void {
  makeResizable($("gutter"), $("pane-chart"), 220, 520);
  makeResizable($("gutter2"), $("pane-dest"), 180, 460);
}

function makeResizable(gutter: HTMLElement, pane: HTMLElement, min: number, max: number): void {
  let startX = 0, startW = 0, dragging = false;
  const dir = pane.id === "pane-chart" ? 1 : -1;
  const setWidth = (w: number) => { pane.style.width = `${Math.min(max, Math.max(min, w))}px`; };
  gutter.addEventListener("mousedown", (e) => {
    dragging = true; startX = e.clientX; startW = pane.getBoundingClientRect().width;
    document.body.style.cursor = "col-resize";
  });
  window.addEventListener("mousemove", (e) => {
    if (dragging) setWidth(startW + (e.clientX - startX) * dir);
  });
  window.addEventListener("mouseup", () => { dragging = false; document.body.style.cursor = ""; });
  gutter.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 16 : e.key === "ArrowLeft" ? -16 : 0;
    if (!step) return;
    e.preventDefault();
    setWidth(pane.getBoundingClientRect().width + step * dir);
    renderFileRows();
  });
}
