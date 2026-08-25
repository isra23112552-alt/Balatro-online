const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

/* ===================== GAME CONSTANTS ===================== */
const RANKS = ['2','3','4','5','6','7','8','9','10','J','Q','K','A'];
const SUITS = [
  { name: 'spade', sym: '♠', color: '#1a2744' },
  { name: 'club', sym: '♣', color: '#1a2744' },
  { name: 'diamond', sym: '♦', color: '#e08a2e' },
  { name: 'heart', sym: '♥', color: '#e2557e' }
];
const HAND_SCORE_TABLE = {
  'High Card':       { chips: 5,   mult: 1 },
  'Pair':            { chips: 10,  mult: 2 },
  'Two Pair':        { chips: 20,  mult: 2 },
  'Three of a Kind': { chips: 30,  mult: 3 },
  'Straight':        { chips: 30,  mult: 4 },
  'Flush':           { chips: 35,  mult: 4 },
  'Full House':      { chips: 40,  mult: 4 },
  'Four of a Kind':  { chips: 60,  mult: 7 },
  'Straight Flush':  { chips: 100, mult: 8 },
  'Royal Flush':     { chips: 100, mult: 8 }
};
const RANK_VAL = { '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'10':10,'J':11,'Q':12,'K':13,'A':14 };
const START_HANDS = 4;
const START_DISCARDS = 4;
const HAND_SIZE = 8;
const VOTE_MS = 20000;

/* ===================== HELPERS ===================== */
function freshDeck() {
  const d = [];
  for (const s of SUITS) for (const r of RANKS) {
    const chip = r === 'A' ? 11 : (['J', 'Q', 'K'].includes(r) ? 10 : parseInt(r));
    d.push({ rank: r, suit: s.name, sym: s.sym, color: s.color, chip, id: s.name + '_' + r });
  }
  return d;
}
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function blindTarget(base, ante, stage) {
  const anteMult = Math.pow(1.6, ante - 1);
  let t = base * anteMult * (stage === 'big' ? 1.5 : 1);
  t = Math.round(t / 5) * 5;
  return Math.min(50000, Math.max(1, t));
}
function evaluateSelected(cards) {
  if (cards.length === 0) return null;
  const counts = {};
  cards.forEach(c => counts[c.rank] = (counts[c.rank] || 0) + 1);
  const groups = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const isFlush = cards.length === 5 && cards.every(c => c.suit === cards[0].suit);
  let vals = [...new Set(cards.map(c => RANK_VAL[c.rank]))].sort((a, b) => a - b);
  let isStraight = false;
  if (cards.length === 5 && vals.length === 5) {
    if (vals[4] - vals[0] === 4) isStraight = true;
    const low = [2, 3, 4, 5, 14].every((v, i) => vals[i] === v);
    if (low) isStraight = true;
  }
  let type, scoringRanks;
  if (isStraight && isFlush) {
    const rankSet = new Set(cards.map(c => c.rank));
    const isRoyal = ['10', 'J', 'Q', 'K', 'A'].every(r => rankSet.has(r));
    type = isRoyal ? 'Royal Flush' : 'Straight Flush';
    scoringRanks = cards.map(c => c.rank);
  }
  else if (groups[0][1] === 4) { type = 'Four of a Kind'; scoringRanks = [groups[0][0]]; }
  else if (groups[0][1] === 3 && groups[1] && groups[1][1] === 2) { type = 'Full House'; scoringRanks = [groups[0][0], groups[1][0]]; }
  else if (isFlush) { type = 'Flush'; scoringRanks = cards.map(c => c.rank); }
  else if (isStraight) { type = 'Straight'; scoringRanks = cards.map(c => c.rank); }
  else if (groups[0][1] === 3) { type = 'Three of a Kind'; scoringRanks = [groups[0][0]]; }
  else if (groups[0][1] === 2 && groups[1] && groups[1][1] === 2) { type = 'Two Pair'; scoringRanks = [groups[0][0], groups[1][0]]; }
  else if (groups[0][1] === 2) { type = 'Pair'; scoringRanks = [groups[0][0]]; }
  else { type = 'High Card'; const best = cards.reduce((a, b) => RANK_VAL[b.rank] > RANK_VAL[a.rank] ? b : a); scoringRanks = [best.rank]; }

  const base = HAND_SCORE_TABLE[type];
  const scoringCards = [];
  const usedIdx = new Set();
  scoringRanks.forEach(r => {
    cards.forEach((c, i) => { if (c.rank === r && !usedIdx.has(i)) { scoringCards.push(c); usedIdx.add(i); } });
  });
  const cardChips = scoringCards.reduce((s, c) => s + c.chip, 0);
  return { type, chips: base.chips + cardChips, mult: base.mult };
}
function dealNewHand(player) {
  player.deck = shuffle(freshDeck());
  player.drawIndex = HAND_SIZE;
  player.hand = player.deck.slice(0, HAND_SIZE);
  player.handsLeft = START_HANDS;
  player.discardsLeft = START_DISCARDS;
  player.score = 0;
}
function genCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}

