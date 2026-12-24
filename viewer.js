const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const icon = (name, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const FLUID = { id: 'fluid', name: 'Fluid', w: 600, h: 800, type: 'fluid', fav: true };
const FLUID_MIN = 240;
const FLUID_MAX = 3840;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 1];
const TAB_META = {
  default: { label: 'Pinned', icon: 'star' },
  mobile: { label: 'Mobile', icon: 'mobile' },
  tablet: { label: 'Tablet', icon: 'tablet' },
  desktop: { label: 'Desktop', icon: 'desktop' },
  all: { label: 'All', icon: 'layers' },
};

const DEFAULT_DEVICES = [
  { ...FLUID },
  { id: 'iphone-se', name: 'iPhone SE', w: 375, h: 667, type: 'mobile', fav: true },
  { id: 'iphone-15', name: 'iPhone 15 Pro', w: 393, h: 852, type: 'mobile', fav: true },
  { id: 'iphone-15-max', name: 'iPhone 15 Pro Max', w: 430, h: 932, type: 'mobile', fav: false },
  { id: 'pixel-8', name: 'Pixel 8', w: 412, h: 915, type: 'mobile', fav: false },
  { id: 'galaxy-s23', name: 'Galaxy S23', w: 360, h: 780, type: 'mobile', fav: false },
  { id: 'ipad-mini', name: 'iPad Mini', w: 768, h: 1024, type: 'tablet', fav: true },
  { id: 'ipad-air', name: 'iPad Air', w: 820, h: 1180, type: 'tablet', fav: false },
  { id: 'ipad-pro', name: 'iPad Pro 12.9"', w: 1024, h: 1366, type: 'tablet', fav: false },
  { id: 'galaxy-tab', name: 'Galaxy Tab S9', w: 800, h: 1280, type: 'tablet', fav: false },
  { id: 'laptop', name: 'Laptop', w: 1366, h: 768, type: 'desktop', fav: true },
  { id: 'laptop-hidpi', name: 'MacBook Air', w: 1440, h: 900, type: 'desktop', fav: false },
  { id: 'desktop-hd', name: 'Desktop Full HD', w: 1920, h: 1080, type: 'desktop', fav: false },
];

const settings = {
  devices: DEFAULT_DEVICES.map((d) => ({ ...d })),
  tab: 'default',
  zoom: '0.5',
  grid: 'off',
  view: { ruler: false, wrap: true },
  sync: { scroll: true, nav: true, click: false },
  opts: { design: false, inspect: false, outline: false, noCss: false, noScrollbar: false, overflow: false },
  rotated: {},
  lastUrl: '',
  sites: [],    // { id, name, url, icon }
  recents: [],  // { url, title, icon }
  compare: { on: false, base: '', mode: 'opacity', amount: 50 },
  bpCollapsed: false,
  fluidAdded: false,
};

let currentUrl = '';
let pageTitle = '';
let lastScroll = { x: 0, y: 0 };
let focusMode = false;
let activeDeviceId = null;
let cardMenuFrame = null;
// device id -> frame state (reconciled in place, never destroyed on tab switch)
const frames = new Map();

// utilities

function save() {
  chrome.storage.local.set({ settings });
}

let saveTimer = 0;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

function normalizeUrl(v) {
  v = (v || '').trim();
  if (!v) return '';
  if (/^(https?|file):/i.test(v)) return v;
  if (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+|\[)/.test(v)) return 'http://' + v;
  return 'https://' + v;
}

const isFluid = (f) => f.dev.type === 'fluid';
const visibleFrames = () => [...frames.values()].filter((f) => f.visible);
const fluidFrame = () => visibleFrames().find(isFluid);

function activeFrame() {
  const vis = visibleFrames();
  if (!vis.length) return null;
  return vis.find((f) => f.dev.id === activeDeviceId) || vis[0];
}

function dims(f) {
  const r = !isFluid(f) && settings.rotated[f.dev.id];
  return r ? { w: f.dev.h, h: f.dev.w } : { w: f.dev.w, h: f.dev.h };
}

function zoomValue() {
  if (settings.zoom !== 'fit') return parseFloat(settings.zoom);
  const vis = visibleFrames();
  if (!vis.length) return 0.5;
  const barH = focusMode ? 0 : $('.bar').offsetHeight;
  const dockH = settings.compare.on ? 48 : 0;
  const avail = innerHeight - barH - dockH - (settings.view.ruler ? 96 : 74);
  let z = 1;
  for (const f of vis) z = Math.min(z, avail / dims(f).h);
  return clamp(z, 0.1, 1);
}

function stepZoom(delta) {
  const z = zoomValue();
  let i = ZOOM_STEPS.findIndex((s) => s >= z - 0.001);
  if (i < 0) i = ZOOM_STEPS.length - 1;
  if (delta < 0 && ZOOM_STEPS[i] > z + 0.001) i = Math.max(0, i - 1);
  else i = clamp(i + delta, 0, ZOOM_STEPS.length - 1);
  setZoom(String(ZOOM_STEPS[i]));
}

function setZoom(val) {
  settings.zoom = val;
  save();
  syncToolbar();
  layout();
}

let tabId = null;

// one per iframe: the token routes replies, frameId addresses commands
const channel = () => ({ token: crypto.randomUUID(), frameId: null });

// only the greeting uses postMessage, the page sees it but can't answer through the extension
function greet(win, ch, id) {
  try {
    win.postMessage({ rv: 1, cmd: 'hello', id, token: ch.token, opts: settings.opts }, '*');
  } catch {}
}

// commands go through the extension to one frame, page scripts never see them
function sendTo(ch, msg) {
  if (tabId === null || ch.frameId === null) return;
  chrome.tabs.sendMessage(tabId, { rv: 1, token: ch.token, ...msg }, { frameId: ch.frameId }).catch(() => {});
}

const send = (f, msg) => sendTo(f.chA, msg);
const sendB = (f, msg) => compareActive() && sendTo(f.chB, msg);

const isWebUrl = (u) => {
  try {
    return ['http:', 'https:', 'file:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};
const num = (v) => (Number.isFinite(v) ? Math.round(v) : 0);
const unit = (v) => (Number.isFinite(v) ? clamp(v, 0, 1) : 0);
const str = (v, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : '');

// every visible A frame except the source, plus every visible B frame
function broadcast(msg, exceptFrame, includeHidden = false) {
  const list = includeHidden ? frames.values() : visibleFrames();
  for (const f of list) {
    if (f !== exceptFrame) send(f, msg);
    if (f.visible) sendB(f, msg);
  }
}

// strip headers that block framing, only for the hosts of A and B

let framingKey = null;

function framingHosts() {
  const hosts = new Set();
  const add = (u) => {
    try {
      // requestDomains also matches subdomains, so www. would only narrow it
      const h = new URL(u).hostname.replace(/^www\./, '');
      if (/^[a-z0-9.-]+$/.test(h)) hosts.add(h);
    } catch {}
  };
  add(currentUrl);
  if (settings.compare.on && settings.compare.base) add(normalizeUrl(settings.compare.base));
  for (const f of visibleFrames()) add(f.url);
  return [...hosts].sort();
}

async function allowFraming() {
  const hosts = framingHosts();
  const key = hosts.join(' ');
  if (tabId === null || key === framingKey) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [tabId],
      addRules: hosts.length ? [{
        id: tabId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            { header: 'x-frame-options', operation: 'remove' },
            { header: 'content-security-policy', operation: 'remove' },
            { header: 'content-security-policy-report-only', operation: 'remove' },
            { header: 'cross-origin-embedder-policy', operation: 'remove' },
            { header: 'cross-origin-resource-policy', operation: 'remove' },
          ],
        },
        condition: { tabIds: [tabId], resourceTypes: ['sub_frame'], requestDomains: hosts },
      }] : [],
    });
    framingKey = key;
  } catch (err) {
    console.warn('AllView: framing rule not updated', err);
    toast("Couldn't unblock iframes for this site");
  }
}

// render & card reconciliation (switching tabs never destroys or reloads iframes)

function visibleDevices() {
  const t = settings.tab;
  if (t === 'all') return settings.devices;
  if (t === 'default') return settings.devices.filter((d) => d.fav);
  return settings.devices.filter((d) => d.type === t);
}

const typeIcon = (type) => (['tablet', 'desktop', 'fluid'].includes(type) ? type : 'mobile');

