import * as studio from "./engine.js";
const $ = id => document.getElementById(id);
const PER_PAGE = 48;
const FILTERS = [
  ["all", "All", () => true],
  ["selected", "Selected", x => x.selected],
  ["pending", "Not generated", x => x.status === "pending"],
  ["toreview", "To review", x => x.status === "done" && x.review === "unreviewed"],
  ["approved", "Approved", x => x.review === "approved"],
  ["rejected", "Rejected", x => x.review === "rejected"],
  ["failed", "Failed", x => x.status === "failed"],
];
let job = null, filter = "all", page = 0, viewing = null, box = [0, 0, 100, 100];
let pausing = false, busy = false, toastTimer = null;
const urls = new Map();   // Pictures of the open catalogue, as browser-local links.

/* ---------- helpers ---------- */
function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter(k => k != null));
  return n;
}
function toast(text, bad = false) {
  const t = $("toast");
  t.textContent = text; t.className = bad ? "bad" : "";
  // Re-open so the message sits above any open dialog.
  if (t.matches(":popover-open")) t.hidePopover();
  t.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidePopover(), bad ? 8000 : 3500);
}
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
async function show(img, x, kind) {
  const key = `${job.id}/${x.id}/${kind}/${kind.startsWith("output") ? x.output : ""}`;
  if (img.dataset.key === key) return;
  img.dataset.key = key; img.removeAttribute("src");
  if (!urls.has(key)) {
    const blob = await studio.file(job.id, x.id, kind);
    if (!blob || !job || !key.startsWith(job.id)) return;
    if (!urls.has(key)) urls.set(key, URL.createObjectURL(blob));
  }
  if (img.dataset.key === key) img.src = urls.get(key);
}
function dropPictures() { for (const u of urls.values()) URL.revokeObjectURL(u); urls.clear(); drawn = ""; }
function download(blob, name) {
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 600000);
}
const locked = () => job.running || job.extracting;
const find = id => job.items.find(x => x.id === id);
const visible = () => job.items.filter(FILTERS.find(f => f[0] === filter)[2]);
function ask(title, text, yes) {
  $("askTitle").textContent = title; $("askText").textContent = text; $("askYes").textContent = yes;
  const d = $("ask"); d.returnValue = ""; d.showModal();
  return new Promise(done => d.addEventListener("close", () => done(d.returnValue === "yes"), { once: true }));
}

/* ---------- settings ---------- */
const options = (sel, list) => sel.replaceChildren(...list.map(([v, t]) => el("option", { value: v, textContent: t })));
function fillModel() {
  const model = $("model").value, size = $("size").value, ratio = $("ratio").value;
  options($("size"), studio.MODELS[model].map(s => [s, s]));
  if (studio.MODELS[model].includes(size)) $("size").value = size;
  const ratios = studio.ratiosFor(model);
  options($("ratio"), [["auto", "Automatic"], ...ratios.map(r => [r, r])]);
  if (ratios.includes(ratio)) $("ratio").value = ratio;
}
function readSettings() {
  return { model: $("model").value, size: $("size").value, ratio: $("ratio").value, prompt: $("prompt").value.trim(),
    dpi: Number($("dpi").value), retries: Number($("retries").value) };
}
function restoreSettings(s) {
  if (!s || !studio.MODELS[s.model]) return;
  $("model").value = s.model; fillModel();
  $("size").value = s.size; $("ratio").value = s.ratio; $("prompt").value = s.prompt;
  $("dpi").value = s.dpi; $("retries").value = s.retries;
  const p = Object.entries(studio.PRESETS).find(([, text]) => text === s.prompt);
  $("preset").value = p ? p[0] : "Custom";
}

/* ---------- catalogues ---------- */
async function refreshJobs() {
  const list = await studio.listJobs();
  options($("jobs"), [["", "New catalogue"], ...list.map(j => [j.id, `${j.name} (${j.done} of ${j.count} done)`])]);
  $("jobs").value = job ? job.id : "";
}
function openJob(j) {
  dropPictures();
  job = j; filter = "all"; page = 0; pausing = false;
  restoreSettings(j.last_settings);
  render();
}
function closeJob() { job = null; dropPictures(); render(); }
studio.onChange(j => {
  if (!j.running && !j.extracting) {
    refreshJobs().catch(() => {});
    const { total, done } = j.batch || {};
    if (j.batch) toast(done === total ? `${plural(done, "artwork")} generated.` : `Stopped: ${done} of ${total} generated.`, done !== total);
    else toast(j.items.length ? `${plural(j.items.length, "artwork")} extracted.` : "No paintings found. Try One artwork per page.", !j.items.length);
    delete j.batch;
    if (job === j) pausing = false;
  }
  if (job !== j) return;
  render();
  if ($("view").open) renderView();
});

