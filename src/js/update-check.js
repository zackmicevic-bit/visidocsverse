// In-app version checker — desktop shells only, never the web preview.
//
// Design (matches the app's local-first, zero-telemetry stance):
// - One anonymous GET of a static version.json, a few seconds after startup,
//   with a short timeout. NOTHING is sent: no license key, no email, no
//   machine id, no cookies (credentials: 'omit'), no custom headers (a
//   custom User-Agent is impossible from a browser WebView anyway, and would
//   force a CORS preflight — so the request is a plain no-preflight GET).
// - Any failure (offline, DNS, non-200, bad JSON, timeout) fails SILENTLY:
//   no toast, no banner, no console error — the app just runs.
// - A banner appears only when the remote version is strictly newer than
//   the running version (WEB_VERSION for v2 feeds, APP_VERSION for v1) and
//   this exact version wasn't dismissed before. Dismissal is
//   per-machine localStorage (never backups/installers).
//
// Release checklist (OTA web release — no installer rebuild):
//   1. Bump WEB_VERSION + BUNDLED_WEB_VERSION in src/web-loader.js, APP_VERSION
//      below, and "version" in src/tools/desktop/src-tauri/tauri.conf.json to
//      the SAME number (single lock while the shell still ships from source;
//      installed 1.0.22+ shells OTA everything else).
//   2. Build the bundle: run src/tools/pack-web-assets.mjs (execute_js) — it
//      bundles src/app.js with esbuild-wasm, inlines DOM+CSS, writes
//      scratch/bundle-<VER>.html and prints bundleSha256.
//   3. Upload bundle-<VER>.html to the GitHub release, then deploy version.json
//      (src/site/version.json) with the v2 OTA schema:
//      {"latestWebVersion":"1.0.23","minShellVersion":"1.0.22",
//      "bundleUrl":"https://github.com/.../releases/download/1.0.23/bundle-1.0.23.html",
//      "bundleSha256":"<64 hex>","releaseDate":"...","releaseNotes":["..."],
//      "downloadUrl":"https://github.com/.../releases/latest"}
//      v1 readers (pre-OTA shells) ignore v2 keys and use latestVersion +
//      downloadUrl; v2 readers prefer latestWebVersion and stage the bundle.
//      Licensing/trial impact: none — staging touches only visidocsverse.web.*
//      + the bundle store; trial (visidocsverse.trial.v1), license cache and
//      EULA acceptance persist untouched (same origin, same keys).
import { WEB_VERSION, WEB_LOADER_ENABLED, parseWebRelease, isNewerWebVersion, loaderBackend, neutralinoPresent, stagedBootAllowed, stageBundle, requestStagedRestart, runningWebVersion } from './web-loader.js';

// Current installed shell version. Keep in sync with tauri.conf.json on release.
export const APP_VERSION = '1.0.26';
// Web UI version (single source: web-loader.js) — re-exported so the app
// keeps one import path via update-check.js.
export { WEB_VERSION };

// Static file on Vercel (the update feed — merged into the main site repo,
// so one deployment serves both the website and the updater endpoint).
// History: 1.0.21 builds briefly pointed at a separate
// visidocs-updates-site project, but as of 2026-11-10 there is no installed
// base (no subscribers yet), so that project is retired and this URL is the
// single feed going forward.
export const UPDATE_URL = 'https://visidocsverse-site.vercel.app/version.json';

// What the "copy" button puts on the clipboard: paste it into the mail-app
// search box to find the original Dodo Payments receipt email, which holds
// the free patch re-download.
export const RECEIPT_SEARCH = 'VisiDocsverse Dodo Payments receipt';

const UPDATE_KEY = 'visidocsverse.update.v1';
const CHECK_DELAY_MS = 2500; // let startup (gates, rebuild, backfill) go first
const FETCH_TIMEOUT_MS = 5000;
const MAX_NOTES = 6;
const MAX_NOTE_LEN = 280;

// True only inside a real install (desktop shell). The web preview always
// returns false, so it can never phone home from the browser listing page.
export function needsUpdateCheck() {
  try {
    if (window.__TAURI__ || window.__TAURI_INTERNALS__ || window.__TAURI_METADATA__) return true;
    // Neutralino shells serve over http://localhost:<port> — without this the
    // checker silently skips itself and no banner can ever appear there.
    if (neutralinoPresent()) return true;
    const p = String(location.protocol || '').toLowerCase();
    if (p === 'file:' || p === 'tauri:' || p === 'wry:' || p === 'app:') return true;
    if (/tauri\.localhost$/i.test(location.hostname || '')) return true;
  } catch { /* default to no check */ }
  return false;
}

