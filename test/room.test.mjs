import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server.mjs';
import { newRoom, addPlayer } from '../game.mjs';

test('name and capacity checks', () => {
  const room = newRoom('山上的一餐', '房主', 100);
  assert.throws(() => addPlayer(room, ' 房主 '), /暱稱/);
  for (let n = 1; n < 12; n++) addPlayer(room, '朋友' + n);
  assert.throws(() => addPlayer(room, '晚到'), /12/);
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
  assert.equal((await api('/start', {}, tokens[2])).status, 403);
  assert.equal((await api('/start', {}, tokens[0])).data.total, 3);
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
      for (const token of tokens) assert.equal((await api('/vote', {index, choice: ids[author]}, token)).status, 200);
      assert.equal((await api('/vote', {index, choice: ids[author]}, tokens[3])).data.count, 4);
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
  assert.equal((await api('/delete', {}, tokens[1])).status, 403);
  assert.equal((await api('/delete', {}, tokens[0])).status, 200);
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
