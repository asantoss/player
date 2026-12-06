// Live TV from Dispatcharr, through its Xtream Codes API.
//
// Turned on by setting all three of DISPATCHARR_URL (the server's address as this
// container reaches it, e.g. http://192.168.4.94:9191), DISPATCHARR_USERNAME and
// DISPATCHARR_PASSWORD (a Dispatcharr user's XC password), and loading this file with
// FREESTUFFCRAZY_PLUGIN_MODULES=/app/live-tv-plugin.js. Without them it does nothing.
//
// What it adds, all behind the player's own sign-in:
//   GET /api/live-tv/channels    the visible channels and their groups (cached)
//   GET /api/live-tv/guide       now and next for every channel, from Dispatcharr's XMLTV (cached)
//   GET /api/live-tv/logo/:id    a channel's logo, fetched here so the browser never needs Dispatcharr
//   GET /api/live-tv/stream/:id  the channel as fragmented MP4: ffmpeg copies the video and converts the
//                                audio to AAC, which both of the player's playback modes can read
// plus the Live TV tab on the browse page (public/live-tv-tab.js).
//
// Dispatcharr's address, username and password never reach the browser.

import { spawn } from 'node:child_process';

const CHANNELS_TTL_MS = 5 * 60 * 1000;
const GUIDE_TTL_MS = 15 * 60 * 1000;
const GUIDE_MAX_BYTES = 64 * 1024 * 1024;
const GUIDE_WINDOW_BEFORE_MS = 4 * 60 * 60 * 1000;
const GUIDE_WINDOW_AFTER_MS = 8 * 60 * 60 * 1000;
const FIRST_BYTES_TIMEOUT_MS = 25000;
const ID = /^\d{1,10}$/;
const USER_AGENT = 'SantosCloudPlayer/1.0';

export function liveTvConfig(env = process.env) {
  const url = env.DISPATCHARR_URL?.trim().replace(/\/+$/, '');
  const username = env.DISPATCHARR_USERNAME?.trim();
  const password = env.DISPATCHARR_PASSWORD?.trim();
  if (!url && !username && !password) return null;
  if (!url || !username || !password) throw new Error('Live TV needs DISPATCHARR_URL, DISPATCHARR_USERNAME and DISPATCHARR_PASSWORD all set.');
  if (!/^https?:\/\/[^/\s]+/.test(url)) throw new Error('DISPATCHARR_URL must be an http(s) address, such as http://192.168.4.94:9191.');
  return { url, username, password };
}

// XMLTV times look like "20261206143000 +0000".
export function parseXmltvTime(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-])?(\d{2})?(\d{2})?/.exec(String(value || '').trim());
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s = '00', sign, oh = '00', om = '00'] = m;
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const offset = sign ? (sign === '-' ? -1 : 1) * (+oh * 60 + +om) * 60000 : 0;
  return utc - offset;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
      if (code[0] === '#') {
        const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return ENTITIES[code.toLowerCase()] ?? whole;
    })
    .trim();
}

const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeXml(m[2] ?? m[3]) : null;
};

// Programmes from an XMLTV document that overlap [from, to], grouped by channel id and sorted by start.
export function parseXmltvProgrammes(xml, { from = -Infinity, to = Infinity } = {}) {
  const byChannel = new Map();
  const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
  let m;
  while ((m = re.exec(xml))) {
    const start = parseXmltvTime(attr(m[1], 'start'));
    const stop = parseXmltvTime(attr(m[1], 'stop'));
    const channel = attr(m[1], 'channel');
    if (!channel || !Number.isFinite(start) || !Number.isFinite(stop) || stop <= from || start >= to) continue;
    const title = decodeXml(/<title\b[^>]*>([\s\S]*?)<\/title>/.exec(m[2])?.[1]);
    const subtitle = decodeXml(/<sub-title\b[^>]*>([\s\S]*?)<\/sub-title>/.exec(m[2])?.[1]);
    const desc = decodeXml(/<desc\b[^>]*>([\s\S]*?)<\/desc>/.exec(m[2])?.[1]);
    if (!byChannel.has(channel)) byChannel.set(channel, []);
    byChannel.get(channel).push({ start, stop, title, subtitle: subtitle || undefined, desc: desc ? desc.slice(0, 400) : undefined });
  }
  for (const list of byChannel.values()) list.sort((a, b) => a.start - b.start);
  return byChannel;
}

// Xtream's lists, in the shape the tab draws: channels sorted by number, groups that have channels.
export function shapeChannels(categories, streams) {
  const channels = (Array.isArray(streams) ? streams : [])
    .filter((s) => s && ID.test(String(s.stream_id)))
    .map((s) => ({
      id: String(s.stream_id),
      number: Number(s.num) || null,
      name: String(s.name || '').trim() || `Channel ${s.stream_id}`,
      groupId: s.category_id != null ? String(s.category_id) : null,
      epgId: s.epg_channel_id ? String(s.epg_channel_id) : null,
      icon: typeof s.stream_icon === 'string' && /^https?:\/\//.test(s.stream_icon) ? s.stream_icon : null,
    }))
    .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || a.name.localeCompare(b.name));
  const used = new Set(channels.map((c) => c.groupId));
  const groups = (Array.isArray(categories) ? categories : [])
    .map((c) => ({ id: String(c.category_id), name: String(c.category_name || '').trim() }))
    .filter((g) => used.has(g.id) && g.name);
  return { groups, channels };
}

