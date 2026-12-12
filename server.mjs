import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { createAdmin, setupMetrics } from './admin.mjs';
import { addPlayer, check, command, field, GameError, key, newRoom, view } from './game.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const template = readFileSync(join(root, 'public/index.html'), 'utf8');
const assets = new Map(['app.mjs', 'topics.mjs', 'qr.mjs', 'style.css', 'noodles.jpg'].map(file => [
  '/' + file, readFileSync(join(root, 'public', file))
]));
const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function sharingOrigin(req) {
  if (process.env.PUBLIC_ORIGIN) return new URL(process.env.PUBLIC_ORIGIN).origin;
  if (process.env.PHOTO_LAN_DISCOVERY === '0') return '';
  const source = new URL('http://' + req.headers.host);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)) return '';
  const interfaces = networkInterfaces();
  const addresses = [...(interfaces.en0 || []), ...Object.values(interfaces).flat()];
  const lan = addresses.find(n => n.family === 'IPv4' && !n.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address));
  if (lan && process.env.HOST !== '127.0.0.1') source.hostname = lan.address;
  return source.origin;
}

async function readBody(req) {
  check(req.headers['content-type']?.split(';')[0] === 'application/json', '請使用 JSON。', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 1600000, '照片太大，請換一張試試。', 413);
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* Invalid body */ }
  check(value && typeof value === 'object' && !Array.isArray(value), '無法讀取表單。', 400);
  return value;
}

function imageBytes(value) {
  check(typeof value === 'string' && value.length <= 1500000, '照片太大或未選照片。', 400);
  const bytes = Buffer.from(value, 'base64');
  check(bytes.length > 4 && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9, '請選擇可讀取的照片。', 400);
  return bytes;
}