function createCard(dev) {
  const fluid = dev.type === 'fluid';
  const card = document.createElement('section');
  card.className = 'card' + (fluid ? ' fluid' : '');
  card.dataset.devId = dev.id;
  card.innerHTML = `
    <div class="card-head">
      <span class="meta">${icon(typeIcon(dev.type), 'type')}<b></b><span class="dims"></span>
        <button type="button" class="ovf" data-c="ovf" hidden>${icon('overflow')}<span></span></button></span>
      <span class="tools">
        <button type="button" data-c="fav" class="fav" title="Show in Pinned" aria-label="Pin" aria-pressed="false">${icon('star')}</button>
        ${fluid ? '' : `<button type="button" data-c="rotate" title="Rotate" aria-label="Rotate">${icon('rotate')}</button>`}
        <button type="button" data-c="reload" title="Reload" aria-label="Reload">${icon('reload')}</button>
        <button type="button" data-c="shot" title="Screenshot" aria-label="Screenshot">${icon('camera')}</button>
        <button type="button" data-c="more" class="card-more" title="More options" aria-label="More options"
          aria-haspopup="menu" aria-expanded="false" aria-controls="cardMenu">${icon('more')}</button>
      </span>
      <div class="ovf-panel" hidden></div>
    </div>
    <div class="screen">
      <iframe class="a" title="${esc(dev.name)}" allow="clipboard-read; clipboard-write; fullscreen; geolocation; camera; microphone"></iframe>
      <iframe class="b" tabindex="-1" aria-hidden="true" hidden></iframe>
      <div class="swipe-line"><span class="ab a">A</span><span class="ab b">B</span></div>
      <div class="overlay"></div>
      <div class="ruler h"></div>
      <div class="ruler v"></div>
      ${fluid ? '<div class="grip" title="Drag to resize"></div>' : ''}
    </div>`;

  const f = {
    dev, card, screen: $('.screen', card), iframe: $('iframe.a', card), iframeB: $('iframe.b', card),
    url: '', loadedBaseUrl: '', loading: false, bTarget: '', ovf: { extra: 0, items: [] }, media: null,
    chA: channel(), chB: channel(), visible: true, rulerKey: '', scrollPos: null,
  };
  f.iframe.addEventListener('load', () => greet(f.iframe.contentWindow, f.chA, dev.id));
  f.iframeB.addEventListener('load', () => {
    if (compareActive()) greet(f.iframeB.contentWindow, f.chB, dev.id + ':b');
  });
  card.addEventListener('click', (e) => {
    activeDeviceId = f.dev.id;
    const b = e.target.closest('[data-c]');
    if (b) cardAction(f, b.dataset.c, b);
  });
  card.addEventListener('pointerenter', () => { activeDeviceId = f.dev.id; });
  card.addEventListener('focusin', () => { activeDeviceId = f.dev.id; });
  if (fluid) bindGrip(f);
  $('#stage').appendChild(card);
  frames.set(dev.id, f);
  return f;
}

function render() {
  const list = visibleDevices();
  const visIds = new Set(list.map((d) => d.id));
  const allById = new Map(settings.devices.map((d) => [d.id, d]));

  // remove only cards whose devices were deleted or replaced
  for (const [id, f] of [...frames.entries()]) {
    if (!allById.has(id)) {
      f.card.remove();
      frames.delete(id);
    }
  }

  // hide non-visible cards in place (never moving or removing their iframes)
  for (const [id, f] of frames) {
    f.dev = allById.get(id);
    const show = visIds.has(id);
    const becameVisible = show && !f.visible;
    f.visible = show;
    f.card.hidden = !show;
    if (becameVisible && f.scrollPos) {
      const pos = f.scrollPos;
      requestAnimationFrame(() => send(f, { cmd: 'scroll', ...pos }));
    }
  }

  // show/create visible cards; use flex `order` instead of appendChild so iframes never reload
  list.forEach((dev, idx) => {
    const f = frames.get(dev.id) || createCard(dev);
    f.dev = dev;
    f.visible = true;
    f.card.hidden = false;
    f.card.style.order = idx;
    $('b', f.card).textContent = dev.name;
    f.iframe.title = dev.name;
    const favBtn = $('.fav', f.card);
    favBtn.classList.toggle('on', !!dev.fav);
    favBtn.setAttribute('aria-pressed', String(!!dev.fav));

    if (currentUrl && f.loadedBaseUrl !== currentUrl) load(f, currentUrl);
  });

  $('#stageEmpty').hidden = list.length > 0;
  layout();
  syncCompare();
  syncToolbar();
  renderBp();
}

function layout(zOverride) {
  const z = zOverride || zoomValue();
  document.documentElement.style.setProperty('--z', z);
  const showRulers = !!settings.view.ruler;
  for (const f of visibleFrames()) {
    const { w, h } = dims(f);
    f.card.style.width = w * z + 'px';
    f.screen.style.width = w * z + 'px';
    f.screen.style.height = h * z + 'px';
    for (const fr of [f.iframe, f.iframeB]) {
      fr.style.width = w + 'px';
      fr.style.height = h + 'px';
    }
    const dimsEl = $('.dims', f.card);
    dimsEl.textContent = `${w}×${h}`;
    dimsEl.title = `${w}×${h} · ${Math.round(z * 100)}%`;
    // only rebuild rulers when rulers are turned on
    if (showRulers) {
      const key = `${w}x${h}@${z}`;
      if (f.rulerKey !== key) {
        f.rulerKey = key;
        buildRuler($('.ruler.h', f.card), w, z, 'left');
        buildRuler($('.ruler.v', f.card), h, z, 'top');
      }
    }
  }
}

function buildRuler(el, size, z, prop) {
  const step = z < 0.3 ? 200 : 100;
  let html = '';
  for (let v = 0; v <= size; v += step) html += `<span style="${prop}:${v * z}px">${v}</span>`;
  el.innerHTML = html;
}

// the first ready after load(), redirects included, isn't user navigation
function load(f, url) {
  f.url = url;
  f.loadedBaseUrl = currentUrl || url;
  f.loading = true;
  f.scrollPos = null;
  f.iframe.src = url;
  f.ovf = { extra: 0, items: [] };
  updateOverflow(f);
  loadB(f);
}

async function loadAll(url) {
  url = normalizeUrl(url);
  if (!url) return;
  currentUrl = url;
  settings.lastUrl = url;
  pageTitle = '';
  recordRecent(url, '');
  save();
  syncStarButton();
  $('#url').value = url;
  history.replaceState(null, '', '?url=' + encodeURIComponent(url));
  await allowFraming();
  for (const f of visibleFrames()) load(f, url);
}

// fluid device + compact 28px breakpoint bar (persistent DOM: never drops focus)

const bp = { list: [], pending: 0, token: 0, lo: FLUID_MIN, hi: 1920, renderKey: '' };
const remoteMedia = new Map(); // stylesheet url -> Promise<string[]>

