// The Live TV tab on the browse page: Dispatcharr's channels by group, with what is on now and next.
// Served only when live-tv-plugin.js is set up. Tapping a channel opens it in the player's live mode.
import { registerTab } from '/tab-registry.js';
import { writeBrowseView } from '/browse-location.js';

const TAB_ID = 'live-tv';
const GROUP_KEY = 'freeStuffCrazyPlayer.liveTvGroup';
const GUIDE_REFRESH_MS = 60 * 1000;

const STYLE = `
  .ltv { margin-bottom: 24px; }
  .ltvStatus { color: var(--color-text-muted); font-size: 14px; padding: 24px 0; }
  .ltvList { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; }
  .ltvRow {
    display: grid; grid-template-columns: 64px 1fr; gap: 12px; align-items: center; text-align: left;
    min-height: 84px; padding: 10px 12px; border-radius: 12px; cursor: pointer; font: inherit; color: var(--color-text);
    background: var(--color-surface); border: 1px solid var(--color-border-subtle);
  }
  .ltvRow:hover, .ltvRow:focus-visible { border-color: var(--color-accent); outline: none; }
  .ltvRow:active { background: var(--color-surface-raised); }
  .ltvLogo {
    width: 64px; height: 48px; border-radius: 8px; object-fit: contain; background: var(--color-surface-raised);
    display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 15px; color: var(--color-text-3);
  }
  .ltvInfo { min-width: 0; display: grid; gap: 3px; }
  .ltvName { display: flex; gap: 8px; align-items: baseline; font-weight: 600; font-size: 15px; color: var(--color-text-strong); }
  .ltvName span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ltvNum { color: var(--color-accent); font-variant-numeric: tabular-nums; flex-shrink: 0; }
  .ltvNow, .ltvNext { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ltvNow { color: var(--color-text-2); }
  .ltvNext { color: var(--color-text-muted); }
  .ltvBar { height: 3px; border-radius: 2px; background: var(--color-surface-hover); overflow: hidden; }
  .ltvFill { height: 100%; background: var(--color-accent); }
`;

const timeOf = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const readGroup = () => { try { return localStorage.getItem(GROUP_KEY) || 'all'; } catch { return 'all'; } };
const saveGroup = (id) => { try { localStorage.setItem(GROUP_KEY, id); } catch { /* only a convenience */ } };

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) if (child != null) node.append(child);
  return node;
}

let root = null;
let data = null;      // { groups, channels }
let guide = {};       // channel id -> { now, next }
let group = 'all';
let query = '';
let timer = null;
let openToken = 0;

function playerUrl(channel) {
  const params = new URLSearchParams({ live: '1', src: `/api/live-tv/stream/${channel.id}`, name: channel.number ? `${channel.number} · ${channel.name}` : channel.name });
  writeBrowseView(params, { tab: TAB_ID });
  return `/canvas2?${params}`;
}

function logoFor(channel) {
  const fallback = () => el('div', { className: 'ltvLogo', textContent: channel.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?' });
  if (!channel.logo) return fallback();
  const img = el('img', { className: 'ltvLogo', src: channel.logo, alt: '', loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
  return img;
}

function guideLines(channel) {
  const entry = guide[channel.id];
  const t = Date.now();
  const now = entry?.now && entry.now.stop > t ? entry.now : null;
  const next = entry?.next && entry.next.stop > t ? entry.next : null;
  const lines = [];
  if (now) {
    const pct = Math.min(100, Math.max(0, ((t - now.start) / (now.stop - now.start)) * 100));
    lines.push(el('div', { className: 'ltvNow', textContent: now.subtitle ? `${now.title} — ${now.subtitle}` : now.title, title: now.desc || '' }));
    lines.push(el('div', { className: 'ltvBar' }, [el('div', { className: 'ltvFill', style: `width:${pct.toFixed(1)}%` })]));
  } else {
    lines.push(el('div', { className: 'ltvNow', textContent: 'No guide information' }));
  }
  if (next) lines.push(el('div', { className: 'ltvNext', textContent: `${timeOf(next.start)} · ${next.title}` }));
  return lines;
}

function visibleChannels() {
  const q = query.trim().toLowerCase();
  return data.channels.filter((c) => {
    if (q) {
      const entry = guide[c.id];
      return [c.name, String(c.number ?? ''), entry?.now?.title, entry?.next?.title].some((v) => v && v.toLowerCase().includes(q));
    }
    return group === 'all' || c.groupId === group;
  });
}

function render() {
  if (!root || !data) return;
  const chips = el('div', { className: 'categories' });
  if (!query.trim()) {
    for (const g of [{ id: 'all', name: 'All' }, ...data.groups]) {
      const button = el('button', { type: 'button', textContent: g.name, className: g.id === group ? 'active' : '' });
      button.addEventListener('click', () => { group = g.id; saveGroup(group); render(); });
      chips.append(button);
    }
  }
  const channels = visibleChannels();
  const list = el('div', { className: 'ltvList' });
  for (const channel of channels) {
    const row = el('button', { type: 'button', className: 'ltvRow', title: `Watch ${channel.name}` }, [
      logoFor(channel),
      el('div', { className: 'ltvInfo' }, [
        el('div', { className: 'ltvName' }, [channel.number ? el('span', { className: 'ltvNum', textContent: String(channel.number) }) : null, el('span', { textContent: channel.name })]),
        ...guideLines(channel),
      ]),
    ]);
    row.addEventListener('click', () => { window.location.href = playerUrl(channel); });
    list.append(row);
  }
  const status = channels.length ? null : el('div', { className: 'ltvStatus', textContent: query.trim() ? `No channels or shows match "${query.trim()}".` : 'No channels in this group.' });
  root.replaceChildren(el('div', { className: 'ltv' }, [chips, status, list]));
}

async function refreshGuide() {
  try { guide = (await getJson('/api/live-tv/guide')).channels || {}; }
  catch (err) { console.warn('Live TV guide:', err.message); }
  render();
}

function ensureStyle() {
  if (document.getElementById('ltvStyle')) return;
  document.head.append(el('style', { id: 'ltvStyle', textContent: STYLE }));
}

registerTab({
  id: TAB_ID,
  label: 'Live TV',
  async onOpen() {
    const token = ++openToken;
    ensureStyle();
    root = document.getElementById('pluginTabRoot');
    root.style.display = '';
    group = readGroup();
    query = '';
    root.replaceChildren(el('div', { className: 'ltvStatus', textContent: 'Loading channels…' }));
    try {
      const loaded = await getJson('/api/live-tv/channels');
      if (token !== openToken) return;
      data = loaded;
      if (group !== 'all' && !data.groups.some((g) => g.id === group)) group = 'all';
      render();
      await refreshGuide();
      if (token !== openToken) return;
      clearInterval(timer);
      timer = setInterval(refreshGuide, GUIDE_REFRESH_MS);
    } catch (err) {
      if (token !== openToken) return;
      root.replaceChildren(el('div', { className: 'ltvStatus', textContent: `Live TV is unavailable right now: ${err.message}` }));
    }
  },
  onClose() {
    openToken += 1;
    clearInterval(timer);
    timer = null;
    root?.replaceChildren();
  },
  onSearch(text) {
    query = String(text || '');
    render();
  },
});
