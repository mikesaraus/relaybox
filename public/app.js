// Relay Box web app. No framework: small DOM helpers, hash routing, one render per state change.
const $ = (sel) => document.querySelector(sel);

/** Build an element. Never takes HTML strings, so file names can't inject markup. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
function icon(name, cls) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

// ---------- formatting ----------
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
function fmtSize(n) {
  if (!Number.isFinite(n)) return '';
  let i = 0;
  while (n >= 1024 && i < UNITS.length - 1) { n /= 1024; i++; }
  return `${i === 0 ? n : n < 10 ? n.toFixed(1) : Math.round(n)} ${UNITS[i]}`;
}
const dateFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function fmtDate(iso) {
  const d = new Date(iso);
  const diff = (Date.now() - d) / 1000;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return rtf.format(-Math.floor(diff / 60), 'minute');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (d >= today) return `Today, ${timeFmt.format(d)}`;
  if (d >= today - 86400000) return `Yesterday, ${timeFmt.format(d)}`;
  return dateFmt.format(d);
}

const KINDS = {
  image: /\.(png|jpe?g|gif|webp|avif|bmp|heic|svg|tiff?)$/i,
  video: /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g)$/i,
  audio: /\.(mp3|m4a|aac|wav|flac|ogg|opus|wma)$/i,
  archive: /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|dmg|iso)$/i,
  doc: /\.(pdf|docx?|xlsx?|pptx?|odt|ods|rtf|txt|md|csv|pages|numbers|key|epub)$/i,
  code: /\.(js|mjs|ts|tsx|jsx|json|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|cs|php|sh|ya?ml|toml|html?|css|scss|sql|xml|ini|env)$/i,
};
function kindOf(name, type = '') {
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  for (const [k, re] of Object.entries(KINDS)) if (re.test(name)) return k;
  return 'file';
}
const KIND_ICON = { image: 'image', video: 'video', audio: 'audio', archive: 'archive', doc: 'doc', code: 'code', file: 'file', folder: 'folder' };
const fileIcon = (kind) => h('span', { class: `ficon ${kind}` }, icon(KIND_ICON[kind] || 'file'));

// ---------- API ----------
class ApiError extends Error {
  constructor(status, code, message, data = {}) { super(message); this.status = status; this.code = code; this.data = data; }
}
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Offline', 'Could not reach the Relay Box server. Check that it is still running.');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') {
    showLogin();
    throw new ApiError(401, 'Unauthorized', 'Your session ended. Sign in again.');
  }
  if (!res.ok) throw new ApiError(res.status, data.error || 'Error', data.message || `Request failed (${res.status}).`, data);
  return data;
}
const q = (o) => new URLSearchParams(o).toString();
const objectUrl = (bucket, key, inline) => `/api/object?${q(inline ? { bucket, key, inline: '1' } : { bucket, key })}`;

// ---------- state & routing ----------
const state = {
  buckets: [],
  bucket: null,
  prefix: '',
  listing: null,
  loading: false,
  error: null,
  sort: { key: 'name', dir: 1 },
  filter: '',
  search: null, // { q, loading, results, error } for the current filter text
  selected: new Map(), // key → { key, name, isFolder }, only ever rows currently shown
};

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  const bucket = parts[0] ? decodeURIComponent(parts[0]) : null;
  const segs = parts.slice(1).filter(Boolean).map(decodeURIComponent);
  return { bucket, prefix: segs.length ? segs.join('/') + '/' : '' };
}
function hrefFor(bucket, prefix = '') {
  const segs = prefix.split('/').filter(Boolean).map(encodeURIComponent);
  return `#/${encodeURIComponent(bucket)}/${segs.length ? segs.join('/') + '/' : ''}`;
}
const go = (bucket, prefix) => { location.hash = hrefFor(bucket, prefix); };

// ---------- toasts ----------
// Toasts live in the top layer (a manual popover), raised again for each one, so a message is not hidden
// behind an open dialog such as Settings. Without popover support they stay an ordinary fixed layer.
function raiseToasts() {
  const box = $('#toasts');
  if (typeof box.showPopover !== 'function') return;
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
}
raiseToasts();

function toast(message, kind = 'ok') {
  const t = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}` }, icon(kind === 'error' ? 'alert' : 'check'), h('span', {}, message));
  raiseToasts();
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 6500 : 3200);
}

// ---------- dialogs ----------
function promptDialog({ title, help = '', label, value = '', ok, validate, select }) {
  const dlg = $('#prompt-dialog');
  $('#prompt-title').textContent = title;
  $('#prompt-help').textContent = help;
  $('#prompt-label').textContent = label;
  $('#prompt-ok').textContent = ok;
  $('#prompt-error').textContent = '';
  const input = $('#prompt-input');
  input.value = value;
  return new Promise((resolve) => {
    const form = $('#prompt-form');
    const onSubmit = (e) => {
      if (e.submitter?.value !== 'ok') return;
      const err = validate?.(input.value.trim());
      if (err) {
        e.preventDefault();
        $('#prompt-error').textContent = err;
        input.focus();
      }
    };
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('close', () => {
      form.removeEventListener('submit', onSubmit);
      resolve(dlg.returnValue === 'ok' ? input.value.trim() : null);
    }, { once: true });
    dlg.returnValue = '';
    dlg.showModal();
    input.focus();
    if (select) input.setSelectionRange(...select(input.value));
    else input.select();
  });
}

// Cancel is type="button" so Enter in the field submits with Create (the form's default button), not Cancel.
$('#prompt-cancel').addEventListener('click', () => $('#prompt-dialog').close('cancel'));

// Resolves true for `ok`, 'alt' for the optional middle choice, false for Cancel or Escape.
// calm: the ok button is the normal accent one, for choices that lose nothing (red is for the risky ones).
function confirmDialog({ title, text, ok, alt = null, calm = false }) {
  const dlg = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = ok;
  $('#confirm-ok').className = `btn ${calm ? 'btn-primary' : 'btn-danger'}`;
  $('#confirm-alt').hidden = !alt;
  $('#confirm-alt').textContent = alt || '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? true : dlg.returnValue === 'alt' ? 'alt' : false), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
  });
}

const nameProblem = (name, what = 'name') => {
  if (!name) return `Enter a ${what}.`;
  if (name.includes('/')) return 'Names cannot contain “/”.';
  if (name === '.' || name === '..') return 'That name is reserved.';
  if (new TextEncoder().encode(name).length > 900) return 'That name is too long.';
  return null;
};

// ---------- login ----------
function showLogin() {
  $('#app-view').hidden = true;
  $('#app-version').hidden = true;
  $('#tray').hidden = true;
  $('#login-view').hidden = false;
  $('#login-password').value = '';
  $('#login-password').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('#login-password').value;
  const err = $('#login-error');
  err.textContent = '';
  if (!pw) { err.textContent = 'Enter your password.'; return; }
  const btn = $('#login-submit');
  btn.disabled = true;
  btn.textContent = 'Opening…';
  try {
    await api('/api/login', { method: 'POST', body: { password: pw } });
    await startApp();
  } catch (ex) {
    err.textContent = ex.message;
    $('#login-password').select();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Open drive';
  }
});

// ---------- theme ----------
// System (default) follows the device; Light and Dark are remembered in this browser. theme.js applies it on load.
const THEME_KEY = 'relaybox-theme';
function currentTheme() {
  const t = document.documentElement.dataset.theme;
  return t === 'light' || t === 'dark' ? t : 'system';
}
function setTheme(theme) {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    if (theme === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch { /* storage blocked: the choice lasts until the page is closed */ }
  syncThemePicker();
}
function syncThemePicker() {
  const theme = currentTheme();
  for (const b of $('#theme-picker').querySelectorAll('[data-theme-value]')) {
    const on = b.dataset.themeValue === theme;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  }
}
$('#theme-picker').addEventListener('click', (e) => {
  const b = e.target.closest('[data-theme-value]');
  if (b) setTheme(b.dataset.themeValue);
});
$('#theme-picker').addEventListener('keydown', (e) => {
  const order = ['system', 'light', 'dark'];
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const next = order[(order.indexOf(currentTheme()) + step + order.length) % order.length];
  setTheme(next);
  $(`#theme-picker [data-theme-value="${next}"]`).focus();
});
// Another tab changed the theme.
window.addEventListener('storage', (e) => {
  if (e.key !== THEME_KEY) return;
  setTheme(e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'system');
});
syncThemePicker();

