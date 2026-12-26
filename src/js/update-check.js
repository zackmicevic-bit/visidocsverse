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
//   3. Upload bundle-<VER>.html to the GitHub release, upload the SAME file
//      with upload_file for the CORS-safe mirror, then deploy version.json
//      (src/site/version.json) with the v2 OTA schema:
//      {"latestWebVersion":"1.0.27","minShellVersion":"1.0.22",
//      "bundleUrl":"https://github.com/.../releases/download/v1.0.27/bundle-1.0.27.html",
//      "bundleMirrorUrl":"https://user.uploads.dev/file/....html",
//      "bundleSha256":"<64 hex>","releaseDate":"...","releaseNotes":["..."],
//      "downloadUrl":"https://github.com/.../releases/download/v1.0.22/VisiDocsVerse-Setup.exe"}
//      bundleUrl (GitHub release attachment) has no CORS headers, so in-app
//      staging downloads bundleMirrorUrl first and only falls back to
//      bundleUrl; the Download BUTTON uses downloadUrl via system browser
//      (navigation, no CORS), so it is unaffected either way.
//      v1 readers (pre-OTA shells) ignore v2 keys and use latestVersion +
//      downloadUrl; v2 readers prefer latestWebVersion and stage the bundle
//      to DISK in the background (stageBundleToDisk — native filesystem,
//      no localStorage, no IndexedDB, no reload, no user step; it applies on
//      the next natural launch via decideDiskBoot).
//      Licensing/trial impact: none — disk staging writes only
//      %APPDATA%\VisiDocsverse\stage\; trial (visidocsverse.trial.v1),
//      license cache and EULA acceptance persist untouched.
import { WEB_VERSION, WEB_LOADER_ENABLED, parseWebRelease, isNewerWebVersion, loaderBackend, neutralinoPresent, runningWebVersion, stageBundleToDisk } from './web-loader.js';

// Current installed shell version. Keep in sync with tauri.conf.json on release.
export const APP_VERSION = '1.0.85';
// Web UI version (single source: web-loader.js) — re-exported so the app
// keeps one import path via update-check.js.
export { WEB_VERSION };