/* ---------- rendering ---------- */
function statusText(x) {
  if (x.status === "processing") return "Generating…";
  if (x.status === "failed") return "Failed: " + x.error;
  if (x.status === "done") return x.review === "approved" ? "Approved" : x.review === "rejected" ? "Rejected" : "Ready to review";
  return "Not generated";
}
function reviewButtons(x) {
  const make = (value, label, cls) => {
    const on = x.review === value;
    const b = el("button", { className: `btn quiet${on ? " on " + cls : ""}`, textContent: label, disabled: locked(),
      onclick: guard(() => change([{ id: x.id, review: on ? "unreviewed" : value }])) });
    b.setAttribute("aria-pressed", on); b.dataset.k = value;
    return b;
  };
  return el("div", { className: "quick" }, make("approved", "Approve", "yes"), make("rejected", "Reject", "no"));
}
function card(x) {
  const cb = el("input", { type: "checkbox", checked: x.selected, disabled: locked(),
    onchange: guard(async () => { try { await change([{ id: x.id, selected: cb.checked }]); } catch (e) { cb.checked = !cb.checked; throw e; } }) });
  cb.setAttribute("aria-label", "Select " + x.name); cb.dataset.k = "pick";
  const img = el("img", { alt: "" });
  show(img, x, x.output ? "output_thumb" : "thumb").catch(() => {});
  const open = el("button", { className: "open", onclick: () => openView(x.id) }, img);
  open.setAttribute("aria-label", "Open " + x.name); open.dataset.k = "open";
  const c = el("article", { className: "card" + (x.selected ? " sel" : "") }, open,
    el("label", { className: "pick" }, cb),
    el("div", { className: "info" }, el("strong", { textContent: x.name }),
      el("small", { textContent: `Page ${x.page}, ${x.width} × ${x.height} px` }),
      el("small", { className: "s-" + (x.review === "rejected" ? "failed" : x.status), textContent: statusText(x) })),
    x.status === "done" ? reviewButtons(x) : null);
  c.dataset.id = x.id;
  return c;
}
let drawn = "";
function render() {
  $("empty").hidden = !!job; $("work").hidden = !job;
  $("jobs").value = job ? job.id : "";
  if (!job) return;
  const items = job.items, picked = items.filter(x => x.selected);
  $("jobName").textContent = job.name;
  $("jobMeta").textContent = `${plural(items.length, "artwork")} from ${plural(job.page_count, "page")}, ${picked.length} selected`;

  $("notes").hidden = !job.warnings.length;
  $("notes").firstElementChild.textContent = plural(job.warnings.length, "extraction note");
  $("notes").lastElementChild.replaceChildren(...job.warnings.map(w => el("li", { textContent: w })));

  const n = { pending: picked.filter(x => x.status === "pending").length, failed: picked.filter(x => x.status === "failed").length, selected: picked.length };
  const label = { pending: `Generate new artworks (${n.pending})`, failed: `Retry failed (${n.failed})`, selected: `Regenerate all selected (${n.selected})` };
  for (const b of document.querySelectorAll("[data-run]")) { b.textContent = label[b.dataset.run]; b.disabled = busy || !n[b.dataset.run]; }
  $("runIdle").hidden = locked(); $("runLive").hidden = !locked(); $("pause").hidden = false;
  if (job.extracting) {
    $("liveText").textContent = `Extracting paintings: page ${Math.min(job.pages_done + 1, job.pages_total)} of ${job.pages_total}`;
    $("bar").max = job.pages_total; $("bar").value = job.pages_done;
    $("pause").disabled = pausing; $("pause").textContent = pausing ? "Stopping…" : "Stop extraction";
  }
  $("deleteJob").disabled = locked();
  if (job.running) {
    const now = items.find(x => x.status === "processing");
    const { at, total } = job.batch;
    $("liveText").textContent = `${pausing ? "Pausing after" : "Generating"} ${now ? now.name : "artwork"} (${at + 1} of ${total})`;
    $("bar").max = total; $("bar").value = at;
    $("pause").disabled = pausing; $("pause").textContent = pausing ? "Pausing…" : "Pause after current";
  }
  const failed = items.filter(x => x.status === "failed");
  $("problem").hidden = !failed.length || locked();
  if (failed.length) $("problem").textContent = `${plural(failed.length, "artwork")} failed. ${failed[failed.length - 1].error}`;

  $("filters").replaceChildren(...FILTERS.map(([id, text, test]) => {
    const b = el("button", { className: "btn quiet" + (filter === id ? " on" : ""), textContent: `${text} ${items.filter(test).length}`,
      onclick: () => { filter = id; page = 0; render(); $("filters").querySelector(".on").focus(); } });
    b.setAttribute("aria-pressed", filter === id);
    return b;
  }));
  const list = visible(), pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  page = Math.min(page, pages - 1);
  const shown = list.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  const key = JSON.stringify([job.id, locked(), shown]);
  if (key !== drawn) {   // Leave the gallery alone while polling finds nothing new.
    drawn = key;
    const a = document.activeElement, id = a?.closest?.(".card")?.dataset.id, k = a?.dataset?.k;
    $("grid").replaceChildren(...shown.map(card));
    if (id && k) $("grid").querySelector(`[data-id="${id}"] [data-k="${k}"]`)?.focus();
  }
  $("none").hidden = list.length > 0;
  $("selAll").disabled = $("selNone").disabled = locked();
  $("pager").hidden = pages < 2;
  $("pageText").textContent = `Page ${page + 1} of ${pages}`;
  $("prevPage").disabled = page === 0; $("nextPage").disabled = page >= pages - 1;
  const have = { approved: items.some(x => x.output && x.review === "approved"), all: items.some(x => x.output), originals: picked.length > 0 };
  for (const b of document.querySelectorAll("[data-export]")) b.disabled = locked() || !have[b.dataset.export];
}
async function change(changes) {
  if (!changes.length) return;
  const j = job;
  await studio.update(j, changes);
  if (job !== j) return;
  render();
  if ($("view").open) renderView();
}