$('#logout').addEventListener('click', async () => {
  const choice = await confirmDialog({
    title: 'Sign out?',
    text: 'Sign out of this browser only, or of every browser and device that is signed in to Relay Box.',
    ok: 'Sign out', alt: 'Everywhere', calm: true,
  });
  if (!choice) return;
  await api(choice === 'alt' ? '/api/logout?everywhere=1' : '/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

// ---------- bucket list scrollbar ----------
// A classic scrollbar takes room; overlay ones (phones, most Macs) take none. Measure it, so the CSS can keep the
// gap right of a bucket equal to the one on its left either way.
{
  const list = $('#bucket-list');
  const fit = () => list.style.setProperty('--sbw', `${list.offsetWidth - list.clientWidth}px`);
  new ResizeObserver(fit).observe(list);
}

// ---------- settings ----------
$('#open-settings').addEventListener('click', () => {
  setSidebar(false); // on a phone the menu gets out of the way
  $('#settings-dialog').showModal();
});
$('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
$('#settings-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// ---------- file encryption switch ----------
// What the empty-folder screen says about uploads, kept in step with the switch.
let encryptOn = true;
const encNote = () => (encryptOn
  ? 'Everything is encrypted before it is sent to Telegram.'
  : 'Encryption is off, so files go to Telegram as they are.');

function showEncryption(on) {
  encryptOn = on;
  for (const el of document.querySelectorAll('.enc-note')) el.textContent = encNote();
  $('#encrypt-switch').checked = on;
  $('#vault').classList.toggle('plain', !on);
  $('#vault-icon').setAttribute('href', on ? '#i-lock' : '#i-unlock');
  $('#vault-hint-icon').setAttribute('href', on ? '#i-lock' : '#i-unlock');
  $('#vault-hint').textContent = on ? 'Encrypted' : 'Not encrypted';
  $('#settings-hint').classList.toggle('plain', !on);
  $('#enc-pill').textContent = on ? 'Encrypted' : 'Not encrypted';
  $('#encrypt-help').textContent = on
    ? 'Only Relay Box can read new uploads in Telegram.'
    : 'New uploads are readable in Telegram. Turn on to keep them private.';
}

$('#encrypt-switch').addEventListener('change', async (e) => {
  const sw = e.currentTarget;
  const want = sw.checked;
  sw.checked = !want; // nothing changes until it is confirmed and saved
  if (!want) {
    // Turning it off takes the password again (the server checks it): a browser left signed in is not enough.
    const r = await stopEncryptionDialog();
    if (!r) return;
    showEncryption(r.encryptFiles);
    toast('New files are no longer encrypted.');
    return;
  }
  const ok = await confirmDialog({
    title: 'Encrypt new files?',
    text: 'New uploads and the daily backup are encrypted again, so only Relay Box can read them. '
      + 'Files uploaded while encryption was off stay readable in Telegram (they are marked “Not encrypted”): '
      + 'delete them if that matters.',
    ok: 'Encrypt new files',
    calm: true,
  });
  if (ok !== true) return;
  sw.disabled = true;
  try {
    const r = await api('/api/settings/encryption', { method: 'POST', body: { encrypt: true } });
    showEncryption(r.encryptFiles);
    toast('New files are encrypted.');
  } catch (ex) {
    toast(ex.message, 'error');
  } finally {
    sw.disabled = false;
  }
});

// Asks for the password and turns encryption off; resolves the server's answer, or null when cancelled.
function stopEncryptionDialog() {
  const dlg = $('#reauth-dialog');
  const form = $('#reauth-form');
  const input = $('#reauth-password');
  const err = $('#reauth-error');
  const btn = $('#reauth-ok');
  input.value = '';
  err.textContent = '';
  return new Promise((resolve) => {
    let result = null;
    const submit = async (e) => {
      e.preventDefault();
      if (!input.value) { err.textContent = 'Enter your password.'; input.focus(); return; }
      btn.disabled = true;
      err.textContent = '';
      try {
        result = await api('/api/settings/encryption', { method: 'POST', body: { encrypt: false, password: input.value } });
        dlg.close();
      } catch (ex) {
        if (ex.status === 401) { dlg.close(); return; } // signed out meanwhile: the sign-in page is showing
        err.textContent = ex.message;
        input.select();
      } finally {
        btn.disabled = false;
      }
    };
    form.addEventListener('submit', submit);
    dlg.addEventListener('close', () => {
      form.removeEventListener('submit', submit);
      input.value = '';
      resolve(result);
    }, { once: true });
    dlg.showModal();
    input.focus();
  });
}
$('#reauth-cancel').addEventListener('click', () => $('#reauth-dialog').close());

// ---------- daily Telegram backup ----------
let backupPoll = null;
function showBackup(b) {
  const row = $('#backup-row');
  row.hidden = false;
  const help = $('#backup-help');
  const btn = $('#backup-now');
  help.classList.remove('error');
  btn.hidden = !b.enabled;
  btn.disabled = Boolean(b.running);
  if (!b.enabled) help.textContent = 'Off (TG_BACKUP in .env).';
  else if (b.running) help.textContent = 'Backing up…';
  else if (b.lastError && (!b.lastRun || new Date(b.lastError.at) > new Date(b.lastRun))) {
    help.textContent = `Last try failed: ${b.lastError.message}`;
    help.classList.add('error');
  } else if (b.lastRun) help.textContent = `Last: ${fmtDate(b.lastRun)}`;
  else help.textContent = `Daily at ${b.time}. None yet.`;
}

async function loadBackup() {
  try { showBackup(await api('/api/backup')); } catch { /* the rest of the page works without it */ }
}

$('#backup-now').addEventListener('click', async () => {
  try {
    showBackup(await api('/api/backup', { method: 'POST' }));
  } catch (ex) {
    toast(ex.message, 'error');
    return;
  }
  clearInterval(backupPoll);
  backupPoll = setInterval(async () => {
    let b;
    try { b = await api('/api/backup'); } catch { clearInterval(backupPoll); return; }
    showBackup(b);
    if (b.running) return;
    clearInterval(backupPoll);
    const failed = b.lastError && (!b.lastRun || new Date(b.lastError.at) > new Date(b.lastRun));
    toast(failed ? `Backup failed: ${b.lastError.message}` : 'Backup sent to Telegram.', failed ? 'error' : undefined);
  }, 2000);
});

$('#cancel-links').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: 'Cancel all shared links?',
    text: 'Every presigned download or upload link made so far stops working, even ones that have not expired. '
      + 'Apps and tools that use your S3 keys keep working, and links made from now on work as usual.',
    ok: 'Cancel links',
  });
  if (!ok) return;
  try {
    await api('/api/links/cancel', { method: 'POST' });
    toast('All shared links made so far are cancelled.');
  } catch (ex) {
    toast(ex.message, 'error');
  }
});

// ---------- buckets ----------
async function loadBuckets() {
  const { buckets } = await api('/api/buckets');
  state.buckets = buckets;
  renderBuckets();
}

function renderBuckets() {
  const list = $('#bucket-list');
  list.replaceChildren();
  if (!state.buckets.length) {
    list.append(h('li', { class: 'bucket-empty' }, 'No buckets yet'));
    return;
  }
  for (const b of state.buckets) {
    const current = b.name === state.bucket;
    list.append(h('li', {},
      h('a', {
        class: 'bucket-link', href: hrefFor(b.name), 'aria-current': current ? 'page' : null, draggable: 'false',
        'data-drop-bucket': b.name, 'data-drop-prefix': '',
        title: `${b.name}: ${fmtSize(b.bytes)} in ${b.objects} ${b.objects === 1 ? 'item' : 'items'}`,
      },
      icon('bucket'), h('span', { class: 'bucket-name' }, b.name), h('span', { class: 'bucket-size' }, fmtSize(b.bytes)))));
  }
}

async function newBucket() {
  const name = await promptDialog({
    title: 'New bucket',
    help: 'Buckets are top-level folders. S3 tools see them as buckets.',
    label: 'Bucket name',
    ok: 'Create bucket',
    validate: (v) => (!v ? 'Enter a bucket name.' : /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v) && !v.includes('..')
      ? null : 'Use 3–63 lowercase letters, numbers, dots or hyphens, starting and ending with a letter or number.'),
  });
  if (!name) return;
  try {
    await api('/api/buckets', { method: 'POST', body: { name } });
    toast(`Created bucket “${name}”`);
    await loadBuckets();
    go(name, '');
  } catch (ex) {
    toast(ex.code === 'BucketAlreadyOwnedByYou' ? `A bucket named “${name}” already exists.` : ex.message, 'error');
  }
}

