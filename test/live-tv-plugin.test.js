import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  liveTvConfig, parseXmltvTime, decodeXml, parseXmltvProgrammes, shapeChannels, ffmpegArgs, createLiveTv,
} from '../live-tv-plugin.js';

test('live TV is off without settings, and names what is missing when half set up', () => {
  assert.equal(liveTvConfig({}), null);
  assert.throws(() => liveTvConfig({ DISPATCHARR_URL: 'http://pi:9191' }), /DISPATCHARR_USERNAME and DISPATCHARR_PASSWORD/);
  assert.throws(() => liveTvConfig({ DISPATCHARR_URL: 'pi:9191', DISPATCHARR_USERNAME: 'u', DISPATCHARR_PASSWORD: 'p' }), /http\(s\) address/);
  assert.deepEqual(liveTvConfig({ DISPATCHARR_URL: 'http://pi:9191/', DISPATCHARR_USERNAME: 'u', DISPATCHARR_PASSWORD: 'p' }),
    { url: 'http://pi:9191', username: 'u', password: 'p' });
});

test('XMLTV times honour their offset', () => {
  assert.equal(parseXmltvTime('20261206143000 +0000'), Date.UTC(2026, 11, 6, 14, 30));
  assert.equal(parseXmltvTime('20261206093000 -0500'), Date.UTC(2026, 11, 6, 14, 30));
  assert.ok(Number.isNaN(parseXmltvTime('soon')));
});

test('XML text is decoded, including CDATA and numeric entities', () => {
  assert.equal(decodeXml('Tom &amp; Jerry &#8212; &#x41;'), 'Tom & Jerry — A');
  assert.equal(decodeXml('<![CDATA[Law & Order]]>'), 'Law & Order');
});

test('programmes are kept only around now, grouped by channel and in order', () => {
  const xml = `<tv>
    <programme start="20261206150000 +0000" stop="20261206160000 +0000" channel="7"><title>Later</title></programme>
    <programme start="20261206140000 +0000" stop="20261206150000 +0000" channel="7"><title lang="en">News &amp; Weather</title><sub-title>Evening</sub-title><desc>Local news.</desc></programme>
    <programme start="20261205000000 +0000" stop="20261205010000 +0000" channel="7"><title>Yesterday</title></programme>
    <programme start="20261206140000 +0000" stop="20261206143000 +0000" channel="9"><title>Cartoons</title></programme>
  </tv>`;
  const from = Date.UTC(2026, 11, 6, 13); const to = Date.UTC(2026, 11, 6, 20);
  const byChannel = parseXmltvProgrammes(xml, { from, to });
  assert.deepEqual(byChannel.get('7').map((p) => p.title), ['News & Weather', 'Later']);
  assert.equal(byChannel.get('7')[0].subtitle, 'Evening');
  assert.equal(byChannel.get('7')[0].desc, 'Local news.');
  assert.deepEqual(byChannel.get('9').map((p) => p.title), ['Cartoons']);
});

test('channels are sorted by number, and only groups that have channels are listed', () => {
  const { groups, channels } = shapeChannels(
    [{ category_id: 1, category_name: 'Family Favorites' }, { category_id: 2, category_name: 'Empty' }],
    [
      { num: 12, name: 'Disney', stream_id: 50, category_id: 1, stream_icon: 'http://pi/logo.png', epg_channel_id: '12' },
      { num: 3, name: 'CBS', stream_id: 51, category_id: 1, stream_icon: 'javascript:alert(1)' },
      { num: 4, name: 'Bad', stream_id: 'x' },
    ],
  );
  assert.deepEqual(groups, [{ id: '1', name: 'Family Favorites' }]);
  assert.deepEqual(channels.map((c) => c.name), ['CBS', 'Disney']);
  assert.equal(channels[0].icon, null, 'only http(s) logos are fetched');
  assert.equal(channels[1].epgId, '12');
});

