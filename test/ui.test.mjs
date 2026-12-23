import test from 'node:test';
import assert from 'node:assert/strict';

// 只做出 app.mjs 會碰到的 DOM。
function makeEl() {
  return { textContent: '', innerHTML: '', hidden: false, open: false, content: '', dataset: {}, children: [], value: '',
    addEventListener() {}, setAttribute() {}, close() {}, showModal() {}, querySelector: () => null };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('一個請求卡住時，畫面會自己恢復，按鈕也能再按', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const elements = new Map();
  const el = selector => elements.get(selector) ?? elements.set(selector, makeEl()).get(selector);
  const listeners = new Map();
  const players = ['小安', '阿哲', 'Momo'].map((name, i) => ({ id: 'p' + i, name, ready: true }));
  const room = { me: 'p0', host: true, game: 1, index: 0, total: 3, phase: 'guess', topic: '最近的一餐', players, count: 0, pending: ['小安', '阿哲', 'Momo'], choice: null, own: false, last: false, revealed: [] };
  const calls = [];
  let stuck = () => false;
  const fakes = {
    localStorage: { getItem: () => 'token', setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/r/ROOM', hash: '', origin: 'http://localhost' },
    history: { replaceState() {} },
    document: { hidden: false, title: '', querySelector: el, querySelectorAll: () => [], addEventListener: (type, fn) => listeners.set(type, fn) },
    fetch: (path, { method, signal }) => {
      calls.push(method + ' ' + path.split('/').at(-1).split('?')[0]);
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
        if (path.includes('/image/')) return;
        if (!stuck(method)) resolve({ ok: true, status: 200, json: async () => structuredClone(room) });
      });
    },
  };
  const originals = Object.keys(fakes).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k] of originals) Object.defineProperty(globalThis, k, { value: fakes[k], configurable: true, writable: true });
  t.after(() => originals.forEach(([k, d]) => d ? Object.defineProperty(globalThis, k, d) : delete globalThis[k]));
  // 一次前進一小步，讓每個到期的計時器和它引發的請求都跑完
  const pass = async ms => { for (let i = 0; i < ms; i += 500) { t.mock.timers.tick(500); await flush(); } };

  await import('../public/app.mjs');
  await flush();
  assert.match(el('#app').innerHTML, /第 1 張/);

  // 輪詢卡住：過幾秒放棄，下一次就拿到新的回合
  stuck = () => true;
  await pass(1500);
  stuck = () => false;
  room.index = 1;
  await pass(12000);
  assert.match(el('#app').innerHTML, /第 2 張/);

  // 輪詢還卡著時按下答案，答案馬上送出，畫面不用等輪詢
  stuck = method => method === 'GET';
  await pass(1500);
  calls.length = 0;
  room.phase = 'reveal'; room.author = '小安'; room.story = '一碗泡麵';
  const press = data => listeners.get('click')({ target: { closest: () => ({ dataset: data }) } });
  press({ choice: 'p1' });
  await flush();
  assert.equal(calls[0], 'POST vote');
  stuck = () => false;
  await pass(1500);
  assert.match(el('#app').innerHTML + el('#roundPanel').innerHTML, /小安 拍的/);

  // 送出的動作卡住：過一陣子提示重試，按鈕可以再按
  stuck = method => method === 'POST';
  press({ action: 'next' });
  await pass(11000);
  assert.equal(el('#notice').textContent, '連線不穩，請再試一次。');
  stuck = () => false;
  calls.length = 0;
  press({ action: 'next' });
  await flush();
  assert.equal(calls[0], 'POST next');
});