// Static file on the custom domain (the update feed). The site repo is deployed
// to Vercel, but since the custom domain went live the *.vercel.app host
// 308-redirects to the apex — and fetch() CORS requests do NOT survive that
// redirect (plain navigation does, which is why the vercel.app URL looks fine
// when pasted into a browser address bar but fails with "Failed to fetch"
// in-app). So the primary feed is the APEX domain, with CORS-safe mirrors of
// the same site-repo file behind it (jsdelivr + raw both send ACAO: *).
// History: 1.0.21 builds pointed at a separate visidocs-updates-site project,
// retired 2026-11-10; 1.0.22–1.0.26 pointed at the vercel.app URL, which broke
// the day the apex redirect went live (v26 "Check for updates" proved it).
export const UPDATE_URL = 'https://visidocsverse.com/version.json';
export const UPDATE_URLS = [
  UPDATE_URL,
  'https://cdn.jsdelivr.net/gh/zackmicevic-bit/visidocsverse-site@main/version.json',
  'https://raw.githubusercontent.com/zackmicevic-bit/visidocsverse-site/main/version.json',
];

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
// NOTE: file: is DELIBERATELY excluded. A downloaded bundle-*.html opened
// directly (double-click → file://) is a detached copy, not the app: its
// page-relative engines are missing, its storage is a different origin, and
// it can never stage. Letting it check the feed produces exactly the
// confusing sight of an "update available" with no working Restart. The real
// Neutralino shell always serves over http://localhost, so file: excludes
// nothing legitimate.
export function needsUpdateCheck() {
  try {
    if (window.__TAURI__ || window.__TAURI_INTERNALS__ || window.__TAURI_METADATA__) return true;
    // Neutralino shells serve over http://localhost:<port> — without this the
    // checker silently skips itself and no banner can ever appear there.
    if (neutralinoPresent()) return true;
    const p = String(location.protocol || '').toLowerCase();
    if (p === 'tauri:' || p === 'wry:' || p === 'app:') return true;
    if (/tauri\.localhost$/i.test(location.hostname || '')) return true;
    // Resilience: the real shell is ALWAYS http://localhost (preview never
    // is). If neutralino.js failed to load the bridge is missing (NL=0) but
    // this is still the installed app — return true so the failure becomes
    // VISIBLE with a Details line instead of silent. file:// stays excluded
    // (detached copy, never the app).
    try {
      const h = String(location.hostname || '').toLowerCase();
      if ((p === 'http:' || p === 'https:') && (h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost'))) return true;
    } catch {}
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
      mirrorUrl: parsed.mirrorUrl || '',
      sha256: parsed.sha256 || '',
      // Bundle aliases (the stager + manual/auto gates use bundle* names;
      // without these every check degrades to 'no-sha' / urls=1 — v34 bug).
      bundleUrl: parsed.assetsUrl || '',
      bundleMirrorUrl: parsed.mirrorUrl || '',
      bundleSha256: parsed.sha256 || '',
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
  // Try each feed host in order (apex, then mirrors). Per-host timeout, so a
  // dead primary costs one FETCH_TIMEOUT_MS, not the whole check.
  let lastErr = '';
  for (const url of UPDATE_URLS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, FETCH_TIMEOUT_MS);
    try {
      const res = await versionFetch(url, {
        method: 'GET', mode: 'cors', credentials: 'omit',
        cache: 'no-cache', redirect: 'follow', signal: ctrl.signal,
      });
      if (!res) { lastErr = 'empty response'; continue; }
      if (!res.ok) { lastErr = 'HTTP ' + res.status; continue; }
      const parsed = validInfo(await res.json());
      if (!parsed) { lastErr = 'bad feed JSON'; continue; }
      try { lastFetchError = ''; } catch {}
      return parsed;
    } catch (e) {
      lastErr = String((e && e.message) || e).slice(0, 160);
    } finally {
      clearTimeout(timer);
    }
  }
  try { lastFetchError = lastErr || 'all feeds failed'; } catch {}
  return null; // offline / DNS / timeout / bad JSON on every host — all silent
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
function whatsNewHtml(info) {
  // "What's new" block: the feed's release notes as a short labelled list.
  // Shared by the auto banner and the manual result modal. Returns '' when
  // the feed carries no notes (older feeds) — then each popup reads exactly
  // as before, so a noteless feed can never blank a popup.
  try {
    const notes = (info && Array.isArray(info.releaseNotes) ? info.releaseNotes : [])
      .map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
    if (!notes.length) return '';
    const ver = esc(info.latestVersion || '');
    return `<div class="upb-new">What\u2019s new${ver ? ` in ${ver}` : ''}:</div>`
      + '<ul>' + notes.map((x) => `<li>${esc(x)}</li>`).join('') + '</ul>';
  } catch { return ''; }
}

// Field diagnostic (v77): the invisible-ORGANIZE reports persist on at least
// one machine despite a preview-verified repair, so the manual result modal —
// the one screen reachable once current — reports the pill's actual DOM state
// and attempts the repair live. One screenshot of this popup then names the
// cause (absent vs hidden vs unwired vs repaired).
function pillDiagHtml() {
  try {
    const row = document.querySelector('#hintBar .hb-btns');
    const btns = row ? [...row.querySelectorAll('button')] : [];
    const org = document.getElementById('organizeBtn');
    const fit = document.getElementById('fitBtn');
    const state = !org ? 'absent from the page'
      : (org.hidden ? 'in the page but hidden' : ((org.offsetParent === null) ? 'in the page but not shown' : 'present and shown'));
    // v78: geometry pinpoints "present but invisible" — size, label, parent.
    // HARD-BAKED (v79+ — permanent field telemetry, do not remove): plus
    // duplicate-id counts, screen positions, cover stack, paint style — a
    // labelled full-size button in the right parent can only be invisible
    // if it paints transparent, is covered, or lives in a duplicate
    // structure. One screenshot of this line settles which.
    let geom = '';
    try {
      if (org) {
        const r = org.getBoundingClientRect();
        const p = org.parentNode;
        const sibs = p ? [...p.children].indexOf(org) : -1;
        geom = ` · ORG ${((org.textContent || '').trim()) ? 'labelled' : 'UNLABELLED'} ${Math.round(r.width)}x${Math.round(r.height)} in ${(p && p.id) ? '#' + p.id : '?'}[${sibs}]`;
        try {
          geom += ` · ids distSplit x${document.querySelectorAll('#distSplit').length} · organizeBtn x${document.querySelectorAll('#organizeBtn').length} · hintBar x${document.querySelectorAll('#hintBar').length}`;
        } catch {}
        try {
          const f = document.getElementById('fitBtn'), q = document.getElementById('isoBtn');
          const rf = f ? f.getBoundingClientRect() : null, rq = q ? q.getBoundingClientRect() : null;
          const cs = getComputedStyle(org);
          let cover = '';
          try {
            const stack = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2) || [];
            cover = ` cover=[${stack.filter(e => e !== org).slice(0, 3).map(e => (e.id ? '#' + e.id : ((e.className && typeof e.className === 'string' && e.className.split(' ')[0]) ? '.' + e.className.split(' ')[0] : (e.tagName || '?')))).join(' ')}]`;
          } catch {}
          // HARD-BAKED (v80 — permanent, do not remove): sibling-ink
          // control + swap proof — is black organize-specific, and is the
          // bundle actually swapped in (vs shell's own files)?
          try {
            const f2 = document.getElementById('fitBtn');
            if (f2) geom += ` fitCol=${getComputedStyle(f2).color}`;
          } catch {}
          try {
            const cssSwapped = !!document.getElementById('vdl-swapped-style');
            let runv = '';
            try { runv = String(window.__runningWebVersion || '(baked)'); } catch { runv = '?'; }
            geom += ` ${cssSwapped ? 'swapped-css' : 'shell-css'} runv=${runv}`;
          } catch {}
          // HARD-BAKED (v82): fill channel in telemetry — light col with
          // black/transparent fill paints nothing and was unreported.
          let fillv = '';
          try { fillv = String(cs.webkitTextFillColor || cs.getPropertyValue('-webkit-text-fill-color') || ''); } catch {}
          geom += ` · ORG@x${Math.round(r.left)} fitR${rf ? Math.round(rf.right) : '?'} isoL${rq ? Math.round(rq.left) : '?'} vis=${cs.visibility} op=${cs.opacity} col=${cs.color} fill=${fillv}${cover}`;
        } catch {}
      }
    } catch {}
    let fix = '';
    // HARD-BAKED (v78+ — permanent, do not remove): repair triggers not
    // just when missing/hidden, but when present yet unlabelled or
    // zero-width (the field's "present and shown" ghost).
    let needsFix = (!org || org.hidden || org.offsetParent === null);
    try {
      if (org && !needsFix) {
        const r0 = org.getBoundingClientRect();
        if (!((org.textContent || '').trim()) || r0.width < 5 || r0.width + 8 < (org.scrollWidth || 0)) needsFix = true;
        else {
          // HARD-BAKED (v79 paint check + v80 near-black — permanent, do not
          // remove): the field ghost is rgb(0,0,0) ink on a dark tab.
          try {
            const cs0 = getComputedStyle(org);
            const col0 = String(cs0.color || '');
            const mm0 = /rgba?\(([^)]+)\)/.exec(col0);
            if (mm0) {
              const ps0 = mm0[1].split(',').map(s => parseFloat(s));
              if (ps0.length >= 4 && ps0[3] < 0.05) needsFix = true;
              if ((ps0[0] + ps0[1] + ps0[2]) < 60) needsFix = true;
            } else if (/transparent/i.test(col0)) needsFix = true;
            // HARD-BAKED (v82 — permanent, do not remove): fill channel —
            // black/transparent -webkit-text-fill-color paints nothing even
            // with light `color`; mirror of app.js pillAudit.
            if (!needsFix) {
              try {
                const fill0 = String(cs0.webkitTextFillColor || cs0.getPropertyValue('-webkit-text-fill-color') || '');
                if (/transparent/i.test(fill0)) needsFix = true;
                else {
                  const mf0 = /rgba?\(([^)]+)\)/.exec(fill0);
                  if (mf0) {
                    const pf0 = mf0[1].split(',').map(s => parseFloat(s));
                    if (pf0.length >= 4 && pf0[3] < 0.05) needsFix = true;
                    if ((pf0[0] + pf0[1] + pf0[2]) < 60) needsFix = true;
                  }
                }
              } catch {}
            }
            if (!needsFix && parseFloat(cs0.opacity) < 0.05) needsFix = true;
            else if (!needsFix && String(cs0.visibility) === 'hidden') needsFix = true;
            // light-on-light (2026-12-27, mirror of app.js pillAudit): pale ink
            // surviving a flip to light mode paints nothing on the white tab.
            if (!needsFix && document.body.classList.contains('light-canvas') && org && !org.classList.contains('on')) {
              const paleSum0 = (v) => { const m = /rgba?\(([^)]+)\)/.exec(String(v || '')); if (!m) return false; const p = m[1].split(',').map(s => parseFloat(s)); return (p[0] + p[1] + p[2]) > 480; };
              if (paleSum0(col0)) needsFix = true;
              else { try { if (paleSum0(cs0.webkitTextFillColor || cs0.getPropertyValue('-webkit-text-fill-color'))) needsFix = true; } catch {} }
            }
          } catch {}
        }
      }
    } catch {}
    if (needsFix) {
      try {
        const vx = (typeof window !== 'undefined' && window.__visidocsverse) || {};
        if (typeof vx.pillAudit === 'function') vx.pillAudit();
        else if (typeof vx.reconcilePillDom === 'function') vx.reconcilePillDom();
      } catch {}
      try {
        const o2 = document.getElementById('organizeBtn');
        fix = (o2 && !o2.hidden && o2.offsetParent !== null) ? ' — fixed just now' : ' — auto-fix did not take';
      } catch { fix = ' — auto-fix did not take'; }
    }
    const wired = (fit && typeof fit.onclick === 'function') ? 'wired' : 'NOT wired';
    return `<div class="ucm-ver">Pill check: ${btns.length} buttons · ORGANIZE ${state}${fix} · pill buttons ${wired}.${geom}</div>`;
  } catch { return ''; }
}

