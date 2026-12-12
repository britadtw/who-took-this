import { allTopics, categories, drawTopics } from './topics.mjs';

const $ = s => document.querySelector(s);
const app = $('#app');
const sheet = $('#sheet');
const id = location.pathname.split('/')[2];
const base = '/api/rooms' + (id ? '/' + id : '');
const escape = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const tokenKey = 'snapshot:room:' + id;
let token = localStorage.getItem(tokenKey);
const recovery = new URLSearchParams(location.hash.slice(1)).get('player');
if (id && recovery) {
  token = recovery;
  localStorage.setItem(tokenKey, token);
  history.replaceState(null, '', location.pathname);
}
let state, screen, busy = false, syncing = false, serial = 0;
let pendingImage, preparing = false, pickVersion = 0, noticeTimer;
let imageKey, imageUrl, imageTask;
let suggestedTopics = [];
let shownTopics = [];

function notify(message) {
  clearTimeout(noticeTimer);
  $('#notice').textContent = message;
  noticeTimer = setTimeout(() => { $('#notice').textContent = ''; }, 5000);
}
function modal(content) {
  $('#sheetContent').innerHTML = content;
  if (!sheet.open) sheet.showModal();
}
function button(label, action, cls = '') {
  return '<button type="button" class="' + cls + '" data-action="' + action + '">' + label + '</button>';
}
async function request(path, body, raw = false) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body), headers, cache: 'no-store' });
  if (!res.ok) {
    const msg = await res.json().catch(() => ({}));
    throw Object.assign(new Error(msg.error || '連線中斷，請再試一次。'), { status: res.status });
  }
  return raw ? res.blob() : res.json();
}
function home() {
  app.innerHTML = `<section class="hero"><div class="intro"><p class="eyebrow">給 3–12 人的照片猜謎</p>
  <h1>這張<br><em>誰拍的？</em></h1><p class="lead">從相簿挑一張照片，讓朋友猜猜主人。<br>翻開照片，換你講那天的故事。</p>
  ${button('開一桌 <span>↗</span>', 'create', 'primary big')}
  <p class="note">免登入 · 用 LINE 邀朋友一起玩</p></div>
  <article class="print sample"><img src="/noodles.jpg" alt="山邊便利商店的窗台上，放著一碗剛泡好的麵"><div class="caption" id="sample"></div></article></section>`;
  demo();
}
function demo(choice) {
  $('#sample').innerHTML = choice ? `<p class="eyebrow">${choice === '小安' ? '猜中了' : '揭曉'} · 示範故事</p>
    <h2>小安拍的。</h2><p>「鞋子濕透了，但大家都說這是今年最好吃的一餐。」</p>${button('再猜一次 ↺','demo','link')}`
    : `<p class="eyebrow">試猜一張</p><h2>誰拍了這碗泡麵？</h2><div class="choices">${['阿哲','小安','阿布'].map(n => '<button data-demo="' + n + '">' + n + '</button>').join('')}</div>`;
}
function nameField() {
  return '<label>你的暱稱<input name="name" maxlength="18" required autocomplete="nickname" value="' + escape(localStorage.getItem('snapshot:name')) + '"></label>';
}
function topicForm(replay = false) {
  const groups = Object.entries(categories).map(([category, topics]) =>
    `<optgroup label="${category}">${topics.map(topic => `<option>${escape(topic)}</option>`).join('')}</optgroup>`
  ).join('');
  modal(`<h2>${replay ? '原班人馬再玩一局' : '開一桌'}</h2>
    <form id="${replay ? 'replayForm' : 'createForm'}">
    <div class="topic-heading"><strong>這局抽到的題目</strong>${button('換三題 ↻','shuffle','link')}</div>
    <div id="suggestions" class="topic-suggestions"></div>
    <label class="bank-label">從 ${allTopics.length} 題裡挑<select id="bank"><option value="">依分類挑題目</option>${groups}</select></label>
    <label>這局的主題（可自己改）<input name="topic" maxlength="50" required></label>
    ${replay ? '<p class="note">原桌的朋友會自動進入新局，上一局的照片、故事和分數會清除。</p>' : nameField()}
    <button class="primary">${replay ? '用這題開始下一局' : '建立房間'}</button><p class="formError" role="alert"></p></form>`);
  shownTopics = [];
  shuffleTopics();
}
function selectTopic(topic) {
  $('#sheetContent input[name=topic]').value = topic;
  $('#bank').value = allTopics.includes(topic) ? topic : '';
  for (const chip of $('#suggestions').children) chip.setAttribute('aria-pressed', String(chip.dataset.topic === topic));
}
function shuffleTopics() {
  const history = $('#replayForm') ? state.pastTopics : [];
  const pool = allTopics.filter(topic => topic !== state?.topic);
  if (pool.length - shownTopics.length < 3) shownTopics = suggestedTopics;
  const fresh = pool.filter(topic => !history.includes(topic));
  const picks = drawTopics(fresh, shownTopics);
  suggestedTopics = picks.concat(drawTopics(pool, [...shownTopics, ...picks], 3 - picks.length));
  shownTopics = shownTopics.concat(suggestedTopics);
  $('#suggestions').innerHTML = suggestedTopics.map(topic =>
    `<button type="button" data-topic="${escape(topic)}">${escape(topic)}</button>`
  ).join('');
  selectTopic(suggestedTopics[0]);
}
function heading() {
  return '<h1 class="room-title">' + escape(state.topic) + '</h1>';
}
function lobby() {
  const ready = state.players.filter(p => p.ready).length;
  if (screen !== 'lobby') {
    app.innerHTML = `<div class="room-head"><div><p class="eyebrow">第 ${state.game} 局 · 收照片中</p>${heading()}</div>${button('邀朋友 ↗','share')}</div>
    <div class="columns"><section class="panel"><h2>挑一張你拍的</h2><form id="photoForm">
    <label class="picker"><img id="preview" alt="你選的照片" hidden><span id="fileLabel">＋ 從相簿選照片</span>
    <input id="file" type="file" accept="image/*" aria-label="從相簿選照片"></label>
    <label>按快門時發生了什麼？<textarea name="story" rows="2" maxlength="160" required placeholder="留一句話，揭曉才會出現。">${escape(state.story)}</textarea></label>
    <p class="note">選一張願意給這桌朋友看的照片。房間會在開桌 24 小時後清除。</p>
    <button class="primary" id="submitPhoto">交出這張</button><p class="formError" role="alert"></p></form></section>
    <aside class="panel"><h2 id="progress"></h2><ul id="roster"></ul><div id="hostControls"></div></aside></div>`;
    if (state.players.find(p => p.id === state.me).ready) loadImage('mine', '#preview');
  }
  $('#progress').textContent = ready + ' 張已交件';
  $('#roster').innerHTML = state.players.map(p => '<li>' + escape(p.name) + (p.id === state.me ? '（你）' : '') + '<small>' + (p.ready ? '已交件 ✓' : '選照片中') + '</small></li>').join('');
  const mine = state.players.find(p => p.id === state.me);
  $('#submitPhoto').textContent = mine.ready ? '更新交件' : '交出這張';
  $('#hostControls').innerHTML = state.host ? `<button class="primary" data-action="start" ${ready < 3 ? 'disabled' : ''}>用這 ${ready} 張開場</button><p class="note">至少三張就能開始。沒交件的朋友也能猜。</p>${button('保存房主管理連結','backup','link')} · ${button('刪除房間','delete','link')}` : '<p class="note">房主開場後，第一張照片會自動出現。</p>';
}
async function loadImage(key, selector) {
  const roundKey = state.game + '/' + key;
  if (imageKey !== roundKey || !imageTask) {
    imageKey = roundKey;
    URL.revokeObjectURL(imageUrl || '');
    imageUrl = null;
    imageTask = request(base + '/image/' + key + '?game=' + state.game, undefined, true);
  }
  try {
    const version = pickVersion;
    const blob = await imageTask;
    if (roundKey !== imageKey || !$(selector) || (key === 'mine' && (pendingImage || version !== pickVersion))) return;
    imageUrl ??= URL.createObjectURL(blob);
    $(selector).src = imageUrl;
    $(selector).hidden = false;
  } catch {
    if (roundKey === imageKey) {
      imageTask = null;
      notify('照片讀取失敗，請點此頁的重試按鈕或重新整理。');
      if ($('#photoRetry')) $('#photoRetry').hidden = false;
    }
  }
}
function round() {
  const s = state;
  const revealed = s.phase === 'reveal';
  const panel = revealed ? `<p class="eyebrow">照片揭曉</p><h2>${escape(s.author)} 拍的。</h2><blockquote>${escape(s.story)}</blockquote>
    <p class="note">${s.last || s.own || !s.choice ? '把手機放低，聽聽照片後面的故事。' : s.correct ? '你猜中了！' : '你猜的是' + escape(s.players.find(p => p.id === s.choice)?.name) + '。'}</p>`
    : s.last ? '<p class="eyebrow">壓軸故事</p><h2>按快門前，發生了什麼？</h2><p>把你的猜想說給桌上的朋友聽。</p>'
    : s.own ? '<p class="eyebrow">這輪你是照片主人</p><h2>先保密，等朋友猜。</h2>' + button(s.choice ? '已準備好 ✓' : '我準備好了', 'ready')
    : `<p class="eyebrow">猜照片主人</p><h2>你猜是誰拍的？</h2><div class="choices">${s.players.filter(p => p.ready && p.id !== s.me).map(p => '<button aria-pressed="' + (s.choice === p.id) + '" data-choice="' + p.id + '">' + escape(p.name) + '</button>').join('')}</div>`;
  const control = s.host ? button(revealed ? (s.last ? '結算這一局' : '看下一張 →') : '揭曉這張', revealed ? 'next' : 'reveal', 'primary') : '<p class="note">等房主' + (revealed ? '翻到下一頁' : '揭曉') + '。</p>';
  app.innerHTML = `<div class="room-head"><div><p class="eyebrow">第 ${s.index + 1} 張 ／ 共 ${s.total} 張</p>${heading()}</div>${s.host ? button('保存房主管理連結','backup','link') : ''}</div>
    <div class="columns"><figure class="print active"><img id="roundPhoto" alt="本輪讓大家猜的照片"><button hidden id="photoRetry" data-action="retry">重新載入照片</button></figure>
    <section class="panel">${panel}${!revealed && !s.last ? '<p class="note">已準備 ' + s.count + ' ／ ' + s.players.length + ' 人</p>' : ''}${control}</section></div>`;
  loadImage(s.index, '#roundPhoto');
}
function render(newState) {
  const same = state && JSON.stringify(state) === JSON.stringify(newState);
  if (state?.me && state.game !== newState.game) {
    pickVersion++;
    pendingImage = undefined;
    preparing = false;
    URL.revokeObjectURL(imageUrl || '');
    imageKey = imageUrl = imageTask = undefined;
    screen = undefined;
    if (sheet.open) sheet.close();
  }
  state = newState;
  if (same) return;
  if (sheet.open && screen && screen !== state.phase && screen !== 'join') sheet.close();
  if (!state.me) {
    app.innerHTML = `<section class="panel single"><p class="eyebrow">朋友的照片局</p>${heading()}${state.phase === 'lobby' ? '<form id="joinForm">' + nameField() + '<button class="primary">加入這一桌</button><p class="formError" role="alert"></p></form>' : '<p>這桌已開場，請用原本加入的瀏覽器繼續。</p>'}</section>`;
    screen = 'join'; return;
  }
  if (state.phase === 'lobby') lobby();
  else if (state.phase === 'done') {
    app.innerHTML = `<section class="panel single"><p class="eyebrow">第 ${state.game} 局已結束</p><h1 class="room-title">${state.total} 張照片，<br>${state.total} 個故事。</h1>
    <p>這桌的題目是「${escape(state.topic)}」。${state.guessed ? '你猜了 ' + state.guessed + ' 張，猜中 ' + state.correct + ' 張。' : '謝謝你一起聽完。'}</p>
    ${state.host ? button('再玩一局 →','replay','primary') : '<p>留在這裡，房主選好題目就會一起進入下一局。</p>'}
    <a class="link" href="/">回首頁</a>${state.host ? button('立即刪除這桌照片','delete','link') : ''}
    <a href="https://portaly.cc/bradmakeitagain/support" target="_blank" rel="noopener noreferrer" style="display:flex;align-items:center;justify-content:center;width:fit-content;min-height:44px;margin:4px auto 0;font-size:13px;font-weight:400;color:inherit;text-underline-offset:3px">☕ 請 Brad 喝杯咖啡</a></section>`;
  } else round();
  screen = state.phase;
}
async function sync() {
  if (syncing || busy) return;
  syncing = true;
  const version = serial;
  try {
    const s = await request(base);
    if (version === serial) render(s);
  } catch (e) {
    if (version !== serial) return;
    if (e.status === 404) { if (sheet.open) sheet.close(); app.innerHTML = '<section class="panel single"><h1>這桌已關閉</h1><a href="/">回首頁</a></section>'; screen = 'closed'; }
    else notify('連線暫停，正在重新連接。');
  } finally { syncing = false; }
}
async function work(fn, form) {
  if (busy) return;
  busy = true;
  serial++;
  if (form) form.querySelector('.formError').textContent = '';
  try { await fn(); }
  catch (e) {
    if (form?.isConnected) form.querySelector('.formError').textContent = e.message;
    else notify(e.message);
  } finally { busy = false; if (id && screen !== 'closed') sync(); }
}
async function mutate(action, body = {}) {
  render(await request(base + '/' + action, { game: state.game, index: state.index, ...body }));
}
async function shrink(file) {
  const src = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = src;
    await img.decode();
    const ratio = Math.min(1, 1280 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * ratio));
    canvas.height = Math.max(1, Math.round(img.height * ratio));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.78);
  } finally { URL.revokeObjectURL(src); }
}
document.addEventListener('change', async event => {
  if (event.target.id === 'bank' && event.target.value) { selectTopic(event.target.value); return; }
  if (event.target.id !== 'file' || !event.target.files[0]) return;
  const version = ++pickVersion;
  preparing = true;
  const prev = pendingImage;
  try {
    const data = await shrink(event.target.files[0]);
    if (version !== pickVersion || !$('#preview')) return;
    pendingImage = data;
    $('#preview').src = data; $('#preview').hidden = false;
    $('#fileLabel').textContent = '換一張照片';
    $('#photoForm .formError').textContent = '';
  } catch {
    if (version === pickVersion && $('#photoForm')) {
      pendingImage = prev;
      $('#photoForm .formError').textContent = '這張照片無法開啟，請改選 JPG、PNG 或截圖。';
    }
  } finally { if (version === pickVersion) preparing = false; }
});
document.addEventListener('input', event => {
  if (event.target.name === 'topic') selectTopic(event.target.value);
});
document.addEventListener('submit', event => {
  const form = event.target;
  if (!['createForm','joinForm','photoForm','replayForm'].includes(form.id)) return;
  event.preventDefault();
  work(async () => {
    const fields = Object.fromEntries(new FormData(form));
    if (form.id === 'replayForm') return mutate('replay', {topic: fields.topic});
    if (form.id === 'photoForm') {
      if (preparing) throw new Error('照片處理中，請稍候再交件。');
      if (!pendingImage && !state.players.find(p => p.id === state.me).ready) throw new Error('請先選一張照片。');
      const submittedImage = pendingImage;
      await mutate('photo', { story: fields.story, image: submittedImage?.split(',')[1] });
      if (pendingImage === submittedImage) pendingImage = undefined;
      notify('照片與故事已交件。');
      return;
    }
    localStorage.setItem('snapshot:name', fields.name.trim());
    if (form.id === 'createForm') {
      const result = await request('/api/rooms', fields);
      localStorage.setItem('snapshot:room:' + result.id, result.token);
      location.assign('/r/' + result.id);
    } else {
      const result = await request(base + '/join', fields);
      token = result.token; localStorage.setItem(tokenKey, token);
      render(await request(base));
    }
  }, form);
});
function share(backup) {
  const url = ($('meta[name="share-origin"]').content || location.origin) + location.pathname;
  const message = backup ? url + '#player=' + encodeURIComponent(token) : '來玩《這張誰拍的？》！這桌的題目是「' + state.topic + '」。帶一張你拍的照片，猜完換你說故事。\n' + url;
  modal(`<h2>${backup ? '房主管理連結' : '邀朋友來猜'}</h2><p>${backup ? '存給自己，換手機時用這個連結接手。' : '把邀請貼進這桌朋友的 LINE 群組。'}</p>
    <textarea id="shareText" readonly rows="4">${escape(message)}</textarea>${button('複製' + (backup ? '管理連結' : '邀請'), 'copy', 'primary')}
    ${backup ? '' : '<a class="link" target="_blank" rel="noopener" href="https://line.me/R/share?text=' + encodeURIComponent(message) + '">傳送到 LINE ↗</a>'}`);
}
document.addEventListener('click', event => {
  const el = event.target.closest('button, a');
  if (!el || el.disabled) return;
  if (el.dataset.topic) return selectTopic(el.dataset.topic);
  if (el.dataset.demo) return demo(el.dataset.demo);
  if (el.dataset.choice) return work(() => mutate('vote', {choice: el.dataset.choice}));
  switch (el.dataset.action) {
    case 'demo': return demo();
    case 'create': return topicForm();
    case 'shuffle': return shuffleTopics();
    case 'replay': return topicForm(true);
    case 'share': return share(false);
    case 'backup': return share(true);
    case 'copy': return (async () => {
      try { await navigator.clipboard.writeText($('#shareText').value); el.textContent = '已複製 ✓'; }
      catch { $('#shareText').focus(); $('#shareText').select(); el.textContent = '已選取，請長按複製'; }
    })();
    case 'retry': return loadImage(state.index, '#roundPhoto');
    case 'ready': return work(() => mutate('vote'));
    case 'start': return work(() => mutate('start'));
    case 'next': return work(() => mutate('next'));
    case 'reveal':
      if (!state.last && state.count < state.players.length) {
        modal('<h2>還有人在猜</h2><p>目前 ' + state.count + '／' + state.players.length + ' 人準備好了。現在翻開就會結束本輪作答。</p>' + button('現在揭曉','confirmReveal','primary'));
        return;
      }
      return work(() => mutate('reveal'));
    case 'confirmReveal': sheet.close(); return work(() => mutate('reveal'));
    case 'delete': return modal('<h2>刪除這一桌？</h2><p>房間、照片與故事會一起刪除，所有人都無法再進入。</p>' + button('確認刪除','confirmDelete','primary'));
    case 'confirmDelete': return work(async () => { await request(base + '/delete', {game:state.game}); localStorage.removeItem(tokenKey); location.replace('/'); });
  }
});
if (!id) home();
else { sync(); setInterval(() => { if (!document.hidden && screen !== 'closed') sync(); }, 1500); document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); }); }