// ffmpeg's messages can include the stream URL, which carries the password.
const scrub = (text, secrets) => secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join('***'), String(text));

// The player's quality ladder (public/engine/quality-tiers.js). The canvas player is sized for these:
// at High it keeps only a few decoded 720p frames, so a channel's own 1080p60 cannot keep up and
// flickers between playing and buffering. Below Ultra the video is converted to the tier, as Plex does
// for on-demand playback; Ultra (1080p60, chosen by hand for newer hardware) passes the channel through.
export const LIVE_TIERS = {
  high: { height: 720, bitrate: 2000 },
  medium: { height: 540, bitrate: 1000 },
  low: { height: 360, bitrate: 500 },
};
const liveTier = (quality) => (quality === 'ultra' ? null : LIVE_TIERS[quality] || LIVE_TIERS.high);

function videoArgs(quality) {
  const tier = liveTier(quality);
  if (!tier) return ['-c:v', 'copy'];
  return [
    // Interlaced frames are deinterlaced (progressive ones pass), then scaled down (never up) and capped at 30 fps.
    '-vf', `bwdif=mode=send_frame:deint=interlaced,scale=-2:'min(${tier.height},ih)',fps=30`,
    // zerolatency: no B-frames or lookahead, so frames leave as they arrive and are cheap to decode.
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
    '-b:v', `${tier.bitrate}k`, '-maxrate', `${tier.bitrate}k`, '-bufsize', `${tier.bitrate * 2}k`,
    '-g', '60',
  ];
}

export function ffmpegArgs(input, { quality = 'high' } = {}) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-user_agent', USER_AGENT,
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    '-fflags', '+genpts+discardcorrupt',
    '-i', input,
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...videoArgs(quality),
    '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
    // Short fragments (a quarter second), not one per keyframe: IPTV keyframes can be seconds apart, and
    // a fragment is only sent once it is complete, so per-keyframe fragments arrive in bursts that drain
    // the player's audio between them (it flickers between playing and buffering).
    '-f', 'mp4', '-movflags', 'empty_moov+default_base_moof', '-frag_duration', '250000', '-flush_packets', '1',
    'pipe:1',
  ];
}

export function createLiveTv({ url, username, password }, { fetchImpl = fetch, spawnImpl = spawn, now = Date.now, log = console } = {}) {
  const secrets = [password, encodeURIComponent(password), username, encodeURIComponent(username)];
  const api = (params) => {
    const target = new URL(`${url}/player_api.php`);
    target.searchParams.set('username', username);
    target.searchParams.set('password', password);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    return target;
  };
  async function getJson(target) {
    const res = await fetchImpl(target, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!res.ok) throw new Error(`Dispatcharr answered ${res.status}`);
    return res.json();
  }

  // One request at a time per cache; a failed refresh keeps serving the last good copy.
  function cached(ttl, load) {
    let value = null; let at = 0; let pending = null;
    return async () => {
      if (value && now() - at < ttl) return value;
      pending ||= load().then((v) => { value = v; at = now(); return v; }).finally(() => { pending = null; });
      try { return await pending; } catch (err) { if (value) return value; throw err; }
    };
  }

  const channels = cached(CHANNELS_TTL_MS, async () => {
    const [categories, streams] = await Promise.all([getJson(api({ action: 'get_live_categories' })), getJson(api({ action: 'get_live_streams' }))]);
    return shapeChannels(categories, streams);
  });

  const guideSource = cached(GUIDE_TTL_MS, async () => {
    const target = new URL(`${url}/xmltv.php`);
    target.searchParams.set('username', username);
    target.searchParams.set('password', password);
    const res = await fetchImpl(target, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60000), redirect: 'error' });
    if (!res.ok) throw new Error(`Dispatcharr's guide answered ${res.status}`);
    const length = Number(res.headers.get('content-length'));
    if (length > GUIDE_MAX_BYTES) throw new Error('Dispatcharr\'s guide is too large');
    const xml = await res.text();
    if (xml.length > GUIDE_MAX_BYTES) throw new Error('Dispatcharr\'s guide is too large');
    const t = now();
    return parseXmltvProgrammes(xml, { from: t - GUIDE_WINDOW_BEFORE_MS, to: t + GUIDE_WINDOW_AFTER_MS });
  });

  // Now and next per channel id.
  async function guide() {
    const [{ channels: list }, programmes] = await Promise.all([channels(), guideSource()]);
    const t = now();
    const out = {};
    for (const channel of list) {
      const progs = programmes.get(channel.epgId) || programmes.get(String(channel.number)) || [];
      const i = progs.findIndex((p) => p.stop > t);
      if (i < 0) continue;
      const current = progs[i].start <= t ? progs[i] : null;
      const next = current ? progs[i + 1] : progs[i];
      out[channel.id] = { now: current || null, next: next || null };
    }
    return out;
  }

  async function channelById(id) {
    if (!ID.test(id)) return null;
    return (await channels()).channels.find((c) => c.id === id) || null;
  }

  const streamUrl = (id) => `${url}/live/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${id}.ts`;

  // One live stream per viewer: a new one ends the last.
  const running = new Map();
  function stopViewer(viewer) {
    const child = running.get(viewer);
    if (child) { running.delete(viewer); child.kill('SIGKILL'); }
  }

  // Starts ffmpeg and resolves once it has produced its first bytes (or rejects if it never does).
  function startStream(viewer, id, { quality } = {}) {
    stopViewer(viewer);
    const child = spawnImpl('ffmpeg', ffmpegArgs(streamUrl(id), { quality }), { stdio: ['ignore', 'pipe', 'pipe'] });
    running.set(viewer, child);
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk; });
    child.on('close', (code, signal) => {
      if (running.get(viewer) === child) running.delete(viewer);
      if (code && signal !== 'SIGKILL') log.warn(`Live TV: ffmpeg for channel ${id} exited with ${code}: ${scrub(stderr.trim().split('\n').slice(-3).join(' | '), secrets)}`);
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('The channel did not start in time')); }, FIRST_BYTES_TIMEOUT_MS);
      child.stdout.once('data', (first) => { clearTimeout(timer); resolve({ child, first }); });
      child.once('close', () => { clearTimeout(timer); reject(new Error('The channel could not be played')); });
      child.once('error', (err) => { clearTimeout(timer); reject(err.code === 'ENOENT' ? new Error('ffmpeg is not installed') : err); });
    });
  }

  async function logo(id) {
    const channel = await channelById(id);
    if (!channel?.icon) return null;
    const res = await fetchImpl(channel.icon, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000), redirect: 'follow' });
    const type = res.headers.get('content-type')?.split(';')[0].trim();
    if (!res.ok || !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml', 'image/avif'].includes(type)) {
      await res.body?.cancel();
      return null;
    }
    const body = Buffer.from(await res.arrayBuffer());
    return body.length <= 2 * 1024 * 1024 ? { type, body } : null;
  }

  return { channels, guide, channelById, startStream, stopViewer, logo, running, scrub: (t) => scrub(t, secrets) };
}

