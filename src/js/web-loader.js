// Web OTA loader — PWA-style self-update for desktop shells (phase-2).
//
// Model: the SHIPPED index.html is an immutable boot shell — it never changes
// between web releases. A web release is ONE self-contained bundle.html file
// (app code + DOM + CSS inlined at pack time by src/tools/pack-web-assets.mjs).
// Vendored engines (pdf/tesseract/xlsx/...) and built-in media (backdrops,
// overlays.json, manual PDF, brand images) stay SHELL-PINNED: the bundle keeps
// resolving them page-relative from the install, same-origin, exactly like
// today. Only code + UI ride OTA.
//
// The loader stages bundles in IndexedDB (same tech as the image sidecar —
// works in Tauri, Neutralino and plain browsers; no native code, no new
// permissions, no admin prompts). On the next launch the boot shell applies
// the staged bundle IN PLACE to the live document (CSS + DOM + app module),
// so the Window — and with it the one-time Neutralino token + live bridge,
// the origin, localStorage, IndexedDB vaults and native bridges — all
// survive untouched. No navigation, no document.open/write, no reload loop:
// the swapped-in module's Neutralino.init is the first and only init in
// this Window, so the token stays valid. (History: document.write swaps
// <=v41 left field WebView2 builds with a painted-but-dead document;
// blob:-navigation swaps v42/43 booted fine but died at bridge re-init with
// NE_CL_IVCTOKN — a second Window can never re-use the one-time token.)
//
// Crash safety: before swapping, the loader records a boot marker; the staged
// app clears it via markBootOk() once booted. A stale marker — or 3 straight
// attempts with no last-good — reverts the pointer to the backup version and
// dismisses the crashed version so it never nags or loops again. Rollback is
// a pointer flip — no re-download.
//
// Preview guard: background staging and boot-swapping run in desktop shells.
// In a plain browser they stay off unless the preview opt-in flag
// (localStorage visidocsverse.web.allowPreviewBoot === '1') is set — that is
// the scripted-test path, cleared after tests so visitors can never OTA the
// listing-page preview.

export const WEB_LOADER_ENABLED = true;

// Code version of THIS module copy. The version actually booted is
// window.__runningWebVersion (set by the swap, else falls back to this).
export const WEB_VERSION = '1.0.66';
// Baked boot-shell version. ALSO baked into index.html's inline boot script —
// src/tools/pack-web-assets.mjs fails loud if the two drift apart.
export const BUNDLED_WEB_VERSION = '1.0.66';

const CUR = 'visidocsverse.web.current.v1';   // {version, sha256} staged-ready pointer
const BAK = 'visidocsverse.web.backup.v1';    // previous pointer (rollback target)
const BOOT = 'visidocsverse.web.booting.v1';  // {version, token, at} set pre-swap
const GOOD = 'visidocsverse.web.lastGood.v1'; // {version, at} set by markBootOk
const ALLOW_PREVIEW = 'visidocsverse.web.allowPreviewBoot';
const UPDATE_DISMISS_KEY = 'visidocsverse.update.v1'; // owned by update-check.js ({dismissed})
const STALE_BOOT_MS = 90000; // a staged boot that never reports back in 90s crashed
const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;
const IDB_NAME = 'visidocsverse-web-v1', IDB_STORE = 'bundles';

// ---- version compare (same semantics as update-check.js) ----
function cmpVer(a, b) {
  const core = (v) => String(v || '').replace(/^[vV]/, '').split(/[+-]/)[0].split('.')
    .map((p) => { const n = parseInt(String(p).replace(/[^0-9]/g, ''), 10); return Number.isFinite(n) ? n : 0; });
  const A = core(a), B = core(b);
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i] || 0, y = B[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function isNewerWebVersion(current, latest) {
  return cmpVer(current, latest) < 0;
}

// ---- v2 feed parsing (bundle keys; v1 fallback; phase-1 compat) ----
export function parseWebRelease(o) {
  if (!o || typeof o !== 'object') return null;
  const notes = Array.isArray(o.releaseNotes)
    ? o.releaseNotes.filter((n) => typeof n === 'string' && n.trim()).slice(0, 6)
      .map((n) => n.trim().slice(0, 280))
    : [];
  const date = typeof o.releaseDate === 'string' ? o.releaseDate.trim().slice(0, 32) : '';
  const dl = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v.trim()) ? v.trim().slice(0, 500) : '');
  if (typeof o.latestWebVersion === 'string' && /^\d+(\.\d+){0,3}/.test(o.latestWebVersion.trim())) {
    const webVersion = o.latestWebVersion.trim();
    // Phase-2 canonical keys (bundleUrl/bundleSha256); phase-1 keys accepted.
    // bundleMirrorUrl (a CORS-safe copy of the same bytes, e.g. an
    // upload_file URL) exists because GitHub release attachments serve no
    // Access-Control-Allow-Origin header, so in-app fetch() of bundleUrl
    // always throws — the stager downloads the mirror first.
    const bundleUrl = dl(o.bundleUrl) || dl(o.webAssetsUrl);
    const mirrorUrl = dl(o.bundleMirrorUrl) || dl(o.webMirrorUrl);
    const rawSha = typeof o.bundleSha256 === 'string' ? o.bundleSha256 : o.webSha256;
    const sha = (typeof rawSha === 'string' ? rawSha.trim().toLowerCase().slice(0, 128) : '');
    return {
      isWebUpdate: true,
      webVersion, latestVersion: webVersion, // banner-compat alias
      bundleUrl, assetsUrl: bundleUrl, // phase-1 alias
      bundleMirrorUrl: mirrorUrl, mirrorUrl, // staging-mirror alias
      bundleSha256: /^[0-9a-f]{64}$/.test(sha) ? sha : '',
      sha256: /^[0-9a-f]{64}$/.test(sha) ? sha : '', // phase-1 alias
      signature: typeof o.webSignature === 'string' ? o.webSignature.trim().slice(0, 1024) : '',
      minShellVersion: typeof o.minShellVersion === 'string' ? o.minShellVersion.trim().slice(0, 32) : '',
      releaseDate: date, releaseNotes: notes,
      downloadUrl: dl(o.downloadUrl),
    };
  }
  if (typeof o.latestVersion === 'string' && /^\d+(\.\d+){0,3}/.test(o.latestVersion.trim())) {
    return {
      isWebUpdate: false,
      webVersion: o.latestVersion.trim(), latestVersion: o.latestVersion.trim(),
      bundleUrl: '', assetsUrl: '', bundleSha256: '', sha256: '',
      signature: '', minShellVersion: '',
      releaseDate: date, releaseNotes: notes,
      downloadUrl: dl(o.downloadUrl),
    };
  }
  return null;
}

