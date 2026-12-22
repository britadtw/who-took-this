import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { allTopics } from '../public/topics.mjs';
import { createApp } from '../server.mjs';
import { newRoom, addPlayer, command, view } from '../game.mjs';
import { qrMatrix, qrSvg } from '../public/qr.mjs';

test('name and capacity checks', () => {
  const room = newRoom('山上的一餐', '房主', 100);
  assert.throws(() => addPlayer(room, ' 房主 '), /暱稱/);
  for (let n = 1; n < 12; n++) addPlayer(room, '朋友' + n);
  assert.throws(() => addPlayer(room, '晚到'), /12/);
});

test('scoreboard tracks per-game and cumulative scores across replays', () => {
  const room = newRoom('第一局', '房主', 100);
  const b = addPlayer(room, '小安');
  const c = addPlayer(room, '阿哲');
  const d = addPlayer(room, '阿布');
  const [a] = room.players;
  for (const p of [a, b, c]) { p.ready = true; p.story = '故事'; }
  command(room, a, 'start', {});
  const order1 = [...room.order];
  for (let i = 0; i < 3; i++) {
    if (i < 2) {
      for (const p of [a, b, c, d]) {
        const owner = order1[i];
        const wrong = order1.find(id => id !== owner && id !== p.id);
        const choice = p.id === d.id ? owner : wrong;
        command(room, p, 'vote', { index: i, choice });
      }
    }
    command(room, a, 'reveal', { index: i });
    command(room, a, 'next', { index: i });
  }
  const done1 = view(room, d);
  assert.equal(done1.eligible, 2);
  assert.equal(done1.correct, 2);
  const d1 = done1.scores.find(s => s.id === d.id);
  assert.deepEqual({ c: d1.correct, e: d1.eligible, tc: d1.totalCorrect, te: d1.totalEligible }, { c: 2, e: 2, tc: 2, te: 2 });
  const lastOwner1 = done1.scores.find(s => s.id === order1[2]);
  assert.equal(lastOwner1.eligible, 2);
  const firstOwner1 = done1.scores.find(s => s.id === order1[0]);
  assert.equal(firstOwner1.eligible, 1);

  command(room, a, 'replay', { topic: '第二局' });
  const late = addPlayer(room, '晚到');
  for (const p of [a, b, c]) { p.ready = true; p.story = '新故事'; }
  command(room, a, 'start', {});
  const order2 = [...room.order];
  for (let i = 0; i < 3; i++) {
    if (i < 2) {
      for (const p of [a, b, c, d, late]) {
        command(room, p, 'vote', { index: i, choice: order2[i] });
      }
    }
    command(room, a, 'reveal', { index: i });
    command(room, a, 'next', { index: i });
  }
  const done2 = view(room, d);
  const d2 = done2.scores.find(s => s.id === d.id);
  assert.deepEqual({ c: d2.correct, e: d2.eligible, tc: d2.totalCorrect, te: d2.totalEligible }, { c: 2, e: 2, tc: 4, te: 4 });
  const late2 = done2.scores.find(s => s.id === late.id);
  assert.deepEqual({ c: late2.correct, e: late2.eligible, tc: late2.totalCorrect, te: late2.totalEligible }, { c: 2, e: 2, tc: 2, te: 2 });
});

test('qr encoder generates valid matrices and svg for room urls', () => {
  const url = 'https://who-took-this.britad.com/r/8Fnss5sY6XC4V46Z';
  const grid = qrMatrix(url);
  assert.equal(grid.length, 29);
  assert.equal(grid[grid.length - 8][8], 1);
  const svg = qrSvg(url);
  assert.match(svg, /^<svg class="qr" viewBox="0 0 37 37"/);
  assert.equal(qrSvg('x'.repeat(200)), '');
});

