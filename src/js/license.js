// license.js — license gate for the desktop app.
//
// Paid activation is Dodo Payments online only (see licensing-manager.js):
// the buyer pastes the license key from their purchase email, one internet
// check activates this machine, then the activation is cached locally with
// weekly revalidation + offline grace. No secret ships in the app — Dodo's
// /licenses/* endpoints are public by design.
//
// History: builds before 1.0.84 also accepted a fully-offline ECDSA-signed
// JSON key file. That path was removed in 1.0.84 (no keyfile-only sales ever
// existed; Dodo is the only sales channel). Stale keyfile caches
// (visidocsverse.license.v1) are purged on boot by clearDevLicenseCaches().
import { verifyLicenseOnStartup, activateLicenseKey, deactivateLicenseKey, dodoCacheStatus, clearDodoCache } from './licensing-manager.js';
import { ensureTrialStarted, trialStatus, trialEndDate, TRIAL_DAYS, SUBSCRIBE_URL, isTrialShell } from './trial.js';

export const LICENSE = {
  // Gate the Perchance preview too when true (dev builds). Ships false: the
  // desktop shells (Tauri / file://) always gate, the web preview never does.
  enforceOnWeb: false,
};


// Fully remove this machine's Dodo activation — the next ensureLicensed()
// re-shows the Activate modal on desktop shells.
export function deactivateLicense() {
  clearDodoCache();
}

// Server-side seat release: frees this machine's Dodo activation instance (it stops
// counting against the key's activation limit) and clears the local cache.
// Fail-closed: when Dodo can't be reached the local activation is KEPT, so a
// null/false return means "still licensed here". Re-exported for status UIs.
export async function deactivateLicenseRemote() {
  let r = null;
  try { r = await deactivateLicenseKey(); } catch { r = null; }
  if (r && r.success) {
    return r;
  }
  return r || { success: false, offline: true, message: 'Could not reach Dodo Payments — still activated on this machine.' };
}

export { deactivateLicenseKey };

// Read-only license snapshot for status surfaces (offline only, never
// throws): {kind:'dodo'|'none', email}.
export async function licenseStatus() {
  try {
    const s = await dodoCacheStatus();
    if (s && s.ok) return { kind: 'dodo', email: s.email || '' };
  } catch {}
  return { kind: 'none', email: '' };
}

// True inside any real install (desktop shell): Tauri, a file://-launched
// shell, OR Neutralino (localhost http + NL_* globals / Neutralino client).
// The web preview is never a desktop shell, so gates can never fire there.
export function isDesktopShell() {
  try {
    if (window.__TAURI__ || window.__TAURI_INTERNALS__ || window.__TAURI_METADATA__) return true;
    if (window.NL_PORT != null || window.NL_TOKEN != null || window.NL_APPID != null || window.NL_VERSION != null) return true; // Neutralino runtime constants
    if (typeof Neutralino !== 'undefined') return true; // Neutralino client API present (vendored neutralino.js)
    const p = String(location.protocol || '').toLowerCase();
    if (p === 'file:' || p === 'tauri:' || p === 'wry:' || p === 'app:') return true;
    if (/tauri\.localhost$/i.test(location.hostname)) return true;
  } catch {}
  return false;
}

// True only inside a real install (desktop shell) or when the dev flag says so.
export function needsLicenseGate() {
  if (LICENSE.enforceOnWeb) return true;
  return isDesktopShell();
}