// ---- hashing ----
export async function sha256Hex(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const d = await crypto.subtle.digest('SHA-256', u8);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifySha256(bytes, expectedHex) {
  try {
    if (!/^[0-9a-f]{64}$/i.test(String(expectedHex || ''))) return false;
    const got = await sha256Hex(bytes);
    return got.toLowerCase() === String(expectedHex).toLowerCase();
  } catch { return false; }
}

// ---- shell detection ----
export function tauriIpcPresent() {
  try { return !!(window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function'); }
  catch { return false; }
}

export function neutralinoPresent() {
  try { return typeof Neutralino !== 'undefined' && !!(Neutralino.filesystem && Neutralino.os); }
  catch { return false; }
}

// Native delete that actually exists (v66 field lesson: the client exposes
// filesystem.remove, NOT filesystem.removeFile — every old removeFile() call
// threw TypeError into a catch{} and silently no-op'd, which is why staging
// prune never deleted anything and the stage dir filled up for months).
async function nlRemove(p) {
  try {
    if (!neutralinoPresent() || !p) return false;
    const fs = Neutralino.filesystem;
    if (fs) {
      if (typeof fs.remove === 'function') { try { await fs.remove(p); } catch {} return true; }
      if (typeof fs.removeFile === 'function') { try { await fs.removeFile(p); } catch {} return true; }
    }
  } catch {}
  return false;
}

// Same-Window staging mutex (v66 field lesson: two concurrent stagings of
// one version interleaved chunks into a single file — a 2MB
// bundle-1.0.65.html whose sha then failed, stranding the laptop on shell
// 1.0.59 with a lying "already downloaded" banner). Stagings of one version
// share the in-flight promise instead of racing the same filenames.
const stageInflight = {};

export function loaderBackend() {
  if (tauriIpcPresent()) return 'tauri';
  if (neutralinoPresent()) return 'neutralino';
  return 'browser';
}

// Staging + boot-swap run in desktop shells; in plain browsers only with the
// explicit preview opt-in (scripted tests). Real visitors never OTA.
export function stagedBootAllowed() {
  const b = loaderBackend();
  if (b === 'tauri' || b === 'neutralino') return true;
  try { return localStorage.getItem(ALLOW_PREVIEW) === '1'; } catch { return false; }
}

// Vendor-dir override for staged boots: an inlined bundle module has the page
// URL as its import.meta.url, so vendorBase() would resolve './vendor/' to
// the wrong directory. The loader sets this global pre-swap; vendorBase()
// checks it first (3-line change, no behavior change otherwise).
// Vendor-dir for staged bundles, as a RELATIVE specifier prefix (dynamic import()
// requires ./ ../ or / — a bare 'src/...' fails). Resolved against the page URL,
// which in every shell is the install root, so this stays same-origin.
export function vendorBaseOverrideFor(shell) {
  return shell === 'neutralino' ? './src/js/vendor/' : './src/vendor/';
}

// ---- localStorage pointers (sync — the boot decision runs pre-parse) ----
function lsGet(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function lsSet(key, val) {
  try {
    if (val == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(val));
  } catch {}
}

// ---- IndexedDB bundle store (mirrors imgstore.js conventions) ----
let dbp = null;
function openWebDb() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    let q;
    try { q = indexedDB.open(IDB_NAME, 1); }
    catch (e) { rej(e); return; }
    q.onupgradeneeded = () => { q.result.createObjectStore(IDB_STORE, { keyPath: 'version' }); };
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error || new Error('webdb open failed'));
  });
  return dbp;
}

function idbDo(mode, fn) {
  return openWebDb().then((db) => new Promise((res, rej) => {
    let tx;
    try { tx = db.transaction(IDB_STORE, mode); }
    catch (e) { rej(e); return; }
    const out = fn(tx.objectStore(IDB_STORE));
    tx.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
    tx.onerror = () => rej(tx.error || new Error('webdb tx failed'));
  }));
}

export async function bundlePut(rec) {
  await idbDo('readwrite', (st) => st.put(rec));
}

export async function bundleGet(version) {
  return (await idbDo('readonly', (st) => st.get(String(version)))) || null;
}