/* ---------- artwork viewer ---------- */
function openView(id) {
  viewing = id; setCrop(false); $("vPrompt").value = find(id).prompt || "";
  renderView();
  if (!$("view").open) $("view").showModal();
}
function renderView() {
  const x = find(viewing); if (!x) return;
  $("vName").textContent = x.name;
  $("vMeta").textContent = `Page ${x.page}, ${x.source}`;
  $("capA").textContent = `Original, ${x.width} × ${x.height} px`;
  show($("imgA"), x, "original").catch(() => {});
  $("imgB").parentElement.hidden = !x.output; $("noB").hidden = !!x.output;
  $("capB").textContent = x.output ? `Generated, ${x.output_width} × ${x.output_height} px` : "Generated";
  if (x.output) show($("imgB"), x, "output").catch(() => {});
  $("noB").textContent = x.status === "processing" ? "Generating…" : "Not generated yet";
  $("vError").hidden = x.status !== "failed"; $("vError").textContent = x.error;
  $("vDown").hidden = !x.output;
  $("vApprove").hidden = $("vReject").hidden = x.status !== "done";
  for (const [b, v, c] of [[$("vApprove"), "approved", "yes"], [$("vReject"), "rejected", "no"]]) {
    b.className = "btn" + (x.review === v ? " on " + c : ""); b.setAttribute("aria-pressed", x.review === v); b.disabled = locked();
  }
  $("vPrompt").disabled = $("cropToggle").disabled = $("cropGo").disabled = locked();
  const list = visible(), i = list.indexOf(x);
  $("vPrev").disabled = i <= 0; $("vNext").disabled = i < 0 || i >= list.length - 1;
}
async function savePrompt() {
  const x = job && find(viewing); if (!x || locked()) return;
  const text = $("vPrompt").value.trim();
  if (text !== (x.prompt || "")) await change([{ id: x.id, prompt: text }]);
}
const review = value => guard(() => change([{ id: viewing, review: find(viewing).review === value ? "unreviewed" : value }]));
const step = d => guard(async () => {
  const list = visible(), next = list[list.indexOf(find(viewing)) + d];
  await savePrompt();
  if (next) openView(next.id);
});

