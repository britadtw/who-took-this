import { allTopics, categories, drawTopics } from './topics.mjs';
import { qrSvg } from './qr.mjs';

const $ = s => document.querySelector(s);
const app = $('#app');
const sheet = $('#sheet');
const lightbox = $('#lightbox');
const id = location.pathname.split('/')[2];
const base = '/api/rooms' + (id ? '/' + id : '');
const escape = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const tokenKey = 'snapshot:room:' + id;
const savedToken = id ? localStorage.getItem(tokenKey) : null;
let token = savedToken;
let pendingRecovery = id ? new URLSearchParams(location.hash.slice(1)).get('player') : null;
if (pendingRecovery) {
  token = pendingRecovery;
  history.replaceState(null, '', location.pathname);
}
let state, screen, renderedRound, busy = false, syncing = false, serial = 0;
let poll; // 進行中的輪詢，按下按鈕時會取消它
// 手機換網路或鎖螢幕後，請求可能永遠等不到回應，所以每個請求都有時限。
const POLL_TIMEOUT = 8000, ACT_TIMEOUT = 10000, IMAGE_TIMEOUT = 30000;
const SLOW_TIMEOUT = 60000; // 上傳照片要久一點；開桌若太早放棄，會拿不到身分
let pendingImage, preparing = false, pickVersion = 0, noticeTimer;
let imageKey, imageUrl, imageTask;
let suggestedTopics = [];
let shownTopics = [];
let boardMode = 'round';
let joinKey; // 加入時自己帶的鑰匙；回應遺失時用同一把再試，才會接回同一個座位
// iPad 的 userAgent 寫的是 Macintosh，要再看觸控點數才分得出來。
const phone = /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