export async function bundleDelete(version) {
  await idbDo('readwrite', (st) => st.delete(String(version)));
}

export async function bundleVersions() {
  try { return (await idbDo('readonly', (st) => st.getAllKeys())) || []; }
  catch { return []; }
}

// ---- boot decision (pure + sync-safe; mirrored by the inline boot script) ----
export function decideBoot(bundled, seen) {
  const s = seen || { cur: lsGet(CUR), bak: lsGet(BAK), boot: lsGet(BOOT), good: lsGet(GOOD), now: Date.now() };
  let cur = s.cur;
  // Crash detection: a staged boot that never reported back crashed. A stale
  // marker (older than STALE_BOOT_MS) reverts unconditionally; a fresh marker
  // reverts after 3 consecutive attempts with no last-good (each reload swaps
  // again and bumps attempts, so a crash-looping bundle escapes on the 4th
  // load instead of looping forever). Revert = back to backup + dismiss the
  // crashed version (no nag loop). markBootOk clears the marker.
  if (s.boot && s.boot.version && (!s.good || s.good.version !== s.boot.version)) {
    const attempts = s.boot.attempts || 1;
    const stale = (s.now - (s.boot.at || 0)) > STALE_BOOT_MS;
    if (stale || attempts >= 3) {
      cur = (s.bak && s.bak.version) ? s.bak : null;
      try {
        lsSet(CUR, cur);
        lsSet(BOOT, null);
        try { localStorage.setItem(UPDATE_DISMISS_KEY, JSON.stringify({ dismissed: s.boot.version })); } catch {}
      } catch {}
    }
  }
  if (cur && typeof cur.version === 'string' && isNewerWebVersion(bundled, cur.version)) {
    return { version: cur.version, sha256: cur.sha256 || '' };
  }
  return null;
}

export function readCurrentPointer() {
  return lsGet(CUR);
}

// ---- disk-staged updates (v56: zero-friction, no Safe Launch, no reload) ----
// The RUNNING app stages the bundle itself in the background: download +
// verify, then write to %APPDATA%\VisiDocsverse\stage\ via the native
// filesystem (async — never the wedging synchronous localStorage touch).
// The boot gate (decideDiskBoot) swaps it in on the NEXT NATURAL launch
// (the user just closes and reopens normally), first-boot, with no reload —
// so the reload race that wedged profiles is gone. In-app Check never
// reloads, never asks for extra steps: the update lands by itself.
// Failures fall through silently: the app just runs, and the banner says the
// update will be retried automatically. No localStorage, no IndexedDB —
// disk only (a slow/failed disk read just boots normally).
const DISK_STAGE_DIR = 'VisiDocsverse\\stage'; // under %APPDATA%
const DISK_STAGE_RE = /^bundle-(\d+\.\d+\.\d+(?:\.\d+)?)\.html$/;

async function diskStageDir() {
  try {
    if (!neutralinoPresent()) return null;
    const appData = await Neutralino.os.getEnv('APPDATA');
    if (!appData) return null;
    return String(appData).replace(/[\\/]+$/, '') + '\\' + DISK_STAGE_DIR;
  } catch { return null; }
}

// Newest valid disk-staged bundle newer than `bundled`, or null. Never touches
// localStorage (or IndexedDB) — a slow/failed disk read just boots normally.
export async function decideDiskBoot(bundled) {
  try {
    const dir = await diskStageDir();
    if (!dir) return null;
    let entries = null;
    try { entries = await Neutralino.filesystem.readDirectory(dir); }
    catch { return null; }
    if (!entries || !entries.length) return null;
    const cands = [];
    for (const e of entries) {
      const nm = (e && e.entry != null) ? String(e.entry) : String(e || '');
      const m = DISK_STAGE_RE.exec(nm);
      if (m && isNewerWebVersion(bundled, m[1])) cands.push(m[1]);
    }
    if (!cands.length) return null;
    cands.sort((a, b) => cmpVer(a, b));
    // v66: newest-first, first FULLY-verified wins. A corrupt newest (grown
    // post-verify by a concurrent write) must not strand older good bundles —
    // the 1.0.65 incident stranded the laptop on shell 1.0.59 while pristine
    // 1.0.64 sat ignored in the same folder. Skips are stashed for diagnosis.
    let lastSkip = '';
    for (let ci = cands.length - 1; ci >= 0; ci--) {
      const ver = cands[ci];
      const base = dir + '\\bundle-' + ver;
      let html = null, sha = '';
      try {
        const buf = await Neutralino.filesystem.readBinaryFile(base + '.html');
        html = new TextDecoder().decode(buf);
      } catch { if (!lastSkip) lastSkip = ver + ':unreadable'; continue; }
      try {
        const sbuf = await Neutralino.filesystem.readBinaryFile(base + '.sha256.txt');
        sha = new TextDecoder().decode(sbuf).trim().toLowerCase().slice(0, 128);
      } catch { sha = ''; }
      if (!html || !html.includes('__VDL_BUNDLE__') || !html.includes('VDLBUNDLE ' + ver)) { if (!lastSkip) lastSkip = ver + ':bad-shape'; continue; }
      if (/^[0-9a-f]{64}$/.test(sha)) {
        let ok = false;
        try { ok = await verifySha256(new TextEncoder().encode(html), sha); } catch { ok = false; }
        if (!ok) { if (!lastSkip) lastSkip = ver + ':sha-mismatch'; continue; }
      }
      try { if (window.__swapNote) window.__swapNote('disk-read-ok-' + ver); } catch {}
      return { version: ver, html, sha256: sha };
    }
    try { if (window) window.__diskGateSkip = lastSkip || 'none-verified'; } catch {}
    return null;
  } catch { return null; }
}