// cross-origin sheets can't be read in the page, host permissions let us fetch them
function fetchMedia(href) {
  if (!remoteMedia.has(href)) {
    // only stylesheets over http(s), without cookies, and nothing is sent back to the page
    remoteMedia.set(href, fetch(href, { credentials: 'omit' })
      .then((r) => (r.ok && /\bcss\b/i.test(r.headers.get('content-type') || '') ? r.text() : ''))
      .then((css) => (css.length > 5e6 ? '' : css))
      .then((css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/@media([^{;]+)\{/g)].map((m) => m[1].trim()))
      .catch(() => []));
  }
  return remoteMedia.get(href);
}

const toPx = (v, u) => parseFloat(v) * (/em$/i.test(u) ? 16 : 1);
const FLIP = { '>=': '<=', '<=': '>=', '>': '<', '<': '>' };

// width where the layout flips: min-width 768px -> 768, max-width 767px -> 768
function boundary(op, v) {
  switch (op) {
    case '>=': return { w: Math.ceil(v), kind: 'min' };
    case '>': return { w: Math.floor(v) + 1, kind: 'min' };
    case '<=': return { w: Math.floor(v) + 1, kind: 'max' };
    default: return { w: Math.ceil(v), kind: 'max' };
  }
}

function parseBreakpoints(texts) {
  const map = new Map();
  const add = ({ w, kind }) => {
    if (!(w > 0 && w < 10000)) return;
    const e = map.get(w) || { w, min: 0, max: 0 };
    e[kind]++;
    map.set(w, e);
  };
  for (const t of texts) {
    for (const m of t.matchAll(/\b(min|max)-width\s*:\s*([\d.]+)\s*(px|r?em)\b/gi)) {
      add(boundary(m[1].toLowerCase() === 'min' ? '>=' : '<=', toPx(m[2], m[3])));
    }
    for (const m of t.matchAll(/(?<![\w-])width\s*(>=|<=|>|<)\s*([\d.]+)\s*(px|r?em)\b/gi)) {
      add(boundary(m[1], toPx(m[2], m[3])));
    }
    for (const m of t.matchAll(/([\d.]+)\s*(px|r?em)\s*(>=|<=|>|<)\s*width(?![\w-])/gi)) {
      add(boundary(FLIP[m[3]], toPx(m[1], m[2])));
    }
  }
  return [...map.values()].sort((a, b) => a.w - b.w);
}

async function updateBreakpoints(f) {
  const token = ++bp.token;
  const { texts, remote } = f.media;
  bp.list = parseBreakpoints(texts);
  bp.pending = remote.length;
  renderBp();
  if (!remote.length) return;
  const more = await Promise.all(remote.map(fetchMedia));
  if (token !== bp.token) return;
  bp.list = parseBreakpoints([...texts, ...more.flat()]);
  bp.pending = 0;
  renderBp();
}

const pct = (w) => clamp(((w - bp.lo) / (bp.hi - bp.lo)) * 100, 0, 100);

function layoutBpLabels() {
  const track = $('#bpTrack');
  if (!track || $('#bpbar').hidden) return;
  const tw = track.clientWidth;
  if (!tw) return;
  // single row: hide colliding labels (revealed on hover/focus) and avoid scale endpoints
  let lastX = 36;
  const maxX = tw - 38;
  for (const t of $$('.bp-tick', track)) {
    const x = (pct(+t.dataset.w) / 100) * tw;
    const fits = x >= lastX && x <= maxX;
    t.classList.toggle('nolabel', !fits);
    if (fits) lastX = x + 42;
  }
}

function renderBp() {
  const bar = $('#bpbar');
  const peek = $('#bpPeek');
  const ff = fluidFrame();
  if (!ff) {
    bar.hidden = true;
    peek.hidden = true;
    return;
  }

  const list = bp.list;
  const collapsed = !!settings.bpCollapsed;
  bar.hidden = collapsed;
  peek.hidden = !collapsed;
  $('#bpCollapse').setAttribute('aria-expanded', String(!collapsed));
  peek.setAttribute('aria-expanded', String(!collapsed));
  $('#bpPeekText').textContent = `${ff.dev.w}px` + (list.length ? ` · ${list.length} bp` : '');

  if (collapsed) return;

  const others = visibleFrames().filter((f) => !isFluid(f)).map((f) => ({ name: f.dev.name, w: dims(f).w }));
  bp.hi = Math.max(1920, ...list.map((b) => b.w + 120), ...others.map((o) => o.w + 80), ff.dev.w + 80);

  const kindTitle = (b) => [b.min && `min-width ${b.w}px (${b.min})`, b.max && `max-width ${b.w - 1}px (${b.max})`]
    .filter(Boolean).join(' · ');
  const fullMeta = list.length
    ? `${list.length} breakpoint${list.length > 1 ? 's' : ''}`
    : (ff.media ? 'No breakpoints' : 'Reading…');
  const pendingTxt = bp.pending ? ` · +${bp.pending}…` : '';
  const metaEl = $('#bpMeta');
  metaEl.textContent = fullMeta + pendingTxt;
  metaEl.title = (list.length ? `${list.length} width breakpoints in the page CSS` : (ff.media ? 'No width media queries found' : 'Waiting for the page')) +
    (bp.pending ? ` · reading ${bp.pending} external stylesheet${bp.pending > 1 ? 's' : ''}` : '');

  $('#bpScaleLo').textContent = bp.lo;
  $('#bpScaleHi').textContent = bp.hi;

  // only update tick & device mark containers, never wiping #bpWidth or #bpThumb
  const key = JSON.stringify([bp.hi, list, others]);
  if (key !== bp.renderKey) {
    bp.renderKey = key;
    $('#bpTicks').innerHTML = list.map((b) =>
      `<button type="button" class="bp-tick ${b.min && b.max ? 'both' : b.min ? 'min' : 'max'}" data-w="${b.w}" style="left:${pct(b.w)}%" title="${kindTitle(b)} · click to jump, Alt+click for ${b.w - 1}px"><span>${b.w}</span></button>`
    ).join('');
    $('#bpDevs').innerHTML = others.map((o) =>
      `<button type="button" class="bp-dev" data-w="${o.w}" style="left:${pct(o.w)}%" title="${esc(o.name)} · ${o.w}px" aria-label="${esc(o.name)} ${o.w}px"></button>`
    ).join('');
  }

  layoutBpLabels();
  updateBp();
}

function updateBp() {
  const ff = fluidFrame();
  if (!ff) return;
  const w = ff.dev.w;
  $('#bpPeekText').textContent = `${w}px` + (bp.list.length ? ` · ${bp.list.length} bp` : '');
  if ($('#bpbar').hidden) return;
  const prev = [...bp.list].reverse().find((b) => b.w <= w);
  const next = bp.list.find((b) => b.w > w);
  const range = $('#bpRange');
  range.style.left = (prev ? pct(prev.w) : 0) + '%';
  range.style.right = 100 - (next ? pct(next.w) : 100) + '%';
  const thumb = $('#bpThumb');
  thumb.style.left = pct(w) + '%';
  thumb.setAttribute('aria-valuenow', w);
  thumb.dataset.w = w;
  const input = $('#bpWidth');
  if (document.activeElement !== input) input.value = w;
  for (const t of $$('.bp-tick', $('#bpTicks'))) t.classList.toggle('hit', +t.dataset.w === w);
}

// rescan after resizing a frame, the page's resize event isn't reliable
function rescanSoon(f) {
  clearTimeout(f.rescanTimer);
  f.rescanTimer = setTimeout(() => send(f, { cmd: 'rescan' }), 300);
}

function setFluidWidth(w, persist = true) {
  const ff = fluidFrame();
  if (!ff) return;
  w = clamp(Math.round(w), FLUID_MIN, FLUID_MAX);
  if (w === ff.dev.w) return;
  ff.dev.w = w;
  layout();
  rescanSoon(ff);
  if (w > bp.hi - 40 || w < bp.lo) renderBp();
  else updateBp();
  if (persist) saveSoon();
}

function widthFromTrack(clientX) {
  const r = $('#bpTrack').getBoundingClientRect();
  let w = bp.lo + ((clientX - r.left) / r.width) * (bp.hi - bp.lo);
  // snap to breakpoints within 6 screen px
  const px = (bp.hi - bp.lo) / r.width;
  for (const b of bp.list) if (Math.abs(b.w - w) <= 6 * px) w = b.w;
  return w;
}

function toggleBpCollapsed() {
  settings.bpCollapsed = !settings.bpCollapsed;
  save();
  renderBp();
  if (settings.zoom === 'fit') layout();
  (settings.bpCollapsed ? $('#bpPeek') : $('#bpCollapse')).focus();
}

function bindBreakpointBar() {
  const bar = $('#bpbar');
  bar.addEventListener('click', (e) => {
    if (e.target.closest('#bpCollapse')) {
      toggleBpCollapsed();
      return;
    }
    const t = e.target.closest('.bp-tick, .bp-dev');
    if (t) {
      setFluidWidth(+t.dataset.w - (e.altKey ? 1 : 0));
      return;
    }
    const nav = e.target.closest('[data-bp]');
    if (!nav) return;
    const ff = fluidFrame();
    if (!ff) return;
    const w = ff.dev.w;
    const target = nav.dataset.bp === 'next'
      ? bp.list.find((b) => b.w > w)
      : [...bp.list].reverse().find((b) => b.w < w);
    if (target) setFluidWidth(target.w);
  });
  $('#bpPeek').addEventListener('click', toggleBpCollapsed);
  bar.addEventListener('change', (e) => {
    if (e.target.id === 'bpWidth') setFluidWidth(+e.target.value);
  });
  bar.addEventListener('keydown', (e) => {
    if (e.target.id !== 'bpThumb') return;
    const step = e.shiftKey ? 10 : 1;
    const ff = fluidFrame();
    if (!ff) return;
    const w = ff.dev.w;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setFluidWidth(w + step);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setFluidWidth(w - step);
    else return;
    e.preventDefault();
  });
  bar.addEventListener('pointerdown', (e) => {
    const track = e.target.closest('#bpTrack');
    if (!track || e.target.closest('.bp-tick, .bp-dev') || e.button !== 0) return;
    e.preventDefault();
    track.setPointerCapture(e.pointerId);
    document.body.classList.add('dragging');
    setFluidWidth(widthFromTrack(e.clientX), false);
    const move = (ev) => setFluidWidth(widthFromTrack(ev.clientX), false);
    const up = () => {
      track.removeEventListener('pointermove', move);
      document.body.classList.remove('dragging');
      $('#bpThumb').focus();
      save();
    };
    track.addEventListener('pointermove', move);
    track.addEventListener('pointerup', up, { once: true });
    track.addEventListener('pointercancel', up, { once: true });
  });
}

// resize handle on the fluid frame
function bindGrip(f) {
  const grip = $('.grip', f.card);
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('dragging');
    const startX = e.clientX;
    const startW = f.dev.w;
    const z = zoomValue();
    const move = (ev) => setFluidWidth(startW + (ev.clientX - startX) / z, false);
    const up = () => {
      grip.removeEventListener('pointermove', move);
      document.body.classList.remove('dragging');
      save();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up, { once: true });
    grip.addEventListener('pointercancel', up, { once: true });
  });
}

// horizontal overflow

function updateOverflow(f) {
  const { extra, items } = f.ovf;
  const btn = $('.ovf', f.card);
  const n = extra > 0 ? Math.max(1, items.length) : 0;
  btn.hidden = !n;
  if (n) {
    $('span', btn).textContent = n;
    btn.title = `The page is ${extra}px wider than the screen` +
      (items.length ? ` · ${items.length} element${items.length > 1 ? 's' : ''} to blame` : '');
  }
  const panel = $('.ovf-panel', f.card);
  if (!n) panel.hidden = true;
  if (!panel.hidden) renderOverflowPanel(f);
}

function renderOverflowPanel(f) {
  const { extra, items } = f.ovf;
  const panel = $('.ovf-panel', f.card);
  panel.innerHTML = `
    <div class="ovf-top">
      <b>Scrolls sideways by ${extra}px</b>
      <button type="button" data-c="ovf-hl" class="${settings.opts.overflow ? 'on' : ''}" aria-pressed="${!!settings.opts.overflow}">Highlight</button>
      <button type="button" data-c="ovf" class="x" title="Close" aria-label="Close">${icon('close')}</button>
    </div>
    ${items.length
      ? `<ol>${items.map((it, i) => `<li><button type="button" data-c="ovf-item" data-i="${i}" title="Scroll to it on this device">
          <code>${esc(it.label)}</code><span>${it.width}px wide · +${it.over}px</span></button></li>`).join('')}</ol>`
      : '<p>No single element found to blame. Check margins, transforms or 100vw widths.</p>'}`;
}