// Numeric core compare: "1.0" == "1.0.0", leading "v" tolerated, pre-release
// / build suffixes ignored ("1.0.1-beta" counts as 1.0.1). Non-numeric or
// missing parts compare as 0. Returns -1 / 0 / 1.
function cmpVer(a, b) {
  const core = (v) => String(v || '').replace(/^[vV]/, '').split(/[+-]/)[0].split('.')
    .map((part) => { const n = parseInt(String(part).replace(/[^0-9]/g, ''), 10); return Number.isFinite(n) ? n : 0; });
  const A = core(a), B = core(b);
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i] || 0, y = B[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// Strictly greater, same semantics as the spec's isNewerVersion().
export function isNewerVersion(current, latest) {
  return cmpVer(current, latest) < 0;
}

function validInfo(o) {
  // v2 OTA first (web-loader.js), v1 installer fallback. Caps applied here
  // so over-long feeds can't bloat the banner.
  try {
    const parsed = parseWebRelease(o);
    if (!parsed) return null;
    const notes = Array.isArray(parsed.releaseNotes) ? parsed.releaseNotes.slice(0, MAX_NOTES)
      .map((n) => String(n).slice(0, MAX_NOTE_LEN)) : [];
    // Phase-1: the Download button points at the OTA zip when present
    // (direct user download), else the installer page. Auto-stage+restart
    // lands with the shell file-serving change; until then the banner never
    // dead-ends: there is always a URL when the feed provides one.
    const dl = parsed.assetsUrl || parsed.downloadUrl || '';
    return {
      latestVersion: parsed.latestVersion,
      webVersion: parsed.webVersion,
      isWebUpdate: !!parsed.isWebUpdate,
      assetsUrl: parsed.assetsUrl || '',
      sha256: parsed.sha256 || '',
      signature: parsed.signature || '',
      minShellVersion: parsed.minShellVersion || '',
      releaseDate: parsed.releaseDate || '',
      releaseNotes: notes,
      downloadUrl: dl,
    };
  } catch { return null; }
}

// Plain fetch first (works in the shell; needs the host to serve ACAO).
// Falls back to the Tauri http plugin like the Dodo activation path, so the
// check works even if version.json is ever served without CORS headers.
let tauriHttpFetch = null;
async function versionFetch(url, opts) {
  try {
    return await fetch(url, opts);
  } catch (firstErr) {
    try {
      if (!window.__TAURI__) throw firstErr;
      if (!tauriHttpFetch) {
        const mod = await import('https://esm.sh/@tauri-apps/plugin-http@2');
        tauriHttpFetch = mod.fetch;
      }
      return await tauriHttpFetch(url, opts);
    } catch {
      throw firstErr;
    }
  }
}

async function fetchLatest() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, FETCH_TIMEOUT_MS);
  try {
    const res = await versionFetch(UPDATE_URL, {
      method: 'GET', mode: 'cors', credentials: 'omit',
      cache: 'no-cache', redirect: 'follow', signal: ctrl.signal,
    });
    if (!res) return null;
    if (!res.ok) { try { lastFetchError = 'HTTP ' + res.status; } catch {} return null; }
    const parsed = validInfo(await res.json());
    if (!parsed) { try { lastFetchError = 'bad feed JSON'; } catch {} }
    return parsed;
  } catch (e) {
    try { lastFetchError = String((e && e.message) || e).slice(0, 160); } catch {}
    return null; // offline / DNS / timeout / bad JSON — all silent
  } finally {
    clearTimeout(timer);
  }
}

export function dismissedVersion() {
  try {
    const o = JSON.parse(localStorage.getItem(UPDATE_KEY) || 'null');
    return (o && typeof o.dismissed === 'string') ? o.dismissed : '';
  } catch { return ''; }
}