// Background disk staging (v56: the zero-friction updater). Downloads the
// bundle (mirror-first, CORS-safe), verifies sha256 + bundle marker, then
// writes it to %APPDATA%\VisiDocsverse\stage\ via the native filesystem so
// the NEXT NATURAL launch applies it first-boot with no reload and no user
// step. Never touches localStorage or IndexedDB (both stay out of the update
// path entirely — the wedge vector is gone). Never throws; always returns a
// status object. Best-effort: any failure just means "try again next check".
// Serializing export: stagings of one version share the in-flight promise
// (see stageInflight above) instead of interleaving chunks into one file.
export async function stageBundleToDisk(info) {
  const v = info && (info.webVersion || info.latestVersion);
  if (v && stageInflight[v]) {
    try { return await stageInflight[v]; }
    catch { return { ok: false, reason: 'shared-failed' }; }
  }
  const p = stageBundleToDiskInner(info);
  if (v) {
    stageInflight[v] = p;
    try { return await p; }
    finally { try { delete stageInflight[v]; } catch {} }
  }
  return p;
}

async function stageBundleToDiskInner(info) {
  if (!WEB_LOADER_ENABLED) return { ok: false, reason: 'disabled' };
  if (!neutralinoPresent()) return { ok: false, reason: 'no-native' };
  const v = info && (info.webVersion || info.latestVersion);
  const primary = info && (info.bundleUrl || info.assetsUrl);
  const mirror = info && (info.bundleMirrorUrl || info.mirrorUrl);
  const urls = [mirror, primary].filter((u) => typeof u === 'string' && /^https:\/\//.test(u));
  const sha = String((info && (info.bundleSha256 || info.sha256)) || '').toLowerCase();
  if (!v || !isNewerWebVersion(runningWebVersion(), v)) return { ok: false, reason: 'not-newer' };
  if (!urls.length) return { ok: false, reason: 'bad-url' };
  if (!/^[0-9a-f]{64}$/.test(sha)) return { ok: false, reason: 'bad-sha' };
  let dir = null;
  try { dir = await diskStageDir(); } catch { dir = null; }
  if (!dir) return { ok: false, reason: 'no-dir' };
  const base = dir + '\\bundle-' + v;
  // Already staged + verified? Skip the download entirely.
  try {
    const ebuf = await Neutralino.filesystem.readBinaryFile(base + '.html');
    const ebytes = ebuf instanceof Uint8Array ? ebuf : new Uint8Array(ebuf);
    const ehtml = new TextDecoder().decode(ebytes);
    let esha = '';
    try { esha = new TextDecoder().decode(await Neutralino.filesystem.readBinaryFile(base + '.sha256.txt')).trim().toLowerCase(); } catch { esha = ''; }
    if (esha === sha && ehtml.includes('__VDL_BUNDLE__') && ehtml.includes('VDLBUNDLE ' + v)) {
      // v66: the sidecar alone is not proof (a concurrent write once grew
      // the file post-verify — markers passed, sidecar matched, but the
      // bytes failed the gate's re-hash). Re-hash the actual bytes; on
      // mismatch drop the pair and fall through to a fresh download instead
      // of claiming "already downloaded".
      try {
        if (await verifySha256(ebytes, sha)) return { ok: true, version: v, already: true };
      } catch {}
      try { await nlRemove(base + '.html'); } catch {}
      try { await nlRemove(base + '.sha256.txt'); } catch {}
    }
  } catch {}
  let bytes = null;
  try { bytes = await fetchBytes(urls, 120000); }
  catch (e) { return { ok: false, reason: 'download-failed' }; }
  if (!(await verifySha256(bytes, sha))) return { ok: false, reason: 'hash-mismatch' };
  let html = '';
  try { html = new TextDecoder().decode(bytes); } catch { return { ok: false, reason: 'decode-failed' }; }
  if (!html.includes('__VDL_BUNDLE__') || !html.includes('VDLBUNDLE ' + v)) return { ok: false, reason: 'not-a-bundle' };
  try { await Neutralino.filesystem.createDirectory(dir); } catch {}
  // Neutralino's writeBinaryFile takes an ArrayBuffer (NOT a Uint8Array
  // view — passing views silently writes garbage on some builds, which the
  // next boot then fails to verify and silently ignores). Slice exact
  // ArrayBuffers out of the view's byteOffset window.
  //
  // v66: write a temp file, verify it, then move it over the target. A direct
  // chunked write into the live filename races with a concurrent staging of
  // the same version (both append into one file — the 2MB bundle-1.0.65.html
  // that failed its sha and stranded the laptop). Remove-then-write narrows
  // the same hole on builds without filesystem.move.
  const toAb = (u8) => {
    try {
      const c = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
      return c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength);
    } catch { return null; }
  };
  const writeChunks = async (target) => {
    const CH = 256 * 1024;
    if (typeof Neutralino.filesystem.writeBinaryFile !== 'function') return false;
    const first = toAb(bytes.slice(0, Math.min(CH, bytes.length)));
    if (!first) return false;
    await Neutralino.filesystem.writeBinaryFile(target, first);
    if (bytes.length > CH) {
      if (typeof Neutralino.filesystem.appendBinaryFile !== 'function') {
        const whole = toAb(bytes);
        if (!whole) return false;
        await Neutralino.filesystem.writeBinaryFile(target, whole);
      } else {
        for (let off = CH; off < bytes.length; off += CH) {
          const part = toAb(bytes.slice(off, off + CH));
          if (!part) return false;
          await Neutralino.filesystem.appendBinaryFile(target, part);
        }
      }
    }
    return true;
  };
  const tmp = base + '.part.html';
  try { await nlRemove(tmp); } catch {}
  try {
    if (!(await writeChunks(tmp))) { try { await nlRemove(tmp); } catch {} return { ok: false, reason: 'write-failed' }; }
    let moved = false;
    try {
      if (typeof Neutralino.filesystem.move === 'function') {
        try { await nlRemove(base + '.html'); } catch {}
        await Neutralino.filesystem.move(tmp, base + '.html');
        moved = true;
      }
    } catch { moved = false; }
    if (!moved) {
      // No move API (or it refused): remove-then-write the live name.
      try { await nlRemove(tmp); } catch {}
      try { await nlRemove(base + '.html'); } catch {}
      if (!(await writeChunks(base + '.html'))) return { ok: false, reason: 'write-failed' };
    }
    await Neutralino.filesystem.writeFile(base + '.sha256.txt', sha);
  } catch { try { await nlRemove(tmp); } catch {} return { ok: false, reason: 'write-failed' }; }
  // Read-back verify (v59: the "downloaded" banner is only true if the bytes
  // on disk verify — a silent short/corrupt write must report write-failed
  // so the banner keeps saying "downloading" instead of bricking trust).
  try {
    const vbuf = await Neutralino.filesystem.readBinaryFile(base + '.html');
    const vbytes = vbuf instanceof Uint8Array ? vbuf : new Uint8Array(vbuf);
    const vhtml = new TextDecoder().decode(vbytes);
    if (!vhtml.includes('__VDL_BUNDLE__') || !vhtml.includes('VDLBUNDLE ' + v)) {
      try { await nlRemove(base + '.html'); } catch {}
      try { await nlRemove(base + '.sha256.txt'); } catch {}
      return { ok: false, reason: 'write-verify-failed' };
    }
    if (!(await verifySha256(vbytes, sha))) {
      try { await nlRemove(base + '.html'); } catch {}
      try { await nlRemove(base + '.sha256.txt'); } catch {}
      return { ok: false, reason: 'write-verify-failed' };
    }
  } catch {
    return { ok: false, reason: 'write-verify-failed' };
  }
  // Prune older staged bundles (best-effort — never fails the staging).
  // v66: keep the newest TWO (this one + the previous good one — the boot
  // gate falls back to it if the newest ever fails verification). Uses
  // nlRemove: the old removeFile() calls never existed on the client, so
  // prune silently kept everything for months.
  try {
    const entries = await Neutralino.filesystem.readDirectory(dir);
    const vers = [];
    for (const e of entries || []) {
      const nm = (e && e.entry != null) ? String(e.entry) : String(e || '');
      const m = DISK_STAGE_RE.exec(nm);
      if (m && m[1] !== v && !vers.includes(m[1])) vers.push(m[1]);
    }
    vers.sort((a, b) => cmpVer(a, b));
    const drop = vers.slice(0, Math.max(0, vers.length - 1));
    for (const dv of drop) {
      try { await nlRemove(dir + '\\bundle-' + dv + '.html'); } catch {}
      try { await nlRemove(dir + '\\bundle-' + dv + '.sha256.txt'); } catch {}
      try { await nlRemove(dir + '\\bundle-' + dv + '.html.BAD'); } catch {}
      try { await nlRemove(dir + '\\bundle-' + dv + '.part.html'); } catch {}
    }
    try { await nlRemove(dir + '\\bundle-' + v + '.part.html'); } catch {}
    try { await nlRemove(dir + '\\bundle-' + v + '.html.BAD'); } catch {}
  } catch {}
  return { ok: true, version: v };
}