function setOpt(name, value) {
  settings.opts[name] = value;
  save();
  syncToolbar();
  broadcast({ cmd: 'opts', opts: settings.opts }, null, true);
  for (const f of visibleFrames()) if (!$('.ovf-panel', f.card).hidden) renderOverflowPanel(f);
}

// compare A with B (floating 36px dock at bottom of stage)

const compareActive = () => settings.compare.on && !!settings.compare.base;

// A's path, query and hash on B's origin
function bUrlFor(aUrl) {
  try {
    const a = new URL(aUrl);
    const b = new URL(normalizeUrl(settings.compare.base));
    return b.origin + a.pathname + a.search + a.hash;
  } catch {
    return '';
  }
}

function loadB(f, force) {
  if (!compareActive() || !f.visible) return;
  const target = bUrlFor(f.url || currentUrl);
  if (!target || (!force && target === f.bTarget)) return;
  f.bTarget = target;
  f.iframeB.src = target;
}

function syncCompare() {
  const c = settings.compare;
  const active = compareActive();
  document.body.classList.toggle('cmp-on', active);
  document.body.classList.toggle('cmp-dock-open', c.on);
  for (const m of ['opacity', 'difference', 'swipe']) document.body.classList.toggle('cmp-' + m, active && c.mode === m);
  document.documentElement.style.setProperty('--cmp-o', c.amount / 100);
  document.documentElement.style.setProperty('--cmp-x', c.amount + '%');
  setOn($('#compareBtn'), c.on);
  $('#cmpRow').hidden = !c.on;
  $$('[data-cmp-mode]').forEach((b) => setOn(b, b.dataset.cmpMode === c.mode));
  const amount = $('#cmpAmount');
  amount.value = c.amount;
  amount.closest('label').hidden = c.mode === 'difference';
  $('#cmpAmountLabel').textContent = c.mode === 'swipe' ? 'Split' : 'Opacity';
  $('#cmpAmountOut').textContent = c.amount + '%';
  if (document.activeElement !== $('#cmpBase')) $('#cmpBase').value = c.base;
  renderComparePick();

  for (const f of frames.values()) {
    f.iframeB.hidden = !(active && f.visible);
    if (active && f.visible) loadB(f);
    else if (!active && f.bTarget) {
      f.bTarget = '';
      f.iframeB.src = 'about:blank';
    }
  }
}

function renderComparePick() {
  const pick = $('#cmpPick');
  const base = settings.compare.base;
  pick.innerHTML = '<option value="">Favorites</option>' + settings.sites
    .map((s) => `<option value="${esc(s.url)}"${base && originOf(s.url) === originOf(normalizeUrl(base)) ? ' selected' : ''}>${esc(s.name)}</option>`)
    .join('');
}

async function setCompareBase(v, openDock = false) {
  settings.compare.base = normalizeUrl(v);
  if (openDock) settings.compare.on = true;
  save();
  for (const f of frames.values()) f.bTarget = '';
  await allowFraming();
  syncCompare();
  if (settings.zoom === 'fit') layout();
}

async function toggleCompare() {
  settings.compare.on = !settings.compare.on;
  save();
  await allowFraming();
  syncCompare();
  if (settings.zoom === 'fit') layout();
  if (settings.compare.on && !settings.compare.base) {
    $('#cmpBase').focus();
    toast('Type the address of site B, e.g. your staging server');
  }
}

function bindCompare() {
  $('#compareBtn').addEventListener('click', toggleCompare);
  $('#cmpClose').addEventListener('click', () => {
    settings.compare.on = false;
    save();
    syncCompare();
    if (settings.zoom === 'fit') layout();
  });
  $('#cmpRow').addEventListener('submit', (e) => {
    e.preventDefault();
    setCompareBase($('#cmpBase').value);
  });
  $('#cmpPick').addEventListener('change', (e) => {
    if (e.target.value) setCompareBase(e.target.value);
  });
  $$('[data-cmp-mode]').forEach((b) => b.addEventListener('click', () => {
    settings.compare.mode = b.dataset.cmpMode;
    if (settings.compare.mode === 'swipe') settings.compare.amount = 50;
    save();
    syncCompare();
  }));
  $('#cmpAmount').addEventListener('input', (e) => {
    settings.compare.amount = +e.target.value;
    saveSoon();
    syncCompare();
  });
  $('#cmpSwap').addEventListener('click', () => {
    if (!compareActive() || !currentUrl) return;
    const newA = bUrlFor(currentUrl);
    settings.compare.base = originOf(currentUrl);
    save();
    for (const f of frames.values()) f.bTarget = '';
    syncCompare();
    loadAll(newA);
  });
}

// favorite sites & recents (inside URL dropdown, saving 45px in header)

