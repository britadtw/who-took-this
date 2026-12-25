import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApp } from '../server.mjs';
import { createQuota, visitorOf } from '../limits.mjs';

const jpeg = readFileSync(new URL('../public/noodles.jpg', import.meta.url)).toString('base64');

async function start(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wtt-limits-'));
  const server = createApp({ dbPath: join(dir, 'rooms.db'), ...options }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(done => server.close(done)); rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port;
  return async (path, body, { token, ip = '203.0.113.1', headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(token && { Authorization: 'Bearer ' + token }), ...headers }
    });
    return { status: res.status, data: await res.json() };
  };
}

test('別人猜錯密碼不會把管理者鎖在外面，換很多位址猜也有上限', async t => {
  const adminPassword = randomBytes(16).toString('hex');
  let clock = Date.now();
  const call = await start(t, { adminPassword, now: () => clock });
  const login = (password, ip) => call('/api/admin/login', { password }, { ip, headers: { 'X-Admin-CSRF': '1' } });
  for (let i = 0; i < 8; i++) assert.equal((await login('wrong', '198.51.100.7')).status, 401);
  assert.equal((await login('wrong', '198.51.100.7')).status, 429);
  assert.equal((await login(adminPassword, '203.0.113.9')).status, 200);
  const many = await Promise.all(Array.from({ length: 120 }, (_, i) => login('wrong', '192.0.2.' + i)));
  assert.equal(many.filter(r => r.status === 401).length, 92);
  clock += 600001;
  assert.equal((await login(adminPassword, '198.51.100.7')).status, 200);
});

test('加入的回應遺失後再按一次，會接回同一個座位', async t => {
  const call = await start(t);
  const { data: room } = await call('/api/rooms', { topic: '晚餐', name: '房主' });
  const path = '/api/rooms/' + room.id, token = randomBytes(24).toString('base64url');
  assert.equal((await call(path + '/join', { name: '小安', token })).status, 200);
  assert.equal((await call(path + '/join', { name: '小安', token })).data.token, token);
  assert.equal((await call(path + '/join', { name: '小安', token: randomBytes(24).toString('base64url') })).status, 409);
  assert.equal((await call(path + '/join', { name: '阿哲', token: 'short' })).status, 400);
  assert.deepEqual((await call(path, undefined, { token })).data.players.map(p => p.name), ['房主', '小安']);
  for (const who of [undefined, token]) assert.equal((await call(path + '/delete', {}, { token: who })).status, 403);
  assert.equal((await call(path, undefined, { token })).status, 200);
});

test('猜照片時附上照片寬高，收照片時不透露', async t => {
  const call = await start(t);
  const { data: room } = await call('/api/rooms', { topic: '晚餐', name: '房主' });
  const path = '/api/rooms/' + room.id, tokens = [room.token];
  for (const name of ['小安', '阿哲']) tokens.push((await call(path + '/join', { name })).data.token);
  for (const token of tokens) assert.equal((await call(path + '/photo', { story: '泡麵', image: jpeg }, { token })).status, 200);
  assert.equal((await call(path, undefined, { token: room.token })).data.size, undefined);
  const { data } = await call(path + '/start', {}, { token: room.token });
  assert.equal(data.phase, 'guess');
  assert.ok(data.size[0] > 200 && data.size[1] > 200, String(data.size));
});

test('開桌和照片都有上限，不影響別的網路', async t => {
  const call = await start(t);
  const open = ip => call('/api/rooms', { topic: '晚餐', name: '房主' }, { ip });
  const all = await Promise.all(Array.from({ length: 62 }, () => open('203.0.113.5')));
  assert.equal(all.filter(r => r.status === 201).length, 60);
  assert.equal((await open('203.0.113.6')).status, 201);

  const take = createQuota(100, 1000);
  assert.deepEqual([take('a', 60, 0), take('a', 60, 1), take('b', 60, 1), take('a', 40, 2), take('a', 60, 1001)], [true, false, true, true, true]);
  const from = ip => visitorOf({ headers: { 'cf-connecting-ip': ip }, socket: {} });
  assert.equal(from('2001:db8:1:2::1'), from('2001:db8:1:2:ffff::9'));
  assert.notEqual(from('2001:db8:1:2::1'), from('2001:db8:1:3::1'));
});

test('磁碟快滿時不收照片，房間照常使用', async t => {
  const call = await start(t, { minFreeBytes: Infinity });
  const { data: room } = await call('/api/rooms', { topic: '晚餐', name: '房主' });
  const sent = await call('/api/rooms/' + room.id + '/photo', { story: '泡麵', image: jpeg }, { token: room.token });
  assert.equal(sent.status, 507);
  assert.match(sent.data.error, /空間不足/);
  assert.equal((await call('/api/rooms/' + room.id, undefined, { token: room.token })).data.players[0].ready, false);
});

test('房間沒有變化時只回一小段，一有變化就給完整內容', async t => {
  const call = await start(t);
  const { data: room } = await call('/api/rooms', { topic: '晚餐', name: '房主' });
  const path = '/api/rooms/' + room.id, host = { token: room.token };
  const { data: first } = await call(path + '?seen=', undefined, host);
  assert.match(first.seen, /^[0-9a-f]{16}$/);
  assert.deepEqual((await call(path + '?seen=' + first.seen, undefined, host)).data, { same: true });
  const { data: guest } = await call(path + '/join', { name: '小安' });
  const { data: next } = await call(path + '?seen=' + first.seen, undefined, host);
  assert.deepEqual(next.players.map(p => p.name), ['房主', '小安']);
  const other = (await call(path + '?seen=' + next.seen, undefined, { token: guest.token })).data;
  assert.equal(other.host, false, '別人的畫面不會被當成一樣');
  assert.equal((await call(path + '?seen=' + next.seen)).data.me, undefined, '沒有身分的人也拿到自己該看的內容');
  assert.equal((await call(path, undefined, host)).data.seen, undefined, '還開著舊版頁面的人照常使用');
});