export function recordDismissed(version) {
  try { localStorage.setItem(UPDATE_KEY, JSON.stringify({ dismissed: String(version || '') })); } catch {}
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Park the banner just under the top pill (which wraps taller with many
// tabs); re-run on resize while visible.
function placeUpdateBanner() {
  const b = document.getElementById('updateBanner');
  if (!b || b.hidden) return;
  try {
    const tab = document.getElementById('tabBar');
    const bottom = tab ? tab.getBoundingClientRect().bottom : 10;
    b.style.top = Math.max(8, Math.min(window.innerHeight - 40, bottom + 8)) + 'px';
  } catch {}
}

export function showUpdateBanner(info, notify, opts) {
  const b = document.getElementById('updateBanner');
  if (!b || !info) return;
  const staged = !!(opts && opts.staged);
  const running = (info.isWebUpdate && WEB_LOADER_ENABLED) ? runningWebVersion() : APP_VERSION;
  const t = document.getElementById('updateTitle');
  if (t) t.textContent = staged
    ? `Visi|Docsverse ${info.latestVersion} is staged — restart to apply (you have ${running})`
    : `Visi|Docsverse ${info.latestVersion} is available (you have ${running})`;
  const n = document.getElementById('updateNotes');
  if (n) {
    const bits = [];
    if (info.releaseDate) bits.push(`<div class="upb-date">Released ${esc(info.releaseDate)}</div>`);
    if (info.releaseNotes && info.releaseNotes.length) {
      bits.push('<ul>' + info.releaseNotes.map((x) => `<li>${esc(x)}</li>`).join('') + '</ul>');
    }
    n.innerHTML = bits.join('') || '<div class="upb-date">A newer version is ready to download.</div>';
  }
  const dl = document.getElementById('updateDownloadBtn');
  if (dl) {
    if (info.downloadUrl) { dl.hidden = false; dl.dataset.url = info.downloadUrl; }
    else { dl.hidden = true; delete dl.dataset.url; }
  }
  const rs = document.getElementById('updateRestartBtn');
  if (rs) rs.hidden = !staged; // Restart only when a bundle is actually staged
  b.hidden = false;
  placeUpdateBanner();
  if (typeof notify === 'function') { try { notify(staged ? `Visi|Docsverse ${info.latestVersion} staged — restart to apply` : `Visi|Docsverse ${info.latestVersion} is available`); } catch {} }
}

export function hideUpdateBanner(record) {
  const b = document.getElementById('updateBanner');
  const t = document.getElementById('updateTitle');
  if (record && t) {
    const m = /Visi\|Docsverse (\S+) is (?:available|staged)/.exec(t.textContent || '');
    if (m) recordDismissed(m[1]);
  }
  if (b) b.hidden = true;
}

export async function copyReceiptSearch(notify) {
  const done = () => { if (typeof notify === 'function') { try { notify('Receipt search copied — paste it into your email search'); } catch {} } return true; };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(RECEIPT_SEARCH);
      return done();
    }
    throw new Error('no clipboard API');
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = RECEIPT_SEARCH;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return done();
    } catch {
      if (typeof notify === 'function') { try { notify(`Search your email for: ${RECEIPT_SEARCH}`); } catch {} }
      return false;
    }
  }
}

// One check pass. Returns 'skipped' | 'current' | 'invalid' | 'dismissed' | 'shown'.
// v2 feeds compare the RUNNING web version (OTA, staged or live); v1 feeds
// compare APP_VERSION (installer). Licensing/trial are untouched: staging
// writes only visidocsverse.web.* + the bundle IDB store, never trial,
// license-cache or EULA keys, and the swap keeps the origin (so their storage
// survives byte-for-byte).
export async function checkForUpdates(notify) {
  if (!needsUpdateCheck()) return 'skipped';
  const info = await fetchLatest();
  if (!info) return 'current'; // silent offline path lands here too
  const running = (info.isWebUpdate && WEB_LOADER_ENABLED) ? runningWebVersion() : APP_VERSION;
  const newer = (info.isWebUpdate && WEB_LOADER_ENABLED)
    ? isNewerWebVersion(running, info.webVersion || info.latestVersion)
    : isNewerVersion(running, info.latestVersion);
  if (!newer) return 'current';
  if (dismissedVersion() === info.latestVersion) return 'dismissed';
  // Stage the bundle in the background (best-effort, silent). Any failure —
  // offline, quota, bad hash — falls back to the installer Download link,
  // never a dead Restart button.
  let staged = false;
  try {
    if (info.isWebUpdate && WEB_LOADER_ENABLED && stagedBootAllowed() && info.bundleUrl && info.bundleSha256) {
      const r = await stageBundle(info);
      staged = !!(r && r.ok);
    } else if (info.isWebUpdate && WEB_LOADER_ENABLED && info.bundleUrl && loaderBackend() === 'browser') {
      info.downloadUrl = info.downloadUrl || info.bundleUrl;
    }
  } catch {}
  showUpdateBanner(info, notify, { staged });
  return 'shown';
}

