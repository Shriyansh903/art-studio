// The studio's engine. Everything runs in this browser: files are kept in IndexedDB,
// and the only outside service contacted is Google's Gemini API.
import * as pdfjs from "./vendor/pdf.min.mjs";
const vendor = p => new URL("./vendor/" + p, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = vendor("pdf.worker.min.mjs");
const { OPS } = pdfjs;

export const MODELS = {
  "gemini-nano-banana-3": ["1K", "2K", "4K", "8K"],
  "gemini-nano-banana-2.1": ["1K", "2K", "4K"],
  "gemini-3.1-flash-image": ["1K", "2K", "4K"],
  "gemini-3-pro-image": ["1K", "2K", "4K"],
};
export const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"];
const EXTREME = ["1:4", "4:1", "1:8", "8:1"];
export const ratiosFor = model => RATIOS.filter(r => model !== "gemini-3-pro-image" || !EXTREME.includes(r));
export const PRESETS = {
  "Original painting": "Create a genuinely original, premium wall-art painting inspired by the reference's broad theme, palette and mood. Reinterpret the composition, brushwork, details and arrangement rather than tracing or duplicating any distinctive protected artwork. Keep visual balance, refined texture, clear focal hierarchy and commercially polished detail. Deliver only a flat, full-bleed artwork, edge to edge; no interior mockup, furniture, frame, decorative border, lettering, signatures or product labels. Avoid excessive elements or artificial-looking textures. Preserve the requested art orientation and produce one finished painting.",
  "Wallpaper redesign": "Create a fresh, original premium wallpaper mural drawing inspiration only from the broad theme and atmosphere of the reference. Recompose motifs, scale, rhythm and details. Keep the principal focal elements in the upper and middle portions; use quieter negative space below for furniture. Deliver a flat edge-to-edge mural, no room, furniture, frame or mockup. Keep details balanced and refined, avoid overcrowding, and build an elegant print-friendly palette.",
  "Fine embroidery": "Create an original motif inspired by the broad theme and palette. Reinterpret the motif geometry and arrangement. Render fine, lightweight individual golden embroidery threads with controlled stitch direction, sparse refined density, believable subtle highlights, delicate depth and clean edges; avoid bulky rope-like stitching or excessive ornament. Deliver only the flat artwork against a clean suitable background, with no room, frame or mockup.",
  "Painterly fine art": "Create a new gallery-quality fine-art painting inspired by the reference's genre, mood and general colours. Invent a distinct composition and details. Use convincing layered brushwork, varied tonal values, subtle impasto where appropriate, beautiful edges and atmospheric depth. No frame, room background, text or mockup. Deliver one complete edge-to-edge painting.",
  "Custom": ""
};

const API = "https://generativelanguage.googleapis.com/v1beta/";
const MAX_PIXELS = 40e6, MAX_SIDE = 8192, MAX_ITEMS = 3000, MAX_PDF = 1024 ** 3, INLINE_LIMIT = 12e6;
const live = new Map();   // id -> { job, stop } while extracting or generating
let notify = () => {};
export const onChange = fn => { notify = fn; };
export const busy = () => live.size > 0;

const now = () => new Date().toISOString();
const newId = (n = 12) => crypto.randomUUID().replaceAll("-", "").slice(0, n);
const wait = (ms, signal) => new Promise(done => {
  const t = setTimeout(done, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
});

/* ---------- storage ---------- */
let db;
const request = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
function friendly(e) {
  if (e?.name === "QuotaExceededError") return new Error("This browser's storage is full. Download your ZIP, then delete old catalogues.");
  return e instanceof Error ? e : new Error(String(e));
}
async function write(stores, fn) {
  try {
    const tx = db.transaction(stores, "readwrite");
    const done = new Promise((ok, no) => { tx.oncomplete = ok; tx.onabort = tx.onerror = () => no(tx.error); });
    fn(...stores.map(s => tx.objectStore(s)));
    await done;
  } catch (e) { throw friendly(e); }
}
const save = job => write(["jobs"], jobs => jobs.put(job));
const read = (store, key) => request(db.transaction(store).objectStore(store).get(key));
const fileKey = (jid, iid, kind) => `${jid}/${iid}/${kind}`;
export const file = (jid, iid, kind) => read("files", fileKey(jid, iid, kind));

export async function init() {
  // One tab at a time, so two tabs never send the same artwork to Google twice.
  const first = await new Promise(ok => {
    if (!navigator.locks) return ok(true);
    navigator.locks.request("modern-art-studio", { ifAvailable: true }, lock => { ok(!!lock); return lock ? new Promise(() => {}) : null; });
  });
  if (!first) throw new Error("Modern ART Studio is already open in another tab. Use that tab, or close it and reload this page.");
  const open = indexedDB.open("modern-art-studio", 1);
  open.onupgradeneeded = () => { open.result.createObjectStore("jobs", { keyPath: "id" }); open.result.createObjectStore("files"); };
  try { db = await request(open); } catch { throw new Error("This browser blocks storage for this page. Turn off private browsing and reload."); }
  navigator.storage?.persist?.().catch(() => {});
  for (const job of await request(db.transaction("jobs").objectStore("jobs").getAll())) {
    if (!job.running && !job.extracting) continue;
    if (job.extracting) job.warnings.push("Extraction was interrupted because the page closed. Upload the PDF again for the missing pages.");
    for (const x of job.items) if (x.status === "processing") { x.status = "failed"; x.error = "The page closed during this request. Google may have charged for it, so check your usage before retrying."; }
    job.running = job.extracting = false;
    await save(job);
  }
}
export async function listJobs() {
  const all = await request(db.transaction("jobs").objectStore("jobs").getAll());
  return all.map(j => ({ id: j.id, name: j.name, created: j.created, count: j.items.length, done: j.items.filter(x => x.status === "done").length }))
    .sort((a, b) => b.created.localeCompare(a.created));
}
export async function openJob(id) {
  const job = live.get(id)?.job || await read("jobs", id);
  if (!job) throw new Error("Catalogue not found.");
  return job;
}
function idle(job) { if (live.has(job.id)) throw new Error("Wait for the current extraction or batch to finish."); }
export async function deleteJob(job) {
  idle(job);
  await write(["jobs", "files"], (jobs, files) => { jobs.delete(job.id); files.delete(IDBKeyRange.bound(job.id + "/", job.id + "0")); });
}
export async function update(job, changes) {
  idle(job);
  for (const c of changes) {
    const x = job.items.find(i => i.id === c.id);
    if ("selected" in c) x.selected = c.selected;
    if ("review" in c && x.status === "done") x.review = c.review;
    if ("prompt" in c) x.prompt = c.prompt.slice(0, 20000);
  }
  await save(job);
}
export function stop(job) { live.get(job.id)?.stop.abort(); }

/* ---------- pictures ---------- */
function canvas(w, h) { return Object.assign(document.createElement("canvas"), { width: w, height: h }); }
function encode(c, type, quality) {
  return new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error("The picture is too large for this browser.")), type, quality));
}
function free(c) { c.width = c.height = 0; }
async function draw(source, sx, sy, sw, sh, w, h) {
  const c = canvas(w, h), g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
  g.imageSmoothingQuality = "high"; g.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
  return c;
}
async function thumbnail(source, w, h) {
  const k = Math.min(1, 460 / w, 340 / h);
  const c = await draw(source, 0, 0, w, h, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  const b = await encode(c, "image/jpeg", .82); free(c); return b;
}
async function addItem(job, c, page, source) {
  const n = String(job.items.length + 1).padStart(4, "0"), id = `art_${n}_${newId(6)}`;
  const original = await encode(c, "image/png"), thumb = await thumbnail(c, c.width, c.height);
  const item = { id, name: `Painting ${n}`, page, source, width: c.width, height: c.height, status: "pending", review: "unreviewed", selected: true, error: "", output: null };
  free(c);
  await write(["files"], files => { files.put(original, fileKey(job.id, id, "original")); files.put(thumb, fileKey(job.id, id, "thumb")); });
  job.items.push(item);
}

/* ---------- PDF extraction ---------- */
class FileRange extends pdfjs.PDFDataRangeTransport {   // Reads the PDF piece by piece, so big files do not fill the memory.
  constructor(f, start) { super(f.size, start); this.f = f; }
  requestDataRange(a, b) { this.f.slice(a, b).arrayBuffer().then(d => this.onDataRange(a, new Uint8Array(d))); }
}
export function parsePages(text, n) {
  if (!text.trim()) return Array.from({ length: n }, (_, i) => i + 1);
  const pages = new Set();
  for (const part of text.split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error("Write pages like 1-5,8,10.");
    const a = +m[1], b = +(m[2] || m[1]);
    if (a < 1 || b > n || b < a) throw new Error(`This PDF has pages 1 to ${n}.`);
    for (let i = a; i <= b; i++) pages.add(i);
  }
  return [...pages].sort((a, b) => a - b);
}
const area = r => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
const both = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const times = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
function bounds(m, [a, b, c, d]) {
  const pts = [[a, b], [c, b], [a, d], [c, d]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
// Finds where each large picture is visible on the page, following the page's own transforms and crop frames.
async function regions(page, view, minPx) {
  const { fnArray, argsArray } = await page.getOperatorList();
  const whole = [0, 0, view.width, view.height], stack = [], found = [];
  let m = view.transform, clip = whole, clipping = false;
  const push = () => stack.push([m, clip]), pop = () => { if (stack.length) [m, clip] = stack.pop(); };
  for (let i = 0; i < fnArray.length; i++) {
    const a = argsArray[i];
    switch (fnArray[i]) {
      case OPS.save: push(); break;
      case OPS.restore: pop(); break;
      case OPS.transform: m = times(m, a); break;
      case OPS.paintFormXObjectBegin:
        push(); if (a[0]) m = times(m, a[0]); if (a[1]) clip = both(clip, bounds(m, a[1])); break;
      case OPS.paintFormXObjectEnd: pop(); break;
      case OPS.clip: case OPS.eoClip: clipping = true; break;
      case OPS.constructPath:
        if (clipping && a[2]) clip = both(clip, bounds(m, a[2]));
        clipping = false; break;
      case OPS.paintImageXObject: case OPS.paintInlineImageXObject: {
        const [w, h] = fnArray[i] === OPS.paintImageXObject ? [a[1], a[2]] : [a[0].width, a[0].height];
        const full = bounds(m, [0, 0, 1, 1]), rect = both(clip, full);
        if (Math.min(w, h) < minPx || area(rect) < area(whole) * .035 || Math.min(rect[2] - rect[0], rect[3] - rect[1]) < 24) break;
        found.push({ rect, density: Math.max(w, h) / Math.max(full[2] - full[0], full[3] - full[1]) });
      }
    }
  }
  const keep = [];   // Overlapping layers: the largest wins.
  for (const f of found.sort((a, b) => area(b.rect) - area(a.rect)))
    if (!keep.some(k => area(both(f.rect, k.rect)) / Math.max(1, Math.min(area(f.rect), area(k.rect))) > .92)) keep.push(f);
  return keep.sort((a, b) => Math.round(a.rect[1] / 12) - Math.round(b.rect[1] / 12) || a.rect[0] - b.rect[0]);
}
async function render(page, [x0, y0, x1, y1], dpi, density = 0) {
  const w = x1 - x0, h = y1 - y0;
  const scale = Math.min(Math.max(dpi / 72, Math.min(density, 8)), MAX_SIDE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
  const c = canvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  await page.render({ canvas: c, viewport: page.getViewport({ scale, offsetX: -x0 * scale, offsetY: -y0 * scale }), background: "#fff" }).promise;
  return c;
}
export async function extract(pdf, o) {
  if (!/\.pdf$/i.test(pdf.name)) throw new Error("Choose a PDF file.");
  if (!pdf.size || pdf.size > MAX_PDF) throw new Error("The PDF is empty or over 1 GB.");
  const num = (v, a, b, what) => { v = Number(v); if (!Number.isInteger(v) || v < a || v > b) throw new Error(`${what} must be ${a} to ${b}.`); return v; };
  const dpi = num(o.dpi, 60, 400, "Render DPI"), minPx = num(o.minPx, 50, 3000, "Smallest image");
  const rows = num(o.rows, 1, 12, "Rows"), cols = num(o.cols, 1, 12, "Columns");
  let doc;
  const range = new FileRange(pdf, new Uint8Array(await pdf.slice(0, 65536).arrayBuffer()));
  const task = pdfjs.getDocument({ range, disableAutoFetch: true, disableStream: true, cMapUrl: vendor("cmaps/"), cMapPacked: true,
    standardFontDataUrl: vendor("standard_fonts/"), wasmUrl: vendor("wasm/"), iccUrl: vendor("iccs/") });
  try { doc = await task.promise; }
  catch (e) { task.destroy(); throw new Error(e?.name === "PasswordException" ? "Remove the PDF's password first." : "This file could not be opened as a PDF."); }
  let pages;
  try { pages = parsePages(o.pages, doc.numPages); } catch (e) { task.destroy(); throw e; }
  const job = { id: newId(), name: pdf.name.slice(0, 180), created: now(), page_count: doc.numPages, items: [], warnings: [], running: false,
    extracting: true, pages_done: 0, pages_total: pages.length };
  await save(job);
  const stopper = new AbortController();
  live.set(job.id, { job, stop: stopper });
  extractPages(job, task, doc, pages, { mode: o.mode, dpi, minPx, rows, cols }, stopper.signal);
  return job;
}
async function extractPages(job, task, doc, pages, o, signal) {
  try {
    for (const n of pages) {
      if (signal.aborted) { job.warnings.push(`Extraction stopped before page ${n}.`); break; }
      let page;
      try { page = await doc.getPage(n); await extractPage(job, page, n, o); }
      catch (e) { if (/storage is full/.test(e.message)) throw e; job.warnings.push(`Page ${n}: could not be read (${e.message}).`); }
      page?.cleanup();
      job.pages_done++;
      if (job.items.length >= MAX_ITEMS) { job.warnings.push(`Stopped at page ${n}: the limit is ${MAX_ITEMS} artworks per catalogue.`); break; }
      await save(job); notify(job);
    }
  } catch (e) { job.warnings.push("Extraction stopped: " + e.message); }
  finally {
    task.destroy();
    job.extracting = false; live.delete(job.id);
    await save(job).catch(() => {});
    notify(job);
  }
}
async function extractPage(job, page, n, { mode, dpi, minPx, rows, cols }) {
  const view = page.getViewport({ scale: 1 }), whole = [0, 0, view.width, view.height];
  const found = mode === "page" || mode === "grid" ? [] : await regions(page, view, minPx);
  if (found.length) { for (const f of found) await addItem(job, await render(page, f.rect, dpi, f.density), n, "embedded image"); }
  else if (mode === "embedded") job.warnings.push(`Page ${n}: no large embedded image. Try Auto or One artwork per page.`);
  else if (mode === "grid") {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++)
      await addItem(job, await render(page, [view.width * c / cols, view.height * r / rows, view.width * (c + 1) / cols, view.height * (r + 1) / rows], dpi), n, "page grid");
  } else {
    await addItem(job, await render(page, whole, dpi), n, "whole page");
    if (mode === "auto") job.warnings.push(`Page ${n}: saved as a whole page. Crop or split it if needed.`);
  }
}
export async function crop(job, item, box, rows, cols) {
  idle(job);
  const [a, b, c, d] = box.map(Number);
  if (!(a >= 0 && a < c && c <= 100 && b >= 0 && b < d && d <= 100)) throw new Error("Left must be less than right and top less than bottom, from 0 to 100.");
  if (![rows, cols].every(v => Number.isInteger(v) && v >= 1 && v <= 12)) throw new Error("Rows and columns must be 1 to 12.");
  const image = await createImageBitmap(await file(job.id, item.id, "original"));
  const X = i => Math.round(image.width * (a + (c - a) * i / cols) / 100), Y = i => Math.round(image.height * (b + (d - b) * i / rows) / 100);
  if ((X(cols) - X(0)) / cols < 10 || (Y(rows) - Y(0)) / rows < 10) throw new Error("The crops are too small.");
  for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
    const w = X(k + 1) - X(k), h = Y(r + 1) - Y(r);
    await addItem(job, await draw(image, X(k), Y(r), w, h, w, h), item.page, `crop of ${item.name}`);
  }
  image.close();
  item.selected = false;
  await save(job);
}

/* ---------- Google Gemini ---------- */
class ApiError extends Error { constructor(text, { retry = false, fatal = false } = {}) { super(text); this.retry = retry; this.fatal = fatal; } }
const LABEL = { 400: "Google did not accept the request", 401: "Google rejected the API key", 403: "Google refused access. Check the key's permissions and billing", 404: "This model is not available for your key", 429: "Google's rate limit or quota was reached" };
async function httpError(r) {
  let detail = "";
  try { detail = (await r.json()).error?.message || ""; } catch { /* no details given */ }
  return new ApiError(`${LABEL[r.status] || "Google had a problem"} (${r.status}).${detail ? " " + detail.slice(0, 300) : ""}`,
    { retry: [429, 500, 502, 503, 504].includes(r.status), fatal: [400, 401, 403, 404].includes(r.status) });
}
// Free request: confirms the key and model before any paid one.
export async function checkKey(key, model) {
  let r;
  try { r = await fetch(API + "models/" + model, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(30000) }); }
  catch { throw new Error("Could not reach Google. Check your internet connection or firewall, and that the key has no odd characters."); }
  if (!r.ok) throw await httpError(r);
}
const base64 = blob => new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(f.result.slice(f.result.indexOf(",") + 1)); f.onerror = () => no(f.error); f.readAsDataURL(blob); });
async function reference(blob) {   // Google limits the size of pictures sent inside a request.
  if (blob.size <= INLINE_LIMIT) return blob;
  const image = await createImageBitmap(blob);
  for (let k = 1; ; k *= .8) {
    const c = await draw(image, 0, 0, image.width, image.height, Math.round(image.width * k), Math.round(image.height * k));
    const b = await encode(c, "image/jpeg", .92); free(c);
    if (b.size <= INLINE_LIMIT) { image.close(); return b; }
  }
}
// The Api-Revision header is left out on purpose: Google blocks web pages that send it.
async function generate(key, original, prompt, s) {
  const ref = await reference(original);
  const format = { type: "image", mime_type: "image/png", image_size: s.size };
  if (s.ratio !== "auto") format.aspect_ratio = s.ratio;
  const body = JSON.stringify({ model: s.model, input: [{ type: "text", text: prompt }, { type: "image", mime_type: ref.type, data: await base64(ref) }], response_format: format });
  let r, reply;
  try {
    r = await fetch(API + "interactions", { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body, signal: AbortSignal.timeout(600000) });
    if (r.ok) reply = await r.json();
  } catch { throw new ApiError("The connection to Google was lost. Google may still have charged for it, so check your usage before retrying."); }
  if (!r.ok) throw await httpError(r);
  const parts = [...(reply.steps || []).filter(x => x.type === "model_output").flatMap(x => x.content || []), reply.output_image].filter(Boolean);
  const data = parts.find(p => p.data && (p.type === "image" || p === reply.output_image))?.data;
  if (!data) throw new ApiError("Google returned no image. The prompt or picture may have been declined.");
  const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
  return bytes;
}
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
export function crc32(bytes) { let c = ~0; for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8); return ~c >>> 0; }
// Writes the print DPI into the file without touching its pixels.
export function tagDpi(b, dpi) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b[0] === 0x89 && b[1] === 0x50) {
    const chunk = new Uint8Array(21), c = new DataView(chunk.buffer), ppm = Math.round(dpi / .0254);
    c.setUint32(0, 9); chunk.set([112, 72, 89, 115], 4); c.setUint32(8, ppm); c.setUint32(12, ppm); chunk[16] = 1; c.setUint32(17, crc32(chunk.subarray(4, 17)));
    const parts = [b.subarray(0, 33), chunk];
    let p = 33, from = 33;
    while (p + 8 <= b.length) {
      const size = v.getUint32(p) + 12, name = String.fromCharCode(...b.subarray(p + 4, p + 8));
      if (name === "IDAT") break;
      if (name === "pHYs") { parts.push(b.subarray(from, p)); from = p + size; }
      p += size;
    }
    parts.push(b.subarray(from));
    return new Blob(parts, { type: "image/png" });
  }
  if (b[0] === 0xFF && b[1] === 0xD8) {
    if (b[2] === 0xFF && b[3] === 0xE0 && b[6] === 0x4A && b[7] === 0x46) { b[13] = 1; v.setUint16(14, dpi); v.setUint16(16, dpi); return new Blob([b], { type: "image/jpeg" }); }
    return new Blob([b.subarray(0, 2), new Uint8Array([0xFF, 0xE0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, dpi >> 8, dpi & 255, dpi >> 8, dpi & 255, 0, 0]), b.subarray(2)], { type: "image/jpeg" });
  }
  if (b[0] === 0x52 && b[8] === 0x57) return new Blob([b], { type: "image/webp" });
  throw new ApiError("Google sent a picture in an unknown format.");
}
export function validate(s) {
  if (!MODELS[s.model]?.includes(s.size)) throw new Error("Choose a model and resolution.");
  if (s.ratio !== "auto" && !ratiosFor(s.model).includes(s.ratio)) throw new Error("This model does not support that shape.");
  if (!s.prompt || s.prompt.length > 20000) throw new Error("Write a master prompt of up to 20,000 characters.");
  if (!Number.isInteger(s.dpi) || s.dpi < 72 || s.dpi > 600) throw new Error("DPI tag must be 72 to 600.");
  if (!Number.isInteger(s.retries) || s.retries < 0 || s.retries > 3) throw new Error("Automatic retries must be 0 to 3.");
}
export const matching = (job, policy) => job.items.filter(x => x.selected && (policy === "selected" || x.status === policy));
export async function start(job, key, settings, policy) {
  idle(job); validate(settings);
  const items = matching(job, policy);
  if (!items.length) throw new Error("No selected artworks match.");
  const stopper = new AbortController();
  live.set(job.id, { job, stop: stopper });
  try {
    await checkKey(key, settings.model);
    Object.assign(job, { running: true, last_settings: settings, batch: { total: items.length, at: 0, done: 0 } });
    await save(job);
  } catch (e) { job.running = false; live.delete(job.id); throw e; }
  runBatch(job, key, settings, items, stopper.signal);
}
async function runBatch(job, key, s, items, signal) {
  let sleepLock;
  const awake = async () => { try { if (document.visibilityState === "visible") sleepLock = await navigator.wakeLock?.request("screen"); } catch { /* not supported */ } };
  document.addEventListener("visibilitychange", awake); awake();
  try {
    for (const [i, x] of items.entries()) {
      if (signal.aborted) break;
      job.batch.at = i; x.status = "processing"; x.error = "";
      await save(job); notify(job);
      let error;
      for (let attempt = 0; ; attempt++) {
        try { await makeOne(job, x, key, s); error = null; break; }
        catch (e) {
          error = e;
          if (!e.retry || attempt >= s.retries || signal.aborted) break;
          await wait(Math.min(60, 5 * 2 ** attempt) * 1000, signal);
          if (signal.aborted) break;
        }
      }
      if (error) { x.status = "failed"; x.error = error.message; } else job.batch.done++;
      await save(job); notify(job);
      if (error?.fatal || /storage is full/.test(error?.message)) break;
    }
  } catch (e) {
    for (const x of items) if (x.status === "processing") { x.status = "failed"; x.error = e.message; }
  } finally {
    document.removeEventListener("visibilitychange", awake); sleepLock?.release().catch(() => {});
    job.running = false; live.delete(job.id);
    await save(job).catch(() => {});
    notify(job);
  }
}
async function makeOne(job, x, key, s) {
  const prompt = s.prompt + (x.prompt ? "\nArtwork-specific directions: " + x.prompt : "") + "\nReturn exactly one complete artwork image.";
  const output = tagDpi(await generate(key, await file(job.id, x.id, "original"), prompt, s), s.dpi);
  let image;
  try { image = await createImageBitmap(output); } catch { throw new ApiError("The picture from Google could not be opened."); }
  const { width, height } = image, thumb = await thumbnail(image, width, height);
  image.close();
  await write(["files"], files => { files.put(output, fileKey(job.id, x.id, "output")); files.put(thumb, fileKey(job.id, x.id, "output_thumb")); });
  Object.assign(x, { status: "done", review: "unreviewed", output: newId(6), type: output.type, output_width: width, output_height: height, output_dpi: s.dpi, model: s.model, requested_size: s.size, completed: now() });
}