async function deleteBucket(name) {
  const ok = await confirmDialog({ title: `Delete bucket “${name}”?`, text: 'The bucket is empty, so nothing else is removed.', ok: 'Delete bucket' });
  if (!ok) return;
  try {
    await api(`/api/buckets?${q({ name })}`, { method: 'DELETE' });
    toast(`Deleted bucket “${name}”`);
    state.bucket = null;
    await loadBuckets();
    location.hash = state.buckets[0] ? hrefFor(state.buckets[0].name) : '#/';
    if (!state.buckets.length) route();
  } catch (ex) {
    toast(ex.message, 'error');
  }
}

// ---------- folder view ----------
let loadSeq = 0;
async function loadFolder({ quiet = false } = {}) {
  const seq = ++loadSeq;
  const { bucket, prefix } = state;
  state.error = null;
  if (!quiet) { state.loading = true; state.listing = null; renderContent(); }
  try {
    const listing = await api(`/api/list?${q({ bucket, prefix })}`);
    if (seq !== loadSeq) return;
    state.listing = listing;
  } catch (ex) {
    if (seq !== loadSeq) return;
    state.error = ex;
  } finally {
    if (seq === loadSeq) { state.loading = false; renderContent(); }
  }
  // Files may have changed, so search again rather than show stale matches.
  if (seq === loadSeq && state.filter.trim()) runSearch();
}

// ---------- search (this folder and every subfolder) ----------
let searchSeq = 0;
let searchTimer = 0;
function resetSearch() {
  clearTimeout(searchTimer);
  searchSeq++;
  state.search = null;
}
function scheduleSearch() {
  clearTimeout(searchTimer);
  if (!state.filter.trim()) { resetSearch(); renderContent(); return; }
  searchTimer = setTimeout(runSearch, 220);
}
async function runSearch() {
  const query = state.filter.trim();
  if (!query || !state.bucket) return;
  const seq = ++searchSeq;
  const { bucket, prefix } = state;
  state.search = { q: query, loading: true, results: state.search?.results ?? null, error: null };
  renderSearchStatus();
  try {
    const results = await api(`/api/search?${q({ bucket, prefix, q: query })}`);
    if (seq !== searchSeq) return;
    state.search = { q: query, loading: false, results, error: null };
  } catch (ex) {
    if (seq !== searchSeq) return;
    state.search = { q: query, loading: false, results: null, error: ex };
  }
  renderContent();
}
// Search results for exactly what is typed now, in this folder; otherwise null.
function currentResults() {
  const r = state.search?.results;
  return r && r.query === state.filter.trim() && r.bucket === state.bucket && r.prefix === state.prefix ? r : null;
}
const searchScope = () => (state.prefix ? 'this folder' : 'this bucket');
function renderSearchStatus() {
  const el = $('#search-status');
  const query = state.filter.trim();
  const r = currentResults();
  el.hidden = !query || !state.bucket || state.loading || Boolean(state.error);
  if (el.hidden) { el.textContent = ''; return; }
  if (state.search?.error) el.textContent = `Could not search subfolders: ${state.search.error.message} Showing matches in ${searchScope()} only.`;
  else if (!r) el.textContent = `Searching ${searchScope()} and its subfolders…`;
  else {
    const n = r.folders.length + r.files.length;
    el.textContent = r.truncated
      ? `Showing the first ${n} matches in ${searchScope()} and its subfolders. Type more to narrow it down.`
      : `${n} ${n === 1 ? 'match' : 'matches'} in ${searchScope()} and its subfolders.`;
  }
}

function renderHeader() {
  const crumbs = $('#crumbs');
  crumbs.replaceChildren();
  const title = $('#folder-title');
  const segs = state.prefix.split('/').filter(Boolean);
  if (!state.bucket) {
    title.textContent = 'Relay Box';
    document.title = 'Relay Box';
    return;
  }
  const trail = [[state.bucket, '']];
  segs.forEach((s, i) => trail.push([s, segs.slice(0, i + 1).join('/') + '/']));
  trail.slice(0, -1).forEach(([label, p]) => crumbs.append(h('li', {}, h('a', {
    href: hrefFor(state.bucket, p), draggable: 'false', 'data-drop-bucket': state.bucket, 'data-drop-prefix': p,
  }, label))));
  const current = trail.at(-1)[0];
  document.title = `${current} – Relay Box`;
  if (titleEditing) return;
  if (!segs.length) { title.textContent = current; return; } // a bucket: S3 bucket names cannot change
  title.replaceChildren(
    h('span', { class: 'title-text', title: 'Click to rename', onclick: startTitleEdit }, current),
    h('button', {
      class: 'icon-btn small title-rename', type: 'button', title: 'Rename folder', 'aria-label': `Rename folder ${current}`, onclick: startTitleEdit,
    }, icon('pencil')));
}

// Rename the open folder in place: click its title (or the pencil), type, Enter. Escape cancels.
let titleEditing = false;
function startTitleEdit() {
  if (titleEditing || !state.prefix) return;
  const { bucket, prefix: key } = state;
  const name = key.split('/').filter(Boolean).pop();
  const title = $('#folder-title');
  const input = h('input', {
    class: 'title-input', value: name, 'aria-label': 'Folder name', spellcheck: 'false', autocomplete: 'off', enterkeyhint: 'done',
  });
  const fit = () => { input.style.width = `${Math.max(input.value.length, 3) + 2}ch`; };
  let settled = false;
  const finish = (focusPencil) => {
    settled = true;
    titleEditing = false;
    renderHeader();
    if (focusPencil) $('.title-rename')?.focus();
  };
  const commit = async ({ fromBlur = false } = {}) => {
    if (settled) return;
    const v = input.value.trim();
    if (!v || v === name) { finish(!fromBlur); return; }
    const problem = nameProblem(v);
    if (problem) {
      toast(problem, 'error');
      if (fromBlur) finish(false); else input.focus();
      return;
    }
    settled = true;
    input.disabled = true;
    const to = await applyRename(key, true, v);
    titleEditing = false;
    if (to && state.bucket === bucket && state.prefix === key) go(bucket, to);
    else { renderHeader(); if (!to) $('.title-rename')?.focus(); }
  };
  input.addEventListener('input', fit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(true); }
  });
  input.addEventListener('blur', () => commit({ fromBlur: true }));
  titleEditing = true;
  title.replaceChildren(input);
  fit();
  input.focus();
  input.select();
}

function sortedRows() {
  const found = currentResults();
  const { folders, files } = found || state.listing;
  const f = found ? '' : state.filter.trim().toLowerCase();
  const match = (n) => !f || n.toLowerCase().includes(f);
  const { key, dir } = state.sort;
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => (coll.compare(a.name, b.name) || coll.compare(a.dir || '', b.dir || '')) * (key === 'name' ? dir : 1);
  const time = (x) => (x.lastModified ? Date.parse(x.lastModified) : 0);
  const cmp = key === 'size' ? (a, b) => ((a.size ?? -1) - (b.size ?? -1)) * dir || byName(a, b)
    : key === 'date' ? (a, b) => (time(a) - time(b)) * dir || byName(a, b)
      : byName;
  return {
    folders: folders.filter((x) => match(x.name)).sort(cmp),
    files: files.filter((x) => match(x.name)).sort(cmp),
  };
}

function renderContent() {
  visibleRows = [];
  drawContent();
  syncSelection();
}