// Resolve true once this machine holds a verified Dodo subscription
// (weekly-check cache in licensing-manager.js). With no subscription,
// first launch shows a choice — start the free 21-day trial or enter a
// license key (v65: a paying buyer is never silently trialed); a returning
// trial machine resolves straight into its trial. An
// expired/tampered trial shows the trial paywall: subscribe, enter a key,
// or continue read-only (the vault stays readable — browse/search/read/export
// /backups keep working). Resolves false only when no license AND no trial
// record could be completed, or the user dismisses the first-launch choice
// (the app exits and asks again next launch). A non-routine startup verdict
// (tamper, expired, overdue) is passed through so the modal can say WHY it
// is locked, not just that it is.
// Read-only mode: when the trial paywall resolves to "continue read-only",
// this module records trialReadOnly = true (see isTrialReadOnly()) and still
// resolves true so boot continues into a readable vault. app.js gates all
// write paths (intake, notes, new canvases) on isTrialReadOnly().
let trialReadOnly = false;
let trialInfoCache = null;
export function isTrialReadOnly() { return trialReadOnly === true; }
export function getTrialInfo() { return trialInfoCache; }
export async function ensureLicensed() {
  if (!needsLicenseGate()) return true;
  let note = '';
  let dodoPresent = false;
  try {
    const r = await verifyLicenseOnStartup();
    if (r && r.isValid) { trialReadOnly = false; return true; }
    if (r && r.statusMessage && r.statusMessage !== 'No active Visi|Docsverse subscription found. Please enter your license key.' && r.statusMessage !== 'No active Visi|Docsverse license found. Please enter your license key.') note = r.statusMessage;
  } catch {}
  try {
    const s = await dodoCacheStatus();
    dodoPresent = !!(s && s.present);
  } catch { dodoPresent = true; }
  // A machine that once held a Dodo activation but fails it now is a paying
  // (or ex-paying) user: show the Activate modal with the reason, as before.
  if (dodoPresent) return showLicenseModal(note);
  // Otherwise this machine has never been licensed: first launch gets a
  // choice (v65) — a buyer with a key must never be silently trialed. A
  // returning trial user (record already exists) skips straight to it.
  try {
    const pre = await trialStatus();
    if (pre && pre.fresh) {
      for (;;) {
        const pick = await showFirstLaunchModal();
        if (pick === 'trial') break;
        if (pick === 'exit') return false; // decide later: exit, ask again next launch
        try { if (await showLicenseModal('')) { trialReadOnly = false; return true; } } catch {}
        // Backed out of the Activate modal ("Not now") — back to the choice.
      }
    }
  } catch {}
  // Otherwise this machine has never been licensed: the free trial covers it.
  try { await ensureTrialStarted(); } catch {}
  let st = null;
  try { st = await trialStatus(); } catch { st = null; }
  if (!st) return showLicenseModal(note);
  trialInfoCache = st;
  if (st.mode === 'active') { trialReadOnly = false; return true; }
  // Expired or tampered trial: paywall (subscribe / enter key / read-only).
  const choice = await showTrialExpiredModal(st);
  if (choice === 'licensed') { trialReadOnly = false; return true; }
  if (choice === 'readonly') { trialReadOnly = true; return true; }
  return false;
}

export { verifyLicenseOnStartup, activateLicenseKey };

function licenseEls() {
  return {
    m: document.getElementById('licenseModal'),
    err: document.getElementById('licenseErr'),
    keyInput: document.getElementById('licenseKeyInput'),
    onlineBtn: document.getElementById('licenseOnlineBtn'),
    later: document.getElementById('licenseLater'),
  };
}

export function showLicenseModal(note) {
  return new Promise((resolve) => {
    const { m, err, keyInput, onlineBtn, later } = licenseEls();
    if (!m) { resolve(false); return; }
    let settled = false;
    const onEsc = (e) => {
      if (e && e.key === 'Escape' && !m.hidden && later && !later.disabled) { e.preventDefault(); later.click(); }
    };
    const done = (val) => {
      if (settled) return;
      settled = true;
      try { document.removeEventListener('keydown', onEsc, true); } catch {}
      try { m.hidden = true; } catch {}
      try { say(null); } catch {}
      resolve(val);
    };
    const say = (msg, color) => {
      if (!err) return;
      if (!msg) { err.hidden = true; err.textContent = ''; err.style.color = ''; }
      else { err.hidden = false; err.textContent = msg; err.style.color = color || ''; }
    };
    m.hidden = false;
    try { document.title = 'VisiDocsVerse [boot:license-modal]'; } catch (e) {}
    // Surface the lockout reason (tampered cache, unreadable store, …) when
    // the boot check supplied one; a first-run "no license yet" stays clean.
    say(note || null);
    if (onlineBtn) onlineBtn.onclick = async () => {
      onlineBtn.disabled = true;
      try {
        say('Activating Visi|Docsverse…', 'var(--mut)');
        const r = await activateLicenseKey(keyInput ? keyInput.value : '');
        if (!r.success) { say(r.message); return; }
        // Let the success land before the modal closes (then boot continues
        // into the unlocked app, which is this app's "enableProUI").
        say(r.message, '#8fd0a8');
        await new Promise(res => setTimeout(res, 1400));
        done(true);
      } finally { onlineBtn.disabled = false; }
    };
    // "Not now" = deferred activation: hide the modal and resolve false so
    // the caller can exit cleanly (the save guard never fires pre-boot — see
    // gatesOk in app.js). Next launch re-shows this modal automatically.
    if (later) later.onclick = () => done(false);
    try { document.addEventListener('keydown', onEsc, true); } catch {}
    // Enter in the single-line key field submits like the button.
    if (keyInput && !keyInput.dataset.bound) {
      keyInput.dataset.bound = '1';
      keyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && onlineBtn && !onlineBtn.disabled) { e.preventDefault(); onlineBtn.click(); }
      });
    }
  });
}

// Opens the subscription checkout in the system browser (desktop) or a new
// tab (web). Shared by the trial paywall and the license-corner buttons.
export function openSubscribePage() {
  try {
    if (window.__TAURI__) {
      import('https://esm.sh/@tauri-apps/plugin-opener@2').then((mod) => {
        if (mod && typeof mod.openUrl === 'function') mod.openUrl(SUBSCRIBE_URL).catch(() => window.open(SUBSCRIBE_URL, '_blank', 'noopener'));
      }).catch(() => window.open(SUBSCRIBE_URL, '_blank', 'noopener'));
    } else { window.open(SUBSCRIBE_URL, '_blank', 'noopener'); }
  } catch { try { window.open(SUBSCRIBE_URL, '_blank', 'noopener'); } catch {} }
}