/* ===================== ROOM STORE (in-memory) ===================== */
const rooms = new Map(); // code -> room

function activeIds(room) {
  return [...room.players.values()].filter(p => p.status !== 'out').map(p => p.id);
}
function allDone(room) {
  const vals = [...room.players.values()];
  if (vals.length === 0) return false;
  return vals.every(p => p.status === 'out' || p.status === 'passed' || p.status === 'failed');
}
function pushLog(room, m) {
  room.log.push({ t: Date.now(), m });
  if (room.log.length > 40) room.log.shift();
}
function remainingDeckList(p) {
  const remaining = p.deck.slice(p.drawIndex);
  return remaining.slice().sort((a, b) => {
    if (a.suit !== b.suit) return a.suit.localeCompare(b.suit);
    return RANK_VAL[a.rank] - RANK_VAL[b.rank];
  });
}

function publicState(room, forId) {
  const target = blindTarget(room.smallBlindBase, room.ante, room.stage);
  const me = room.players.get(forId);
  const players = [...room.players.values()]
    .sort((a, b) => a.joinedAt - b.joinedAt)
    .map(p => ({
      id: p.id, name: p.name, status: p.status, score: p.score,
      isHost: p.id === room.hostId, connected: p.connected
    }));
  return {
    code: room.code, maxAnte: room.maxAnte, ante: room.ante, stage: room.stage,
    state: room.state, multiBonus: room.multiBonus, target, smallBlindBase: room.smallBlindBase,
    players, hostId: room.hostId, allDone: allDone(room),
    voteActive: room.voteActive,
    voteCounts: room.voteActive ? {
      yes: activeIds(room).filter(id => room.votes[id] === 'yes').length,
      no: activeIds(room).filter(id => room.votes[id] === 'no').length,
      total: activeIds(room).length,
      myVote: room.votes[forId] || null
    } : null,
    log: room.log.slice(-8),
    me: me ? {
      hand: me.hand, handsLeft: me.handsLeft, discardsLeft: me.discardsLeft,
      score: me.score, status: me.status, deckRemaining: 52 - (me.drawIndex || HAND_SIZE),
      deckList: remainingDeckList(me)
    } : null
  };
}
function broadcast(room) {
  for (const p of room.players.values()) {
    io.to(p.id).emit('state', publicState(room, p.id));
  }
}

/* ===================== VOTE RESOLUTION ===================== */
function resolveVote(code) {
  const room = rooms.get(code);
  if (!room || !room.voteActive) return;
  clearTimeout(room.voteTimer);
  const ids = activeIds(room);
  const yes = ids.filter(id => room.votes[id] === 'yes').length;
  const total = ids.length;
  const yesRatio = total > 0 ? yes / total : 0;
  let result, coinFlip = false, coinResult = null;
  if (total > 0 && total % 2 === 0 && Math.abs(yesRatio - 0.5) < 1e-9) {
    coinFlip = true;
    coinResult = Math.random() < 0.5 ? 'heads' : 'tails';
    result = coinResult === 'heads';
  } else {
    result = yesRatio >= 0.6;
  }
  if (result) room.multiBonus = (room.multiBonus || 0) + 1;
  pushLog(room, coinFlip
    ? `เสมอ 50/50! โยนเหรียญ = ${coinResult === 'heads' ? 'หัว (เพิ่ม Multi)' : 'ก้อย (ไม่เพิ่ม)'}`
    : (result ? `โหวตผ่าน (${yes}/${total}) Multi +1!` : `โหวตไม่ผ่าน (${yes}/${total})`));
  room.voteActive = false;
  room.votes = {};
  room.voteInitiator = null;
  for (const p of room.players.values()) {
    io.to(p.id).emit('vote_result', { coinFlip, coinResult, result, yes, total });
  }
  broadcast(room);
}