function drawContent() {
  renderHeader();
  renderSearchStatus();
  const content = $('#content');
  content.setAttribute('aria-busy', String(state.loading));
  const hasBucket = Boolean(state.bucket);
  for (const id of ['#new-folder', '#upload-files', '#upload-folder', '#filter']) $(id).disabled = !hasBucket;

  if (!hasBucket) {
    content.replaceChildren(stateBlock({
      art: 'bucket',
      title: state.buckets.length ? 'Choose a bucket' : 'Create your first bucket',
      text: state.buckets.length
        ? 'Pick a bucket in the sidebar to see its files.'
        : 'A bucket is a top-level folder. Your files go inside it, and S3 tools see it as a bucket.',
      action: state.buckets.length ? null : h('button', { class: 'btn btn-primary', type: 'button', onclick: newBucket }, icon('plus'), 'New bucket'),
    }));
    return;
  }

  if (state.loading) { content.replaceChildren(skeletonTable()); return; }

  if (state.error) {
    content.replaceChildren(stateBlock({
      art: 'alert', error: true,
      title: state.error.code === 'NoSuchBucket' ? 'This bucket no longer exists' : 'Could not load this folder',
      text: state.error.message,
      action: state.error.code === 'NoSuchBucket'
        ? h('a', { class: 'btn btn-secondary', href: '#/' }, 'Go to your buckets')
        : h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => loadFolder() }, icon('refresh'), 'Try again'),
    }));
    return;
  }

  const { folders, files } = sortedRows();
  const total = state.listing.folders.length + state.listing.files.length;
  if (total === 0) {
    const atRoot = !state.prefix;
    content.replaceChildren(stateBlock({
      art: 'upload',
      title: atRoot ? 'This bucket is empty' : 'This folder is empty',
      text: h('span', {}, 'Drop files anywhere here, or use Upload. ', h('span', { class: 'enc-note' }, encNote())),
      action: h('div', { class: 'state-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => $('#file-input').click() }, icon('upload'), 'Upload files'),
        atRoot ? h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => deleteBucket(state.bucket) }, icon('trash'), 'Delete bucket') : null),
    }));
    return;
  }

  const selectAll = h('input', { type: 'checkbox', class: 'check', id: 'select-all', 'aria-label': 'Select all' });
  selectAll.addEventListener('click', () => {
    if (selectAll.checked) for (const r of visibleRows) state.selected.set(r.key, { key: r.key, name: r.name, isFolder: r.isFolder });
    else state.selected.clear();
    syncSelection();
  });
  const rows = [
    ...folders.map((f) => ({ key: f.prefix, name: f.name, isFolder: true, data: f })),
    ...files.map((f) => ({ key: f.key, name: f.name, isFolder: false, data: f })),
  ].map((item, i) => {
    visibleRows[i] = { ...item };
    const tr = item.isFolder ? folderRow(item.data, i) : fileRow(item.data, i);
    tr.draggable = true;
    tr.dataset.index = i;
    if (item.isFolder) Object.assign(tr.dataset, { dropBucket: state.bucket, dropPrefix: item.key });
    for (const a of tr.querySelectorAll('a')) a.draggable = false; // drag the row, not the link
    visibleRows[i].tr = tr;
    return tr;
  });
  const table = h('table', { class: 'files' },
    h('caption', { class: 'visually-hidden' }, `Contents of ${state.prefix ? state.prefix : state.bucket}`),
    h('thead', {}, h('tr', {},
      h('th', { class: 'col-check', scope: 'col' }, selectAll),
      sortHeader('Name', 'name', 'col-name'),
      sortHeader('Size', 'size', 'col-size'),
      sortHeader('Modified', 'date', 'col-date'),
      h('th', { class: 'col-actions', scope: 'col' }, h('span', { class: 'visually-hidden' }, 'Actions')))),
    h('tbody', {}, rows));

  if (!folders.length && !files.length) {
    const searching = !currentResults() && state.search?.loading;
    table.tBodies[0].append(h('tr', {}, h('td', { colspan: 5 },
      searching
        ? h('div', { class: 'state' }, h('p', {}, 'Searching subfolders…'))
        : h('div', { class: 'state' },
          h('p', {}, `Nothing in ${searchScope()}${currentResults() ? ' or its subfolders' : ''} matches “${state.filter.trim()}”.`),
          h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: clearFilter }, 'Clear search')))));
  }
  content.replaceChildren(table);
}

function sortHeader(label, key, cls) {
  const active = state.sort.key === key;
  return h('th', { class: cls, scope: 'col', 'aria-sort': active ? (state.sort.dir > 0 ? 'ascending' : 'descending') : null },
    h('button', {
      type: 'button',
      onclick: () => {
        state.sort = active ? { key, dir: -state.sort.dir } : { key, dir: key === 'name' ? 1 : -1 };
        renderContent();
      },
    }, label, icon('chevron', 'sort-ind')));
}

// In search results, a link to the subfolder an item sits in (relative to the open folder).
function locationLink(dir) {
  if (!dir) return null;
  const path = dir.slice(0, -1);
  return h('a', { class: 'name-path', href: hrefFor(state.bucket, state.prefix + dir), title: `Open ${path}` },
    icon('folder'), h('span', { class: 'visually-hidden' }, 'In folder '), h('span', {}, path.split('/').join(' / ')));
}

function folderRow(f, index) {
  // Listings carry totals for everything inside a folder; search results do not.
  const known = f.files !== undefined;
  const count = known ? `${f.files} ${f.files === 1 ? 'file' : 'files'}` : null;
  const size = !known ? '—' : f.files ? fmtSize(f.size) : 'Empty';
  return h('tr', {},
    checkCell(index, `Select folder ${f.name}`),
    h('td', {}, h('div', { class: 'name-cell' }, fileIcon('folder'),
      h('div', { class: 'name-stack' },
        h('a', { class: 'name-link', href: hrefFor(state.bucket, f.prefix), title: f.name }, f.name),
        locationLink(f.dir),
        known ? h('span', { class: 'name-sub', 'aria-hidden': 'true' }, f.files ? `${count}, ${size}` : 'Empty') : null))),
    h('td', { class: `col-size num ${known && f.files ? '' : 'dim'}`, title: count }, size),
    f.lastModified
      ? h('td', { class: 'col-date num', title: fullFmt.format(new Date(f.lastModified)) }, fmtDate(f.lastModified))
      : h('td', { class: 'col-date dim' }, '—'),
    h('td', { class: 'col-actions' }, h('div', { class: 'row-actions' },
      h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Rename folder ${f.name}`, title: 'Rename', onclick: () => renameItem(f.prefix, f.name, true) }, icon('pencil')),
      h('button', { class: 'icon-btn small danger', type: 'button', 'aria-label': `Delete folder ${f.name}`, title: 'Delete', onclick: () => deleteItem(f.prefix, f.name, true) }, icon('trash')))));
}

function fileRow(f, index) {
  const kind = kindOf(f.name, f.contentType);
  return h('tr', {},
    checkCell(index, `Select ${f.name}`),
    h('td', {}, h('div', { class: 'name-cell' }, fileIcon(kind),
      h('div', { class: 'name-stack' },
        h('div', { class: 'name-line' },
          h('button', { class: 'name-link', type: 'button', title: f.name, onclick: () => openPreview(f) }, f.name),
          f.plain ? h('span', { class: 'plain-badge', title: 'Stored without encryption: readable in Telegram' }, icon('unlock'), h('span', {}, 'Not encrypted')) : null),
        locationLink(f.dir),
        h('span', { class: 'name-sub', 'aria-hidden': 'true' }, `${fmtSize(f.size)}, ${fmtDate(f.lastModified)}`)))),
    h('td', { class: 'col-size num' }, fmtSize(f.size)),
    h('td', { class: 'col-date num', title: fullFmt.format(new Date(f.lastModified)) }, fmtDate(f.lastModified)),
    h('td', { class: 'col-actions' }, h('div', { class: 'row-actions' },
      h('a', { class: 'icon-btn small', href: objectUrl(state.bucket, f.key), download: f.name, 'aria-label': `Download ${f.name}`, title: 'Download' }, icon('download')),
      h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Rename ${f.name}`, title: 'Rename', onclick: () => renameItem(f.key, f.name, false) }, icon('pencil')),
      h('button', { class: 'icon-btn small danger', type: 'button', 'aria-label': `Delete ${f.name}`, title: 'Delete', onclick: () => deleteItem(f.key, f.name, false) }, icon('trash')))));
}

