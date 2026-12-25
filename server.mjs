import http from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { createAdmin, setupMetrics } from './admin.mjs';
import { categories } from './public/topics.mjs';
import { createQuota, visitorOf } from './limits.mjs';
import { addPlayer, check, command, field, GameError, key, newRoom, view } from './game.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const template = readFileSync(join(root, 'public/index.html'), 'utf8');
const [homeHead, homeApp, homeBody] = readFileSync(join(root, 'public/home.html'), 'utf8').split('<!--head-->')[1].split(/<!--(?:app|body)-->/).map(part => part.trim());
const homeWithoutAd = homeBody.replace(/<!--ad-->[\s\S]*?<!--\/ad-->/, '');
const assets = new Map(['home-ad.js', 'app.mjs', 'topics.mjs', 'qr.mjs', 'style.css', 'noodles.jpg', 'og.jpg', 'icon-192.png', 'favicon.ico', 'indexnow.txt'].map(file => [
  '/' + file, readFileSync(join(root, 'public', file))
]));
const types = { mjs: 'text/javascript', js: 'text/javascript', css: 'text/css', jpg: 'image/jpeg', png: 'image/png', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8' };
const etags = new Map([...assets].map(([path, body]) => [path, '"' + createHash('sha1').update(body).digest('hex').slice(0, 16) + '"']));
const styleUrl = '/style.css?v=' + etags.get('/style.css').slice(1, 11);
const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// 可收錄的頁面與最近一次改動內容的日期；改了內文要一起更新日期。
const pages = { '/': '2026-12-24', '/topics': '2026-12-24' };
const topicNotes = {
  '日常小事': '不用出門也有照片可以交，最適合暖身。',
  '吃吃喝喝': '每個人的相簿都有，飯局等上菜的時候就能玩。',
  '出門走走': '旅行回來的聚會選這類，可以順便交換景點。',
  '朋友與家人': '適合認識一段時間的朋友，猜中的人通常也在故事裡。',
  '眼力挑戰': '沒有現成照片就當場拍，給大家五分鐘找。',
  '回憶翻箱': '年底、同學會和生日聚會特別合適，要留多一點時間說故事。'
};
// 題目頁直接用遊戲的題庫輸出；匿名計次沿用首頁那一份。
const topicsPage = readFileSync(join(root, 'public/topics.html'), 'utf8')
  .replace('{{TOPICS}}', () => Object.entries(categories).map(([name, list]) => `<section class="about"><h2>${esc(name)}</h2><p>${esc(topicNotes[name])}</p><ol>${list.map(topic => `<li>${esc(topic)}</li>`).join('')}</ol></section>`).join('\n'))
  .replace('{{STATS}}', () => /<!-- brad-stats -->[\s\S]*<!-- end-stats -->/.exec(template)[0]).replace('{{STYLE}}', styleUrl);

function publicText(path, origin) {
  if (path === '/robots.txt') return ['text/plain; charset=utf-8', `User-agent: *
Allow: /
Disallow: /admin
Disallow: /api/

Sitemap: ${origin}/sitemap.xml
`];
  if (path === '/sitemap.xml') return ['application/xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${Object.entries(pages).map(([page, day]) => `  <url><loc>${origin}${page}</loc><lastmod>${day}</lastmod></url>`).join('\n')}
</urlset>
`];
  if (path === '/llms.txt') return ['text/plain; charset=utf-8', `# 這張誰拍的？

> 免費、免登入的照片聚會遊戲，給 3～12 位朋友。每人依主題交一張自己拍的照片和一句故事，照片匿名出現，大家猜是誰拍的；房主翻開答案後，換照片主人說故事。

## 重點

- 人數：3～12 人，每人一支手機、一張自己拍的照片。
- 流程：房主開桌選主題 → 用 LINE 傳邀請連結 → 每人交照片與一句故事（160 字內）→ 輪流猜主人 → 翻開聽故事。最後一張改成口頭猜故事。
- 主題：開桌時抽三題，題庫六類共 72 題，可重抽或自訂。
- 成績：完賽後可看本局與跨局累計成績，可原桌再玩一局。
- 隱私：照片只在房間內顯示；房間 24 小時到期並連同照片刪除，房主可立即刪除；上傳時縮到長邊 1280px，不含原始檔名與 EXIF；房間頁不提供搜尋引擎收錄。
- 費用：免費，免註冊、免安裝。語言：繁體中文（台灣）。

## 頁面

- [首頁](${origin}/): 介紹、試猜示範、玩法、常見問題、開桌
- [照片題目 72 個](${origin}/topics): 六類題目全文、選題方法、三種玩法

## 作者

- [Brad 又做了個東西](https://portaly.cc/bradmakeitagain): 作者的作品總覽
`];
  return null;
}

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

// 從 JPEG 檔頭讀出寬高；讀不到就不預留位置。
function imageSize(bytes) {
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const size = [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
      return size[0] && size[1] ? size : undefined;
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
}

const GB = 1024 ** 3;
export function createApp({ dbPath = process.env.PHOTO_DB || join(root, 'data/rooms.sqlite'), now = Date.now, adminPassword = process.env.ADMIN_PASSWORD || process.env.ADMIN_TOKEN, minFreeBytes = (Number(process.env.MIN_FREE_GB) || 1) * GB } = {}) {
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
  // 一桌最多 12 張照片、24 小時後刪除。以下上限遠高於一般聚會，用來擋住有人把磁碟塞滿。
  const roomQuota = createQuota(60, 3600000);
  const photoQuota = createQuota(GB, 86400000);
  const makeSpace = () => {
    const disk = statfsSync(dirname(dbPath));
    check(disk.bavail * disk.bsize > minFreeBytes, '伺服器空間不足，暫時不能交照片，請晚點再試。', 507);
  };
  purge();
  const timer = setInterval(() => { purge(); admin.cleanup(); }, 60000).unref();

  const server = http.createServer(async (req, res) => {
    const output = (code, type, data, extra = {}) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra });
      res.end(data);
    };
    const json = (data, code = 200) => output(code, 'application/json; charset=utf-8', JSON.stringify(data));
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      // 連結檢查工具和爬蟲會送 HEAD；Node 會自動略過回應內容。
      const probe = req.method === 'HEAD';
      if (probe && !path.startsWith('/api/')) req.method = 'GET';
      if (path === '/admin' || path === '/admin.mjs' || path.startsWith('/api/admin/')) {
        return await admin.handle({req, res, url, output, json});
      }
      if (req.method === 'GET' && assets.has(path)) {
        // 帶版本號的樣式和圖片可以留著用，程式每次都向伺服器確認。
        const type = types[path.split('.').pop()];
        const keep = path + url.search === styleUrl ? 'public, max-age=31536000, immutable' : type.startsWith('image/') ? 'public, max-age=86400' : 'no-cache';
        const cache = { ETag: etags.get(path), 'Cache-Control': keep };
        if (req.headers['if-none-match'] === etags.get(path)) return output(304, type, '', cache);
        return output(200, type, assets.get(path), cache);
      }
      // Canonical and sitemap URLs use the public site, never the LAN address used for local invites.
      const siteOrigin = new URL(process.env.PUBLIC_ORIGIN || 'http://' + req.headers.host).origin;
      const textFile = req.method === 'GET' ? publicText(path, siteOrigin) : null;
      if (textFile) return output(200, textFile[0], textFile[1], { 'Cache-Control': 'public, max-age=3600' });
      if (req.method === 'GET' && path === '/topics') return output(200, 'text/html; charset=utf-8', topicsPage.replaceAll('{{ORIGIN}}', () => esc(siteOrigin)));
      if (req.method === 'GET' && (path === '/' || /^\/r\/[\w-]+$/.test(path))) {
        const home = path === '/';
        let title = '這張誰拍的？｜免費照片猜謎聚會遊戲，3～12 人免登入';
        let description = '每人交一張自己拍的照片和一句故事，大家猜是誰拍的，翻開再聽主人說故事。3～12 人、免登入、免安裝，用 LINE 傳連結就能玩，照片 24 小時後自動刪除。';
        if (path !== '/') {
          const row = get.get(path.slice(3), now());
          check(row, '這桌已結束或連結已失效。', 404);
          const room = JSON.parse(row.state);
          title = room.topic + '｜這張誰拍的？';
          description = room.players[0].name + ' 邀你玩照片猜主人的遊戲。' + (room.phase === 'lobby' ? '點進來交一張自己拍的照片。' : '這桌已開場。');
        }
        if (!probe && !/bot|crawler|spider|facebookexternalhit|preview/i.test(req.headers['user-agent'] || '')) visit.run();
        const shareOrigin = sharingOrigin(req);
        const origin = shareOrigin || 'http://' + req.headers.host;
        // Only the home page is public; rooms hold private photos and must stay out of search.
        const content = home ? (req.url === '/' ? homeBody : homeWithoutAd) : '';
        const html = template.replace('{{HOME_HEAD}}', () => home ? homeHead : '').replace('{{HOME_BODY}}', () => content)
          .replace('{{APP}}', () => home ? homeApp : '<p>正在打開相簿…</p>').replace('{{STYLE}}', styleUrl)
          .replace('{{ROBOTS}}', home ? 'index,follow,max-image-preview:large' : 'noindex')
          .replace('{{SHARE}}', () => esc(shareOrigin)).replaceAll('{{TITLE}}', () => esc(title)).replaceAll('{{DESCRIPTION}}', () => esc(description))
          .replace('{{IMAGE}}', () => esc(new URL(home ? '/og.jpg' : '/noodles.jpg', origin).href)).replaceAll('{{ORIGIN}}', () => esc(siteOrigin));
        return output(200, 'text/html; charset=utf-8', html, home ? {} : { 'X-Robots-Tag': 'noindex' });
      }
      if (req.method === 'GET' && path === '/api/health') { db.prepare('SELECT id FROM rooms LIMIT 1').get(); return json({ ok: true }); }
      if (req.method === 'GET' && !path.startsWith('/api/')) return output(404, 'text/html; charset=utf-8', '<!doctype html><html lang="zh-Hant-TW"><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>找不到這個頁面｜這張誰拍的？</title><link rel="stylesheet" href="' + styleUrl + '"><main class="guide"><h1>找不到這個頁面</h1><p>連結可能打錯了。</p><p><a class="primary" href="/">回首頁</a></p></main></html>');
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (req.method === 'POST' && path === '/api/rooms') {
        const room = newRoom(body.topic, body.name, now());
        check(roomQuota(visitorOf(req), 1, now()), '這個網路一小時內開了太多桌，請晚點再試。', 429);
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
        const state = view(room, player);
        if (!url.searchParams.has('seen')) return json(state);
        // Phones ask every 1.5 seconds. One that already has this exact state gets a few bytes back.
        const seen = createHash('sha1').update(JSON.stringify(state)).digest('hex').slice(0, 16);
        return json(url.searchParams.get('seen') === seen ? { same: true } : { ...state, seen });
      }
      if (req.method === 'POST' && action === 'join') {
        const joined = addPlayer(room, body.name, body.token);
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
          if (bytes) {
            makeSpace();
            check(photoQuota(visitorOf(req), bytes.length, now()), '這個網路今天交了太多照片，請明天再試。', 429);
            player.size = imageSize(bytes);
          }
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
        return output(err.status || 500, 'text/html; charset=utf-8', '<meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><main><h1>這桌已關閉</h1><p>房間已刪除、過期，或邀請連結有誤。</p><a href="/">回首頁開一桌</a></main>');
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
  const server = createApp().listen(port, host, () => {
    console.log('這張誰拍的？ http://localhost:' + port);
    if (host === '0.0.0.0') for (const nic of Object.values(networkInterfaces()).flat()) {
      if (nic.family === 'IPv4' && !nic.internal) console.log('同 Wi-Fi 試玩 http://' + nic.address + ':' + port);
    }
  });
  // 主機換版時送 SIGTERM：讓進行中的請求存完再結束，最多等 5 秒。資料庫由 server 的 close 事件關閉。
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => server.closeAllConnections(), 5000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