test('below Ultra the video is converted to the player\'s tier; Ultra passes the channel through', () => {
  const high = ffmpegArgs('http://pi/live/u/p/1.ts');
  assert.equal(high[high.indexOf('-c:v') + 1], 'libx264', 'High is the default');
  assert.match(high[high.indexOf('-vf') + 1], /min\(720,ih\).*fps=30/);
  assert.equal(high[high.indexOf('-b:v') + 1], '2000k');
  const low = ffmpegArgs('http://pi/live/u/p/1.ts', { quality: 'low' });
  assert.match(low[low.indexOf('-vf') + 1], /min\(360,ih\)/);
  assert.equal(ffmpegArgs('x', { quality: 'nonsense' })[ffmpegArgs('x', { quality: 'nonsense' }).indexOf('-b:v') + 1], '2000k');
  const ultra = ffmpegArgs('http://pi/live/u/p/1.ts', { quality: 'ultra' });
  assert.equal(ultra[ultra.indexOf('-c:v') + 1], 'copy');
  assert.ok(!ultra.includes('-vf'));
});

test('ffmpeg converts audio to AAC and writes fragmented MP4 to stdout', () => {
  const args = ffmpegArgs('http://pi/live/u/p/1.ts');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.match(args[args.indexOf('-movflags') + 1], /empty_moov/);
  assert.doesNotMatch(args[args.indexOf('-movflags') + 1], /frag_keyframe/, 'fragments are not tied to keyframes, which can be seconds apart');
  assert.ok(Number(args[args.indexOf('-frag_duration') + 1]) <= 500000, 'short fragments keep audio and video flowing steadily');
  assert.equal(args.at(-1), 'pipe:1');
});

const LISTS = {
  get_live_categories: [{ category_id: 1, category_name: 'News' }],
  get_live_streams: [{ num: 7, name: 'Local 7', stream_id: 70, category_id: 1, epg_channel_id: '7' }],
};
function fakeFetch(xml = '') {
  return async (target) => {
    const u = new URL(target);
    if (u.pathname === '/xmltv.php') return new Response(xml, { headers: { 'content-type': 'application/xml' } });
    return Response.json(LISTS[u.searchParams.get('action')]);
  };
}
function fakeSpawn(calls) {
  return (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false;
    child.kill = (signal) => { child.killed = true; child.emit('close', null, signal); };
    calls.push({ cmd, args, child });
    return child;
  };
}

test('now and next come from the guide, matched by the channel\'s EPG id', async () => {
  const t = Date.UTC(2026, 11, 6, 14, 20);
  const xml = `<tv><programme start="20261206140000 +0000" stop="20261206150000 +0000" channel="7"><title>News</title></programme>
    <programme start="20261206150000 +0000" stop="20261206160000 +0000" channel="7"><title>Weather</title></programme></tv>`;
  const live = createLiveTv({ url: 'http://pi:9191', username: 'u', password: 'p' }, { fetchImpl: fakeFetch(xml), now: () => t });
  const guide = await live.guide();
  assert.equal(guide['70'].now.title, 'News');
  assert.equal(guide['70'].next.title, 'Weather');
});

test('one stream per viewer: starting another channel ends the last, and the password stays out of logs', async () => {
  const calls = [];
  const warnings = [];
  const live = createLiveTv({ url: 'http://pi:9191', username: 'player', password: 's3cret' }, {
    fetchImpl: fakeFetch(), spawnImpl: fakeSpawn(calls), log: { warn: (m) => warnings.push(m) },
  });
  const first = live.startStream('viewer-1', '70');
  calls[0].child.stdout.write(Buffer.from('ftyp'));
  const { first: bytes } = await first;
  assert.equal(String(bytes), 'ftyp');
  assert.ok(calls[0].args.includes('http://pi:9191/live/player/s3cret/70.ts'));

  const second = live.startStream('viewer-1', '70');
  assert.equal(calls[0].child.killed, true, 'the earlier stream was stopped');
  calls[1].child.stderr.write('http://pi:9191/live/player/s3cret/70.ts: Server returned 404 Not Found\n');
  await new Promise((r) => setImmediate(r));
  calls[1].child.emit('close', 1, null);
  await assert.rejects(second, /could not be played/);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /s3cret|player\//);
});

test('a logo is only fetched for a known channel', async () => {
  const live = createLiveTv({ url: 'http://pi:9191', username: 'u', password: 'p' }, { fetchImpl: fakeFetch() });
  assert.equal(await live.logo('999'), null);
  assert.equal(await live.logo('../etc'), null);
});