// ---------- selection ----------
let visibleRows = []; // the rows on screen, in order: { key, name, isFolder, tr, box }
let lastPicked = -1;

function checkCell(index, label) {
  const box = h('input', { type: 'checkbox', class: 'check', 'aria-label': label });
  box.addEventListener('click', (e) => pick(index, box.checked, e.shiftKey));
  visibleRows[index].box = box;
  return h('td', { class: 'col-check' }, box);
}

// Shift-click selects (or clears) every row between the last one picked and this one.
function pick(index, checked, range) {
  const [from, to] = range && lastPicked >= 0 ? [Math.min(lastPicked, index), Math.max(lastPicked, index)] : [index, index];
  for (let i = from; i <= to; i++) {
    const r = visibleRows[i];
    if (!r) continue;
    if (checked) state.selected.set(r.key, { key: r.key, name: r.name, isFolder: r.isFolder });
    else state.selected.delete(r.key);
  }
  lastPicked = index;
  syncSelection();
}

function clearSelection() {
  state.selected.clear();
  syncSelection();
}

// Only rows on screen can be selected: anything hidden by a search or a reload drops out, so a bulk
// action never touches items you cannot see.
function syncSelection() {
  const shown = new Set(visibleRows.map((r) => r.key));
  for (const k of [...state.selected.keys()]) if (!shown.has(k)) state.selected.delete(k);
  for (const r of visibleRows) {
    const on = state.selected.has(r.key);
    if (r.box) r.box.checked = on;
    r.tr?.classList.toggle('selected', on);
  }
  const n = state.selected.size;
  const all = $('#select-all');
  if (all) {
    all.checked = n > 0 && n === visibleRows.length;
    all.indeterminate = n > 0 && n < visibleRows.length;
  }
  $('#selection-bar').hidden = n === 0;
  $('#sel-count').textContent = `${n} selected`;
  if (!n) lastPicked = -1;
}

const parentOf = (key) => key.slice(0, key.lastIndexOf('/', key.length - 2) + 1);
const nameOf = (key) => key.split('/').filter(Boolean).pop();
const folderLabel = (prefix) => (prefix ? nameOf(prefix) : state.bucket);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function deleteSelected() {
  const items = [...state.selected.values()];
  if (!items.length) return;
  const one = items.length === 1;
  const folders = items.filter((i) => i.isFolder).length;
  let text;
  if (!folders) text = `${one ? 'The file' : 'These files'} will be removed from Telegram. This cannot be undone.`;
  else if (one) text = 'The folder and everything inside it will be removed from Telegram. This cannot be undone.';
  else text = `These items, including everything inside ${folders === 1 ? 'the folder' : `the ${folders} folders`}, will be removed from Telegram. This cannot be undone.`;
  const ok = await confirmDialog({ title: one ? `Delete “${items[0].name}”?` : `Delete ${items.length} items?`, text, ok: 'Delete' });
  if (!ok) return;
  try {
    const { deleted } = await api('/api/delete', { method: 'POST', body: { bucket: state.bucket, keys: items.map((i) => i.key) } });
    toast(one ? `Deleted “${items[0].name}”` : `Deleted ${plural(deleted, 'item')}`);
    clearSelection();
    await Promise.all([loadFolder({ quiet: true }), loadBuckets()]);
  } catch (ex) {
    toast(ex.message, 'error');
  }
}

// Where something lands, for messages: the folder name, with the bucket in front when it is another bucket.
const placeLabel = (bucket, prefix) => (bucket === state.bucket ? folderLabel(prefix) : prefix ? `${bucket} / ${nameOf(prefix)}` : bucket);

async function moveSelected() {
  const items = [...state.selected.values()];
  if (!items.length) return;
  const dest = await pickFolder(items);
  if (dest) await moveTo(items, dest.bucket, dest.prefix);
}

// Move items from the open bucket into `dest` (a folder prefix, '' for the top) of `destBucket`.
async function moveTo(items, destBucket, dest) {
  const where = placeLabel(destBucket, dest);
  let keys = items.map((i) => i.key);
  const send = (overwrite) => api('/api/move', { method: 'POST', body: { bucket: state.bucket, keys, dest, destBucket, overwrite } });
  try {
    let moved;
    try {
      ({ moved } = await send(false));
    } catch (ex) {
      const clash = ex.code === 'TargetExists' ? ex.data.conflicts : null;
      if (!clash?.length) throw ex;
      const names = clash.map(nameOf);
      const listed = names.slice(0, 4).map((n) => `“${n}”`).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '');
      const choice = await confirmDialog({
        title: clash.length === 1 ? `“${names[0]}” already exists in “${where}”` : `${clash.length} items already exist in “${where}”`,
        text: clash.length === 1
          ? (clash[0].endsWith('/')
            ? 'Combine the two folders? Any file with the same name is replaced, and the replaced file is deleted from Telegram.'
            : 'Replace it? The existing file is deleted from Telegram.')
          : `${listed}. Replace them? Existing files with the same names are deleted from Telegram, and folders with the same name are combined.`,
        ok: 'Replace',
        alt: keys.length > clash.length ? 'Skip these' : null,
      });
      if (!choice) return;
      if (choice === 'alt') {
        keys = keys.filter((k) => !clash.includes(k));
        ({ moved } = await send(false));
      } else ({ moved } = await send(true));
    }
    toast(moved ? `Moved ${items.length === 1 ? `“${items[0].name}”` : plural(moved, 'item')} to “${where}”` : `Already in “${where}”`);
    for (const i of items) state.selected.delete(i.key);
    syncSelection();
    await Promise.all([loadFolder({ quiet: true }), destBucket !== state.bucket ? loadBuckets() : null]);
  } catch (ex) {
    toast(ex.message, 'error');
  }
}

