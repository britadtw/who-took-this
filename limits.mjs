import { isIPv6 } from 'node:net';

// 同一個訪客＝一個 IPv4，或一個 IPv6 /64（一戶人家可以用裡面的每一個位址）。
function network(address) {
  const ip = String(address || '').trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1];
  if (!isIPv6(ip)) return ip || 'unknown';
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':');
}
// 正式站在 Cloudflare 後面，伺服器看到的連線全部來自同一台反向代理。
export function visitorOf(req) {
  const forwarded = process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']?.split(',')[0];
  return network(req.headers['cf-connecting-ip'] || forwarded || req.socket.remoteAddress);
}
// 每個訪客在一段時間內可以用多少；超過時不計入，回傳 false。
export function createQuota(limit, windowMs) {
  const used = new Map();
  let endsAt = 0;
  return (visitor, amount, now) => {
    if (now >= endsAt) { used.clear(); endsAt = now + windowMs; }
    const total = (used.get(visitor) || 0) + amount;
    if (total > limit) return false;
    used.set(visitor, total);
    return true;
  };
}