// First-launch choice (v65): shown at boot when this machine was never
// licensed and has no trial record. Resolves 'trial' to start the free
// trial, 'key' to open the Activate modal, or 'exit' when dismissed (the
// app then exits and asks again next launch, same as "Not now").
export function showFirstLaunchModal() {
  return new Promise((resolve) => {
    const m = document.getElementById('firstLaunchModal');
    if (!m) { resolve('exit'); return; }
    const trial = document.getElementById('firstLaunchTrialBtn');
    const key = document.getElementById('firstLaunchKeyBtn');
    const x = document.getElementById('firstLaunchClose');
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { document.removeEventListener('keydown', onEsc, true); } catch {}
      try { m.hidden = true; } catch {}
      resolve(v);
    };
    const onEsc = (e) => {
      if (e && e.key === 'Escape' && !m.hidden) { e.preventDefault(); done('exit'); }
    };
    if (trial) trial.onclick = () => done('trial');
    if (key) key.onclick = () => done('key');
    if (x) x.onclick = () => done('exit');
    m.hidden = false;
    try { document.title = 'VisiDocsVerse [boot:first-launch]'; } catch (e) {}
    try { document.addEventListener('keydown', onEsc, true); } catch {}
  });
}

// Trial paywall: shown at boot when the 21-day trial has expired (or its
// record fails verification). Resolves 'licensed' after a successful
// activation, 'readonly' to continue with a readable-but-locked vault, or
// 'exit' when the user dismisses without choosing. Subscribe opens the
// website checkout in the system browser and stays on the modal.
export function showTrialExpiredModal(st) {
  return new Promise((resolve) => {
    const m = document.getElementById('trialModal');
    if (!m) { resolve('exit'); return; }
    const msg = document.getElementById('trialMsg');
    const sub = document.getElementById('trialSubscribeBtn2');
    const key = document.getElementById('trialKeyBtn2');
    const ro = document.getElementById('trialReadonlyBtn');
    const x = document.getElementById('trialClose');
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { document.removeEventListener('keydown', onEsc, true); } catch {}
      try { m.hidden = true; } catch {}
      resolve(v);
    };
    const onEsc = (e) => {
      if (e && e.key === 'Escape' && !m.hidden) { e.preventDefault(); try { trialReadOnly = true; } catch {} done('readonly'); }
    };
    const endTxt = trialEndDate(st && st.startedAt);
    const why = (st && st.mode === 'tampered')
      ? 'The trial record on this machine could not be verified, so the free trial is treated as ended.'
      : `Your free 21-day trial${endTxt ? ' (ended ' + endTxt + ')' : ' has ended'}.`;
    if (msg) msg.textContent = why + ' Subscribe to keep adding documents, notes and canvases — or enter a key if you already have one. Your vault stays readable either way: browse, search, read, export and back up anything, any time.';
    if (sub) sub.onclick = () => { try { openSubscribePage(); } catch {} };
    if (key) key.onclick = async () => {
      try { m.hidden = true; } catch {}
      try { document.removeEventListener('keydown', onEsc, true); } catch {}
      settled = true; // this modal stands down; the license modal owns the outcome now
      const ok = await showLicenseModal('');
      if (ok) { trialReadOnly = false; resolve('licensed'); return; }
      // Back to the paywall (re-arm a fresh promise chain).
      settled = false;
      try { m.hidden = false; } catch {}
      try { document.addEventListener('keydown', onEsc, true); } catch {}
      const again = await showTrialExpiredModal(st);
      resolve(again);
    };
    if (ro) ro.onclick = () => { try { trialReadOnly = true; } catch {} done('readonly'); };
    if (x) x.onclick = () => { try { trialReadOnly = true; } catch {} done('readonly'); };
    try { m.hidden = false; } catch {}
    try { document.title = 'VisiDocsVerse [boot:trial-ended]'; } catch (e) {}
    try { document.addEventListener('keydown', onEsc, true); } catch {}
  });
}

// Re-open the paywall mid-session (blocked write actions call this). Returns
// the same 'licensed' | 'readonly' | 'exit' verdict and keeps isTrialReadOnly
// in sync, so a mid-session activation unlocks writes without a restart.
export async function openTrialPaywall() {
  let st = null;
  try { st = await trialStatus(); } catch { st = null; }
  if (!st) return 'exit';
  trialInfoCache = st;
  if (st.mode === 'active') { trialReadOnly = false; return 'licensed'; }
  const choice = await showTrialExpiredModal(st);
  if (choice === 'licensed') { trialReadOnly = false; return 'licensed'; }
  if (choice === 'readonly') { trialReadOnly = true; return 'readonly'; }
  return choice;
}