// Browse folders, in any bucket, and pick where to move `items`. Resolves { bucket, prefix }, or null.
function pickFolder(items) {
  const dlg = $('#move-dialog');
  const from = state.bucket;
  const moving = new Set(items.filter((i) => i.isFolder).map((i) => i.key));
  const parents = new Set(items.map((i) => parentOf(i.key)));
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  let bucket = from;
  let at = state.prefix;
  let seq = 0;
  $('#move-title').textContent = items.length === 1 ? `Move “${items[0].name}”` : `Move ${items.length} items`;

  // The first crumb names the bucket; with more than one bucket it is a menu to switch buckets.
  const bucketCrumb = (isHere) => {
    if (state.buckets.length < 2) {
      return isHere ? h('span', { class: 'crumb-here', 'aria-current': 'location' }, bucket)
        : h('button', { class: 'crumb-btn', type: 'button', onclick: () => show(bucket, '', { focusList: true }) }, bucket);
    }
    const select = h('select', { id: 'move-bucket', 'aria-label': 'Bucket', title: 'Choose a bucket' },
      ...state.buckets.map((b) => h('option', { value: b.name, selected: b.name === bucket }, b.name)));
    select.addEventListener('change', () => show(select.value, '', { focusList: true }));
    return h('span', { class: 'crumb-bucket' }, icon('bucket'), select, icon('chevron-down'));
  };

  const show = async (b, prefix, { focusList = false } = {}) => {
    bucket = b;
    at = prefix;
    const mine = ++seq;
    const segs = prefix.split('/').filter(Boolean);
    const trail = segs.map((seg, i) => [seg, `${segs.slice(0, i + 1).join('/')}/`]);
    $('#move-crumbs').replaceChildren(
      h('li', {}, bucketCrumb(!segs.length)),
      ...trail.map(([label, p], i) => h('li', {}, i === trail.length - 1
        ? h('span', { class: 'crumb-here', 'aria-current': 'location' }, label)
        : h('button', { class: 'crumb-btn', type: 'button', onclick: () => show(bucket, p, { focusList: true }) }, label))));
    const here = b === from && parents.size === 1 && parents.has(prefix);
    const ok = $('#move-ok');
    ok.disabled = here;
    ok.textContent = here ? 'Already here' : 'Move here';
    $('#move-error').textContent = '';
    const list = $('#move-list');
    list.setAttribute('aria-busy', 'true');
    list.replaceChildren(h('li', { class: 'move-empty' }, 'Loading folders…'));
    try {
      const listing = await api(`/api/list?${q({ bucket: b, prefix })}`);
      if (mine !== seq) return;
      const folders = listing.folders.sort((x, y) => coll.compare(x.name, y.name));
      list.replaceChildren(...(folders.length ? folders.map((f) => {
        const blocked = b === from && moving.has(f.prefix);
        return h('li', {}, h('button', {
          class: 'move-item', type: 'button', disabled: blocked, title: blocked ? 'This folder is one of the items being moved' : `Open ${f.name}`,
          onclick: () => show(b, f.prefix, { focusList: true }),
        }, fileIcon('folder'), h('span', { class: 'move-name' }, f.name),
        blocked ? h('span', { class: 'move-note' }, 'Being moved') : icon('chevron', 'move-chev')));
      }) : [h('li', { class: 'move-empty' }, 'No folders in here.')]));
      if (focusList) (list.querySelector('button:not(:disabled)') || $('#move-ok:not(:disabled)') || $('#move-cancel')).focus();
    } catch (ex) {
      if (mine !== seq) return;
      list.replaceChildren();
      $('#move-error').textContent = ex.message;
    } finally {
      if (mine === seq) list.removeAttribute('aria-busy');
    }
  };

  return new Promise((resolve) => {
    $('#move-cancel').onclick = () => dlg.close('cancel');
    $('#move-new-folder').onclick = async () => {
      const name = await promptDialog({
        title: 'New folder', help: `Inside “${placeLabel(bucket, at)}”`, label: 'Folder name', ok: 'Create folder', validate: (v) => nameProblem(v, 'folder name'),
      });
      if (!name) return;
      try {
        const { prefix } = await api('/api/folder', { method: 'POST', body: { bucket, path: at + name } });
        show(bucket, prefix);
        $('#move-ok').focus();
      } catch (ex) {
        $('#move-error').textContent = ex.message;
      }
    };
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? { bucket, prefix: at } : null), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
    show(bucket, at);
  });
}

// ---------- drag to move ----------
// Drag rows (the selection, when the row is part of it) onto a folder row, a breadcrumb or a bucket in the sidebar.
const DRAG_TYPE = 'application/x-relaybox'; // not 'Files', so the upload overlay stays out of the way
let dragging = null; // { bucket, items }
let dropEl = null;

function canDrop(el) {
  if (!dragging || !el) return false;
  const { dropBucket: bucket, dropPrefix: prefix } = el.dataset;
  if (bucket !== dragging.bucket) return true;
  if (dragging.items.some((i) => i.isFolder && prefix.startsWith(i.key))) return false; // into itself
  return !dragging.items.every((i) => parentOf(i.key) === prefix); // already there
}

function markDrop(el) {
  if (el === dropEl) return;
  dropEl?.classList.remove('drop-target');
  dropEl = el;
  el?.classList.add('drop-target');
}

function endDrag() {
  dragging = null;
  markDrop(null);
  for (const el of document.querySelectorAll('.dragging')) el.classList.remove('dragging');
}

$('#content').addEventListener('dragstart', (e) => {
  const tr = e.target.closest?.('tr[draggable="true"]');
  const row = tr && visibleRows[Number(tr.dataset.index)];
  if (!row) return;
  const items = state.selected.has(row.key) ? [...state.selected.values()] : [{ key: row.key, name: row.name, isFolder: row.isFolder }];
  dragging = { bucket: state.bucket, items };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(items.map((i) => i.key)));
  const one = items.length === 1;
  const ghost = h('div', { class: 'drag-ghost' },
    fileIcon(one ? (items[0].isFolder ? 'folder' : kindOf(items[0].name, '')) : 'file'),
    h('span', {}, one ? items[0].name : `${items.length} items`));
  document.body.append(ghost);
  e.dataTransfer.setDragImage(ghost, 16, 18);
  setTimeout(() => ghost.remove());
  const keys = new Set(items.map((i) => i.key));
  for (const r of visibleRows) if (keys.has(r.key)) r.tr.classList.add('dragging');
});
document.addEventListener('dragover', (e) => {
  if (!dragging) return;
  const el = e.target.closest?.('[data-drop-bucket]');
  const ok = canDrop(el);
  markDrop(ok ? el : null);
  e.preventDefault();
  e.dataTransfer.dropEffect = ok ? 'move' : 'none';
});
document.addEventListener('drop', (e) => {
  if (!dragging) return;
  e.preventDefault();
  const el = e.target.closest?.('[data-drop-bucket]');
  const { items } = dragging;
  const ok = canDrop(el);
  endDrag();
  if (ok) moveTo(items, el.dataset.dropBucket, el.dataset.dropPrefix);
});
document.addEventListener('dragend', endDrag);

$('#sel-clear').addEventListener('click', clearSelection);
$('#sel-delete').addEventListener('click', deleteSelected);
$('#sel-move').addEventListener('click', moveSelected);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.selected.size || document.querySelector('dialog[open]')) return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && document.activeElement.type !== 'checkbox') return;
  clearSelection();
});

function skeletonTable() {
  const row = (w) => h('tr', { class: 'skeleton' },
    h('td', { class: 'col-check' }),
    h('td', {}, h('div', { class: 'name-cell' }, h('span', { class: 'ficon' }), h('div', { class: 'skel', 'data-w': w }))),
    h('td', { class: 'col-size' }, h('div', { class: 'skel' })),
    h('td', { class: 'col-date' }, h('div', { class: 'skel' })),
    h('td', { class: 'col-actions' }));
  const t = h('table', { class: 'files', 'aria-hidden': 'true' },
    h('thead', {}, h('tr', {}, h('th', { class: 'col-check' }), h('th', {}, 'Name'), h('th', { class: 'col-size' }, 'Size'), h('th', { class: 'col-date' }, 'Modified'), h('th', { class: 'col-actions' }))),
    h('tbody', {}, [62, 44, 71, 38, 55].map(row)));
  t.querySelectorAll('.skel[data-w]').forEach((s) => { s.style.width = `${s.dataset.w}%`; });
  return h('div', {}, h('p', { class: 'visually-hidden' }, 'Loading folder…'), t);
}

function stateBlock({ art, title, text, action, error }) {
  return h('div', { class: `state ${error ? 'error' : ''}` },
    h('div', { class: 'state-art' }, icon(art)), h('h2', {}, title), h('p', {}, text), action || null);
}

function clearFilter() {
  resetSearch();
  state.filter = '';
  $('#filter').value = '';
  renderContent();
  $('#filter').focus();
}

// ---------- folder & file actions ----------
async function newFolder() {
  const name = await promptDialog({
    title: 'New folder', label: 'Folder name', ok: 'Create folder', validate: (v) => nameProblem(v, 'folder name'),
  });
  if (!name) return;
  try {
    const { prefix } = await api('/api/folder', { method: 'POST', body: { bucket: state.bucket, path: state.prefix + name } });
    toast(`Created folder “${name}”`);
    await loadFolder({ quiet: true });
    const link = [...document.querySelectorAll('.name-link')].find((a) => a.getAttribute('href') === hrefFor(state.bucket, prefix));
    link?.focus();
  } catch (ex) {
    toast(ex.message, 'error');
  }
}

async function renameItem(key, name, isFolder) {
  const dot = name.lastIndexOf('.');
  const newName = await promptDialog({
    title: isFolder ? `Rename folder “${name}”` : `Rename “${name}”`,
    label: 'New name',
    value: name,
    ok: 'Rename',
    validate: (v) => nameProblem(v) || (v === name ? 'Enter a different name.' : null),
    select: (v) => [0, !isFolder && dot > 0 ? dot : v.length],
  });
  if (!newName) return;
  if (await applyRename(key, isFolder, newName)) await loadFolder({ quiet: true });
}