function placeUpdateBanner() {  const b = document.getElementById('updateBanner');
  if (!b || b.hidden) return;
  try {
    const tab = document.getElementById('tabBar');
    const bottom = tab ? tab.getBoundingClientRect().bottom : 10;
    b.style.top = Math.max(8, Math.min(window.innerHeight - 40, bottom + 8)) + 'px';
  } catch {}
}

export function showUpdateBanner(info, notify, opts) {
  // Single popup rule: the manual result modal owns the outcome while open —
  // the delayed auto check must never pop its banner over (or under) it.
  try {
    const mm = document.getElementById('updateCheckModal');
    if (mm && !mm.hidden) return;
  } catch {}
  const b = document.getElementById('updateBanner');
  if (!b || !info) return;
  const staged = !!(opts && opts.staged);
  const running = (info.isWebUpdate && WEB_LOADER_ENABLED) ? runningWebVersion() : APP_VERSION;
  const t = document.getElementById('updateTitle');
  // v56: zero-friction — web updates download themselves in the background
  // and apply on the next natural launch. No extra launcher, no Restart, no
  // extra step: just close and reopen when convenient.
  // v62: simplified — one title line, one instruction, one button. The old
  // banner said "close and reopen" three times (title + notes + footer) plus
  // a receipt button with nothing to do with updating.
  if (t) t.textContent = (info.isWebUpdate && WEB_LOADER_ENABLED)
    ? `Visi|Docsverse ${info.latestVersion} is ready (you have ${running})`
    : `Visi|Docsverse ${info.latestVersion} is available (you have ${running})`;
  const n = document.getElementById('updateNotes');
  if (n) {
    if (info.isWebUpdate && WEB_LOADER_ENABLED) {
      n.innerHTML = staged
        ? '<div>Close the app and open it again — that\u2019s all. The update is already downloaded and applies by itself. Nothing to install.</div>'
        : '<div>Downloading now — keep working. It applies by itself next time you open the app.</div>';
      // what's new rides under the instruction: the popup says what changed,
      // not just that something changed (feed releaseNotes, capped at fetch).
      const wn = whatsNewHtml(info);
      if (wn) n.innerHTML += wn;
    } else if (info.releaseDate || (info.releaseNotes && info.releaseNotes.length)) {
      const bits = [];
      if (info.releaseDate) bits.push(`<div class="upb-date">Released ${esc(info.releaseDate)}</div>`);
      const wn = whatsNewHtml(info);
      if (wn) bits.push(wn);
      else if (info.releaseNotes && info.releaseNotes.length) {
        bits.push('<ul>' + info.releaseNotes.map((x) => `<li>${esc(x)}</li>`).join('') + '</ul>');
      }
      n.innerHTML = bits.join('') || '<div class="upb-date">A newer version is ready.</div>';
    } else {
      n.innerHTML = '<div class="upb-date">A newer version is ready.</div>';
    }
  }
  const dl = document.getElementById('updateDownloadBtn');
  // v56: web updates never offer the installer Download (pinned Setup would be
  // stale); installer (non-web) updates still do.
  if (dl) {
    if (!info.isWebUpdate && info.downloadUrl) { dl.hidden = false; dl.dataset.url = info.downloadUrl; }
    else { dl.hidden = true; delete dl.dataset.url; }
  }
  const rs = document.getElementById('updateRestartBtn');
  if (rs) rs.hidden = true; // retired since v55 — reloads wedge the profile; updates apply on next natural launch
  // v62: web updates get one button (Later). The receipt search lives with
  // licensing, not updating — it only confused the popup.
  const cp = document.getElementById('updateCopyBtn');
  if (cp) cp.hidden = !!(info.isWebUpdate && WEB_LOADER_ENABLED);
  // "Close app": the banner's instruction is "close the app and open it
  // again", so the banner carries the button that does it — same guarded
  // exit the window X runs (unsaved work detours to the backup guard,
  // otherwise the real process exit; the staged update then applies on the
  // next launch). Web updates only: an installer update needs Download, and
  // closing alone would never apply it.
  const ca = document.getElementById('updateCloseAppBtn');
  if (ca) ca.hidden = !(info.isWebUpdate && WEB_LOADER_ENABLED);
  // v62: the static footer hint repeats the one-line instruction above for
  // web updates — hide it there so the popup says it once.
  try {
    const hint = b.querySelector('.upb-hint');
    if (hint) hint.hidden = !!(info.isWebUpdate && WEB_LOADER_ENABLED);
  } catch {}
  b.hidden = false;
  placeUpdateBanner();
  if (typeof notify === 'function') { try { notify(`Visi|Docsverse ${info.latestVersion} is ready — close the app and open it again`); } catch {} }
}