const urlKey = (u) => (u || '').replace(/#.*$/, '').replace(/\/+$/, '');
const findSite = (u) => settings.sites.find((x) => urlKey(x.url) === urlKey(u));

function hostOf(u) {
  try {
    return new URL(u).hostname || u;
  } catch {
    return u;
  }
}

function originOf(u) {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
}

function shortUrl(u) {
  try {
    const p = new URL(u);
    const tail = (p.pathname === '/' ? '' : p.pathname) + p.search;
    return p.host + tail;
  } catch {
    return u;
  }
}

// browser favicon cache, needs the favicon permission
const faviconApi = (u) => chrome.runtime.getURL('/_favicon/') + '?pageUrl=' + encodeURIComponent(u) + '&size=32';

// page favicon, then the browser's, then the first letter
function faviconBox(item) {
  const box = document.createElement('span');
  box.className = 'fbox';
  const sources = [item.icon, faviconApi(item.url)].filter(Boolean);
  const next = () => {
    const src = sources.shift();
    if (!src) {
      box.className = 'fbox mono';
      box.textContent = (item.name || item.title || hostOf(item.url)).trim().charAt(0) || '?';
      return;
    }
    const img = new Image(16, 16);
    img.alt = '';
    img.onerror = () => {
      img.remove();
      next();
    };
    img.src = src;
    box.replaceChildren(img);
  };
  next();
  return box;
}

function recordRecent(url, title, iconUrl) {
  if (!url || !isWebUrl(url)) return;
  const k = urlKey(url);
  const prev = settings.recents.find((r) => urlKey(r.url) === k);
  const entry = {
    url,
    title: title || (prev && prev.title) || hostOf(url),
    icon: iconUrl || (prev && prev.icon) || '',
  };
  settings.recents = [entry, ...settings.recents.filter((r) => urlKey(r.url) !== k)].slice(0, 8);
}

function syncStarButton() {
  const star = $('#favSite');
  const saved = !!currentUrl && !!findSite(currentUrl);
  star.classList.toggle('on', saved);
  star.setAttribute('aria-pressed', String(saved));
  star.disabled = !currentUrl;
  star.title = saved ? 'Remove from favorite sites' : 'Save to favorite sites';
  renderComparePick();
}

function renderSitesMenu() {
  const menu = $('#sitesMenu');
  menu.replaceChildren();

  // 1. Favorites
  const favSec = document.createElement('div');
  favSec.className = 'menu-sec';
  favSec.textContent = 'Favorites';
  menu.appendChild(favSec);

  if (!settings.sites.length) {
    const empty = document.createElement('div');
    empty.className = 'menu-empty';
    empty.textContent = 'No favorite sites yet. Star the address bar or add one below.';
    menu.appendChild(empty);
  } else {
    const favWrap = document.createElement('div');
    favWrap.id = 'sitesFavList';
    settings.sites.forEach((site, idx) => {
      const row = document.createElement('div');
      row.className = 'site-row' + (currentUrl && urlKey(site.url) === urlKey(currentUrl) ? ' on' : '');
      row.draggable = true;
      row.dataset.id = site.id;

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'site-main';
      main.setAttribute('role', 'menuitem');
      main.title = `${site.name}\n${site.url}\nDrag or Alt+↑/↓ to reorder`;
      main.appendChild(faviconBox(site));
      const info = document.createElement('span');
      info.className = 'site-info';
      info.innerHTML = `<span class="site-title">${esc(site.name)}</span><span class="site-sub">${esc(shortUrl(site.url))}</span>`;
      main.appendChild(info);
      main.addEventListener('click', () => {
        menu.hidePopover();
        loadAll(site.url);
      });
      main.addEventListener('keydown', (e) => {
        if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        e.stopPropagation();
        const nextIdx = idx + (e.key === 'ArrowUp' ? -1 : 1);
        if (nextIdx < 0 || nextIdx >= settings.sites.length) return;
        const [moved] = settings.sites.splice(idx, 1);
        settings.sites.splice(nextIdx, 0, moved);
        save();
        renderSitesMenu();
        const target = menu.querySelector(`.site-row[data-id="${CSS.escape(site.id)}"] .site-main`);
        if (target) target.focus();
      });

      const acts = document.createElement('span');
      acts.className = 'site-act';
      const asB = document.createElement('button');
      asB.type = 'button';
      asB.textContent = 'B';
      asB.title = 'Use as site B in Compare';
      asB.setAttribute('aria-label', `Use ${site.name} as site B`);
      asB.addEventListener('click', () => {
        menu.hidePopover();
        setCompareBase(site.url, true);
        toast(`Compare B set to "${site.name}"`);
      });
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'site-rm';
      rm.title = 'Remove from favorites';
      rm.setAttribute('aria-label', `Remove ${site.name} from favorites`);
      rm.innerHTML = icon('close');
      rm.addEventListener('click', () => {
        removeSite(site);
        renderSitesMenu();
      });
      acts.append(asB, rm);

      row.append(main, acts);
      favWrap.appendChild(row);
    });
    menu.appendChild(favWrap);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'mi';
  addBtn.setAttribute('role', 'menuitem');
  addBtn.innerHTML = `${icon('plus')}<span class="mi-text">Add favorite site…</span>`;
  addBtn.addEventListener('click', () => {
    menu.hidePopover();
    openSiteDialog();
  });
  menu.appendChild(addBtn);

  // 2. Recents
  const favKeys = new Set(settings.sites.map((s) => urlKey(s.url)));
  const recents = settings.recents.filter((r) => !favKeys.has(urlKey(r.url))).slice(0, 6);
  if (recents.length) {
    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    sep.setAttribute('role', 'separator');
    menu.appendChild(sep);

    const recSec = document.createElement('div');
    recSec.className = 'menu-sec';
    recSec.textContent = 'Recent';
    menu.appendChild(recSec);

    for (const rec of recents) {
      const row = document.createElement('div');
      row.className = 'site-row' + (currentUrl && urlKey(rec.url) === urlKey(currentUrl) ? ' on' : '');
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'site-main';
      main.setAttribute('role', 'menuitem');
      main.title = rec.url;
      main.appendChild(faviconBox(rec));
      const info = document.createElement('span');
      info.className = 'site-info';
      info.innerHTML = `<span class="site-title">${esc(rec.title || hostOf(rec.url))}</span><span class="site-sub">${esc(shortUrl(rec.url))}</span>`;
      main.appendChild(info);
      main.addEventListener('click', () => {
        menu.hidePopover();
        loadAll(rec.url);
      });

      const acts = document.createElement('span');
      acts.className = 'site-act';
      const asB = document.createElement('button');
      asB.type = 'button';
      asB.textContent = 'B';
      asB.title = 'Use as site B in Compare';
      asB.setAttribute('aria-label', `Use ${rec.title || hostOf(rec.url)} as site B`);
      asB.addEventListener('click', () => {
        menu.hidePopover();
        setCompareBase(rec.url, true);
        toast(`Compare B set to "${hostOf(rec.url)}"`);
      });
      acts.appendChild(asB);
      row.append(main, acts);
      menu.appendChild(row);
    }
  }

  // 3. Use current page as B
  if (currentUrl) {
    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    sep.setAttribute('role', 'separator');
    menu.appendChild(sep);

    const useB = document.createElement('button');
    useB.type = 'button';
    useB.className = 'mi';
    useB.setAttribute('role', 'menuitem');
    useB.innerHTML = `${icon('compare')}<span class="mi-text">Use current page as B</span>`;
    useB.addEventListener('click', () => {
      menu.hidePopover();
      setCompareBase(originOf(currentUrl) || currentUrl, true);
      toast(`Compare B set to ${hostOf(currentUrl)}`);
    });
    menu.appendChild(useB);
  }
}

function addSite(name, url) {
  url = normalizeUrl(url);
  if (!url) return;
  name = (name || '').trim() || hostOf(url);
  const existing = findSite(url);
  if (existing) existing.name = name;
  else settings.sites.push({ id: 's' + Date.now(), name, url, icon: '' });
  save();
  syncStarButton();
  toast(`"${name}" added to favorites`);
}

function removeSite(site) {
  settings.sites = settings.sites.filter((x) => x !== site);
  save();
  syncStarButton();
  toast(`"${site.name}" removed from favorites`);
}

function openSiteDialog() {
  const form = $('#siteForm');
  form.elements.url.value = currentUrl;
  form.elements.name.value = currentUrl ? pageTitle || hostOf(currentUrl) : '';
  $('#siteDialog').showModal();
  (currentUrl ? form.elements.name : form.elements.url).select();
}

// keep the page's declared favicon for uncached sites
function rememberIcon(url, iconUrl) {
  if (!iconUrl || !/^https?:\/\//i.test(iconUrl) || iconUrl.length > 2000) return;
  const origin = originOf(url);
  let changed = false;
  for (const site of settings.sites) {
    if (originOf(site.url) === origin && site.icon !== iconUrl) {
      site.icon = iconUrl;
      changed = true;
    }
  }
  for (const rec of settings.recents) {
    if (originOf(rec.url) === origin && rec.icon !== iconUrl) {
      rec.icon = iconUrl;
      changed = true;
    }
  }
  if (changed) save();
}

function bindSites() {
  $('#favSite').addEventListener('click', () => {
    if (!currentUrl) return;
    const site = findSite(currentUrl);
    if (site) removeSite(site);
    else addSite(pageTitle, currentUrl);
  });

  const dlg = $('#siteDialog');
  dlg.addEventListener('close', () => {
    if (dlg.returnValue !== 'ok') return;
    const fd = new FormData($('#siteForm'));
    addSite(fd.get('name'), fd.get('url'));
  });

  // drag to reorder vertically inside #sitesMenu
  const menu = $('#sitesMenu');
  menu.addEventListener('dragstart', (e) => {
    const el = e.target.closest && e.target.closest('.site-row[data-id]');
    if (!el) return;
    el.classList.add('drag');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', el.dataset.id);
  });
  menu.addEventListener('dragover', (e) => {
    const list = $('#sitesFavList', menu);
    const dragging = list && $('.site-row.drag', list);
    if (!dragging) return;
    e.preventDefault();
    const over = e.target.closest && e.target.closest('.site-row[data-id]');
    if (!over || over === dragging || over.parentElement !== list) return;
    const r = over.getBoundingClientRect();
    if (e.clientY > r.top + r.height / 2) over.after(dragging);
    else over.before(dragging);
  });
  menu.addEventListener('dragend', () => {
    const list = $('#sitesFavList', menu);
    const dragging = list && $('.site-row.drag', list);
    if (!dragging) return;
    const byId = new Map(settings.sites.map((x) => [x.id, x]));
    settings.sites = $$('.site-row[data-id]', list).map((el) => byId.get(el.dataset.id)).filter(Boolean);
    save();
    renderSitesMenu();
  });
}

// devices menu (replaces lower tab strip)

function renderDevicesMenu() {
  $$('#deviceSets [data-tab]').forEach((b) => {
    const on = b.dataset.tab === settings.tab;
    b.setAttribute('aria-checked', String(on));
    b.setAttribute('aria-current', on ? 'true' : 'false');
  });

  const listEl = $('#deviceList');
  listEl.innerHTML = settings.devices.map((d) => `
    <button type="button" class="mi" role="menuitemcheckbox" aria-checked="${!!d.fav}" data-dev-toggle="${esc(d.id)}">
      ${icon('check', 'chk')}
      ${icon(typeIcon(d.type))}
      <span class="mi-text">${esc(d.name)}</span>
      <span class="mi-meta">${d.w}×${d.h}</span>
    </button>
  `).join('');
}

function bindDevicesMenu() {
  const menu = $('#devicesMenu');
  menu.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      settings.tab = tabBtn.dataset.tab;
      save();
      render();
      renderDevicesMenu();
      return;
    }
    const devBtn = e.target.closest('[data-dev-toggle]');
    if (devBtn) {
      const dev = settings.devices.find((d) => d.id === devBtn.dataset.devToggle);
      if (!dev) return;
      dev.fav = !dev.fav;
      save();
      render();
      renderDevicesMenu();
      const refreshed = menu.querySelector(`[data-dev-toggle="${CSS.escape(dev.id)}"]`);
      if (refreshed) refreshed.focus();
      return;
    }
    if (e.target.closest('#addDevice')) {
      menu.hidePopover();
      $('#deviceDialog').showModal();
      return;
    }
    if (e.target.closest('#resetDevices')) {
      menu.hidePopover();
      resetDevices();
    }
  });
}

function resetDevices() {
  if (!confirm('Restore the default device list? Custom devices will be removed.')) return;
  settings.devices = DEFAULT_DEVICES.map((d) => ({ ...d }));
  settings.rotated = {};
  save();
  render();
}

// brand menu (focus mode, help, export/import settings, reset)

function exportSettingsJson() {
  const payload = {
    version: 1,
    devices: settings.devices,
    tab: settings.tab,
    zoom: settings.zoom,
    grid: settings.grid,
    view: settings.view,
    sync: settings.sync,
    rotated: settings.rotated,
    sites: settings.sites,
    bpCollapsed: settings.bpCollapsed,
  };
  const href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  download(href, 'allview-settings.json');
  setTimeout(() => URL.revokeObjectURL(href), 10000);
  toast('Settings exported');
}

function importSettingsJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    toast('Invalid settings JSON file');
    return;
  }
  if (!data || typeof data !== 'object') {
    toast('Invalid settings file');
    return;
  }
  if (Array.isArray(data.devices) && data.devices.length) {
    const validTypes = new Set(['fluid', 'mobile', 'tablet', 'desktop']);
    const cleaned = data.devices
      .filter((d) => d && typeof d === 'object' && typeof d.id === 'string' && typeof d.name === 'string')
      .slice(0, 60)
      .map((d) => ({
        id: str(d.id, 60),
        name: str(d.name, 80) || 'Device',
        w: clamp(Math.round(Number(d.w) || 390), 100, 5000),
        h: clamp(Math.round(Number(d.h) || 844), 100, 5000),
        type: validTypes.has(d.type) ? d.type : 'mobile',
        fav: !!d.fav,
      }));
    if (cleaned.length) settings.devices = cleaned;
  }
  if (Array.isArray(data.sites)) {
    settings.sites = data.sites
      .filter((s) => s && typeof s === 'object' && isWebUrl(s.url))
      .slice(0, 100)
      .map((s, i) => ({
        id: str(s.id, 60) || ('s' + Date.now() + '-' + i),
        name: str(s.name, 120) || hostOf(s.url),
        url: str(s.url, 2000),
        icon: typeof s.icon === 'string' && /^https?:\/\//i.test(s.icon) ? str(s.icon, 2000) : '',
      }));
  }
  if (typeof data.tab === 'string' && TAB_META[data.tab]) settings.tab = data.tab;
  if (typeof data.zoom === 'string' && (data.zoom === 'fit' || ZOOM_STEPS.includes(parseFloat(data.zoom)))) {
    settings.zoom = data.zoom;
  }
  if (typeof data.grid === 'string' && ['off', '8', 'cols12', 'center'].includes(data.grid)) settings.grid = data.grid;
  if (data.view && typeof data.view === 'object') {
    settings.view = { ruler: !!data.view.ruler, wrap: data.view.wrap !== false };
  }
  if (data.sync && typeof data.sync === 'object') {
    settings.sync = { scroll: !!data.sync.scroll, nav: !!data.sync.nav, click: !!data.sync.click };
  }
  if (data.rotated && typeof data.rotated === 'object') {
    settings.rotated = {};
    for (const [k, v] of Object.entries(data.rotated)) if (v) settings.rotated[str(k, 60)] = true;
  }
  if (typeof data.bpCollapsed === 'boolean') settings.bpCollapsed = data.bpCollapsed;
  save();
  syncStarButton();
  render();
  toast('Settings imported');
}

function bindBrandMenu() {
  const menu = $('#brandMenu');
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-brand]');
    if (!item) return;
    menu.hidePopover();
    switch (item.dataset.brand) {
      case 'focus': setFocusMode(!focusMode); break;
      case 'help': $('#helpDialog').showModal(); break;
      case 'exportSettings': exportSettingsJson(); break;
      case 'importSettings': $('#importFile').click(); break;
      case 'reset': resetDevices(); break;
    }
  });
  $('#importFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    importSettingsJson(await file.text());
  });
}

// focus mode (press F to hide header; returns with F or hovering top edge)

let focusHideTimer = 0;

function setFocusMode(on) {
  focusMode = !!on;
  document.body.classList.toggle('focus-mode', focusMode);
  document.body.classList.remove('focus-peek');
  const item = $('#brandMenu [data-brand="focus"]');
  if (item) item.setAttribute('aria-checked', String(focusMode));
  if (settings.zoom === 'fit') layout();
  if (focusMode) toast('Focus mode — press F or touch top edge to show bar');
}

function bindFocusMode() {
  const bar = $('#topBar');
  const hotzone = $('#focusHotzone');

  const peek = () => {
    if (!focusMode) return;
    clearTimeout(focusHideTimer);
    document.body.classList.add('focus-peek');
  };
  const scheduleHide = () => {
    if (!focusMode) return;
    clearTimeout(focusHideTimer);
    focusHideTimer = setTimeout(() => {
      if (!focusMode) return;
      if (openPopovers.size || bar.matches(':hover') || bar.contains(document.activeElement)) return;
      document.body.classList.remove('focus-peek');
    }, 240);
  };

  hotzone.addEventListener('pointerenter', peek);
  bar.addEventListener('pointerenter', peek);
  bar.addEventListener('pointerleave', scheduleHide);
  bar.addEventListener('focusin', peek);
  bar.addEventListener('focusout', scheduleHide);

  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      setFocusMode(!focusMode);
    }
  });
}

// card & toolbar actions

async function cardAction(f, c, btn) {
  switch (c) {
    case 'fav':
      f.dev.fav = !f.dev.fav;
      save();
      if (settings.tab === 'default') render();
      else {
        const favBtn = $('.fav', f.card);
        favBtn.classList.toggle('on', f.dev.fav);
        favBtn.setAttribute('aria-pressed', String(f.dev.fav));
      }
      break;
    case 'rotate':
      settings.rotated[f.dev.id] = !settings.rotated[f.dev.id];
      save();
      layout();
      renderBp();
      rescanSoon(f);
      break;
    case 'reload':
      load(f, f.url || currentUrl);
      if (compareActive()) loadB(f, true);
      break;
    case 'shot':
      await screenshot([f]);
      break;
    case 'more':
      openCardMenu(f, btn);
      break;
    case 'ovf': {
      const panel = $('.ovf-panel', f.card);
      panel.hidden = !panel.hidden;
      if (!panel.hidden) renderOverflowPanel(f);
      break;
    }
    case 'ovf-hl':
      setOpt('overflow', !settings.opts.overflow);
      break;
    case 'ovf-item': {
      const it = f.ovf.items[+btn.dataset.i];
      if (!it) break;
      if (!settings.opts.overflow) setOpt('overflow', true);
      send(f, { cmd: 'reveal', path: it.path });
      break;
    }
  }
}

function openCardMenu(f, btn) {
  const menu = $('#cardMenu');
  const alreadyOpen = menu.matches(':popover-open') && cardMenuFrame === f;
  if (alreadyOpen) {
    menu.hidePopover();
    return;
  }
  cardMenuFrame = f;
  menuTriggers.set(menu, btn);
  menu.showPopover();
}

function bindCardMenu() {
  const menu = $('#cardMenu');
  menu.addEventListener('click', async (e) => {
    const item = e.target.closest('[data-cm]');
    if (!item || !cardMenuFrame) return;
    const f = cardMenuFrame;
    menu.hidePopover();
    switch (item.dataset.cm) {
      case 'open': {
        const url = f.url || currentUrl;
        if (isWebUrl(url)) chrome.tabs.create({ url });
        break;
      }
      case 'copyShot':
        await copyScreenshot(f);
        break;
      case 'remove':
        if (!confirm(`Remove "${f.dev.name}" from the list?`)) return;
        settings.devices = settings.devices.filter((d) => d !== f.dev);
        save();
        render();
        break;
    }
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function captureFrameCanvas(f) {
  const { w: dw0, h: dh0 } = dims(f);
  const barH = focusMode ? 0 : $('.bar').offsetHeight;
  layout(Math.min(1, (innerWidth - 60) / dw0, (innerHeight - barH - 60) / dh0));
  f.screen.scrollIntoView({ block: 'center', inline: 'center' });
  await wait(300);
  const dataUrl = await chrome.tabs.captureVisibleTab(chrome.windows.WINDOW_ID_CURRENT, { format: 'png' });
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = dataUrl;
  });
  const scale = img.width / innerWidth;
  const r = f.screen.getBoundingClientRect();
  const x = Math.max(0, r.left), y = Math.max(0, r.top);
  const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext('2d').drawImage(img, x * scale, y * scale, w * scale, h * scale, 0, 0, canvas.width, canvas.height);
  return { canvas, dw0, dh0 };
}

async function screenshot(list) {
  if (!list.length) return;
  document.body.classList.add('capturing');
  try {
    for (const f of list) {
      const { canvas, dw0, dh0 } = await captureFrameCanvas(f);
      download(canvas.toDataURL('image/png'), `${slug(f.dev.name)}-${dw0}x${dh0}.png`);
      if (list.length > 1) await wait(550); // chrome allows 2 captures per second
    }
  } catch (err) {
    toast('Screenshot failed: ' + err.message);
  } finally {
    document.body.classList.remove('capturing');
    layout();
  }
  if (list.length > 1) toast(`${list.length} screenshots saved`);
}

async function copyScreenshot(f) {
  if (!f) return;
  document.body.classList.add('capturing');
  try {
    const { canvas } = await captureFrameCanvas(f);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('Could not encode PNG');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast(`Copied "${f.dev.name}" screenshot`);
  } catch (err) {
    toast('Copy screenshot failed: ' + err.message);
  } finally {
    document.body.classList.remove('capturing');
    layout();
  }
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function download(href, name) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
}

// the frame asked for its html, any other answer is ignored
let pendingHtml = null;
function exportHtml() {
  const f = activeFrame();
  if (!f) return;
  pendingHtml = f;
  send(f, { cmd: 'html' });
  setTimeout(() => {
    if (pendingHtml === f) {
      pendingHtml = null;
      toast("Couldn't read this page's HTML");
    }
  }, 1500);
}

function renderShotMenu() {
  const f = activeFrame();
  const oneBtn = $('#shotOneItem');
  oneBtn.disabled = !f;
  $('#shotOneLabel').textContent = f ? `This device (${f.dev.name})` : 'This device';
  const showExport = !!settings.opts.design;
  $('#exportHtmlSep').hidden = !showExport;
  $('#exportHtmlItem').hidden = !showExport;
}

function toolbarAction(act) {
  switch (act) {
    case 'reload':
      for (const f of visibleFrames()) {
        load(f, f.url || currentUrl);
        if (compareActive()) loadB(f, true);
      }
      for (const f of frames.values()) if (!f.visible) f.loadedBaseUrl = '';
      break;
    case 'back':
    case 'forward': {
      // with nav sync on the others follow
      const vis = visibleFrames();
      if (!settings.sync.nav) for (const f of vis) send(f, { cmd: act });
      else if (vis[0]) send(vis[0], { cmd: act });
      break;
    }
    case 'rotateAll': {
      const list = visibleFrames().filter((f) => !isFluid(f));
      const anyUnrotated = list.some((f) => !settings.rotated[f.dev.id]);
      for (const f of list) settings.rotated[f.dev.id] = anyUnrotated;
      save();
      layout();
      renderBp();
      list.forEach(rescanSoon);
      break;
    }
    case 'shotOne': {
      const f = activeFrame();
      if (f) screenshot([f]);
      break;
    }
    case 'shotAll':
      screenshot(visibleFrames());
      break;
    case 'copyShot': {
      const f = activeFrame();
      if (f) copyScreenshot(f);
      break;
    }
    case 'exportHtml':
      exportHtml();
      break;
  }
}

// messages from the iframes

// only our content script can use this channel, and sender.frameId can't be faked by the page
chrome.runtime.onMessage.addListener((d, sender) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.tab.id !== tabId || !sender.frameId) return;
  if (!d || d.rv !== 1 || typeof d.type !== 'string' || typeof d.token !== 'string') return;
  for (const f of frames.values()) {
    if (f.chA.token === d.token) {
      f.chA.frameId = sender.frameId;
      onFrameMessage(f, d);
      return;
    }
    // B frames only follow, ignore what they report
    if (f.chB.token === d.token) {
      f.chB.frameId = sender.frameId;
      if (d.type === 'ready') sendB(f, { cmd: 'scroll', ...lastScroll });
      return;
    }
  }
});