// Rename `key` to `newName` inside its own parent folder, asking before replacing anything.
// Returns the new key, or null if it was cancelled or failed (the error is shown).
async function applyRename(key, isFolder, newName) {
  // The item's own parent: in search results that can be a subfolder of the open folder.
  const parent = key.slice(0, key.lastIndexOf('/', key.length - 2) + 1);
  const to = parent + newName + (isFolder ? '/' : '');
  const rename = (overwrite) => api('/api/rename', { method: 'POST', body: { bucket: state.bucket, from: key, to, overwrite } });
  try {
    try {
      await rename(false);
    } catch (ex) {
      if (ex.code !== 'TargetExists') throw ex;
      const replace = await confirmDialog({
        title: isFolder ? `Merge into “${newName}”?` : `Replace “${newName}”?`,
        text: isFolder
          ? `A folder named “${newName}” already exists here. The two folders will be combined. Any file with the same name is replaced, and the replaced file is deleted from Telegram.`
          : `A file named “${newName}” already exists here. It will be deleted from Telegram and replaced.`,
        ok: isFolder ? 'Merge and replace' : 'Replace',
      });
      if (!replace) return null;
      await rename(true);
    }
    toast(`Renamed to “${newName}”`);
    return to;
  } catch (ex) {
    toast(ex.message, 'error');
    return null;
  }
}

async function deleteItem(key, name, isFolder) {
  const ok = await confirmDialog({
    title: isFolder ? `Delete folder “${name}”?` : `Delete “${name}”?`,
    text: isFolder
      ? 'The folder and everything inside it will be removed from Telegram. This cannot be undone.'
      : 'The file will be removed from Telegram. This cannot be undone.',
    ok: 'Delete',
  });
  if (!ok) return;
  try {
    await api(`/api/object?${q({ bucket: state.bucket, key })}`, { method: 'DELETE' });
    toast(`Deleted “${name}”`);
    await Promise.all([loadFolder({ quiet: true }), loadBuckets()]);
    $('#folder-title').focus?.();
  } catch (ex) {
    toast(ex.message, 'error');
  }
}

// ---------- preview ----------
const TEXT_PREVIEW_BYTES = 256 * 1024;
async function openPreview(f) {
  const dlg = $('#preview-dialog');
  const body = $('#preview-body');
  const kind = kindOf(f.name, f.contentType);
  const src = objectUrl(state.bucket, f.key, true);
  $('#preview-title').textContent = f.name;
  $('#preview-sub').textContent = `${fmtSize(f.size)}, modified ${fullFmt.format(new Date(f.lastModified))}`;
  const dl = $('#preview-download');
  dl.href = objectUrl(state.bucket, f.key);
  dl.setAttribute('download', f.name);
  body.replaceChildren();
  const isPdf = /\.pdf$/i.test(f.name) || f.contentType === 'application/pdf';
  const isText = f.contentType.startsWith('text/') || /json|xml|javascript|yaml|toml/.test(f.contentType) || kind === 'code' || /\.(txt|md|csv|log)$/i.test(f.name);

  if (kind === 'image' && !/\.(heic|tiff?|svg)$/i.test(f.name)) body.append(h('img', { src, alt: f.name }));
  else if (kind === 'video') body.append(h('video', { src, controls: true, autoplay: true, playsinline: true, preload: 'metadata' }));
  else if (kind === 'audio') body.append(h('audio', { src, controls: true, autoplay: true }));
  else if (isPdf) body.append(h('iframe', { src, title: f.name }));
  else if (isText) {
    const pre = h('pre', {}, 'Loading…');
    body.append(pre);
    fetch(src, { headers: f.size > TEXT_PREVIEW_BYTES ? { range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` } : {} })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error())))
      .then((t) => { pre.textContent = f.size > TEXT_PREVIEW_BYTES ? `${t}\n\n… Showing the first ${fmtSize(TEXT_PREVIEW_BYTES)}. Download the file to see all of it.` : t; })
      .catch(() => { pre.textContent = 'Could not load a preview. Try downloading the file instead.'; });
  } else {
    body.append(stateBlock({
      art: KIND_ICON[kind] || 'file', title: 'No preview for this file type',
      text: 'Download the file to open it on your computer.',
      action: h('a', { class: 'btn btn-primary', href: objectUrl(state.bucket, f.key), download: f.name }, icon('download'), 'Download'),
    }));
  }
  dlg.showModal();
}
$('#preview-close').addEventListener('click', () => $('#preview-dialog').close());
$('#preview-dialog').addEventListener('close', () => $('#preview-body').replaceChildren());
$('#preview-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// ---------- uploads ----------
const uploads = [];
let active = 0;
const MAX_PARALLEL = 2;
let refreshTimer = null;

function enqueue(items) {
  if (!state.bucket || !items.length) return;
  for (const { file, path } of items) {
    const u = { file, bucket: state.bucket, key: state.prefix + path, status: 'queued', loaded: 0, xhr: null, el: null };
    u.el = trayItem(u);
    uploads.push(u);
    $('#tray-list').append(u.el.root);
  }
  showTray();
  pump();
}

function pump() {
  while (active < MAX_PARALLEL) {
    const next = uploads.find((u) => u.status === 'queued');
    if (!next) break;
    start(next);
  }
  updateTrayTitle();
}

function start(u) {
  active++;
  u.status = 'uploading';
  u.loaded = 0;
  paint(u);
  const xhr = new XMLHttpRequest();
  u.xhr = xhr;
  xhr.open('PUT', `/api/object?${q({ bucket: u.bucket, key: u.key })}`);
  xhr.setRequestHeader('content-type', u.file.type || 'application/octet-stream');
  xhr.upload.onprogress = (e) => {
    u.loaded = e.loaded;
    if (e.lengthComputable && e.loaded >= e.total) u.status = 'storing';
    paint(u);
  };
  xhr.upload.onload = () => { u.status = 'storing'; paint(u); };
  const finish = (status, message) => {
    active--;
    u.status = status;
    u.message = message;
    u.xhr = null;
    paint(u);
    if (status === 'done') scheduleRefresh(u);
    pump();
  };
  xhr.onload = () => {
    if (xhr.status >= 200 && xhr.status < 300) return finish('done');
    if (xhr.status === 401) { finish('failed', 'Signed out. Sign in and retry.'); showLogin(); return; }
    let msg = `Upload failed (${xhr.status}).`;
    try { msg = JSON.parse(xhr.responseText).message || msg; } catch { /* keep default */ }
    finish('failed', msg);
  };
  xhr.onerror = () => finish('failed', 'Connection lost during upload.');
  xhr.onabort = () => finish('cancelled');
  xhr.send(u.file);
}

function trayItem(u) {
  const name = u.key.split('/').pop();
  const fill = h('i');
  const status = h('span');
  const statusIcon = h('span', { class: 'status-icon' });
  const actions = h('div', { class: 'titem-actions' });
  const root = h('li', { class: 'titem' },
    fileIcon(kindOf(name, u.file.type)),
    h('div', { class: 'titem-name', title: u.key }, name),
    actions,
    h('div', { class: 'titem-status' }, statusIcon, status),
    h('div', { class: 'bar', role: 'progressbar', 'aria-label': `Upload progress for ${name}`, 'aria-valuemin': 0, 'aria-valuemax': 100 }, fill));
  return { root, fill, status, statusIcon, actions, name };
}

function paint(u) {
  const { root, fill, status, statusIcon, actions, name } = u.el;
  root.className = `titem ${u.status}`;
  const total = u.file.size || 1;
  const pct = Math.min(100, Math.round((u.loaded / total) * 100));
  fill.style.width = `${pct}%`;
  const bar = root.querySelector('.bar');
  statusIcon.replaceChildren();
  actions.replaceChildren();
  const cancelBtn = () => h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Cancel upload of ${name}`, title: 'Cancel', onclick: () => cancel(u) }, icon('x'));
  switch (u.status) {
    case 'queued':
      status.textContent = `Waiting, ${fmtSize(u.file.size)}`;
      bar.setAttribute('aria-valuenow', 0);
      actions.append(cancelBtn());
      break;
    case 'uploading':
      status.textContent = `${fmtSize(u.loaded)} of ${fmtSize(u.file.size)}`;
      bar.setAttribute('aria-valuenow', pct);
      actions.append(cancelBtn());
      break;
    case 'storing':
      statusIcon.append(icon('lock'));
      status.textContent = 'Encrypting and storing in Telegram…';
      bar.removeAttribute('aria-valuenow');
      actions.append(cancelBtn());
      break;
    case 'done':
      statusIcon.append(icon('check'));
      status.textContent = `Stored, ${fmtSize(u.file.size)}`;
      break;
    case 'failed':
      statusIcon.append(icon('alert'));
      status.textContent = u.message || 'Upload failed.';
      root.title = u.message || '';
      actions.append(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { u.status = 'queued'; paint(u); pump(); } }, 'Retry'));
      break;
    case 'cancelled':
      status.textContent = 'Cancelled';
      break;
    default:
  }
  updateTrayTitle();
}