// The version actually running: the swap sets the override, else this copy.
export function runningWebVersion() {
  try { if (window.__runningWebVersion) return String(window.__runningWebVersion); } catch {}
  return WEB_VERSION;
}

// Called by staged app code once boot succeeds (wired in app.js near the
// update checker). Clears a matching boot marker, records last-good.
export function markBootOk() {
  try {
    const v = runningWebVersion();
    lsSet(GOOD, { version: v, at: Date.now() });
    const b = lsGet(BOOT);
    if (b && b.version === v) lsSet(BOOT, null);
  } catch {}
}

// Neutralino repo layout serves web assets from src/assets + src/js (see the
// §10 canonical layout in README-DESKTOP): prefix workspace asset paths at
// swap time. Tauri dist layout == workspace layout: no rewrite needed.
export function neutralinoize(html) {
  return String(html)
    .replaceAll('src/logo.png', 'src/assets/logo.png')
    .replaceAll('src/icon-512.png', 'src/assets/icon-512.png')
    .replaceAll('src/icon.png', 'src/assets/icon.png')
    .replaceAll('src/addtag-pill.png', 'src/assets/addtag-pill.png')
    .replaceAll('src/backdrops/', 'src/assets/backdrops/')
    .replaceAll('src/overlays/', 'src/assets/overlays/');
}