async function onFrameMessage(f, d) {
  switch (d.type) {
    case 'ready': {
      const url = str(d.url, 8000);
      const title = str(d.title, 300);
      const iconUrl = str(d.icon);
      f.url = url;
      if (urlKey(url) === urlKey(currentUrl) && title) pageTitle = title;
      recordRecent(url, title, /^https?:\/\//i.test(iconUrl) ? iconUrl : '');
      rememberIcon(url, iconUrl);
      $('.card-head b', f.card).title = title || url;
      loadB(f);
      if (f.loading) {
        f.loading = false;
        break;
      }
      if (!settings.sync.nav || url === currentUrl || !isWebUrl(url)) break;
      currentUrl = url;
      pageTitle = title;
      $('#url').value = url;
      syncStarButton();
      saveSoon();
      history.replaceState(null, '', '?url=' + encodeURIComponent(url));
      await allowFraming();
      for (const o of visibleFrames()) if (o !== f && o.url !== url) load(o, url);
      break;
    }
    case 'scroll': {
      const s = { x: unit(d.x), y: unit(d.y) };
      lastScroll = s;
      f.scrollPos = s;
      if (settings.sync.scroll) {
        for (const o of visibleFrames()) if (o !== f) o.scrollPos = s;
        broadcast({ cmd: 'scroll', ...s }, f);
      } else sendB(f, { cmd: 'scroll', ...s });
      break;
    }
    case 'click': {
      const msg = { cmd: 'click', path: str(d.path) };
      if (settings.sync.click) broadcast(msg, f);
      else sendB(f, msg);
      break;
    }
    case 'input': {
      const msg = { cmd: 'input', path: str(d.path), value: str(d.value, 100000) };
      if (settings.sync.click) broadcast(msg, f);
      else sendB(f, msg);
      break;
    }
    case 'overflow': {
      const items = Array.isArray(d.items) ? d.items.slice(0, 40) : [];
      f.ovf = {
        extra: Math.max(0, num(d.extra)),
        items: items.filter((it) => it && typeof it === 'object').map((it) => ({
          path: str(it.path), label: str(it.label, 200), over: num(it.over), width: num(it.width),
        })),
      };
      updateOverflow(f);
      break;
    }
    case 'media': {
      const list = (v, n) => (Array.isArray(v) ? v.slice(0, n).map((x) => str(x)).filter(Boolean) : []);
      f.media = { texts: list(d.texts, 1000), remote: list(d.remote, 30).filter((u) => /^https?:\/\//i.test(u)) };
      if (isFluid(f)) updateBreakpoints(f);
      break;
    }
    case 'html': {
      if (pendingHtml !== f || typeof d.html !== 'string') break;
      pendingHtml = null;
      const href = URL.createObjectURL(new Blob([d.html], { type: 'text/html' }));
      download(href, 'edited-page.html');
      setTimeout(() => URL.revokeObjectURL(href), 10000);
      break;
    }
  }
}

// popover menu positioning & keyboard accessibility

const menuTriggers = new WeakMap();
const openPopovers = new Set();
let escPressed = false;

function positionMenu(menu, trigger) {
  if (!trigger) return;
  const r = trigger.getBoundingClientRect();
  const mw = menu.offsetWidth || 220;
  const mh = menu.offsetHeight || 200;
  let left = r.left;
  if (left + mw > innerWidth - 8) left = Math.max(8, r.right - mw);
  let top = r.bottom + 4;
  if (top + mh > innerHeight - 8 && r.top - mh - 4 >= 8) top = r.top - mh - 4;
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(Math.max(8, top)) + 'px';
}

function menuFocusables(menu) {
  return $$('button:not([hidden]):not(:disabled)', menu).filter((el) => {
    const role = el.getAttribute('role') || '';
    return role.startsWith('menuitem') && el.offsetParent !== null;
  });
}

function bindPopovers() {
  const preRender = {
    sitesMenu: renderSitesMenu,
    devicesMenu: renderDevicesMenu,
    shotMenu: renderShotMenu,
    moreMenu: renderMoreMenu,
  };

  $$('[popovertarget]').forEach((btn) => {
    const target = document.getElementById(btn.getAttribute('popovertarget'));
    if (!target) return;
    menuTriggers.set(target, btn);
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' && !target.matches(':popover-open')) {
        e.preventDefault();
        target.showPopover();
      }
    });
  });

  $$('.menu[popover]').forEach((menu) => {
    menu.addEventListener('beforetoggle', (e) => {
      if (e.newState === 'open' && preRender[menu.id]) preRender[menu.id]();
    });
    menu.addEventListener('toggle', (e) => {
      const trigger = menuTriggers.get(menu);
      if (e.newState === 'open') {
        openPopovers.add(menu);
        positionMenu(menu, trigger);
        if (trigger) {
          trigger.setAttribute('aria-expanded', 'true');
          trigger.classList.add('menu-open');
          const card = trigger.closest('.card');
          if (card) card.classList.add('menu-open');
        }
        const items = menuFocusables(menu);
        if (items[0]) items[0].focus({ preventScroll: true });
      } else {
        openPopovers.delete(menu);
        const hadFocus = menu.contains(document.activeElement);
        if (trigger) {
          trigger.setAttribute('aria-expanded', 'false');
          trigger.classList.remove('menu-open');
          const card = trigger.closest('.card');
          if (card) card.classList.remove('menu-open');
          if (escPressed || hadFocus || document.activeElement === document.body) {
            trigger.focus({ preventScroll: true });
          }
        }
        escPressed = false;
      }
    });
    menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        escPressed = true;
        return;
      }
      if (e.key === 'Tab') {
        menu.hidePopover();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.altKey) return;
      const items = menuFocusables(menu);
      if (!items.length) return;
      e.preventDefault();
      const idx = items.indexOf(document.activeElement);
      let next = 0;
      if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
      else if (e.key === 'ArrowUp') next = idx <= 0 ? items.length - 1 : idx - 1;
      else if (e.key === 'End') next = items.length - 1;
      items[next].focus();
    });
  });
}

// priority-plus overflow (never wraps row 1 at any viewport width)

function layoutPriorityBar() {
  const row = $('#topRow');
  const url = $('#urlForm');
  const moreBtn = $('#moreBtn');
  const items = $$('[data-prio]', row).sort((a, b) => +a.dataset.prio - +b.dataset.prio);

  for (const el of items) el.classList.remove('p-ovf');
  moreBtn.hidden = true;

  const fits = () => row.scrollWidth <= row.clientWidth + 1 && url.offsetWidth >= 190;
  if (fits()) return;

  moreBtn.hidden = false;
  for (const el of items) {
    el.classList.add('p-ovf');
    if (fits()) break;
  }
}