/* ---------- crop ---------- */
function setCrop(on) {
  $("cropForm").hidden = !on; $("pair").classList.toggle("crop", on); $("box").hidden = !on;
  $("cropToggle").textContent = on ? "Cancel crop" : "Crop or split original";
  if (on) { box = [0, 0, 100, 100]; $("cr").value = $("cc").value = 1; writeBox(); }
}
function writeBox() { box.forEach((v, i) => { $("c" + i).value = Math.round(v * 10) / 10; }); drawBox(); }
function drawBox() {
  const [a, b, c, d] = box, r = Math.max(1, +$("cr").value || 1), k = Math.max(1, +$("cc").value || 1);
  Object.assign($("box").style, { left: a + "%", top: b + "%", width: Math.max(0, c - a) + "%", height: Math.max(0, d - b) + "%", backgroundSize: `${100 / k}% ${100 / r}%` });
  $("cropGo").textContent = `Create ${plural(r * k, "crop")}`;
}
let from = null;
function point(e) {
  const r = $("imgA").getBoundingClientRect(), pin = v => Math.min(100, Math.max(0, v));
  return [pin((e.clientX - r.left) / r.width * 100), pin((e.clientY - r.top) / r.height * 100)];
}
$("stage").addEventListener("pointerdown", e => {
  if ($("cropForm").hidden) return;
  e.preventDefault(); $("stage").setPointerCapture(e.pointerId); from = point(e);
});
$("stage").addEventListener("pointermove", e => {
  if (!from) return;
  const [x, y] = point(e);
  if (Math.abs(x - from[0]) < 1 || Math.abs(y - from[1]) < 1) return;
  box = [Math.min(x, from[0]), Math.min(y, from[1]), Math.max(x, from[0]), Math.max(y, from[1])];
  writeBox();
});
for (const t of ["pointerup", "pointercancel"]) $("stage").addEventListener(t, () => { from = null; });
for (let i = 0; i < 4; i++) $("c" + i).addEventListener("input", () => { box[i] = Number($("c" + i).value); drawBox(); });
$("cr").addEventListener("input", drawBox); $("cc").addEventListener("input", drawBox);
$("cropToggle").onclick = () => setCrop($("cropForm").hidden);
$("cropForm").onsubmit = guard(async e => {
  e.preventDefault(); await savePrompt();
  const before = job.items.length;
  $("cropGo").disabled = true;
  try { await studio.crop(job, find(viewing), box, +$("cr").value, +$("cc").value); }
  finally { $("cropGo").disabled = false; }
  // New crops are added at the end of the gallery, so go there.
  filter = "all"; page = Math.floor(before / PER_PAGE);
  $("view").close(); render();
  toast(`${plural(job.items.length - before, "crop")} added. The full original is now deselected.`);
});

/* ---------- controls ---------- */
$("vApprove").onclick = review("approved"); $("vReject").onclick = review("rejected");
$("vPrev").onclick = step(-1); $("vNext").onclick = step(1);
$("vDown").onclick = guard(async () => { const x = find(viewing); download(await studio.file(job.id, x.id, "output"), studio.fileName(x)); });
$("vClose").onclick = () => $("view").close();
$("view").addEventListener("close", guard(savePrompt));
$("vPrompt").addEventListener("change", guard(savePrompt));
$("askYes").onclick = () => $("ask").close("yes"); $("askNo").onclick = () => $("ask").close("");
$("prevPage").onclick = () => { page--; render(); scrollTo(0, 0); };
$("nextPage").onclick = () => { page++; render(); scrollTo(0, 0); };
$("selAll").onclick = guard(() => change(visible().filter(x => !x.selected).map(x => ({ id: x.id, selected: true }))));
$("selNone").onclick = guard(() => change(job.items.filter(x => x.selected).map(x => ({ id: x.id, selected: false }))));
$("model").onchange = fillModel;
$("preset").onchange = () => { $("prompt").value = studio.PRESETS[$("preset").value]; if (!$("prompt").value) $("prompt").focus(); };
$("prompt").oninput = () => { if ($("prompt").value !== studio.PRESETS[$("preset").value]) $("preset").value = "Custom"; };
$("mode").onchange = () => { $("gridOpts").hidden = $("mode").value !== "grid"; };
$("showKey").onclick = () => {
  const show = $("key").type === "password";
  $("key").type = show ? "text" : "password"; $("showKey").textContent = show ? "Hide" : "Show"; $("showKey").setAttribute("aria-pressed", show);
};
$("clearKey").onclick = () => { $("key").value = ""; $("key").focus(); };
$("jobs").onchange = guard(async () => {
  const id = $("jobs").value;
  if (!id) return closeJob();
  try { openJob(await studio.openJob(id)); } catch (e) { $("jobs").value = job ? job.id : ""; throw e; }
});

