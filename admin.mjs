import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { check, GameError } from './game.mjs';
import { visitorOf } from './limits.mjs';

const files = new Map(['/admin', '/admin.mjs'].map(path => [path, readFileSync(new URL('./public/' + (path === '/admin' ? 'admin.html' : 'admin.mjs'), import.meta.url))]));
const digest = text => createHash('sha256').update(text).digest();
const stages = ['created','started','finished','visits'];

// Store only daily counts so a deleted room leaves no identifiers or player content in analytics.
export function setupMetrics(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily (
    day TEXT PRIMARY KEY, created INTEGER NOT NULL DEFAULT 0, started INTEGER NOT NULL DEFAULT 0,
    finished INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0
  )`);
  const day = "strftime('%Y-%m-%d','now','+8 hours')";
  const changes = [
    ['created','INSERT',''],
    ['started','UPDATE OF state',"WHEN json_extract(OLD.state,'$.phase') = 'lobby' AND json_extract(NEW.state,'$.phase') = 'guess'"],
    ['finished','UPDATE OF state',"WHEN json_extract(OLD.state,'$.phase') != 'done' AND json_extract(NEW.state,'$.phase') = 'done'"]
  ];
  for (const [column, operation, when] of changes) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS count_${column} AFTER ${operation} ON rooms ${when} BEGIN
      INSERT INTO daily(day,${column}) VALUES (${day},1)
      ON CONFLICT(day) DO UPDATE SET ${column}=${column}+1; END`);
  }
  return db.prepare(`INSERT INTO daily(day,visits) VALUES (${day},1) ON CONFLICT(day) DO UPDATE SET visits=visits+1`);
}