test('a table survives restart, keeps answers private, finishes and deletes all photos', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'who-took-this-'));
  const dbPath = join(dir, 'test.sqlite');
  let clock = 1000, server, origin;
  async function start() {
    server = createApp({ dbPath, now: () => clock });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
  }
  async function stop() {
    await new Promise(resolve => server.close(resolve));
  }
  t.after(async () => { if (server?.listening) await stop(); rmSync(dir, { recursive: true, force: true }); });
  await start();
  async function call(path, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }
  const topic = '火車窗外';
  const create = async () => (await call('/api/rooms', { topic, name: '房主' })).data;
  const room = await create();
  const path = '/api/rooms/' + room.id;
  const api = (action, body, token) => call(path + action, body, token);
  const tokens = [room.token];
  for (const name of ['小方','阿布','只想猜']) tokens.push((await api('/join', { name })).data.token);
  const states = await Promise.all(tokens.map(token => api('', undefined, token)));
  const ids = states.map(s => s.data.me);
  assert.deepEqual(Object.keys((await api('')).data).sort(), ['topic','phase','expires'].sort());
  assert.equal((await api('/start', {}, tokens[0])).status, 409);
  const image = readFileSync(new URL('../public/noodles.jpg', import.meta.url)).toString('base64');
  assert.equal((await api('/photo', { story: '測試', image: 'abc' }, tokens[0])).status, 400);
  for (let i = 0; i < 3; i++) assert.equal((await api('/photo', {story: '秘密' + i, image}, tokens[i])).status, 200);
  assert.equal((await api('/photo', {story: '秘密0'}, tokens[0])).status, 200);
  const ghost = (await api('/join', { name: '幽靈' })).data.token;
  const ghostId = (await api('', undefined, ghost)).data.me;
  assert.equal((await api('/photo', { story: '會被清掉', image }, ghost)).status, 200);
  assert.equal((await api('/kick', { playerId: ghostId }, tokens[1])).status, 403);
  assert.equal((await api('/kick', { playerId: ids[0] }, tokens[0])).status, 404);
  const afterKick = await api('/kick', { playerId: ghostId }, tokens[0]);
  assert.equal(afterKick.status, 200);
  assert.equal(afterKick.data.players.length, 4);
  assert.equal((await api('', undefined, ghost)).data.me, undefined);
  const kickStore = new DatabaseSync(dbPath);
  assert.equal(kickStore.prepare('SELECT count(*) n FROM photos WHERE room=? AND owner=?').get(room.id, ghostId).n, 0);
  kickStore.close();

  assert.equal((await api('/start', {}, tokens[2])).status, 403);
  assert.equal((await api('/start', {}, tokens[0])).data.total, 3);
  assert.equal((await api('/kick', { playerId: ids[1] }, tokens[0])).status, 409);
  assert.equal((await api('/join', {name: '路人'})).status, 409);
  assert.equal((await api('/photo', {story: '遲到', image}, tokens[1])).status, 409);
  assert.equal((await api('/image/0')).status, 403);
  assert.equal((await api('/image/1', undefined, tokens[0])).status, 404);
  const binary = await fetch(origin + path + '/image/0', { headers: { Authorization: 'Bearer ' + tokens[3] } });
  assert.equal(binary.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(await binary.arrayBuffer()).toString('base64'), image);
  for (let index = 0; index < 3; index++) {
    const states = await Promise.all(tokens.map(token => api('', undefined, token)));
    const author = states.findIndex(s => s.data.own);
    for (const {data} of states) {
      assert.equal(data.index, index);
      assert.equal(data.story, undefined);
      assert.equal(data.author, undefined);
      assert.ok(!JSON.stringify(data).includes('秘密'));
      assert.ok(!tokens.some(k => JSON.stringify(data).includes(k)));
    }
    if (index < 2) {
      assert.deepEqual(states[0].data.revealed.length, index);
      assert.equal(states[0].data.pending.length, 4);
      for (const token of tokens) assert.equal((await api('/vote', {index, choice: ids[author]}, token)).status, 200);
      const voted = (await api('/vote', {index, choice: ids[author]}, tokens[3])).data;
      assert.equal(voted.count, 4);
      assert.deepEqual(voted.pending, []);
    } else {
      assert.ok(states[0].data.last);
      assert.equal((await api('/vote', {index, choice: ids[author]}, tokens[3])).status, 409);
    }
    if (index === 0) { await stop(); await start(); }
    const reveals = await Promise.all([1,2].map(() => api('/reveal', { index }, tokens[0])));
    assert.deepEqual(reveals.map(r => r.status).sort(), [200,409]);
    const revealed = await api('', undefined, tokens[3]);
    assert.equal(revealed.data.story, '秘密' + author);
    assert.equal((await api('/next', {index: index - 1}, tokens[0])).status, 409);
    assert.equal((await api('/next', {index}, tokens[0])).status, 200);
  }
  const result = (await api('', undefined, tokens[3])).data;
  assert.equal(result.phase, 'done');
  assert.equal(result.correct, 2);
  assert.equal(result.eligible, 2);
  assert.equal(result.scores.length, 4);
  assert.ok(!tokens.some(k => JSON.stringify(result.scores).includes(k)));
  assert.equal((await api('/delete', {}, tokens[1])).status, 403);
  const replay = { game: 1, topic: '看見它就會想到某個朋友' };
  assert.equal((await api('/replay', replay, tokens[1])).status, 403);
  const replies = await Promise.all([1, 2].map(() => api('/replay', replay, tokens[0])));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  await stop(); await start();
  for (const [i, token] of tokens.entries()) {
    const s = (await api('', undefined, token)).data;
    assert.equal(s.game, 2);
    assert.equal(s.topic, replay.topic);
    assert.equal(s.phase, 'lobby');
    assert.equal(s.me, ids[i]);
    assert.equal(s.story, '');
    assert.ok(s.players.every(p => !p.ready));
    assert.equal(s.expires, result.expires);
  }
  const store = new DatabaseSync(dbPath);
  assert.equal(store.prepare('SELECT count(*) n FROM photos WHERE room=?').get(room.id).n, 0);
  store.close();
  assert.equal((await api('/photo', { game: 1, story: '舊照片', image }, tokens[0])).status, 409);
  assert.equal((await api('/start', {game: 2}, tokens[0])).status, 409);
  for (const token of tokens.slice(0,3)) assert.equal((await api('/photo', {game:2, story:'新故事', image}, token)).status,200);
  assert.equal((await api('/start', {game:2}, tokens[0])).data.count,0);
  assert.equal((await api('/image/0?game=1', undefined, tokens[1])).status,409);
  assert.equal((await api('/reveal', {index:0,game:1}, tokens[0])).status,409);
  assert.equal((await api('/reveal', {index:0,game:2}, tokens[0])).data.story,'新故事');
  assert.equal((await api('/delete', {game:2}, tokens[0])).status, 200);
  assert.equal((await api('')).status, 404);
  const expired = await create();
  const expPath = '/api/rooms/' + expired.id;
  await call(expPath + '/photo', {story: '過期', image}, expired.token);
  clock += 86400001;
  assert.equal((await call(expPath)).status, 404);
  await stop(); await start();
  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0);
  db.close();
});