function notify(message) {
  clearTimeout(noticeTimer);
  $('#notice').textContent = message;
  noticeTimer = setTimeout(() => { $('#notice').textContent = ''; }, 5000);
}
function draftKey(game = state?.game ?? 1) { return 'snapshot:draft:' + id + ':' + game; }
function getDraft(game) { try { return sessionStorage.getItem(draftKey(game)) || ''; } catch { return ''; } }
function saveDraft(value) { try { if (value) sessionStorage.setItem(draftKey(), value); else sessionStorage.removeItem(draftKey()); } catch { /* Storage unavailable */ } }
function clearDraft(game) { try { sessionStorage.removeItem(draftKey(game)); } catch { /* Storage unavailable */ } }
function modal(content) {
  $('#sheetContent').innerHTML = content;
  if (!sheet.open) sheet.showModal();
}
function button(label, action, cls = '') {
  return '<button type="button" class="' + cls + '" data-action="' + action + '">' + label + '</button>';
}
async function request(path, body, { raw = false, timeout = ACT_TIMEOUT, controller = new AbortController() } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body), headers, cache: 'no-store', signal: controller.signal });
    if (!res.ok) {
      const msg = await res.json().catch(() => ({}));
      throw Object.assign(new Error(msg.error || '連線中斷，請再試一次。'), { status: res.status });
    }
    return await (raw ? res.blob() : res.json());
  } catch (e) {
    throw e.status ? e : new Error('連線不穩，請再試一次。'); // 瀏覽器自己的錯誤訊息是英文
  } finally { clearTimeout(timer); }
}
function demo(choice) {
  if (!choice) {
    $('#sample').innerHTML = `<p class="eyebrow">試猜一張</p><h2>誰拍了這碗泡麵？</h2><div class="choices">${['阿哲','小安','阿布'].map(n => '<button data-demo="' + n + '">' + n + '</button>').join('')}</div>`;
    return;
  }
  const hit = choice === '小安';
  $('#sample').innerHTML = `<p class="eyebrow">示範故事</p><p class="result-badge ${hit ? 'hit' : 'miss'}">${hit ? '✓ 你猜中了！' : '差一點，你猜的是 ' + escape(choice)}</p>
    <h2>小安拍的。</h2><p>「鞋子濕透了，但大家都說這是今年最好吃的一餐。」</p>${button('再猜一次 ↺','demo','link')}`;
}
function nameField() {
  return '<label>你的暱稱<input name="name" maxlength="18" required autocomplete="nickname" value="' + escape(localStorage.getItem('snapshot:name')) + '"></label>';
}
function topicForm(replay = false) {
  const past = replay ? new Set(state.pastTopics || []) : new Set();
  const groups = Object.entries(categories).map(([category, topics]) =>
    `<optgroup label="${category}">${topics.map(topic => `<option value="${escape(topic)}">${escape(topic)}${past.has(topic) ? '（玩過）' : ''}</option>`).join('')}</optgroup>`
  ).join('');
  modal(`<h2>${replay ? '原班人馬再玩一局' : '開一桌'}</h2>
    <form id="${replay ? 'replayForm' : 'createForm'}">
    <div class="topic-heading"><strong>這局抽到的題目</strong>${button('換三題 ↻','shuffle','link')}</div>
    <div id="suggestions" class="topic-suggestions"></div>
    <label class="bank-label">從 ${allTopics.length} 題裡挑<span class="select-wrap"><select id="bank"><option value="">依分類挑題目</option>${groups}</select></span></label>
    <label>這局的主題（可自己改）<input name="topic" maxlength="50" required></label>
    ${replay ? '<p class="note">原桌的朋友會自動進入新局，上一局的照片和故事會清除，分數會繼續累計。</p>' : nameField()}
    <button class="primary">${replay ? '用這題開始下一局' : '建立房間'}</button><p class="formError" role="alert"></p></form>`);
  shownTopics = [];
  shuffleTopics();
}
function selectTopic(topic, fromInput = false) {
  if (!fromInput) $('#sheetContent input[name=topic]').value = topic;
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
  const mine = state.players.find(p => p.id === state.me);
  if (screen !== 'lobby') {
    const initialStory = state.story || getDraft();
    app.innerHTML = `<div class="room-head"><div><p class="eyebrow">第 ${state.game} 局 · 收照片中</p>${heading()}</div>${button('邀朋友 ↗','share')}</div>
    <div class="columns"><section class="panel"><h2>挑一張你拍的</h2><form id="photoForm">
    <label class="picker"><img id="preview" alt="你選的照片" hidden><span id="fileLabel">＋ 從相簿選照片</span>
    <input id="file" type="file" accept="image/*" aria-label="從相簿選照片"></label>
    <label>按快門時發生了什麼？<textarea name="story" rows="2" maxlength="160" required placeholder="留一句話，揭曉才會出現。">${escape(initialStory)}</textarea><span class="char-count" id="storyCount">${initialStory.length} ／ 160</span></label>
    <p class="note">選一張願意給這桌朋友看的照片。房間會在開桌 24 小時後清除。</p>
    <button class="primary" id="submitPhoto">交出這張</button><p class="formError" role="alert"></p></form></section>
    <aside class="panel"><h2 id="progress"></h2><ul id="roster"></ul><div id="hostControls"></div></aside></div>`;
    if (mine.ready) loadImage('mine', '#preview');
  }
  $('#progress').textContent = ready + ' 張已交件';
  $('#roster').innerHTML = state.players.map(p => '<li><span>' + escape(p.name) + (p.id === state.me ? '（你）' : '') + '</span><span class="roster-meta"><small>' + (p.ready ? '已交件 ✓' : '選照片中') + '</small>' + (state.host && p.id !== state.me ? '<button type="button" class="link kick" data-kick="' + p.id + '" data-name="' + escape(p.name) + '">移除</button>' : '') + '</span></li>').join('');
  if (!preparing) $('#fileLabel').textContent = pendingImage || mine.ready ? '換一張照片' : '＋ 從相簿選照片';
  $('#submitPhoto').textContent = mine.ready ? '更新交件' : '交出這張';
  $('#hostControls').innerHTML = state.host
    ? `<button class="primary" data-action="start" ${ready < 3 ? 'disabled' : ''}>用這 ${ready} 張開場</button><p class="note">至少三張就能開始。沒交件的朋友也能猜。</p>${button('保存房主管理連結','backup','link')} · ${button('刪除房間','delete','link')}`
    : `<p class="note">${mine.ready ? '已交件！房主開場後，第一張照片會自動出現。' : '不想交照片也沒關係，房主開場後可以直接一起猜。'}</p>`;
}
async function loadImage(key, selector) {
  const roundKey = state.game + '/' + key;
  if (imageKey !== roundKey || !imageTask) {
    imageKey = roundKey;
    URL.revokeObjectURL(imageUrl || '');
    imageUrl = null;
    imageTask = request(base + '/image/' + key + '?game=' + state.game, undefined, { raw: true, timeout: IMAGE_TIMEOUT });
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
function pendingText(s) {
  const baseText = '已準備 ' + s.count + ' ／ ' + s.players.length + ' 人';
  const waiting = s.pending || [];
  if (!waiting.length) return baseText + ' · 全員就緒！';
  const names = waiting.length <= 4 ? waiting.join('、') : waiting.slice(0, 3).join('、') + ' 等 ' + waiting.length + ' 人';
  return baseText + '（還在想：' + names + '）';
}
function revealFeedback(s) {
  if (s.own) return '<p class="result-badge owner">輪到你講故事了</p><p class="note">把手機放低，聊聊按下快門的那一刻。</p>';
  if (s.last) return '<p class="note">把手機放低，聽聽照片後面的故事。</p>';
  if (!s.choice) return '<p class="result-badge skipped">這輪你沒有作答</p>';
  if (s.correct) return '<p class="result-badge hit">✓ 你猜中了！</p>';
  return '<p class="result-badge miss">差一點，你猜的是 ' + escape(s.players.find(p => p.id === s.choice)?.name) + '</p>';
}
function choicesHtml(s) {
  const doneIds = new Set(s.revealed || []);
  const candidates = s.players.filter(p => p.ready && p.id !== s.me);
  const active = candidates.filter(p => !doneIds.has(p.id)).map(p =>
    '<button type="button" aria-pressed="' + (s.choice === p.id) + '" data-choice="' + p.id + '">' + escape(p.name) + '</button>'
  );
  const revealed = candidates.filter(p => doneIds.has(p.id)).map(p =>
    '<button type="button" class="revealed-choice" disabled>' + escape(p.name) + '（已揭曉）</button>'
  );
  return '<div class="choices">' + active.concat(revealed).join('') + '</div>';
}
function roundPanelHtml(s) {
  const revealed = s.phase === 'reveal';
  const panel = revealed ? `<p class="eyebrow">照片揭曉</p><h2>${escape(s.author)} 拍的。</h2><blockquote>${escape(s.story)}</blockquote>${revealFeedback(s)}`
    : s.last ? '<p class="eyebrow">壓軸故事</p><h2>按快門前，發生了什麼？</h2><p>把你的猜想說給桌上的朋友聽。</p>'
    : s.own ? `<p class="eyebrow">這輪你是照片主人</p><h2>先保密，等朋友猜。</h2><p class="note">假裝也在想，按下去才不會露餡。</p><button type="button" class="ready-btn" data-action="ready" aria-pressed="${Boolean(s.choice)}" ${s.choice ? 'disabled' : ''}>${s.choice ? '已準備好 ✓' : '我準備好了'}</button>`
    : `<p class="eyebrow">猜照片主人</p><h2>你猜是誰拍的？</h2>${choicesHtml(s)}`;
  const control = s.host ? button(revealed ? (s.last ? '結算這一局' : '看下一張 →') : '揭曉這張', revealed ? 'next' : 'reveal', 'primary') : '<p class="note">等房主' + (revealed ? '翻到下一頁' : '揭曉') + '。</p>';
  return `${panel}${!revealed && !s.last ? '<p class="note" id="readyCount">' + escape(pendingText(s)) + '</p>' : ''}${control}`;
}
function round() {
  const s = state;
  const currentRound = s.game + '/' + s.index;
  const sameRound = (screen === 'guess' || screen === 'reveal') && renderedRound === currentRound && $('#roundPanel');
  if (sameRound && screen === s.phase) {
    if (s.phase === 'guess' && !s.last) {
      if ($('#readyCount')) $('#readyCount').textContent = pendingText(s);
      if (s.own) {
        const btn = $('#roundPanel [data-action="ready"]');
        if (btn) {
          btn.textContent = s.choice ? '已準備好 ✓' : '我準備好了';
          btn.setAttribute('aria-pressed', String(Boolean(s.choice)));
          btn.disabled = Boolean(s.choice);
        }
      } else {
        for (const btn of document.querySelectorAll('#roundPanel [data-choice]')) {
          btn.setAttribute('aria-pressed', String(btn.dataset.choice === s.choice));
        }
      }
    }
    return;
  }
  if (sameRound) {
    const panel = $('#roundPanel');
    panel.innerHTML = roundPanelHtml(s);
    panel.classList.remove('reveal-in');
    void panel.offsetWidth;
    panel.classList.add('reveal-in');
    return;
  }
  if (lightbox?.open) lightbox.close();
  app.innerHTML = `<div class="room-head"><div><p class="eyebrow">第 ${s.index + 1} 張 ／ 共 ${s.total} 張</p>${heading()}</div></div>
    <div class="columns"><figure class="print active"><button type="button" class="photo-zoom" data-action="zoom" aria-label="點擊放大檢視照片"><img id="roundPhoto" alt="本輪讓大家猜的照片"${s.size ? ` class="sized" style="--w:${Number(s.size[0])}px;--ratio:${s.size[0] / s.size[1]}"` : ''}></button><figcaption class="zoom-hint">點照片可放大檢視</figcaption><button hidden id="photoRetry" data-action="retry">重新載入照片</button></figure>
    <section class="panel" id="roundPanel">${roundPanelHtml(s)}</section></div>${s.host ? '<p class="room-foot">' + button('保存房主管理連結','backup','link') + '</p>' : ''}`;
  renderedRound = currentRound;
  loadImage(s.index, '#roundPhoto');
}
function rankScores(scores, mode) {
  const total = mode === 'total';
  const rows = scores.map(s => ({
    id: s.id, name: s.name,
    correct: total ? s.totalCorrect : s.correct,
    eligible: total ? s.totalEligible : s.eligible,
    otherCorrect: total ? s.correct : s.totalCorrect,
    otherEligible: total ? s.eligible : s.totalEligible
  })).sort((a, b) => {
    if (b.correct !== a.correct) return b.correct - a.correct;
    const rateA = a.eligible ? a.correct / a.eligible : -1;
    const rateB = b.eligible ? b.correct / b.eligible : -1;
    if (rateB !== rateA) return rateB - rateA;
    return b.eligible - a.eligible;
  });
  let rank = 1;
  return rows.map((row, i) => {
    if (i > 0) {
      const prev = rows[i - 1];
      const sameRate = (prev.eligible ? prev.correct / prev.eligible : -1) === (row.eligible ? row.correct / row.eligible : -1);
      if (prev.correct !== row.correct || !sameRate) rank = i + 1;
    }
    return { ...row, rank };
  });
}
function scoreboardHtml() {
  const multi = state.game > 1;
  const mode = multi ? boardMode : 'round';
  const rows = rankScores(state.scores || [], mode);
  const header = multi
    ? `<div class="board-tabs" role="tablist" aria-label="成績切換"><button type="button" role="tab" aria-selected="${mode === 'round'}" data-board="round">本局成績</button><button type="button" role="tab" aria-selected="${mode === 'total'}" data-board="total">累計總分（共 ${state.game} 局）</button></div>`
    : '<h2 class="board-title">本局猜題成績</h2>';
  const items = rows.map(r => `<li class="${r.id === state.me ? 'is-me' : ''}"><span class="board-player"><span class="rank${r.rank === 1 && r.correct > 0 ? ' top' : ''}">${r.rank}</span><span>${escape(r.name)}${r.id === state.me ? '（你）' : ''}</span></span><span class="board-score"><strong>${r.correct}／${r.eligible} 張</strong>${multi ? `<small>${mode === 'total' ? '本局' : '累計'} ${r.otherCorrect}／${r.otherEligible}</small>` : ''}</span></li>`).join('');
  return `${header}<ol class="score-list">${items}</ol>`;
}
function render(newState) {
  const shown = s => JSON.stringify({ ...s, seen: undefined });
  const same = state && shown(state) === shown(newState);
  if (state?.me && state.game !== newState.game) {
    clearDraft(state.game);
    pickVersion++;
    pendingImage = undefined;
    preparing = false;
    URL.revokeObjectURL(imageUrl || '');
    imageKey = imageUrl = imageTask = undefined;
    screen = renderedRound = undefined;
    boardMode = 'round';
    if (sheet.open) sheet.close();
    if (lightbox?.open) lightbox.close();
  }
  if (newState.me && newState.phase === 'done' && (state?.phase !== 'done' || state?.game !== newState.game)) document.dispatchEvent?.(new Event('brad:finish'));
  state = newState;
  if (state.topic) document.title = state.topic + '｜這張誰拍的？';
  if (same) return;
  if (sheet.open && screen && screen !== state.phase && screen !== 'join') sheet.close();
  if (lightbox?.open && !['guess', 'reveal'].includes(state.phase)) lightbox.close();
  if (!state.me) {
    app.innerHTML = `<section class="panel single"><p class="eyebrow">朋友的照片局</p>${heading()}${state.phase === 'lobby' ? '<form id="joinForm">' + nameField() + '<button class="primary">加入這一桌</button><p class="formError" role="alert"></p></form>' : '<p>這桌已開場，請用原本加入的瀏覽器繼續。</p>'}</section>`;
    screen = 'join'; renderedRound = undefined; return;
  }
  if (state.phase === 'lobby') { renderedRound = undefined; lobby(); }
  else if (state.phase === 'done') {
    renderedRound = undefined;
    const mine = (state.scores || []).find(s => s.id === state.me);
    const personal = state.eligible
      ? `你這局猜中 ${state.correct}／${state.eligible} 張${state.game > 1 && mine ? `，累計 ${mine.totalCorrect}／${mine.totalEligible} 張` : ''}。`
      : '謝謝你一起聽完。';
    app.innerHTML = `<section class="panel single"><p class="eyebrow">第 ${state.game} 局已結束</p><h1 class="room-title">${state.total} 張照片，<br>${state.total} 個故事。</h1>
    <p>這桌的題目是「${escape(state.topic)}」。${personal}</p>
    <section class="scoreboard" id="scoreboard">${scoreboardHtml()}</section>
    ${state.host ? '<div class="actions">' + button('再玩一局 →','replay','primary') + '</div>' : '<p>留在這裡，房主選好題目就會一起進入下一局。</p>'}
    <div class="sub-actions"><a class="link" href="/">回首頁</a>${state.host ? ' · ' + button('立即刪除這桌照片','delete','link') : ''}</div>
    <a href="https://portaly.cc/bradmakeitagain/support" target="_blank" rel="noopener noreferrer" style="display:flex;align-items:center;justify-content:center;width:fit-content;min-height:44px;margin:4px auto 0;font-size:13px;font-weight:400;color:inherit;text-underline-offset:3px">☕ 請 Brad 喝杯咖啡</a></section>`;
  } else round();
  screen = state.phase;
}
async function sync() {
  if (syncing || busy) return;
  syncing = true;
  const version = serial;
  const controller = poll = new AbortController();
  try {
    const had = pendingRecovery ? null : state; // 換身分時一定要拿完整的房間
    let s = await request(base + '?seen=' + (had?.seen || ''), undefined, { timeout: POLL_TIMEOUT, controller });
    if (version !== serial) return;
    if (s.same) s = had; // 跟上次一樣
    if (pendingRecovery) {
      const candidate = pendingRecovery;
      pendingRecovery = null;
      if (s.me) {
        localStorage.setItem(tokenKey, candidate);
      } else if (savedToken && savedToken !== candidate) {
        token = savedToken;
        notify('恢復連結無效，已保留原身分。');
        const restored = await request(base, undefined, { timeout: POLL_TIMEOUT, controller });
        if (version === serial) render(restored);
        return;
      } else {
        token = null;
        notify('恢復連結無效或已失效。');
      }
    }
    render(s);
  } catch (e) {
    if (version !== serial) return;
    if (e.status === 404) {
      pendingRecovery = null;
      if (sheet.open) sheet.close();
      if (lightbox?.open) lightbox.close();
      document.title = '這桌已關閉｜這張誰拍的？';
      app.innerHTML = '<section class="panel single"><h1>這桌已關閉</h1><a href="/">回首頁</a></section>';
      screen = 'closed'; renderedRound = undefined;
    } else notify('連線暫停，正在重新連接。');
  } finally { syncing = false; }
}
async function work(fn, form) {
  if (busy) return;
  busy = true;
  serial++;
  poll?.abort();
  if (form) form.querySelector('.formError').textContent = '';
  try { await fn(); }
  catch (e) {
    if (form?.isConnected) form.querySelector('.formError').textContent = e.message;
    else notify(e.message);
  } finally { busy = false; if (id && screen !== 'closed') sync(); }
}
async function mutate(action, body = {}) {
  render(await request(base + '/' + action, { game: state.game, index: state.index, ...body }, { timeout: action === 'photo' ? SLOW_TIMEOUT : ACT_TIMEOUT }));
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
  if ($('#fileLabel')) $('#fileLabel').textContent = '整理照片中…';
  if ($('#submitPhoto')) $('#submitPhoto').disabled = true;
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
  } finally {
    if (version === pickVersion) {
      preparing = false;
      if ($('#submitPhoto')) $('#submitPhoto').disabled = false;
      if ($('#fileLabel') && !pendingImage) {
        const mine = state?.players?.find(p => p.id === state.me);
        $('#fileLabel').textContent = mine?.ready ? '換一張照片' : '＋ 從相簿選照片';
      }
    }
  }
});
document.addEventListener('input', event => {
  if (event.target.name === 'topic') selectTopic(event.target.value, true);
  if (event.target.name === 'story') {
    if ($('#storyCount')) $('#storyCount').textContent = event.target.value.length + ' ／ 160';
    saveDraft(event.target.value);
  }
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
      clearDraft();
      notify('照片與故事已交件。');
      return;
    }
    localStorage.setItem('snapshot:name', fields.name.trim());
    if (form.id === 'createForm') {
      const result = await request('/api/rooms', fields, { timeout: SLOW_TIMEOUT });
      localStorage.setItem('snapshot:room:' + result.id, result.token);
      location.assign('/r/' + result.id);
    } else {
      joinKey ??= btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replaceAll('+', '-').replaceAll('/', '_');
      token = joinKey; localStorage.setItem(tokenKey, token);
      await request(base + '/join', { ...fields, token }, { timeout: ACT_TIMEOUT });
      render(await request(base));
    }
  }, form);
});
function share(backup) {
  const url = ($('meta[name="share-origin"]').content || location.origin) + location.pathname;
  const message = backup ? url + '#player=' + encodeURIComponent(token) : '來玩《這張誰拍的？》！這桌的題目是「' + state.topic + '」。帶一張你拍的照片，猜完換你說故事。\n' + url;
  const qr = !backup ? qrSvg(url) : '';
  modal(`<h2>${backup ? '房主管理連結' : '邀朋友來猜'}</h2><p>${backup ? '存給自己，換手機時用這個連結接手。' : '把邀請貼進 LINE 群組，或讓同桌朋友直接掃碼。'}</p>
    ${qr ? `<div class="qr-box">${qr}</div>` : ''}
    <textarea id="shareText" readonly rows="${backup ? 2 : 4}">${escape(message)}</textarea>
    <div class="modal-actions">${button('複製' + (backup ? '管理連結' : '邀請'), 'copy', 'primary')}${backup ? '' : '<a class="link" data-action="line" target="_blank" rel="noopener" href="https://line.me/R/share?text=' + encodeURIComponent(message) + '">傳送到 LINE ↗</a>'}</div>`);
}
// 複製分享視窗裡的文字，回傳按鈕上要顯示的結果。
async function copyShare(done) {
  try { await navigator.clipboard.writeText($('#shareText').value); return done; }
  catch { $('#shareText').focus(); $('#shareText').select(); return phone ? '已選取，請長按複製' : '已選取，請按 Ctrl+C 或 ⌘C'; }
}
// line.me/R/share 只有手機上的 LINE 認得，在電腦會開到 LINE 官網，所以電腦改成複製同一段文字讓人貼上。
async function sendToLine(event, link) {
  if (phone) return;
  event.preventDefault();
  flash(link, await copyShare('已複製，貼到 LINE'));
}
function flash(el, words) {
  el.dataset.label ??= el.textContent; // 連按兩下時，不能把「已複製」當成原本的字
  el.textContent = words;
  clearTimeout(el.flashing);
  el.flashing = setTimeout(() => { el.textContent = el.dataset.label; }, 2200);
}
lightbox?.addEventListener('click', event => {
  if (event.target === lightbox) lightbox.close();
});
document.addEventListener('click', event => {
  const el = event.target.closest('button, a');
  if (!el || el.disabled) return;
  if (el.dataset.topic) return selectTopic(el.dataset.topic);
  if (el.dataset.board) { boardMode = el.dataset.board; if ($('#scoreboard')) $('#scoreboard').innerHTML = scoreboardHtml(); return; }
  if (el.dataset.kick) {
    modal(`<h2>移除「${escape(el.dataset.name)}」？</h2><p>對方會離開這桌，若已上傳照片也會一併清除。</p><div class="modal-actions"><button type="button" class="primary" data-action="confirmKick" data-player="${escape(el.dataset.kick)}">確認移除</button>${button('取消','closeSheet')}</div>`);
    return;
  }
  if (el.dataset.demo) return demo(el.dataset.demo);
  if (el.dataset.choice) return work(() => mutate('vote', {choice: el.dataset.choice}));
  switch (el.dataset.action) {
    case 'demo': return demo();
    case 'create': return topicForm();
    case 'shuffle': return shuffleTopics();
    case 'replay': return topicForm(true);
    case 'share': return share(false);
    case 'backup': return share(true);
    case 'closeSheet': return sheet.close();
    case 'zoom':
      if ($('#roundPhoto')?.src && lightbox) { $('#lightboxImg').src = $('#roundPhoto').src; lightbox.showModal(); }
      return;
    case 'copy': return copyShare('已複製 ✓').then(words => { el.textContent = words; });
    case 'line': return sendToLine(event, el);
    case 'retry': return loadImage(state.index, '#roundPhoto');
    case 'ready': return work(() => mutate('vote'));
    case 'start': return work(() => mutate('start'));
    case 'next': return work(() => mutate('next'));
    case 'confirmKick':
      sheet.close();
      return work(async () => { await mutate('kick', { playerId: el.dataset.player }); notify('已移除該玩家。'); });
    case 'reveal':
      if (!state.last && state.count < state.players.length) {
        const waiting = state.pending || [];
        const who = waiting.length ? '<p class="note">還在想：' + escape(waiting.join('、')) + '</p>' : '';
        modal(`<h2>還有人在猜</h2><p>目前 ${state.count}／${state.players.length} 人準備好了。現在翻開就會結束本輪作答。</p>${who}<div class="modal-actions">${button('現在揭曉','confirmReveal','primary')}${button('繼續等大家','closeSheet')}</div>`);
        return;
      }
      return work(() => mutate('reveal'));
    case 'confirmReveal': sheet.close(); return work(() => mutate('reveal'));
    case 'delete': return modal(`<h2>刪除這一桌？</h2><p>房間、照片與故事會一起刪除，所有人都無法再進入。</p><div class="modal-actions">${button('確認刪除','confirmDelete','primary')}${button('取消','closeSheet')}</div>`);
    case 'confirmDelete': return work(async () => { await request(base + '/delete', {game:state.game}); localStorage.removeItem(tokenKey); location.replace('/'); });
  }
});
if (!id) demo(); // 首頁內容由伺服器輸出（public/home.html）
else { sync(); setInterval(() => { if (!document.hidden && screen !== 'closed') sync(); }, 1500); document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); }); }