export function createAdmin({ db, password, now, readBody }) {
  const secret = password?.trim();
  const passwordHash = secret && digest(secret);
  const sessions = new Map(), failures = new Map(), lastSeen = new Map();
  const everyone = { count: 0, until: 0 }; // 換很多位址猜密碼時，全部加起來也有上限
  const prune = (map, time) => {
    for (const [key, entry] of map) if (entry.until <= time) map.delete(key);
  };
  function cleanup() {
    for (const map of [sessions, failures, lastSeen]) prune(map, now());
  }
  function presence(room, player) {
    if (secret) lastSeen.set(room + ':' + player, { room, until: now() + 30000 });
  }
  function overview() {
    cleanup();
    const rows = db.prepare("SELECT id, json_extract(state,'$.phase') AS phase FROM rooms WHERE expires > ?").all(now());
    const open = new Set(rows.filter(r => r.phase !== 'done').map(r => r.id));
    const online = [...lastSeen.values()].filter(entry => open.has(entry.room));
    const days = db.prepare("SELECT * FROM daily WHERE day >= date('now','+8 hours','-13 days') ORDER BY day DESC").all();
    return {
      online: online.length, occupied: new Set(online.map(entry => entry.room)).size,
      playing: rows.filter(r => ['guess','reveal'].includes(r.phase)).length, rooms: rows.length,
      bytes: db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').get().bytes,
      rss: process.memoryUsage().rss, days,
      totals: Object.fromEntries(stages.map(k => [k, days.reduce((sum, d) => sum + d[k], 0)]))
    };
  }
  function list(search) {
    const phase = search.get('phase') || '';
    check(['', 'lobby','guess','reveal','done'].includes(phase), '房況篩選無效。', 400);
    const query = (search.get('q') || '').trim().slice(0,100);
    const page = Number(search.get('page') || 1);
    check(Number.isSafeInteger(page) && page > 0 && page <= 100000, '頁碼無效。', 400);
    const where = `WHERE expires > ? AND (?='' OR json_extract(state,'$.phase')=?)
      AND (?='' OR instr(json_extract(state,'$.topic'),?) OR instr(id,?))`;
    const args = [now(),phase,phase,query,query,query];
    const total = db.prepare('SELECT COUNT(*) AS n FROM rooms ' + where).get(...args).n;
    const rows = db.prepare(`SELECT id,expires,json_extract(state,'$.topic') AS topic,
      json_extract(state,'$.phase') AS phase,json_array_length(state,'$.players') AS players,
      json_extract(state,'$.index')+1 AS round,
      (SELECT COUNT(*) FROM photos WHERE room=rooms.id) AS photos
      FROM rooms ${where} ORDER BY expires DESC,id LIMIT 25 OFFSET ?`).all(...args,(page-1)*25);
    return { rows,total,page };
  }
  async function handle({ req, res, url, output, json }) {
    check(secret, '找不到頁面。', 404);
    const path = url.pathname;
    if (req.method === 'GET' && files.has(path)) return output(200, path === '/admin' ? 'text/html; charset=utf-8' : 'text/javascript', files.get(path), path === '/admin' ? { 'X-Robots-Tag': 'noindex, nofollow' } : {});
    const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('wtt_admin='))?.slice(10);
    if (req.method !== 'GET') check(req.headers['x-admin-csrf'] === '1','請從後台執行操作。',403);
    const secure = req.socket.encrypted || req.headers['x-forwarded-proto']?.split(',')[0].trim() === 'https' ? '; Secure' : '';
    const setCookie = (value, seconds) => res.setHeader('Set-Cookie', `wtt_admin=${value}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`);
    if (req.method === 'POST' && path === '/api/admin/login') {
      const {password: input} = await readBody(req);
      const ip = visitorOf(req);
      const record = failures.get(ip);
      const active = record && record.until > now();
      if (everyone.until <= now()) Object.assign(everyone, { count: 0, until: now() + 600000 });
      check((!active || record.count < 8) && everyone.count < 100, '登入次數過多，請十分鐘後再試。',429);
      if (typeof input !== 'string' || !timingSafeEqual(passwordHash,digest(input))) {
        everyone.count++;
        failures.set(ip, {count: active ? record.count + 1 : 1, until: active ? record.until : now() + 600000});
        throw new GameError(401,'管理密碼錯誤。');
      }
      failures.delete(ip);
      const token = randomBytes(32).toString('base64url');
      sessions.delete(cookie);
      sessions.set(token, { until: now() + 43200000 });
      setCookie(token,43200);
      return json({ ok: true });
    }
    check(sessions.get(cookie)?.until > now(), '請登入管理後台。',401);
    if (req.method === 'POST' && path === '/api/admin/logout') {
      sessions.delete(cookie); setCookie('',0); return json({ok:true});
    }
    if (req.method === 'GET' && path === '/api/admin/overview') return json(overview());
    if (req.method === 'GET' && path === '/api/admin/rooms') return json(list(url.searchParams));
    if (req.method === 'POST' && path === '/api/admin/cleanup') {
      const {confirm} = await readBody(req);
      const condition = "expires <= ? OR json_extract(state,'$.phase')='done'";
      if (confirm !== true) return json(db.prepare('SELECT COUNT(*) AS count FROM rooms WHERE '+condition).get(now()));
      return json({deleted: db.prepare('DELETE FROM rooms WHERE '+condition).run(now()).changes});
    }
    const room = /^\/api\/admin\/rooms\/([\w-]+)$/.exec(path);
    if (req.method === 'DELETE' && room) {
      check(db.prepare('DELETE FROM rooms WHERE id=?').run(room[1]).changes, '找不到這桌。',404);
      return json({ok:true});
    }
    if (req.method === 'POST' && path === '/api/admin/backup') {
      const dir = mkdtempSync(join(tmpdir(),'wtt-snapshot-'));
      try {
        const file = join(dir,'rooms.sqlite');
        db.prepare('DELETE FROM rooms WHERE expires<=?').run(now());
        db.prepare('VACUUM INTO ?').run(file);
        res.writeHead(200, {'Cache-Control':'no-store','Content-Type':'application/octet-stream',
          'Content-Disposition':'attachment; filename="who-took-this.sqlite"'});
        await pipeline(createReadStream(file),res);
      } finally { rmSync(dir,{force:true,recursive:true}); }
      return;
    }
    throw new GameError(404,'找不到頁面。');
  }
  return { handle, cleanup, presence };
}