// Manual check (License-section button): the same pipeline as the automatic
// check, but it always reports the outcome in a toast instead of failing
// silent — the diagnostic path when the auto banner never shows. An explicit
// click also overrides a recorded dismissal for that version.
export async function manualUpdateCheck(notify) {
  const say = (m) => { try { (notify || (() => {}))(m); } catch {} };
  try { lastFetchError = ''; } catch {}
  let running = '';
  try { running = runningWebVersion(); } catch { running = APP_VERSION; }
  if (!needsUpdateCheck()) {
    say(`Update check unavailable here (backend: ${loaderBackend()}, running: ${running})`);
    return 'skipped';
  }
  let info = null;
  try { info = await fetchLatest(); } catch (e) { info = null; }
  if (!info) {
    const why = lastUpdateFetchError();
    say(`Update check failed${why ? ' (' + why + ')' : ' — are you online?'} (running: ${running})`);
    return 'invalid';
  }
  const newer = (info.isWebUpdate && WEB_LOADER_ENABLED)
    ? isNewerWebVersion(running, info.webVersion || info.latestVersion)
    : isNewerVersion(running, info.latestVersion);
  if (!newer) {
    say(`You're up to date (running: ${running})`);
    return 'current';
  }
  let staged = false;
  try {
    if (info.isWebUpdate && WEB_LOADER_ENABLED && stagedBootAllowed() && info.bundleUrl && info.bundleSha256) {
      const r = await stageBundle(info);
      staged = !!(r && r.ok);
      if (!staged) say(`Update found (${info.latestVersion}) but staging failed (${(r && r.reason) || 'download?'}) — use Download instead`);
    } else if (info.isWebUpdate && WEB_LOADER_ENABLED && info.bundleUrl && loaderBackend() === 'browser') {
      info.downloadUrl = info.downloadUrl || info.bundleUrl;
    }
  } catch {}
  showUpdateBanner(info, notify, { staged });
  return 'shown';
}

let wired = false;
let lastNotify = null;
let lastHooks = null;
let lastFetchError = '';
export function lastUpdateFetchError() { return lastFetchError; }
export function initUpdateChecker(notify, hooks) {
  if (typeof notify === 'function') lastNotify = notify;
  if (hooks && typeof hooks === 'object') lastHooks = hooks;
  if (typeof notify === 'function') lastNotify = notify;
  // Step 3 bridge (Electron-spec compatible, Tauri-backed): renderer code
  // written against the Electron preload (`window.electronAPI.checkForUpdates()`)
  // keeps working here — same name, same promise<string> shape, backed by the
  // frontend checker above. There is deliberately no preload.ts / ipcMain
  // handler in this project: no Electron main process exists, the check runs
  // in the renderer (works in the Tauri WebView) and stays desktop-gated.
  try {
    if (typeof window !== 'undefined') {
      const bridge = { checkForUpdates: () => checkForUpdates(lastNotify || undefined) };
      if (!window.electronAPI) window.electronAPI = bridge;
      else if (typeof window.electronAPI.checkForUpdates !== 'function') {
        try { window.electronAPI.checkForUpdates = bridge.checkForUpdates; } catch {}
      }
    }
  } catch {}
  // buttons wire everywhere (harmless — the banner can only appear via a
  // check, and checks only run in desktop shells); the delayed check stays
  // gated so the preview never phones home.
  if (!wired) {
    wired = true;
    const c = document.getElementById('updateClose');
    if (c) c.onclick = () => hideUpdateBanner(true);
    const l = document.getElementById('updateLaterBtn');
    if (l) l.onclick = () => hideUpdateBanner(true);
    const cp = document.getElementById('updateCopyBtn');
    if (cp) cp.onclick = () => copyReceiptSearch(notify);
    const rsb = document.getElementById('updateRestartBtn');
    if (rsb && !rsb.dataset.wired) {
      rsb.dataset.wired = '1';
      rsb.onclick = () => {
        // Guarded restart: never strand unsaved work. The app passes isClean
        // (backed by needsBackupGuard); dirty workspaces get a toast and keep
        // running — save the project first, then Restart again.
        let clean = true;
        try { clean = !lastHooks || !lastHooks.isClean || !!lastHooks.isClean(); }
        catch { clean = false; }
        if (!clean) {
          if (typeof lastNotify === 'function') {
            try { lastNotify('Save your project first — then press Restart to apply the update.'); } catch {}
          }
          return;
        }
        try { requestStagedRestart(() => true); } catch {}
      };
    }
    const dlb = document.getElementById('updateDownloadBtn');
    if (dlb && !dlb.dataset.wired) {
      dlb.dataset.wired = '1';
      dlb.onclick = async () => {
        const url = dlb.dataset.url || 'https://visidocsverse-site.vercel.app/';
        try {
          if (window.__TAURI__) {
            try {
              const mod = await import('https://esm.sh/@tauri-apps/plugin-opener@2');
              if (mod && typeof mod.openUrl === 'function') { await mod.openUrl(url); return; }
            } catch {}
          }
        } catch {}
        try { window.open(url, '_blank', 'noopener'); } catch {}
      };
    }
    window.addEventListener('resize', () => { try { placeUpdateBanner(); } catch {} });
  }
  if (!needsUpdateCheck()) return;
  // non-blocking by construction: late, async, and silent on failure.
  setTimeout(() => { try { checkForUpdates(notify); } catch {} }, CHECK_DELAY_MS);
}