export function createApp({ dbPath = process.env.PHOTO_DB || join(root, 'data/rooms.sqlite'), now = Date.now, adminPassword = process.env.ADMIN_PASSWORD || process.env.ADMIN_TOKEN } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS room_expiry ON rooms(expires);
    CREATE TABLE IF NOT EXISTS photos (
      room TEXT REFERENCES rooms(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, image BLOB NOT NULL, PRIMARY KEY(room, owner)
    );
  `);
  const get = db.prepare('SELECT state FROM rooms WHERE id = ? AND expires > ?');
  const save = db.prepare('UPDATE rooms SET state = ? WHERE id = ?');
  const purge = () => db.prepare('DELETE FROM rooms WHERE expires <= ?').run(now());
  const visit = setupMetrics(db);
  const admin = createAdmin({db, now, readBody, password: adminPassword});
  purge();
  const timer = setInterval(() => { purge(); admin.cleanup(); }, 60000).unref();

  const server = http.createServer(async (req, res) => {
    const output = (code, type, data) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(data);
    };
    const json = (data, code = 200) => output(code, 'application/json; charset=utf-8', JSON.stringify(data));
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      if (path === '/admin' || path === '/admin.mjs' || path.startsWith('/api/admin/')) {
        return await admin.handle({req, res, url, output, json});
      }
      if (req.method === 'GET' && assets.has(path)) {
        const type = path.endsWith('jpg') ? 'image/jpeg' : path.endsWith('css') ? 'text/css' : 'text/javascript';
        return output(200, type, assets.get(path));
      }
      if (req.method === 'GET' && (path === '/' || /^\/r\/[\w-]+$/.test(path))) {
        let title = '這張誰拍的？';
        let description = '每人帶一張照片，猜完換你說故事。';
        if (path !== '/') {
          const row = get.get(path.slice(3), now());
          check(row, '這桌已結束或連結已失效。', 404);
          const room = JSON.parse(row.state);
          title = room.topic + '｜這張誰拍的？';
          description = room.players[0].name + ' 邀你玩照片猜主人的遊戲。' + (room.phase === 'lobby' ? '點進來交一張自己拍的照片。' : '這桌已開場。');
        }
        if (!/bot|crawler|spider|facebookexternalhit|preview/i.test(req.headers['user-agent'] || '')) visit.run();
        const shareOrigin = sharingOrigin(req);
        const origin = shareOrigin || 'http://' + req.headers.host;
        return output(200, 'text/html; charset=utf-8', template.replace('{{SHARE}}', () => esc(shareOrigin)).replaceAll('{{TITLE}}', () => esc(title)).replace('{{DESCRIPTION}}', () => esc(description)).replace('{{IMAGE}}', () => esc(new URL('/noodles.jpg', origin).href)));
      }
      if (req.method === 'GET' && path === '/api/health') { db.prepare('SELECT id FROM rooms LIMIT 1').get(); return json({ ok: true }); }
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (req.method === 'POST' && path === '/api/rooms') {
        const room = newRoom(body.topic, body.name, now());
        const id = key().slice(0, 16);
        db.prepare('INSERT INTO rooms VALUES (?, ?, ?)').run(id, room.expires, JSON.stringify(room));
        return json({ id, token: room.players[0].token }, 201);
      }
      const match = /^\/api\/rooms\/([\w-]+)(?:\/(join|photo|start|vote|reveal|next|replay|kick|delete|image)(?:\/(mine|\d+))?)?$/.exec(path);
      check(match, '找不到頁面。', 404);
      const [, id, action, index] = match;
      const row = get.get(id, now());
      check(row, '這桌已結束或連結已失效。', 404);
      const room = JSON.parse(row.state);
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      const player = room.players.find(p => p.token === token);
      if (req.method === 'GET' && !action) {
        if (player && room.phase !== 'done') admin.presence(id, player.id);
        return json(view(room, player));
      }
      if (req.method === 'POST' && action === 'join') {
        const joined = addPlayer(room, body.name);
        save.run(JSON.stringify(room), id);
        return json({ token: joined.token });
      }
      check(player, '請先加入這一桌。', 403);
      if (req.method === 'GET' && action === 'image') {
        check((url.searchParams.get('game') ?? '1') === String(room.game ?? 1), '已經換局。', 409);
        const mine = room.phase === 'lobby' && index === 'mine' && player.ready;
        const active = ['guess', 'reveal'].includes(room.phase) && index === String(room.index);
        check(mine || active, '這張照片尚未開放。', 404);
        const photo = db.prepare('SELECT image FROM photos WHERE room = ? AND owner = ?').get(id, mine ? player.id : room.order[room.index]);
        return output(200, 'image/jpeg', photo.image);
      }
      check(req.method === 'POST' && action && !index, '找不到這個操作。', 404);
      check((body.game ?? 1) === (room.game ?? 1), '房間已換局，請重新整理後再操作。');
      if (action === 'delete') {
        check(player === room.players[0], '只有房主能刪除。', 403);
        db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
        return json({ deleted: true });
      }
      if (action === 'photo' || action === 'replay' || action === 'kick') {
        let bytes;
        if (action === 'replay' || action === 'kick') {
          command(room, player, action, body);
        } else {
          check(room.phase === 'lobby', '這桌已開場，交件已截止。');
          player.story = field(body.story, 160, '故事');
          bytes = body.image === undefined && player.ready ? null : imageBytes(body.image);
          player.ready = true;
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          if (action === 'replay') db.prepare('DELETE FROM photos WHERE room = ?').run(id);
          if (action === 'kick') db.prepare('DELETE FROM photos WHERE room = ? AND owner = ?').run(id, body.playerId);
          if (bytes) db.prepare('INSERT OR REPLACE INTO photos VALUES (?, ?, ?)').run(id, player.id, bytes);
          save.run(JSON.stringify(room), id);
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      } else {
        command(room, player, action, body);
        save.run(JSON.stringify(room), id);
      }
      json(view(room, player));
    } catch (err) {
      if (res.headersSent || res.destroyed) return;
      if (!(err instanceof GameError)) console.error(err.message);
      if (req.method === 'GET' && req.url.startsWith('/r/')) {
        return output(err.status || 500, 'text/html; charset=utf-8', '<meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><main><h1>這桌已關閉</h1><p>房間已刪除、過期，或邀請連結有誤。</p><a href="/">回首頁開一桌</a></main>');
      }
      json({ error: err instanceof GameError ? err.message : '暫時無法完成，請再試一次。' }, err.status || 500);
    }
  });
  server.on('close', () => { clearInterval(timer); db.close(); });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3237);
  const host = process.env.HOST || '0.0.0.0';
  createApp().listen(port, host, () => {
    console.log('這張誰拍的？ http://localhost:' + port);
    if (host === '0.0.0.0') for (const nic of Object.values(networkInterfaces()).flat()) {
      if (nic.family === 'IPv4' && !nic.internal) console.log('同 Wi-Fi 試玩 http://' + nic.address + ':' + port);
    }
  });
}