/* ===================== SOCKET HANDLERS ===================== */
io.on('connection', (socket) => {

  socket.on('create_room', (data, cb) => {
    try {
      const name = (data.name || '').trim().slice(0, 14);
      if (!name) return cb({ error: 'กรุณาใส่ชื่อผู้เล่น' });
      const target = Math.min(50000, Math.max(10, parseInt(data.target) || 300));
      const maxAnte = Math.min(8, Math.max(1, parseInt(data.maxAnte) || 8));
      const maxPlayers = Math.min(6, Math.max(2, parseInt(data.maxPlayers) || 6));

      let code;
      for (let i = 0; i < 10; i++) { code = genCode(); if (!rooms.has(code)) break; }

      const room = {
        code, password: data.password || '', maxPlayers,
        smallBlindBase: target, maxAnte, ante: 1, stage: 'small', state: 'lobby',
        multiBonus: 0, voteActive: false, votes: {}, voteInitiator: null, voteTimer: null,
        hostId: socket.id, players: new Map(), log: []
      };
      room.players.set(socket.id, { id: socket.id, name, status: 'lobby', score: 0, joinedAt: Date.now(), connected: true });
      pushLog(room, `${name} สร้างห้อง`);
      rooms.set(code, room);

      socket.data.roomCode = code;
      socket.join(code);
      cb({ ok: true, code });
      broadcast(room);
    } catch (e) { cb({ error: 'สร้างห้องไม่สำเร็จ: ' + e.message }); }
  });

  socket.on('join_room', (data, cb) => {
    try {
      const code = (data.code || '').trim().toUpperCase();
      const name = (data.name || '').trim().slice(0, 14);
      if (!name) return cb({ error: 'กรุณาใส่ชื่อผู้เล่น' });
      const room = rooms.get(code);
      if (!room) return cb({ error: 'ไม่พบห้องนี้' });
      if ((room.password || '') !== (data.password || '')) return cb({ error: 'รหัสผ่านไม่ถูกต้อง' });
      if (room.players.size >= room.maxPlayers && !room.players.has(socket.id)) {
        return cb({ error: 'ห้องเต็มแล้ว' });
      }
      room.players.set(socket.id, {
        id: socket.id, name, status: room.state === 'lobby' ? 'lobby' : 'spectate',
        score: 0, joinedAt: Date.now(), connected: true
      });
      pushLog(room, `${name} เข้าห้อง`);
      socket.data.roomCode = code;
      socket.join(code);
      cb({ ok: true, code });
      broadcast(room);
    } catch (e) { cb({ error: 'เข้าร่วมไม่สำเร็จ: ' + e.message }); }
  });

  function getRoom() {
    const code = socket.data.roomCode;
    return code ? rooms.get(code) : null;
  }

  socket.on('start_game', () => {
    const room = getRoom(); if (!room || room.hostId !== socket.id) return;
    room.state = 'playing'; room.ante = 1; room.stage = 'small'; room.multiBonus = 0;
    for (const p of room.players.values()) { p.status = 'playing'; dealNewHand(p); }
    pushLog(room, 'เริ่มเกม!');
    broadcast(room);
  });

  socket.on('play_hand', ({ selected }) => {
    const room = getRoom(); if (!room) return;
    const p = room.players.get(socket.id);
    if (!p || p.status !== 'playing' || p.handsLeft <= 0) return;
    if (!Array.isArray(selected) || selected.length === 0 || selected.length > 5) return;
    const idxSet = new Set(selected);
    const cards = selected.map(i => p.hand[i]).filter(Boolean);
    if (cards.length !== selected.length) return;

    const res = evaluateSelected(cards);
    const mult = res.mult + (room.multiBonus || 0);
    const gained = res.chips * mult;

    const remaining = p.hand.filter((c, i) => !idxSet.has(i));
    const need = p.hand.length - remaining.length;
    const draw = p.deck.slice(p.drawIndex, p.drawIndex + need);
    p.drawIndex += need;
    p.hand = remaining.concat(draw);
    p.handsLeft -= 1;
    p.score += gained;

    const target = blindTarget(room.smallBlindBase, room.ante, room.stage);
    if (p.score >= target) p.status = 'passed';
    else if (p.handsLeft <= 0) { p.status = 'failed'; pushLog(room, `${p.name} ไม่ผ่านด่าน`); }

    io.to(socket.id).emit('hand_result', { type: res.type, chips: res.chips, mult, gained });
    broadcast(room);
  });

  socket.on('discard', ({ selected }) => {
    const room = getRoom(); if (!room) return;
    const p = room.players.get(socket.id);
    if (!p || p.status !== 'playing' || p.discardsLeft <= 0) return;
    if (!Array.isArray(selected) || selected.length === 0) return;
    const idxSet = new Set(selected);
    const remaining = p.hand.filter((c, i) => !idxSet.has(i));
    const need = p.hand.length - remaining.length;
    const draw = p.deck.slice(p.drawIndex, p.drawIndex + need);
    p.drawIndex += need;
    p.hand = remaining.concat(draw);
    p.discardsLeft -= 1;
    broadcast(room);
  });

  socket.on('advance_blind', () => {
    const room = getRoom(); if (!room || room.hostId !== socket.id) return;
    if (!allDone(room)) return;
    let { ante, stage, maxAnte } = room;
    if (stage === 'small') stage = 'big'; else { stage = 'small'; ante += 1; }
    if (ante > maxAnte) {
      room.state = 'gameEnd';
      pushLog(room, 'จบเกม!');
    } else {
      room.ante = ante; room.stage = stage;
      for (const p of room.players.values()) {
        if (p.status !== 'out') { p.status = 'playing'; dealNewHand(p); }
      }
      pushLog(room, `เข้าสู่ ${stage === 'small' ? 'Small' : 'Big'} Blind อันเต ${ante}`);
    }
    broadcast(room);
  });

  socket.on('play_again', () => {
    const room = getRoom(); if (!room || room.hostId !== socket.id) return;
    room.state = 'playing'; room.ante = 1; room.stage = 'small'; room.multiBonus = 0;
    for (const p of room.players.values()) { p.status = 'playing'; dealNewHand(p); }
    pushLog(room, 'เริ่มเกมใหม่!');
    broadcast(room);
  });

  socket.on('propose_vote', () => {
    const room = getRoom(); if (!room || room.voteActive) return;
    const p = room.players.get(socket.id); if (!p || p.status === 'out') return;
    room.voteActive = true; room.votes = {}; room.voteInitiator = socket.id;
    pushLog(room, `${p.name} เสนอโหวตเพิ่ม Multi`);
    room.voteTimer = setTimeout(() => resolveVote(room.code), VOTE_MS);
    broadcast(room);
  });

  socket.on('cast_vote', ({ choice }) => {
    const room = getRoom(); if (!room || !room.voteActive) return;
    if (choice !== 'yes' && choice !== 'no') return;
    room.votes[socket.id] = choice;
    const ids = activeIds(room);
    if (ids.every(id => room.votes[id])) {
      resolveVote(room.code);
    } else {
      broadcast(room);
    }
  });

  socket.on('leave_room', () => cleanup());
  socket.on('disconnect', () => cleanup());

  function cleanup() {
    const room = getRoom(); if (!room) return;
    const p = room.players.get(socket.id);
    if (p) {
      room.players.delete(socket.id);
      pushLog(room, `${p.name} ออกจากห้อง`);
      if (room.voteActive) {
        delete room.votes[socket.id];
        const ids = activeIds(room);
        if (ids.length > 0 && ids.every(id => room.votes[id])) resolveVote(room.code);
      }
      if (room.hostId === socket.id) {
        const next = [...room.players.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
        room.hostId = next ? next.id : null;
      }
      if (room.players.size === 0) {
        clearTimeout(room.voteTimer);
        rooms.delete(room.code);
      } else {
        broadcast(room);
      }
    }
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Balatro Online running on http://localhost:${PORT}`));
