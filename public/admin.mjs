const $ = s => document.querySelector(s);
const phases = {lobby:'收照片',guess:'猜題',reveal:'揭曉',done:'完賽'};
const date = new Intl.DateTimeFormat('zh-TW',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Taipei'});
let page = 1, version = 0;
let filters = new URLSearchParams();
function gate() {
  version++;
  $('#dashboard').hidden = true;
  $('#gate').hidden = false;
  $('#rooms').replaceChildren();
  $('#error').textContent = '';
}
async function api(path, method = 'GET', data) {
  const res = await fetch('/api/admin/' + path, {method,cache:'no-store',headers: {'Content-Type':'application/json','X-Admin-CSRF':'1'},body:JSON.stringify(data)});
  if (!res.ok) {
    if (res.status === 401) gate();
    throw new Error((await res.json()).error);
  }
  return path === 'backup' ? res.blob() : res.json();
}
function row(values) {
  const tr = document.createElement('tr');
  for (const value of values) {
    const td = tr.insertCell();
    if (value instanceof Node) td.append(value);
    else td.textContent = value;
  }
  return tr;
}
async function refresh() {
  const rev = ++version;
  const [overview,list] = await Promise.all([api('overview'),api('rooms?' + filters + '&page=' + page)]);
  if (rev !== version) return;
  if (!list.rows.length && page > 1) { page = Math.max(1,Math.ceil(list.total/25)); return refresh(); }
  $('#gate').hidden = true; $('#dashboard').hidden = false; $('#serviceError').textContent = '';
  $('#live').textContent = `現存 ${overview.rooms} 桌，猜題與揭曉中 ${overview.playing} 桌。近 30 秒有 ${overview.online} 位玩家在 ${overview.occupied} 桌連線。`;
  $('#health').textContent = `${overview.playing || overview.online ? '建議等玩家離桌後再部署。' : '目前沒有觀察到玩家在線或遊戲進行中。'}　SQLite ${(overview.bytes/1048576).toFixed(1)} MB，程序記憶體 ${Math.round(overview.rss/1048576)} MB。`;
  const t = overview.totals;
  $('#totals').textContent = `${t.visits} 次頁面瀏覽　／　${t.created} 桌建立　／　${t.started} 桌開場　／　${t.finished} 桌完賽`;
  $('#days').replaceChildren(...overview.days.map(d=>row([d.day,d.visits,d.created,d.started,d.finished])));
  $('#rooms').replaceChildren(...list.rows.map(r => {
    const remove = document.createElement('button');
    remove.textContent = '刪除'; remove.dataset.id = r.id; remove.dataset.topic = r.topic;
    const label = document.createElement('div');
    const roomId = document.createElement('small'); roomId.textContent = r.id;
    label.append(r.topic,document.createElement('br'),roomId);
    return row([label, phases[r.phase] + (['guess','reveal'].includes(r.phase) ? ' · 第 ' + r.round + ' 張' : ''),r.players + ' 人／' + r.photos + ' 張',date.format(r.expires),remove]);
  }));
  $('#page').textContent = list.total ? `第 ${page}／${Math.ceil(list.total/25)} 頁，共 ${list.total} 桌` : '沒有符合的房間';
  $('#prev').disabled = page === 1; $('#next').disabled = page*25 >= list.total;
}
function run(fn) { return fn().catch(e => { ($('#gate').hidden ? $('#serviceError') : $('#error')).textContent = e.message; }); }
$('#login').onsubmit = e => {
  e.preventDefault();
  run(async () => { await api('login','POST',{password:e.target.elements.password.value}); e.target.reset(); await refresh(); });
};
$('#logout').onclick = () => run(async () => { await api('logout','POST'); gate(); });
$('#refresh').onclick = () => run(refresh);
$('#filter').onsubmit = e => { e.preventDefault(); filters = new URLSearchParams(new FormData(e.target)); page=1; run(refresh); };
$('#prev').onclick = () => { page--; run(refresh); };
$('#next').onclick = () => { page++; run(refresh); };
$('#rooms').onclick = e => {
  const b = e.target.closest('button[data-id]');
  if (b && confirm('刪除「' + b.dataset.topic + '」和這桌全部照片？')) run(async () => { await api('rooms/'+b.dataset.id,'DELETE'); await refresh(); });
};
$('#cleanup').onclick = () => run(async () => {
  const {count} = await api('cleanup','POST',{});
  if (!count) { $('#status').textContent = '沒有需要清理的房間。'; return; }
  if (!confirm('目前有 ' + count + ' 桌符合條件。確定清理執行時所有已完賽或過期的房間及照片？')) return;
  const {deleted} = await api('cleanup','POST',{confirm:true});
  $('#status').textContent = '已清理 ' + deleted + ' 桌。'; await refresh();
});
$('#backup').onclick = () => run(async () => {
  if (!confirm('下載含有私人照片、故事與玩家憑證的完整快照？')) return;
  const url = URL.createObjectURL(await api('backup','POST'));
  const a = document.createElement('a'); a.href=url; a.download='who-took-this.sqlite'; a.click();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
});
refresh().catch(e => { if ($('#gate').hidden) $('#serviceError').textContent = e.message; });
setInterval(()=>{ if (!document.hidden && !$('#dashboard').hidden) run(refresh); },15000);