export function hideUpdateBanner(record) {
  const b = document.getElementById('updateBanner');
  const t = document.getElementById('updateTitle');
  if (record && t) {
    const m = /Visi\|Docsverse (\S+) (?:is (?:available|ready)|downloaded)/.exec(t.textContent || '');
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
// compare APP_VERSION (installer). Licensing/trial are untouched: disk
// staging writes only %APPDATA%\VisiDocsverse\stage\, never trial,
// license-cache or EULA keys, and the swap keeps the origin (so their storage
// survives byte-for-byte).
// v56: zero-friction OTA — the app stages the bundle ITSELF in the background
// to disk (native filesystem: no localStorage, no IndexedDB, no reload, no
// user step) and the boot gate applies it on the next natural launch. The
// banner is info-only; the staging runs fire-and-forget and upgrades the
// banner text when the bytes land.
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
  // One popup, not two: if the user already opened the manual result modal,
  // the delayed auto check must not pop its banner over it.
  try {
    const m = document.getElementById('updateCheckModal');
    if (m && !m.hidden) return 'dismissed';
  } catch {}
  showUpdateBanner(info, notify, { staged: false });
  // Background disk staging (fire-and-forget — never blocks the UI, never
  // throws outward). On success the banner upgrades to the "downloaded —
  // close and reopen" text so the user knows nothing more is needed.
  if (info.isWebUpdate && WEB_LOADER_ENABLED) {
    try {
      stageBundleToDisk(info).then((r) => {
        try {
          if (r && r.ok) showUpdateBanner(info, notify, { staged: true });
        } catch {}
      }).catch(() => {});
    } catch {}
  }
  return 'shown';
}

// Manual-check result modal: a persistent centered dialog (NOT a toast — it
// never auto-dismisses, closing only via ✕ or Close). Three states, each
// naming the running version so there is no ambiguity:
//   'current'   — "✓ You have the latest version" + running version (+ the
//                 feed's notes when they describe this exact version).
//   'available' — new version + notes + running version, with Restart
//                 (when staged) / Download actions that proxy the banner's.
//   'failed'    — what went wrong + running version + retry hint.
//   'unavailable' — the check can't run in this context (preview/browser).
export function showUpdateCheckModal(kind, info, detail) {
  const m = document.getElementById('updateCheckModal');
  if (!m) return false;
  const t = document.getElementById('ucmTitle');
  const b = document.getElementById('ucmBody');
  const dl = document.getElementById('ucmDownload');
  const rs = document.getElementById('ucmRestart');
  const ca = document.getElementById('ucmCloseApp');
  let running = APP_VERSION;
  try { running = runningWebVersion(); } catch {}
  if (dl) dl.hidden = true;
  if (rs) rs.hidden = true;
  if (ca) ca.hidden = true;
  if (kind === 'current') {
    if (t) t.textContent = '✓ You have the latest version';
    // v64: version + checked line only. No backend/hostname (v63), no
    // docs/tabs census (v64) — neither means anything to the user.
    // v73: when the feed confirms our exact version, its notes describe the
    // build that's running — show them so the up-to-date screen answers "what
    // changed" right after an update (the banner only ever shows pre-update,
    // rendered by the old version's code, so without this the changelog is
    // unreachable once you're current). Guarded by version equality: a
    // dev-newer-than-feed runner must not wear the older feed's notes.
    let newBits = '';
    try {
      const latest = (info && (info.isWebUpdate ? (info.webVersion || info.latestVersion) : info.latestVersion)) || '';
      if (info && latest && cmpVer(running, latest) === 0) newBits = whatsNewHtml(info);
    } catch { newBits = ''; }
    if (b) b.innerHTML = `<div>Visi|Docsverse ${esc(running)} is up to date — no update needed.</div><div class="ucm-ver">Checked just now.</div>${newBits}${pillDiagHtml()}`;
  } else if (kind === 'available' && info) {
    const staged = !!(info && info._staged);
    if (t) t.textContent = `Version ${info.latestVersion} is ready`;
    if (b) {
      const bits = [];
      bits.push(`<div>You have ${esc(running)}.</div>`);
      if (info.isWebUpdate) {
        bits.push(staged
          ? '<div class="ucm-ver">The update is already downloaded on this machine — just close the app and open it again when convenient. Nothing to install, nothing else to press.</div>'
          : '<div class="ucm-ver">The update downloads itself in the background and applies next time you open the app — just close and reopen when convenient. Nothing to install, nothing else to press.</div>');
      } else {
        bits.push('<div class="ucm-ver">A new installer is available — press Download.</div>');
      }
      // what's new, same block as the auto banner (feed releaseNotes).
      const wn = whatsNewHtml(info);
      if (wn) bits.push(wn);
      bits.push(pillDiagHtml());
      b.innerHTML = bits.join('');
    }
    // v56: web updates never offer Download (the pinned installer would be a
    // stale version) or Restart (in-app reloads wedge the profile — updates
    // apply on the next natural launch). Installer updates (non-web feeds)
    // still offer Download.
    // v76: web updates offer the same guarded "Close app" exit as the banner
    // (the manual popup used to say "close the app and open it again" with
    // no button that does it — only Close). Proxies the banner button so
    // there is one exit path.
    if (dl && !info.isWebUpdate && info.downloadUrl) dl.hidden = false;
    if (rs) rs.hidden = true;
    if (ca) ca.hidden = !(info.isWebUpdate && WEB_LOADER_ENABLED);
  } else if (kind === 'unavailable') {
    if (t) t.textContent = 'Update check unavailable';
    if (b) b.innerHTML = `<div>Software update only runs in the installed desktop app (running: ${esc(running)}).</div>`;
  } else {
    if (t) t.textContent = 'Update check failed';
    if (b) b.innerHTML = `<div>Could not reach the update feed${detail ? ` (${esc(detail)})` : ' — are you online?'}.</div><div class="ucm-ver">You have Visi|Docsverse ${esc(running)}. Check your connection and press Check for updates again — this window stays until you close it.</div>`;
  }
  m.hidden = false;
  return true;
}

export function hideUpdateCheckModal() {
  const m = document.getElementById('updateCheckModal');
  if (m) m.hidden = true;
}

// Manual check (License-section button): the same pipeline as the automatic
// check, but it ALWAYS reports the outcome in the persistent modal instead
// of failing silent — the diagnostic path when the auto banner never shows.
// An explicit click also overrides a recorded dismissal for that version.
export async function manualUpdateCheck(notify) {
  void notify; // outcome goes to the persistent modal, never a toast
  try { lastFetchError = ''; } catch {}
  let running = '';
  try { running = runningWebVersion(); } catch { running = APP_VERSION; }
  if (!needsUpdateCheck()) {
    showUpdateCheckModal('unavailable');
    return 'skipped';
  }
  // One popup, not two: the automatic check may already have its banner up —
  // the manual check replaces it with the modal (no dismissal is recorded,
  // so the banner can nag again on next launch if the modal is just closed).
  hideUpdateBanner(false);
  let info = null;
  try { info = await fetchLatest(); } catch (e) { info = null; }
  if (!info) {
    hideUpdateBanner(false); // auto may have popped its banner mid-stage — modal owns the outcome
    showUpdateCheckModal('failed', null, lastUpdateFetchError());
    return 'invalid';
  }
  const newer = (info.isWebUpdate && WEB_LOADER_ENABLED)
    ? isNewerWebVersion(running, info.webVersion || info.latestVersion)
    : isNewerVersion(running, info.latestVersion);
  if (!newer) {
    hideUpdateBanner(false); // auto may have popped its banner mid-stage — modal owns the outcome
    showUpdateCheckModal('current', info);
    return 'current';
  }
  // v56: zero-friction — stage to disk now (awaited: the user explicitly
  // asked). The boot gate applies it on the next natural launch. No reload,
  // no extra launcher, no extra step.
  try { info._staged = false; } catch {}
  try { info._stageReason = 'disk-background'; } catch {}
  if (info.isWebUpdate && WEB_LOADER_ENABLED) {
    try {
      const r = await stageBundleToDisk(info);
      try { info._staged = !!(r && r.ok); } catch {}
      try { info._stageReason = (r && (r.already ? 'disk-already' : r.ok ? 'disk-staged' : 'disk-' + (r.reason || 'failed'))); } catch {}
    } catch {
      try { info._stageReason = 'disk-failed'; } catch {}
    }
  }
  try {
    info._stageDetail = 'backend=' + loaderBackend()
      + ' proto=' + String(location.protocol || '?')
      + ' host=' + String(location.hostname || '?')
      + ' NL=' + (neutralinoPresent() ? '1' : '0')
      + ' web=' + (info.isWebUpdate ? '1' : '0');
  } catch {}
  // Modal only — no banner here, so manual checks never stack two popups.
  // v56: the modal is self-contained (close-and-reopen copy for web updates,
  // installer Download for non-web ones). No Restart anywhere (in-app reloads
  // wedge the profile).
  // The hidden banner buttons stay as they were (v34 stale-URL guard is moot
  // with no in-app staging path left to desync them).
  hideUpdateBanner(false); // auto may have popped its banner — modal owns the outcome
  showUpdateCheckModal('available', info);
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
    // "Close app": the same guarded exit the window X runs — unsaved work
    // detours to the backup guard pane, otherwise the real process exit, so
    // the staged update applies on the next launch. Never records a
    // dismissal (the version is about to change anyway).
    const cab = document.getElementById('updateCloseAppBtn');
    if (cab && !cab.dataset.wired) {
      cab.dataset.wired = '1';
      cab.onclick = () => {
        try { hideUpdateBanner(false); } catch {}
        try {
          const vx = (typeof window !== 'undefined' && window.__visidocsverse) || {};
          let guarded = false;
          try { guarded = typeof vx.needsBackupGuard === 'function' ? !!vx.needsBackupGuard() : false; } catch { guarded = false; }
          if (guarded && typeof vx.showCloseGuardPane === 'function') { vx.showCloseGuardPane(); return; }
          if (typeof vx.exitAppNow === 'function') { vx.exitAppNow(); return; }
        } catch {}
        try { window.close(); } catch {}
      };
    }
    const rsb = document.getElementById('updateRestartBtn');
    // Retired since v55 (reloads wedge the profile — updates apply on the
    // next natural launch). The button stays hidden always; the click is a
    // safe no-op toast in case an old staged pointer ever surfaces it.
    if (rsb) {
      rsb.hidden = true;
      if (!rsb.dataset.wired) {
        rsb.dataset.wired = '1';
        rsb.onclick = () => {
          if (typeof lastNotify === 'function') {
            try { lastNotify('Updates apply by themselves next time you open the app — nothing to press.'); } catch {}
          }
        };
      }
    }
    const dlb = document.getElementById('updateDownloadBtn');
    if (dlb && !dlb.dataset.wired) {
      dlb.dataset.wired = '1';
      dlb.onclick = async () => {
        const url = dlb.dataset.url || 'https://visidocsverse.com/';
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
    // Manual-check modal wiring (persistent dialog — closes only via ✕/Close;
    // Download/Restart proxy the banner's buttons so there is one handler each).
    const xc = document.getElementById('ucmClose');
    if (xc && !xc.dataset.wired) { xc.dataset.wired = '1'; xc.onclick = () => hideUpdateCheckModal(); }
    const okb = document.getElementById('ucmOk');
    if (okb && !okb.dataset.wired) { okb.dataset.wired = '1'; okb.onclick = () => hideUpdateCheckModal(); }
    const udl = document.getElementById('ucmDownload');
    if (udl && !udl.dataset.wired) {
      udl.dataset.wired = '1';
      udl.onclick = () => { try { const b = document.getElementById('updateDownloadBtn'); if (b) b.click(); } catch {} };
    }
    const urs = document.getElementById('ucmRestart');
    if (urs && !urs.dataset.wired) {
      urs.dataset.wired = '1';
      urs.onclick = () => { try { const b = document.getElementById('updateRestartBtn'); if (b) b.click(); } catch {} };
    }
    // v76: manual "Close app" proxies the banner's button (same guarded exit,
    // hides the modal too so no popup survives the guard pane).
    const uca = document.getElementById('ucmCloseApp');
    if (uca && !uca.dataset.wired) {
      uca.dataset.wired = '1';
      uca.onclick = () => {
        try { hideUpdateCheckModal(); } catch {}
        try { const b = document.getElementById('updateCloseAppBtn'); if (b && !b.hidden) { b.click(); return; } } catch {}
        try {
          const vx = (typeof window !== 'undefined' && window.__visidocsverse) || {};
          let guarded = false;
          try { guarded = typeof vx.needsBackupGuard === 'function' ? !!vx.needsBackupGuard() : false; } catch { guarded = false; }
          if (guarded && typeof vx.showCloseGuardPane === 'function') { vx.showCloseGuardPane(); return; }
          if (typeof vx.exitAppNow === 'function') { vx.exitAppNow(); return; }
        } catch {}
        try { window.close(); } catch {}
      };
    }
  }
  if (!needsUpdateCheck()) return;
  // non-blocking by construction: late, async, and silent on failure.
  setTimeout(() => { try { checkForUpdates(notify); } catch {} }, CHECK_DELAY_MS);
}
