// 主機換版時會送 SIGTERM。程式不處理的話，容器要等滿 30 秒才被強制關掉，那段時間網站打不開。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

test('a stop signal lets the running request finish and be saved, then exits by itself', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'photo-stop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spare = net.createServer().listen(0, '127.0.0.1');
  await once(spare, 'listening');
  const { port } = spare.address();
  spare.close();
  await once(spare, 'close');

  const dbPath = join(dir, 'rooms.sqlite');
  const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('../server.mjs', import.meta.url))], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PHOTO_DB: dbPath }, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');

  // 100-continue：伺服器回這個，就代表已經開始處理這個請求。
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/rooms', agent: false, headers: { 'Content-Type': 'application/json', Expect: '100-continue' } });
  const answered = once(req, 'response');
  answered.catch(() => {});
  req.flushHeaders();
  await once(req, 'continue');
  req.write('{"topic":"山上的一餐",');

  child.kill('SIGTERM');
  // 等到不再接受新連線，才送出剩下的一半。
  for (let open = true; open;) {
    const probe = net.connect(port, '127.0.0.1');
    open = await Promise.race([once(probe, 'connect').then(() => true), once(probe, 'close').then(() => false)]).catch(() => false);
    probe.destroy();
  }
  req.end('"name":"房主"}');
  const [res] = await answered;
  assert.equal(res.statusCode, 201);
  let body = '';
  for await (const part of res) body += part;

  assert.deepEqual(await exited, [0, null]);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => db.close());
  assert.ok(db.prepare('SELECT id FROM rooms WHERE id = ?').get(JSON.parse(body).id), '中途建立的房間有存下來');
});