function showFile() {
  const f = $("pdf").files[0];
  $("pdfName").textContent = f ? f.name : "Choose a PDF or drop it here";
  $("pdfInfo").textContent = f ? `${(f.size / 1048576).toFixed(1)} MB` : "Stays on this computer";
  $("extractBtn").disabled = !f || busy;
}
$("pdf").onchange = showFile;
for (const t of ["dragenter", "dragover"]) $("drop").addEventListener(t, () => $("drop").classList.add("over"));
for (const t of ["dragleave", "drop"]) $("drop").addEventListener(t, () => $("drop").classList.remove("over"));
$("extractForm").onsubmit = guard(async e => {
  e.preventDefault();
  const f = $("pdf").files[0];
  if (!f || busy) return;
  const grid = $("mode").value === "grid";
  busy = true; $("extractBtn").disabled = true; $("extractBtn").textContent = "Opening PDF…";
  try {
    const keep = readSettings();
    const j = await studio.extract(f, { mode: $("mode").value, pages: $("pages").value, minPx: $("minpx").value, dpi: $("xdpi").value,
      rows: grid ? $("rows").value : 1, cols: grid ? $("cols").value : 1 });
    openJob(j); restoreSettings(keep);
    await refreshJobs();
  } finally { busy = false; $("extractBtn").textContent = "Extract paintings"; showFile(); render(); }
});

for (const b of document.querySelectorAll("[data-run]")) b.onclick = guard(async () => {
  const policy = b.dataset.run, key = $("key").value.trim(), settings = readSettings();
  if (!key) { $("key").focus(); throw new Error("Paste your Gemini API key first."); }
  if (!settings.prompt) { $("prompt").focus(); throw new Error("Write a master prompt first."); }
  studio.validate(settings);
  const count = studio.matching(job, policy).length;
  const text = `${settings.model} at ${settings.size}, one artwork at a time. Google may bill each request to your account, including retries. Keep this tab open until it finishes.` +
    (policy === "selected" ? "\n\nNew results replace the current ones in the gallery and need review again." : "");
  if (!await ask(`Send ${plural(count, "artwork")} to Google?`, text, "Start generating")) return;
  busy = true; render(); toast("Checking your key with Google…");
  try { pausing = false; await studio.start(job, key, settings, policy); toast("Generating started."); }
  finally { busy = false; showFile(); render(); }
});
$("pause").onclick = () => { studio.stop(job); pausing = true; render(); };
for (const b of document.querySelectorAll("[data-export]")) b.onclick = guard(async () => {
  toast("Preparing the ZIP…");
  const files = await studio.exportZips(job, b.dataset.export);
  for (const [name, blob] of files) { download(blob, name); await new Promise(r => setTimeout(r, 800)); }
  toast(files.length > 1 ? `${files.length} ZIP files downloaded. Allow several downloads if the browser asks.` : "ZIP downloaded.");
});
$("deleteJob").onclick = guard(async () => {
  if (!await ask("Delete this catalogue?", `${job.name}, with all its artworks, is deleted from this browser permanently. Download what you need first.`, "Delete catalogue")) return;
  await studio.deleteJob(job); closeJob(); await refreshJobs(); toast("Catalogue deleted.");
});
addEventListener("beforeunload", e => { if (studio.busy()) e.preventDefault(); });

guard(async () => {
  options($("model"), Object.keys(studio.MODELS).map((m, i) => [m, m + (i ? "" : " (default)")]));
  options($("preset"), Object.keys(studio.PRESETS).map(p => [p, p]));
  fillModel(); $("prompt").value = studio.PRESETS[$("preset").value];
  try { await studio.init(); }
  catch (e) { $("empty").firstElementChild.textContent = "The studio cannot open here"; $("empty").lastElementChild.textContent = e.message; busy = true; return; }
  await refreshJobs();
  document.body.dataset.ready = "1";
})();