function renderMoreMenu() {
  const menu = $('#moreMenu');
  menu.replaceChildren();
  const hidden = $$('#topRow [data-prio].p-ovf');

  const addSec = (label) => {
    const s = document.createElement('div');
    s.className = 'menu-sec';
    s.textContent = label;
    menu.appendChild(s);
  };
  const addItem = ({ label, ico, checked, radio, onClick }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mi';
    b.setAttribute('role', radio ? 'menuitemradio' : checked !== undefined ? 'menuitemcheckbox' : 'menuitem');
    if (checked !== undefined) b.setAttribute('aria-checked', String(!!checked));
    b.innerHTML = (checked !== undefined ? icon('check', 'chk') : '') + (ico ? icon(ico) : '') + `<span class="mi-text">${esc(label)}</span>`;
    b.addEventListener('click', () => {
      onClick();
      if (checked === undefined && !radio) menu.hidePopover();
      else renderMoreMenu();
    });
    menu.appendChild(b);
  };

  for (const el of hidden) {
    if (el.id === 'devicesBtn') {
      addSec('Devices');
      for (const [k, meta] of Object.entries(TAB_META)) {
        addItem({ label: meta.label, ico: meta.icon, checked: settings.tab === k, radio: true, onClick: () => { settings.tab = k; save(); render(); } });
      }
    } else if (el.classList.contains('sync-seg')) {
      addSec('Sync');
      for (const [k, label, ico] of [['scroll', 'Sync scrolling', 'scroll'], ['nav', 'Sync navigation', 'link'], ['click', 'Sync interactions', 'pointer']]) {
        addItem({ label, ico, checked: settings.sync[k], onClick: () => { settings.sync[k] = !settings.sync[k]; save(); syncToolbar(); } });
      }
    } else if (el.id === 'toolsBtn') {
      addSec('Page tools');
      for (const [k, label, ico] of [['design', 'Edit', 'edit'], ['inspect', 'Inspect', 'inspect'], ['outline', 'Outlines', 'outline'], ['noCss', 'No CSS', 'nocss'], ['noScrollbar', 'Scrollbars', 'scrollbar'], ['overflow', 'Overflow', 'overflow']]) {
        addItem({ label, ico, checked: settings.opts[k], onClick: () => setOpt(k, !settings.opts[k]) });
      }
    } else if (el.id === 'overlaysBtn') {
      addSec('Overlays');
      addItem({ label: 'Rulers', ico: 'ruler', checked: settings.view.ruler, onClick: () => { settings.view.ruler = !settings.view.ruler; save(); syncToolbar(); layout(); } });
      addItem({ label: 'Wrap devices', ico: 'wrap', checked: settings.view.wrap, onClick: () => { settings.view.wrap = !settings.view.wrap; save(); syncToolbar(); } });
    } else if (el.classList.contains('zoom-seg')) {
      addSec('Zoom');
      addItem({ label: 'Zoom in', ico: 'plus', onClick: () => stepZoom(1) });
      addItem({ label: 'Zoom out', ico: 'minus', onClick: () => stepZoom(-1) });
      addItem({ label: 'Fit to screen', ico: 'zoom', checked: settings.zoom === 'fit', radio: true, onClick: () => setZoom('fit') });
    } else if (el.id === 'compareBtn') {
      addSec('Compare');
      addItem({ label: 'Compare A/B', ico: 'compare', checked: settings.compare.on, onClick: toggleCompare });
    } else if (el.classList.contains('shot-seg')) {
      addSec('Capture');
      addItem({ label: 'Screenshot all devices', ico: 'camera', onClick: () => toolbarAction('shotAll') });
      addItem({ label: 'Copy screenshot', ico: 'copy', onClick: () => toolbarAction('copyShot') });
      if (settings.opts.design) addItem({ label: 'Export HTML', ico: 'download', onClick: () => toolbarAction('exportHtml') });
    }
  }
}

// ui synchronization

function setOn(b, on) {
  if (!b) return;
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(!!on));
}

function syncToolbar() {
  // sync toggles
  $$('[data-sync]').forEach((b) => setOn(b, !!settings.sync[b.dataset.sync]));

  // devices button
  const meta = TAB_META[settings.tab] || TAB_META.default;
  $('#devicesBtnLabel').textContent = meta.label;
  $('#devicesBtnCount').textContent = visibleDevices().length;
  $('#devicesBtnIcon use').setAttribute('href', `#i-${meta.icon}`);

  // tools menu & active counter
  let activeTools = 0;
  $$('#toolsMenu [data-opt]').forEach((b) => {
    const on = !!settings.opts[b.dataset.opt];
    if (on) activeTools++;
    b.setAttribute('aria-checked', String(on));
  });
  const toolsCount = $('#toolsCount');
  toolsCount.hidden = !activeTools;
  toolsCount.textContent = activeTools;
  $('#toolsBtn').classList.toggle('on', activeTools > 0);

  // overlays menu
  $$('#overlaysMenu [data-grid-val]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.gridVal === settings.grid));
  });
  $$('#overlaysMenu [data-view]').forEach((b) => {
    b.setAttribute('aria-checked', String(!!settings.view[b.dataset.view]));
  });
  $('#overlaysBtn').classList.toggle('on', settings.grid !== 'off' || !!settings.view.ruler);

  // zoom stepper & menu
  $('#zoomLabel').textContent = settings.zoom === 'fit' ? 'Fit' : Math.round(parseFloat(settings.zoom) * 100) + '%';
  $$('#zoomMenu [data-zoom-val]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.zoomVal === settings.zoom));
  });

  // body classes
  document.body.dataset.grid = settings.grid;
  document.body.classList.toggle('rulers-on', settings.view.ruler);
  document.body.classList.toggle('nowrap', !settings.view.wrap);
}

function bindUi() {
  $('#urlForm').addEventListener('submit', (e) => {
    e.preventDefault();
    loadAll($('#url').value);
  });

  $$('[data-act]').forEach((b) => b.addEventListener('click', () => {
    const menu = b.closest('.menu[popover]');
    if (menu) menu.hidePopover();
    toolbarAction(b.dataset.act);
  }));

  $$('[data-sync]').forEach((b) => b.addEventListener('click', () => {
    settings.sync[b.dataset.sync] = !settings.sync[b.dataset.sync];
    save();
    syncToolbar();
  }));

  $('#toolsMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-opt]');
    if (b) setOpt(b.dataset.opt, !settings.opts[b.dataset.opt]);
  });

  $('#overlaysMenu').addEventListener('click', (e) => {
    const g = e.target.closest('[data-grid-val]');
    if (g) {
      settings.grid = g.dataset.gridVal;
      save();
      syncToolbar();
      return;
    }
    const v = e.target.closest('[data-view]');
    if (v) {
      settings.view[v.dataset.view] = !settings.view[v.dataset.view];
      save();
      syncToolbar();
      layout();
    }
  });

  $('#zoomOut').addEventListener('click', () => stepZoom(-1));
  $('#zoomIn').addEventListener('click', () => stepZoom(1));
  $('#zoomMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-zoom-val]');
    if (!b) return;
    $('#zoomMenu').hidePopover();
    setZoom(b.dataset.zoomVal);
  });

  new ResizeObserver(() => layoutPriorityBar()).observe($('#topRow'));

  addEventListener('resize', () => {
    layoutPriorityBar();
    if (settings.zoom === 'fit') layout();
    layoutBpLabels();
    for (const m of openPopovers) positionMenu(m, menuTriggers.get(m));
  });

  // ctrl + wheel zooms the devices
  addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    stepZoom(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });

  const dlg = $('#deviceDialog');
  dlg.addEventListener('close', () => {
    if (dlg.returnValue !== 'ok') return;
    const fd = new FormData($('#deviceForm'));
    const dev = {
      id: 'custom-' + Date.now(),
      name: fd.get('name').trim() || 'Custom',
      w: Math.max(100, parseInt(fd.get('w'), 10)),
      h: Math.max(100, parseInt(fd.get('h'), 10)),
      type: fd.get('type'),
      fav: fd.get('fav') === 'on',
    };
    settings.devices.push(dev);
    save();
    render();
    toast(`"${dev.name}" added`);
  });
}

(async function init() {
  const stored = (await chrome.storage.local.get('settings')).settings;
  if (stored) {
    for (const k of Object.keys(settings)) {
      if (stored[k] === undefined) continue;
      settings[k] = typeof settings[k] === 'object' && !Array.isArray(settings[k])
        ? { ...settings[k], ...stored[k] }
        : stored[k];
    }
  }
  // older installs: add the fluid device once
  if (!settings.fluidAdded) {
    if (!settings.devices.some((d) => d.type === 'fluid')) settings.devices.unshift({ ...FLUID });
    settings.fluidAdded = true;
    save();
  }
  const ver = chrome.runtime.getManifest && chrome.runtime.getManifest().version;
  if (ver) $('#appVersion').textContent = 'v' + ver;
  tabId = (await chrome.tabs.getCurrent()).id;
  bindPopovers();
  bindUi();
  bindBrandMenu();
  bindDevicesMenu();
  bindCardMenu();
  bindSites();
  bindBreakpointBar();
  bindCompare();
  bindFocusMode();
  syncToolbar();
  const fromQuery = new URLSearchParams(location.search).get('url');
  currentUrl = normalizeUrl(fromQuery || settings.lastUrl || '');
  $('#url').value = currentUrl;
  syncStarButton();
  await allowFraming();
  render();
  layoutPriorityBar();
  if (!currentUrl) $('#url').focus();
})();