let liveTv = null;
try {
  const config = liveTvConfig();
  if (config) liveTv = createLiveTv(config);
} catch (err) {
  console.error(`Setup: ${err.message}`);
}

export default {
  getFrontendAssets() {
    return liveTv ? { scripts: ['/live-tv-tab.js'] } : {};
  },

  registerRoutes(app, context) {
    if (!liveTv) return;
    const { rateLimit, viewerFor, stopOwner, beginWatchTime, safeError } = context;
    console.log('Live TV: on (Dispatcharr)');
    const fail = (res, err, status = 502) => {
      if (!res.headersSent) res.status(status).json({ error: liveTv.scrub(safeError(err)), code: err.code });
      else res.destroy();
    };

    app.use('/api/live-tv', rateLimit({ maximum: 600, windowMs: 60000 }));

    app.get('/api/live-tv/channels', async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const { groups, channels } = await liveTv.channels();
        res.json({ groups, channels: channels.map(({ icon, epgId, ...c }) => ({ ...c, logo: icon ? `/api/live-tv/logo/${c.id}` : null })) });
      } catch (err) { fail(res, err); }
    });

    app.get('/api/live-tv/guide', async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      try { res.json({ now: Date.now(), channels: await liveTv.guide() }); }
      catch (err) { fail(res, err); }
    });

    app.get('/api/live-tv/logo/:id', async (req, res) => {
      try {
        const image = await liveTv.logo(req.params.id);
        if (!image) return res.status(404).end();
        res.set({ 'Content-Type': image.type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        res.end(image.body);
      } catch { res.status(502).end(); }
    });

    app.get('/api/live-tv/stream/:id', rateLimit({ maximum: 30, windowMs: 60000 }), async (req, res) => {
      const viewer = viewerFor(req);
      if (!viewer) return res.status(401).json({ error: 'Not authenticated' });
      const channel = await liveTv.channelById(req.params.id).catch(() => null);
      if (!channel) return res.status(404).json({ error: 'No such channel' });
      // Listen for the viewer leaving before anything starts, so a stream still starting is not left running.
      let child = null;
      let closed = false;
      res.on('close', () => { closed = true; if (child) child.kill('SIGKILL'); });
      try {
        // The same rules as any other playback: quotas and stream limits, and one stream per viewer.
        await beginWatchTime(req, res);
        await stopOwner(req);
        const started = await liveTv.startStream(viewer, channel.id, { quality: String(req.query.quality || '') });
        child = started.child;
        if (closed) { child.kill('SIGKILL'); return; }
        res.set({ 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        res.write(started.first);
        child.stdout.pipe(res);
        child.stdout.on('end', () => res.end());
      } catch (err) {
        if (!closed) fail(res, err, err.code ? 403 : 502);
      }
    });
  },
};
