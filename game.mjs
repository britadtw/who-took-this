import { randomBytes, randomInt } from 'node:crypto';

export class GameError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function check(condition, message, status = 409) {
  if (!condition) throw new GameError(status, message);
}
export function field(value, max, label) {
  check(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max, label + '的長度不符。', 400);
  return value.trim();
}
export const key = () => randomBytes(24).toString('base64url');
// 手機在加入時自己帶一組鑰匙。回應在路上遺失時，再按一次就接回同一個座位，暱稱不會被自己占住。
export function addPlayer(room, name, token) {
  if (token !== undefined) check(/^[\w-]{32}$/.test(token), '無法加入，請重新整理後再試。', 400);
  const seated = token && room.players.find(p => p.token === token);
  if (seated) return seated;
  check(room.phase === 'lobby', '這桌已開場。');
  check(room.players.length < 12, '這桌已滿 12 人。');
  name = field(name, 18, '暱稱');
  check(!room.players.some(p => p.name === name), '暱稱已有人使用。若剛切換瀏覽器，請回原瀏覽器繼續。');
  const player = { id: randomBytes(8).toString('hex'), token: token ?? key(), name, ready: false, story: '' };
  room.players.push(player);
  return player;
}
export function newRoom(topic, name, now) {
  const room = {
    topic: field(topic, 50, '主題'), expires: now + 86400000, phase: 'lobby',
    players: [], order: [], index: 0, votes: {}
  };
  addPlayer(room, name);
  return room;
}
function roundScore(room, playerId) {
  const rounds = room.order.slice(0, -1).map((owner, i) => [owner, room.votes[i]?.[playerId]]).filter(([owner]) => owner !== playerId);
  return {
    eligible: rounds.length,
    guessed: rounds.filter(([, vote]) => vote).length,
    correct: rounds.filter(([owner, vote]) => vote === owner).length
  };
}
export function command(room, player, action, body) {
  const host = player.id === room.players[0].id;
  if (action !== 'vote') check(host, '只有房主能操作。', 403);
  if (action === 'replay') {
    check(room.phase === 'done', '本局結束後才能再玩一局。');
    const topic = field(body.topic, 50, '主題');
    for (const participant of room.players) {
      const score = roundScore(room, participant.id);
      participant.pastCorrect = (participant.pastCorrect ?? 0) + score.correct;
      participant.pastEligible = (participant.pastEligible ?? 0) + score.eligible;
      participant.ready = false;
      participant.story = '';
      delete participant.size;
    }
    room.pastTopics = [...new Set([...(room.pastTopics || []), room.topic])];
    room.topic = topic;
    room.game = (room.game ?? 1) + 1;
    room.phase = 'lobby';
    room.order = [];
    room.index = 0;
    room.votes = {};
    return;
  }
  if (action === 'kick') {
    check(room.phase === 'lobby', '開場後不能移除玩家。');
    const target = room.players.findIndex(p => p.id === body.playerId);
    check(target > 0, '找不到這位玩家。', 404);
    room.players.splice(target, 1);
    return;
  }
  if (action === 'start') {
    check(room.phase === 'lobby', '已經開場。');
    const order = room.players.filter(p => p.ready).map(p => p.id);
    check(order.length >= 3, '至少需要三張照片。');
    for (let i = order.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    room.order = order;
    room.phase = 'guess';
    return;
  }
  check(body.index === room.index, '已換下一張，請看最新畫面。');
  if (action === 'vote') {
    check(room.phase === 'guess' && room.index < room.order.length - 1, '本輪已停止作答。');
    const own = player.id === room.order[room.index];
    check(own || (room.order.includes(body.choice) && body.choice !== player.id), '請選擇這桌的其他投稿者。', 400);
    room.votes[room.index] ??= {};
    room.votes[room.index][player.id] = own ? 'ready' : body.choice;
  } else if (action === 'reveal') {
    check(room.phase === 'guess', '這張已經揭曉。');
    room.phase = 'reveal';
  } else if (action === 'next') {
    check(room.phase === 'reveal', '請先揭曉照片。');
    if (room.index + 1 === room.order.length) room.phase = 'done';
    else {
      room.index++;
      room.phase = 'guess';
    }
  } else throw new GameError(404, '找不到這個操作。');
}
export function view(room, player) {
  const { topic, phase, expires } = room;
  if (!player) return { topic, phase, expires };
  const state = {
    topic, phase, expires, game: room.game ?? 1, me: player.id, host: player === room.players[0],
    players: room.players.map(({ id, name, ready }) => ({ id, name, ready }))
  };
  if (phase === 'lobby') return { ...state, story: player.story };
  const owner = room.order[room.index];
  const votes = room.votes[room.index] || {};
  const own = player.id === owner;
  const last = room.index + 1 === room.order.length;
  Object.assign(state, { index: room.index, total: room.order.length, last });
  if (phase === 'done') {
    const mine = roundScore(room, player.id);
    const scores = room.players.map(p => {
      const r = roundScore(room, p.id);
      return {
        id: p.id, name: p.name, correct: r.correct, eligible: r.eligible,
        totalCorrect: (p.pastCorrect ?? 0) + r.correct, totalEligible: (p.pastEligible ?? 0) + r.eligible
      };
    });
    return { ...state, pastTopics: [...(room.pastTopics || []), topic], guessed: mine.guessed, correct: mine.correct, eligible: mine.eligible, scores };
  }
  // 照片的寬高讓畫面先留好位置，載入時下面的按鈕才不會移動。
  state.size = room.players.find(p => p.id === owner)?.size;
  Object.assign(state, { own, choice: votes[player.id], count: Object.keys(votes).length, revealed: room.order.slice(0, room.index) });
  if (phase === 'guess' && !last) state.pending = room.players.filter(p => !votes[p.id]).map(p => p.name);
  if (phase === 'reveal') {
    const author = room.players.find(p => p.id === owner);
    Object.assign(state, { author: author.name, story: author.story, correct: votes[player.id] === owner });
  }
  return state;
}