// Shell root URL (v42): the directory of the running shell document. Only a
// blob:-booted document may trust <base> (the swap injected it — it is the
// only one there); everywhere else the engine/host may inject its own base
// (the perchance preview does), so use the document URL instead.
export function shellRootUrl() {
  try {
    if (String(location.protocol || '') === 'blob:') {
      const b = document.querySelector('base');
      if (b && b.href && /^https?:\/\//.test(b.href)) {
        const u = b.href;
        return u.slice(0, u.lastIndexOf('/') + 1);
      }
    }
  } catch {}
  try {
    const h = String(location.href || '').split('#')[0];
    if (/^https?:\/\//.test(h)) return h.slice(0, h.lastIndexOf('/') + 1);
  } catch {}
  return '';
}

export function shellIndexUrl() {
  return shellRootUrl() + 'index.html';
}

// Async half of the swap (v44: SAME-DOCUMENT in-place swap, not navigation
// and not document.write — the staged bundle's CSS + DOM + app module are
// applied to the live shell document, so the Window (one-time Neutralino
// token + live bridge, origin, storage, vault) survives untouched and the
// swapped-in module's Neutralino.init is the first and only init).
// The sync half lives inline in index.html so the bundled app module can
// abort before registering anything; imported dynamically by the inline
// script only when decideBoot() pointed at staged.
export async function bootStaged(decision) {
  // Consume-once, belt-and-braces with the inline swapper: a stale
  // __stagedBoot must never drive a second swap.
  try { window.__stagedBoot = null; } catch {}
  const fail = (msg, detail) => {
    try { if (window.__swapNote) window.__swapNote('failed-' + msg); } catch {}
    // No auto-reload anywhere in this path (reloads race the store flush and
    // wedge the profile — the field lesson). A failed disk-staged bundle is
    // removed via the native filesystem so the next launch boots clean, and
    // the box tells the user to close and reopen. The shell underneath stays
    // untouched.
    try {
      if (neutralinoPresent() && decision && decision.version) {
        (async () => {
          try {
            const appData = await Neutralino.os.getEnv('APPDATA');
            const dir = String(appData || '').replace(/[\\/]+$/, '') + '\\' + 'VisiDocsverse\\stage';
            const bad = dir + '\\bundle-' + decision.version + '.html';
            try { await nlRemove(bad); } catch {
              try { await Neutralino.filesystem.writeFile(dir + '\\bundle-' + decision.version + '.html.BAD', 'rejected ' + msg); } catch {}
            }
          } catch {}
        })().catch(() => {});
      }
    } catch {}
    try {
      let d = document.getElementById('stagedBootErr');
      if (!d) {
        d = document.createElement('div');
        d.id = 'stagedBootErr';
        d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0d1117;color:#dbe4f5;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;font:13px/1.6 system-ui,sans-serif;padding:24px;text-align:center;white-space:pre-wrap;';
        document.body.appendChild(d);
      }
      d.textContent = 'Staged update ' + ((decision && decision.version) || '') + ' could not start (' + msg + '). Your documents are safe — close the app and open it again to boot the current version.\n';
      if (detail) { const p = document.createElement('div'); p.style.opacity = '.6'; p.textContent = String(detail).slice(0, 200); d.appendChild(p); }
    } catch {}
    return { ok: false, reason: msg };
  };
  try {
    if (!decision || !decision.version) return fail('no-decision');
    if (!stagedBootAllowed()) return fail('not-allowed-here');
    // Hang-proofing (field lesson 2026-12-06: frozen shells with zero boxes,
    // plain Tips, pill at boot:module — a hang BEFORE any fail() path runs).
    // Every risky await below races a timeout into a LOUD fail (no reload —
    // the box names the stage; the fix is close-and-reopen).
    const timed = (p, ms, label) => Promise.race([
      Promise.resolve(p),
      new Promise((_, rej) => setTimeout(() => rej(new Error(label + '-timeout')), ms)),
    ]);
    // Disk path: the gate already read + verified the bytes (decideDiskBoot)
    // and no localStorage marker is written (any synchronous store touch here
    // risks the wedge on the very boot we are trying to save). The legacy IDB
    // path below only runs for pre-v56 localStorage pointers, which v56 no
    // longer writes — kept harmlessly so old staged pointers drain instead of
    // stranding.
    let rec = null;
    if (decision.html && typeof decision.html === 'string') {
      rec = { html: decision.html };
      if (decision.sha256) {
        const bytes = new TextEncoder().encode(rec.html);
        let ok = false;
        try { ok = await timed(verifySha256(bytes, decision.sha256), 8000, 'staged-sha'); } catch { ok = false; }
        if (!ok) return fail('hash-mismatch');
      }
    } else {
      // Consecutive-attempt counting FIRST (before the risky read): a bundle
      // whose read/swap hangs must still count, or every future boot bricks
      // identically with the crash guard never tripping. decideBoot reverts
      // at 3 attempts with no last-good.
      try {
        const prev = lsGet(BOOT);
        var attempts = (prev && prev.version === decision.version) ? ((prev.attempts || 1) + 1) : 1;
      } catch { var attempts = 1; }
      try { lsSet(BOOT, { version: decision.version, token: Math.random().toString(36).slice(2), at: Date.now(), attempts }); } catch {}
      rec = await timed(bundleGet(decision.version), 8000, 'staged-read').catch(() => null);
      if (!rec || typeof rec.html !== 'string' || !rec.html) return fail('staged-missing');
      if (decision.sha256) {
        const bytes = new TextEncoder().encode(rec.html);
        let ok = false;
        try { ok = await timed(verifySha256(bytes, decision.sha256), 8000, 'staged-sha'); } catch { ok = false; }
        if (!ok) return fail('hash-mismatch');
      }
    }
    if (!rec.html.includes('__VDL_BUNDLE__')) return fail('not-a-bundle');
    try { if (window.__swapNote) window.__swapNote('read-ok-' + decision.version); } catch {}
    const shell = loaderBackend();
    try { if (window.__swapNote) window.__swapNote((typeof attempts === 'number' ? 'boot-marker-ok-' + attempts : 'disk-swap-ok-' + decision.version)); } catch {}
    // Split the bundle (pack-web-assets.mjs composition: single <style>,
    // then <body> DOM up to the VDLBUNDLE marker, then one module script).
    // Searches run in document order so CSS text can never confuse them.
    const html = rec.html;
    const styleA = html.indexOf('<style>');
    const styleB = styleA >= 0 ? html.indexOf('</style>', styleA) : -1;
    const bodyA = styleB >= 0 ? html.indexOf('<body>', styleB) : -1;
    const bodyB = bodyA >= 0 ? html.indexOf('<!-- VDLBUNDLE', bodyA) : -1;
    const modA = bodyB >= 0 ? html.indexOf('<script type="module">', bodyB) : -1;
    const modB = modA >= 0 ? html.lastIndexOf('</script>') : -1;
    if (styleA < 0 || styleB < 0 || bodyA < 0 || bodyB < 0 || modA < 0 || modB < 0 || !(modA < modB)) return fail('bad-bundle-shape');
    const css = html.slice(styleA + '<style>'.length, styleB);
    let bodyDom = html.slice(bodyA + '<body>'.length, bodyB);
    const js = html.slice(modA + '<script type="module">'.length, modB);
    if (!js || js.length < 100000) return fail('bad-bundle-js');
    if (/<script/i.test(bodyDom)) return fail('bundle-body-script');
    if (shell === 'neutralino') bodyDom = neutralinoize(bodyDom);
    // Stamp the running version + module base BEFORE the module runs (the
    // re-executed gate reads both and stands down).
    try { window.__runningWebVersion = decision.version; } catch {}
    try { window.__VDL_VBASE = vendorBaseOverrideFor(shell); } catch {}
    // CSS: swap the whole sheet shape (workspace inline <style> and desktop
    // external css link both collapse to one tagged <style>).
    try {
      const head = document.head || document.getElementsByTagName('head')[0];
      if (!head) return fail('no-head');
      const st = document.createElement('style');
      st.id = 'vdl-swapped-style';
      st.textContent = css;
      const old = head.querySelector('#vdl-swapped-style');
      if (old && old.parentNode) old.parentNode.replaceChild(st, old);
      else {
        const cur = head.querySelector('style') || head.querySelector('link[rel="stylesheet"]');
        if (cur && cur.parentNode) cur.parentNode.replaceChild(st, cur);
        else head.insertBefore(st, head.firstChild);
      }
    } catch (e) { return fail('css-swap-failed', (e && e.message) || e); }
    try { if (window.__swapNote) window.__swapNote('css-ok-' + decision.version); } catch {}
    // DOM (the bundle body is script-free — innerHTML executes nothing).
    try { document.body.innerHTML = bodyDom; } catch (e) { return fail('dom-swap-failed', (e && e.message) || e); }
    try { if (window.__swapNote) window.__swapNote('dom-ok-' + decision.version); } catch {}
    // App module: script-element insertion executes in every WebView2 build
    // (the document.write path that died in the field is never used).
    try {
      const s = document.createElement('script');
      s.type = 'module';
      s.textContent = js;
      document.body.appendChild(s);
      try { if (window.__swapNote) window.__swapNote('module-inserted-' + decision.version); } catch {}
    } catch (e) { return fail('module-swap-failed', (e && e.message) || e); }
    return { ok: true, version: decision.version };
  } catch (e) {
    return fail('exception', (e && e.message) || e);
  }
}

// ---- download pipeline (mirror-first: GitHub release attachments serve no
// ACAO header, so bundleUrl can only ever be fetched by a system browser;
// the CORS-safe mirror is what in-app staging actually downloads) ----
async function fetchBytesOnce(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, timeoutMs || 120000);
  try {
    const res = await fetch(url, {
      method: 'GET', mode: 'cors', credentials: 'omit',
      cache: 'no-cache', redirect: 'follow', signal: ctrl.signal,
    });
    if (!res || !res.ok) throw new Error('http ' + (res && res.status));
    const buf = await res.arrayBuffer();
    if (!buf || !buf.byteLength) throw new Error('empty');
    if (buf.byteLength > MAX_BUNDLE_BYTES) throw new Error('too-large');
    return new Uint8Array(buf);
  } catch (firstErr) {
    // Tauri http-plugin fallback (same as update-check.js): works even if the
    // feed host ever stops sending CORS headers. Needs network, like the
    // primary path — offline failures stay silent to the caller.
    try {
      if (typeof window !== 'undefined' && window.__TAURI__) {
        const mod = await import('https://esm.sh/@tauri-apps/plugin-http@2');
        const res = await mod.fetch(url, { method: 'GET', connectTimeout: 20000 });
        if (!res || !res.ok) throw firstErr;
        const buf = await res.arrayBuffer();
        if (!buf || !buf.byteLength || buf.byteLength > MAX_BUNDLE_BYTES) throw firstErr;
        return new Uint8Array(buf);
      }
    } catch {}
    throw firstErr;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBytes(urlOrList, timeoutMs) {
  const urls = (Array.isArray(urlOrList) ? urlOrList : [urlOrList])
    .filter((u) => typeof u === 'string' && /^https:\/\//.test(u));
  let firstErr = null;
  for (const url of urls) {
    try { return await fetchBytesOnce(url, timeoutMs); }
    catch (e) { if (!firstErr) firstErr = e; }
  }
  throw firstErr || new Error('no-url');
}

// Download + verify + stage a bundle release. Never throws; always returns a
// status object. The caller (update-check banner) falls back to the installer
// download link on any failure — staging is best-effort, never a dead end.
export async function stageBundle(info) {
  if (!WEB_LOADER_ENABLED) return { ok: false, reason: 'disabled' };
  const v = info && info.webVersion;
  const primary = info && (info.bundleUrl || info.assetsUrl);
  const mirror = info && (info.bundleMirrorUrl || info.mirrorUrl);
  // Mirror first (CORS-safe host); the release attachment is the fallback
  // (and the manual-download source). At least one must be an https URL.
  const urls = [mirror, primary].filter((u) => typeof u === 'string' && /^https:\/\//.test(u));
  const url = urls[0] || '';
  const sha = info && (info.bundleSha256 || info.sha256);
  if (!v || !isNewerWebVersion(runningWebVersion(), v)) return { ok: false, reason: 'not-newer' };
  if (!url) return { ok: false, reason: 'bad-url' };
  if (!/^[0-9a-f]{64}$/i.test(String(sha || ''))) return { ok: false, reason: 'bad-sha' };
  let bytes;
  try { bytes = await fetchBytes(urls, 120000); }
  catch (e) { return { ok: false, reason: 'download-failed' }; }
  if (!(await verifySha256(bytes, sha))) return { ok: false, reason: 'hash-mismatch' };
  let html;
  try { html = new TextDecoder().decode(bytes); }
  catch { return { ok: false, reason: 'decode-failed' }; }
  if (!html.includes('__VDL_BUNDLE__') || !html.includes('VDLBUNDLE ' + v)) {
    return { ok: false, reason: 'not-a-bundle' };
  }
  try {
    await bundlePut({ version: v, html, sha256: String(sha).toLowerCase(), at: Date.now() });
  } catch { return { ok: false, reason: 'quota' }; }
  // Prune: keep this version + the previously-current one, drop everything else.
  try {
    const cur = lsGet(CUR);
    const keep = new Set([v, cur && cur.version]);
    const all = await bundleVersions();
    for (const name of all) {
      if (name != null && !keep.has(String(name))) { try { await bundleDelete(name); } catch {} }
    }
  } catch {}
  try {
    const prev = lsGet(CUR);
    if (!prev || prev.version !== v) lsSet(BAK, prev && prev.version ? prev : null);
    lsSet(CUR, { version: v, sha256: String(sha).toLowerCase() });
  } catch { return { ok: false, reason: 'pointer-failed' }; }
  return { ok: true, version: v };
}

// Restart into the staged version. Refuses when the workspace is dirty — the
// caller passes its guard; the user saves first, then restarts. Blob-booted
// documents (v42+ swaps) can never reload themselves (the blob URL is gone
// after a reload), so they navigate home to the shell instead — the shell
// gate re-swaps straight into the staged version when one is still pending.
export async function requestStagedRestart(isCleanFn) {
  try {
    if (typeof isCleanFn === 'function' && !isCleanFn()) return { ok: false, reason: 'dirty' };
  } catch { return { ok: false, reason: 'dirty' }; }
  // Safe-reload (v52): the Restart freeze wedged the profile's store between a
  // healthy staging and the next boot — a reload racing an in-flight
  // localStorage flush. Force the flush through (sentinel round-trip) and
  // yield so pending commits land BEFORE the reload tears the store down.
  try {
    try { localStorage.setItem('visidocsverse.web.flush.v1', JSON.stringify({ at: Date.now() })); } catch {}
    try { localStorage.getItem('visidocsverse.web.flush.v1'); } catch {}
    try { lsGet(CUR); } catch {}
    await new Promise((r) => setTimeout(r, 700));
  } catch {}
  try {
    if (String((() => { try { return location.protocol; } catch (e) { return ''; } })() || '') === 'blob:') location.href = shellIndexUrl();
    else location.reload();
  } catch {}
  return { ok: true };
}

// Debug/test handle (preview-safe).
try {
  window.__webLoader = {
    version: WEB_VERSION, bundled: BUNDLED_WEB_VERSION, enabled: WEB_LOADER_ENABLED,
    backend: () => loaderBackend(),
    parse: (o) => parseWebRelease(o),
    cmp: (a, b) => cmpVer(a, b),
    current: () => lsGet(CUR),
    running: () => runningWebVersion(),
    verify: (bytes, hex) => verifySha256(bytes, hex),
    stage: (info) => stageBundle(info),
    stageDisk: (info) => stageBundleToDisk(info),
    decide: (b) => decideBoot(b || BUNDLED_WEB_VERSION),
    decideDisk: () => decideDiskBoot(BUNDLED_WEB_VERSION),
    ok: () => markBootOk(),
  };
} catch {}