function cancel(u) {
  if (u.xhr) u.xhr.abort();
  else { u.status = 'cancelled'; paint(u); pump(); }
}

function updateTrayTitle() {
  const running = uploads.filter((u) => ['queued', 'uploading', 'storing'].includes(u.status)).length;
  const failed = uploads.filter((u) => u.status === 'failed').length;
  $('#tray-title').textContent = running
    ? `Uploading ${running} ${running === 1 ? 'file' : 'files'}`
    : failed ? `${failed} ${failed === 1 ? 'upload' : 'uploads'} failed` : 'Uploads finished';
}

function showTray() {
  const tray = $('#tray');
  tray.hidden = false;
  tray.classList.remove('collapsed');
  $('#tray-toggle').textContent = 'Hide';
  $('#tray-toggle').setAttribute('aria-expanded', 'true');
}

$('#tray-toggle').addEventListener('click', () => {
  const tray = $('#tray');
  const collapsed = tray.classList.toggle('collapsed');
  $('#tray-toggle').textContent = collapsed ? 'Show' : 'Hide';
  $('#tray-toggle').setAttribute('aria-expanded', String(!collapsed));
});
$('#tray-close').addEventListener('click', () => {
  for (let i = uploads.length - 1; i >= 0; i--) {
    if (['done', 'cancelled', 'failed'].includes(uploads[i].status)) {
      uploads[i].el.root.remove();
      uploads.splice(i, 1);
    }
  }
  if (!uploads.length) $('#tray').hidden = true;
  updateTrayTitle();
});

function scheduleRefresh(u) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    loadBuckets().catch(() => {});
    if (u.bucket === state.bucket && u.key.startsWith(state.prefix)) loadFolder({ quiet: true });
  }, 250);
}

window.addEventListener('beforeunload', (e) => {
  if (uploads.some((u) => ['queued', 'uploading', 'storing'].includes(u.status))) e.preventDefault();
});

// File pickers
$('#upload-files').addEventListener('click', () => $('#file-input').click());
$('#upload-folder').addEventListener('click', () => $('#folder-input').click());
$('#file-input').addEventListener('change', (e) => {
  enqueue([...e.target.files].map((file) => ({ file, path: file.name })));
  e.target.value = '';
});
$('#folder-input').addEventListener('change', (e) => {
  enqueue([...e.target.files].map((file) => ({ file, path: file.webkitRelativePath || file.name })));
  e.target.value = '';
});

// Drag and drop (files and whole folders)
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const main = $('#main');
main.addEventListener('dragenter', (e) => {
  if (!hasFiles(e) || !state.bucket) return;
  e.preventDefault();
  if (dragDepth++ === 0) {
    $('#drop-dest').textContent = `Into ${[state.bucket, ...state.prefix.split('/').filter(Boolean)].join(' / ')}`;
    $('#drop-overlay').hidden = false;
  }
});
main.addEventListener('dragover', (e) => { if (hasFiles(e) && state.bucket) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
main.addEventListener('dragleave', () => { if (dragDepth > 0 && --dragDepth === 0) $('#drop-overlay').hidden = true; });
main.addEventListener('drop', async (e) => {
  if (!hasFiles(e) || !state.bucket) return;
  e.preventDefault();
  dragDepth = 0;
  $('#drop-overlay').hidden = true;
  const entries = [...e.dataTransfer.items].map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) {
    enqueue([...e.dataTransfer.files].map((file) => ({ file, path: file.name })));
    return;
  }
  const out = [];
  await Promise.all(entries.map((en) => walk(en, '', out)));
  enqueue(out);
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

async function walk(entry, base, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ file, path: base + entry.name });
    return;
  }
  const reader = entry.createReader();
  const children = [];
  for (;;) {
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    children.push(...batch);
  }
  await Promise.all(children.map((c) => walk(c, `${base}${entry.name}/`, out)));
}

// ---------- chrome ----------
$('#new-bucket').addEventListener('click', newBucket);
$('#new-folder').addEventListener('click', newFolder);
$('#filter').addEventListener('input', (e) => {
  state.filter = e.target.value;
  if (state.listing) renderContent();
  scheduleSearch();
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName) && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    $('#filter').focus();
  }
});
for (const btn of document.querySelectorAll('[data-copy]')) {
  btn.addEventListener('click', async () => {
    const field = document.getElementById(btn.dataset.copy);
    const text = field instanceof HTMLSelectElement ? field.value : field.textContent;
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied to clipboard');
    } catch {
      toast('Copying is blocked by the browser. Select the text instead.', 'error');
    }
  });
}

function setSidebar(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#scrim').hidden = !open;
  $('#open-sidebar').setAttribute('aria-expanded', String(open));
  if (open) $('#close-sidebar').focus();
}
$('#open-sidebar').addEventListener('click', () => setSidebar(true));
$('#close-sidebar').addEventListener('click', () => { setSidebar(false); $('#open-sidebar').focus(); });
$('#scrim').addEventListener('click', () => setSidebar(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#sidebar').classList.contains('open')) setSidebar(false); });

// Relay Box accepts any region in a signature, so this only picks what to paste into an app.
function setRegion(region) {
  const select = $('#s3-region');
  if (!region) return;
  if (![...select.options].some((o) => o.value === region)) select.add(new Option(region, region), 0);
  select.value = region;
}
$('#s3-region').addEventListener('change', (e) => {
  localStorage.setItem('relaybox:region', e.target.value);
  toast(`Region set to ${e.target.value}`);
});

// ---------- boot ----------
function route() {
  const { bucket, prefix } = parseHash();
  setSidebar(false);
  if (!bucket && state.buckets.length) {
    const last = localStorage.getItem('relaybox:lastBucket');
    const pick = state.buckets.find((b) => b.name === last) || state.buckets[0];
    location.replace(hrefFor(pick.name));
    return;
  }
  if (bucket) localStorage.setItem('relaybox:lastBucket', bucket);
  const changedFolder = bucket !== state.bucket || prefix !== state.prefix;
  state.bucket = bucket;
  state.prefix = prefix;
  if (changedFolder) { resetSearch(); titleEditing = false; state.selected.clear(); state.filter = ''; $('#filter').value = ''; }
  renderBuckets();
  if (bucket) loadFolder();
  else { state.listing = null; renderContent(); }
}
window.addEventListener('hashchange', () => { if (!$('#app-view').hidden) route(); });

async function startApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  if (uploads.length) $('#tray').hidden = false;
  $('#s3-endpoint').textContent = location.origin;
  try {
    const info = await api('/api/info');
    $('#s3-key').textContent = info.accessKey;
    showEncryption(info.encryptFiles !== false);
    loadBackup();
    if (info.version) {
      const v = $('#app-version');
      v.textContent = `v${info.version}`;
      v.href = `https://github.com/mikesaraus/relaybox/releases/tag/v${encodeURIComponent(info.version)}`;
      v.title = 'Relay Box version: what is new in it';
      v.hidden = false;
    }
    setRegion(localStorage.getItem('relaybox:region') || info.region);
    await loadBuckets();
  } catch (ex) {
    if (ex.status !== 401) toast(ex.message, 'error');
    return;
  }
  route();
}

(async () => {
  try {
    await api('/api/session');
    await startApp();
  } catch {
    showLogin();
  }
})();