/* ---------- ZIP export ---------- */
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
export const fileName = x => `${x.name.replaceAll(" ", "_")}_${x.id}.${EXT[x.type] || "png"}`;
function csv(job, names) {
  const fields = ["id", "name", "page", "source", "status", "review", "width", "height", "output_width", "output_height", "output_dpi", "model", "requested_size", "error"];
  const cell = v => /[",\r\n]/.test(v = String(v ?? "")) ? `"${v.replaceAll('"', '""')}"` : v;
  return "\ufeff" + [[...fields, "zip_file"], ...job.items.map(x => [...fields.map(f => x[f]), names.get(x.id) || ""])].map(r => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
export async function zip(entries) {   // Pictures are already compressed, so they are stored as they are.
  const parts = [], index = [], d = new Date();
  const time = d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1, date = (d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate();
  let at = 0;
  for (const [name, blob] of entries) {
    const n = new TextEncoder().encode(name), crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    const common = v => { v.setUint16(0, 20, true); v.setUint16(2, 0x800, true); v.setUint16(6, time, true); v.setUint16(8, date, true); v.setUint32(10, crc, true); v.setUint32(14, blob.size, true); v.setUint32(18, blob.size, true); v.setUint16(22, n.length, true); };
    const local = new Uint8Array(30), lv = new DataView(local.buffer); lv.setUint32(0, 0x04034b50, true); common(new DataView(local.buffer, 4));
    const central = new Uint8Array(46), cv = new DataView(central.buffer); cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); common(new DataView(central.buffer, 6)); cv.setUint32(42, at, true);
    parts.push(local, n, blob); index.push(central, n); at += 30 + n.length + blob.size;
  }
  const size = index.reduce((s, x) => s + x.length, 0), end = new Uint8Array(22), v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true); v.setUint16(8, entries.length, true); v.setUint16(10, entries.length, true); v.setUint32(12, size, true); v.setUint32(16, at, true);
  return new Blob([...parts, ...index, end], { type: "application/zip" });
}
export const forExport = (job, kind) => job.items.filter(x => kind === "originals" ? x.selected : x.output && (kind === "all" || x.review === "approved"));
export async function exportZips(job, kind, limit = 1.9e9) {
  idle(job);
  const originals = kind === "originals", names = new Map(), groups = [[]];
  let size = 0;
  for (const x of forExport(job, kind)) {
    const blob = await file(job.id, x.id, originals ? "original" : "output"), name = "paintings/" + fileName(originals ? { ...x, type: "image/png" } : x);
    if (size && size + blob.size > limit) { groups.push([]); size = 0; }
    groups.at(-1).push([name, blob]); names.set(x.id, name); size += blob.size;
  }
  const list = new Blob([csv(job, names)], { type: "text/csv" }), base = `${job.name.replace(/\.pdf$/i, "").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 80) || "ART_Studio"}_${kind}`;
  const out = [];
  for (const [i, g] of groups.entries()) out.push([`${base}${groups.length > 1 ? `_part${i + 1}` : ""}.zip`, await zip([...g, ["manifest.csv", list]])]);
  return out;
}