test('the LINE link opens on phones and copies the same invitation on computers', async t => {
  const app = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
  // The share counter finds this link by its address, so the address stays the same on every device.
  assert.ok(app.includes(`<a class="link" data-action="line" target="_blank" rel="noopener" href="https://line.me/R/share?text=' + encodeURIComponent(message)`));
  assert.match(app, /case 'line': return sendToLine\(event, el\);/);
  const code = [/^const phone = .+$/m, ...['copyShare', 'sendToLine', 'flash'].map(name => new RegExp(`^(async )?function ${name}\\(.*?^}$`, 'ms'))].map(part => app.match(part)[0]).join('\n');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const press = async (userAgent, maxTouchPoints, { times = 1, blocked = false } = {}) => {
    const copied = [], link = { textContent: '傳送到 LINE ↗', dataset: {} }, box = { value: '邀請', focus() {}, select() { box.selected = true; } };
    const clipboard = { writeText: async text => { if (blocked) throw new Error('blocked'); copied.push(text); } };
    const send = new Function('navigator', '$', code + '\nreturn sendToLine;')({ userAgent, maxTouchPoints, clipboard }, () => box);
    let stopped = 0;
    for (let i = 0; i < times; i++) await send({ preventDefault: () => stopped++ }, link);
    const shown = link.textContent;
    t.mock.timers.tick(2200);
    return { stopped, copied, shown, after: link.textContent, selected: Boolean(box.selected) };
  };
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
  const untouched = { stopped: 0, copied: [], shown: '傳送到 LINE ↗', after: '傳送到 LINE ↗', selected: false };
  assert.deepEqual(await press('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)', 5), untouched);
  assert.deepEqual(await press('Mozilla/5.0 (Linux; Android 10; K)', 5), untouched);
  assert.deepEqual(await press(mac, 5), untouched, 'an iPad calls itself a Macintosh');
  assert.deepEqual(await press(mac, 0, { times: 2 }), { stopped: 2, copied: ['邀請', '邀請'], shown: '已複製，貼到 LINE', after: '傳送到 LINE ↗', selected: false });
  assert.deepEqual(await press('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 10, { blocked: true }), { stopped: 1, copied: [], shown: '已選取，請按 Ctrl+C 或 ⌘C', after: '傳送到 LINE ↗', selected: true });
});

test('home is indexable with readable rules while private rooms stay noindex', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'who-took-this-seo-'));
  const server = createApp({ dbPath: join(dir, 'test.sqlite') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + server.address().port;

  const home = await fetch(origin + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-robots-tag'), null);
  const html = await home.text();
  assert.equal(html.match(/data-ad-slot=/g)?.length, 1);
  assert.match(html, /一局的例子[\s\S]*data-ad-slot="2216995299"[\s\S]*id="faqTitle"/);
  assert.match(html, /defer src="\/home-ad.js"/);
  for (const path of ['/?room=test', '/?player=test', '/admin', '/r/missing-room']) {
    assert.doesNotMatch(await (await fetch(origin + path)).text(), /home-ad\.js|data-ad-slot|adsbygoogle/, path);
  }
  assert.match(html, /<meta name="robots" content="index,follow/);
  assert.ok(html.includes('<link rel="canonical" href="' + origin + '/">'));
  assert.match(html, /<meta name="description" content="[^"]{40,}">/);
  assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/);
  const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)[1]);
  assert.ok(ld['@graph'].some(node => node['@type'] === 'WebApplication'));
  for (const item of ld['@graph'].find(node => node['@type'] === 'FAQPage').mainEntity) {
    assert.ok(html.includes('<summary>' + item.name + '</summary><p>' + item.acceptedAnswer.text + '</p>'), item.name);
  }

  const created = await (await fetch(origin + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: '最近一次把自己逗笑的照片', name: '測試房主' }) })).json();
  const room = await fetch(origin + '/r/' + created.id);
  assert.equal(room.status, 200);
  assert.equal(room.headers.get('x-robots-tag'), 'noindex');
  const roomHtml = await room.text();
  assert.doesNotMatch(roomHtml, /home-ad\.js|data-ad-slot|adsbygoogle/);
  assert.match(roomHtml, /<meta name="robots" content="noindex">/);
  assert.doesNotMatch(roomHtml, /application\/ld\+json|rel="canonical"|class="about|\{\{[A-Z_]+\}\}/);
  assert.match(await (await fetch(origin + '/r/missing-room')).text(), /noindex/);

  assert.match(await (await fetch(origin + '/robots.txt')).text(), /Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml/);
  const sitemap = await (await fetch(origin + '/sitemap.xml')).text();
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/<\/loc>/);
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/topics<\/loc><lastmod>\d{4}-\d\d-\d\d<\/lastmod>/);
  assert.doesNotMatch(sitemap, /\/r\//);
  assert.equal(ld['@graph'].find(node => node['@type'] === 'WebSite').name, '這張誰拍的？');
  assert.equal(html.match(/<h1[ >]/g).length, 1);

  // The topic page lists the whole bank the game draws from, without ads.
  const topics = await fetch(origin + '/topics');
  assert.equal(topics.status, 200);
  assert.equal(topics.headers.get('x-robots-tag'), null);
  const topicsHtml = await topics.text();
  assert.equal(allTopics.length, 72);
  for (const topic of allTopics) assert.ok(topicsHtml.includes('<li>' + topic + '</li>'), topic);
  assert.ok(topicsHtml.includes('<link rel="canonical" href="' + origin + '/topics">') && html.includes('href="/topics"'));
  assert.match(topicsHtml, /匿名統計說明[\s\S]*ops\/event/);
  assert.doesNotMatch(topicsHtml, /\{\{[A-Z_]+\}\}|undefined|home-ad\.js|data-ad-slot|adsbygoogle/);

  // HEAD answers like GET, static files can be cached, unknown pages lead back home.
  for (const path of ['/', '/topics', '/robots.txt', '/og.jpg']) assert.equal((await fetch(origin + path, { method: 'HEAD' })).status, 200, path);
  assert.match((await fetch(origin + /\/style\.css\?v=\w+/.exec(html)[0])).headers.get('cache-control'), /immutable/);
  const image = await fetch(origin + '/og.jpg');
  assert.equal((await fetch(origin + '/og.jpg', { headers: { 'If-None-Match': image.headers.get('etag') } })).status, 304);
  assert.equal((await fetch(origin + '/favicon.ico')).headers.get('content-type'), 'image/x-icon');
  assert.match(await (await fetch(origin + '/indexnow.txt')).text(), /^[a-f0-9]{32}$/);
  const missing = await fetch(origin + '/nope');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /name="robots" content="noindex"[\s\S]*href="\/"/);
  assert.match(await (await fetch(origin + '/llms.txt')).text(), /3～12 人/);
});
