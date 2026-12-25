const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e6 });
app.use(express.static(__dirname + '/public'));

let pool = null;
const recent = [];
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
    pool.query('create table if not exists messages(id serial primary key, nick text, text text, created_at timestamptz default now())')
      .then(() => pool.query('select nick,text from messages order by id desc limit 40'))
      .then(r => { r.rows.reverse().forEach(x => recent.push({ nick: x.nick, text: x.text })); })
      .catch(e => { console.log('DB 연결 실패(채팅은 계속 동작):', e.message); pool = null; });
  } catch (e) { console.log('pg 로드 실패', e.message); }
}

const users = new Map();
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const nameOf = id => (users.get(id) || {}).nick || '?';
const bot = text => io.emit('msg', { nick: '진행봇', text, bot: true });
const botTo = (id, text) => io.to(id).emit('msg', { nick: '진행봇', text, bot: true });
function pub(nick, text) {
  recent.push({ nick, text }); if (recent.length > 40) recent.shift();
  io.emit('msg', { nick, text });
  if (pool) pool.query('insert into messages(nick,text) values($1,$2)', [nick, text]).catch(() => {});
}

const BAD = ['시발','씨발','ㅅㅂ','병신','ㅂㅅ','지랄','좆','개새끼','새끼','꺼져','죽어','닥쳐','미친놈','미친년','멍청이','찐따','엿먹어'];
const norm = s => s.toLowerCase().replace(/[\s.\-_*~!?,]/g, '');
const isBad = t => { const n = norm(t); return BAD.some(w => n.includes(w)); };

const TYPES = {
  liar: { name: '라이어 게임', min: 3, emoji: '' },
  mafia: { name: '마피아', min: 4, emoji: '' },
  wordchain: { name: '끝말잇기', min: 2, emoji: '' },
  story: { name: '스토리 만들기', min: 2, emoji: '' }
};
let game = null;
const inGame = id => game && game.players.find(p => p.id === id);
function clearT() { if (game) { if (game.timer) clearTimeout(game.timer); game.timer = null; game.deadline = null; } }
function setT(ms, fn) { clearT(); game.deadline = Date.now() + ms; game.timer = setTimeout(fn, ms); }
function endGame(msg) { clearT(); game = null; if (msg) bot(msg); pushState(); }
function pushState() { for (const [id] of users) io.to(id).emit('game', view(id)); }

function view(id) {
  if (!game) return null;
  const T = TYPES[game.type];
  const v = { title: T.emoji + '' + T.name, text: '', buttons: [], players: game.players.map(p => ({ nick: p.nick, alive: p.alive !== false, host: p.id === game.host })), deadline: game.deadline || null, phase: game.phase };
  const me = inGame(id);
  if (game.phase === 'lobby') {
    v.text = `참가자 ${game.players.length}명 (최소 ${T.min}명 필요). 참가하기를 눌러 주세요!`;
    if (!me) v.buttons.push({ label: '참가하기', action: 'join' });
    else if (id !== game.host) v.buttons.push({ label: '나가기', action: 'leave' });
    if (id === game.host) { v.buttons.push({ label: '시작하기', action: 'start' }); v.buttons.push({ label: '취소', action: 'cancel', kind: 'danger' }); }
  } else GAMES[game.type].view(id, v, me);
  return v;
}

function handleAct(id, action, payload) {
  if (!users.has(id)) return;
  if (action === 'new') {
    if (game) return botTo(id, '이미 게임이 진행 중이에요!');
    if (!TYPES[payload]) return;
    game = { type: payload, phase: 'lobby', host: id, players: [{ id, nick: nameOf(id), alive: true }], timer: null, deadline: null };
    bot(`${TYPES[payload].emoji} ${nameOf(id)}님이 ${TYPES[payload].name}을(를) 열었어요! 하고 싶은 친구는 게임 창에서 '참가하기'를 눌러 주세요.`);
    return pushState();
  }
  if (!game) return;
  if (game.phase === 'lobby') {
    if (action === 'join' && !inGame(id)) { game.players.push({ id, nick: nameOf(id), alive: true }); bot(`${nameOf(id)}님이 참가했어요! (${game.players.length}명)`); }
    else if (action === 'leave' && id !== game.host) { game.players = game.players.filter(p => p.id !== id); bot(`${nameOf(id)}님이 나갔어요.`); }
    else if (action === 'cancel' && id === game.host) return endGame('게임이 취소됐어요.');
    else if (action === 'start' && id === game.host) {
      const min = TYPES[game.type].min;
      if (game.players.length < min) return botTo(id, `최소 ${min}명이 필요해요.`);
      return GAMES[game.type].start();
    }
    return pushState();
  }
  if (!inGame(id)) return;
  GAMES[game.type].act(id, action, payload);
}

/* 끝말잇기 */
const WC = {
  start() {
    game.order = shuffle(game.players); game.turn = 0; game.last = null; game.used = new Set(); game.phase = 'play';
    bot('끝말잇기 시작! 순서는 ' + game.order.map(p => p.nick).join(' → ') + '예요. 한 번에 30초 안에 말해야 해요.');
    WC.ask();
  },
  ask() {
    const p = game.order[game.turn];
    if (!game.last) bot(` ${p.nick}님 차례! 2글자 이상 단어로 시작해 주세요.`);
    else bot(` ${p.nick}님 차례! '${game.last.slice(-1)}'(으)로 시작하는 단어를 말해 주세요.`);
    setT(30000, () => { bot(` ${p.nick}님 시간 초과! 탈락이에요.`); p.alive = false; WC.next(); });
    pushState();
  },
  next() {
    const al = game.order.filter(p => p.alive);
    if (al.length <= 1) return endGame(` ${al[0] ? al[0].nick : '아무도'}님이 마지막까지 남아 우승했어요!`);
    const n = game.order.length;
    for (let k = 1; k <= n; k++) { const i = (game.turn + k) % n; if (game.order[i].alive) { game.turn = i; break; } }
    WC.ask();
  },
  chat(id, text, say) {
    const p = game.order[game.turn];
    if (p.id !== id) return false;
    const w = text.replace(/\s/g, '');
    if (!/^[가-힣]{2,}$/.test(w)) { botTo(id, '한글 2글자 이상 단어 하나만 써 주세요.'); return true; }
    if (game.last && w[0] !== game.last.slice(-1)) { botTo(id, `'${game.last.slice(-1)}'(으)로 시작해야 해요!`); return true; }
    if (game.used.has(w)) { botTo(id, '이미 나온 단어예요!'); return true; }
    game.used.add(w); game.last = w; say(); WC.next(); return true;
  },
  view(id, v) {
    const p = game.order[game.turn];
    v.text = `지금 차례: ${p.nick}` + (game.last ? ` · 마지막 단어: ${game.last}` : '') + '\n내 차례일 때 채팅창에 단어를 입력하세요.';
    if (id === game.host) v.buttons.push({ label: '게임 끝내기', action: 'stop', kind: 'danger' });
  },
  act(id, a) { if (a === 'stop' && id === game.host) endGame('끝말잇기를 마쳤어요.'); }
};

/* 스토리 만들기 */
const ST = {
  start() {
    game.order = shuffle(game.players); game.turn = 0; game.sentences = []; game.max = game.order.length * 3; game.phase = 'play';
    const seeds = ['눈이 펑펑 내리던 방학 첫날 아침, 5학년 4반 교실 문이 스르륵 열렸다.', '방학 첫날, 우리 반 단톡방에 이상한 초대장이 도착했다.', '겨울방학 둘째 날, 학교 도서관에서 반짝이는 열쇠가 발견됐다.'];
    game.seed = seeds[Math.floor(Math.random() * seeds.length)];
    bot('스토리 만들기 시작! 한 사람씩 20초 안에 한 문장을 이어 써요. 순서: ' + game.order.map(p => p.nick).join(' → '));
    bot('첫 문장: ' + game.seed);
    ST.ask();
  },
  ask() {
    const p = game.order[game.turn];
    bot(` ${p.nick}님 차례! (${game.sentences.length}/${game.max}문장)`);
    setT(20000, () => { bot(` ${p.nick}님이 시간 안에 못 썼어요.`); ST.finish(); });
    pushState();
  },
  finish() { endGame('완성된 이야기\n' + [game.seed, ...game.sentences].join('')); },
  chat(id, text, say) {
    const p = game.order[game.turn];
    if (p.id !== id) return false;
    say();
    if (text.replace(/\s/g, '').length < 4) { botTo(id, '조금 더 길게, 한 문장으로 이어 써 주세요.'); return true; }
    game.sentences.push(text);
    if (game.sentences.length >= game.max) { bot('모두 끝까지 이어 썼어요!'); ST.finish(); return true; }
    game.turn = (game.turn + 1) % game.order.length;
    ST.ask(); return true;
  },
  view(id, v) {
    const p = game.order[game.turn];
    v.text = `지금 차례: ${p.nick} (${game.sentences.length}/${game.max}문장)\n내 차례일 때 한 문장만 채팅창에 쓰세요.`;
    if (id === game.host) v.buttons.push({ label: '이야기 끝내기', action: 'stop', kind: 'danger' });
  },
  act(id, a) { if (a === 'stop' && id === game.host) ST.finish(); }
};

/* 라이어 게임 */
const TOPICS = { '음식': ['김치찌개','떡볶이','피자','치킨','라면'], '동물': ['강아지','고양이','코끼리','펭귄','토끼'], '장소': ['놀이공원','도서관','수영장','스키장','편의점'], '직업': ['의사','소방관','요리사','선생님','가수'], '겨울': ['붕어빵','핫팩','눈썰매','털장갑','군고구마'] };
const LI = {
  start() {
    const keys = Object.keys(TOPICS); game.topic = keys[Math.floor(Math.random() * keys.length)];
    const list = TOPICS[game.topic]; game.word = list[Math.floor(Math.random() * list.length)];
    game.liar = game.players[Math.floor(Math.random() * game.players.length)].id;
    game.order = shuffle(game.players); game.idx = 0; game.votes = {}; game.phase = 'describe';
    game.players.forEach(p => botTo(p.id, p.id === game.liar ? `당신은 라이어예요! 주제는 '${game.topic}'. 제시어를 모르는 척 들키지 마세요.` : `제시어는 '${game.word}' (주제: ${game.topic}). 라이어에게 들키지 않게 설명하세요.`));
    bot(`라이어 게임 시작! 주제는 '${game.topic}'. 이 중 한 명은 제시어를 몰라요. 순서대로 한 문장씩 제시어를 설명해요. 순서: ` + game.order.map(p => p.nick).join(' → '));
    LI.ask();
  },
  ask() { bot(` ${game.order[game.idx].nick}님, 제시어를 설명해 주세요! (제시어를 직접 말하면 안 돼요)`); pushState(); },
  chat(id, text, say) {
    if (game.phase === 'describe' && game.order[game.idx].id === id) {
      if (id !== game.liar && text.includes(game.word)) { botTo(id, '제시어를 직접 말하면 안 돼요! 다시 설명해 주세요.'); return true; }
      say(); game.idx++;
      if (game.idx >= game.order.length) { game.phase = 'vote'; bot('모두 설명했어요! 게임 창에서 라이어로 의심되는 사람에게 투표해 주세요.'); pushState(); }
      else LI.ask();
      return true;
    }
    if (game.phase === 'guess' && id === game.liar) {
      say();
      if (text.replace(/\s/g, '').includes(game.word)) endGame(`라이어가 제시어 '${game.word}'를 맞혔어요! 라이어(${nameOf(id)}) 승리!`);
      else endGame(`틀렸어요! 제시어는 '${game.word}'였어요. 시민 승리!`);
      return true;
    }
    return false;
  },
  tally() {
    const c = {}; Object.values(game.votes).forEach(t => { c[t] = (c[t] || 0) + 1; });
    const max = Math.max(...Object.values(c)); const top = Object.keys(c).filter(k => c[k] === max);
    const liarNick = nameOf(game.liar);
    if (top.length === 1 && top[0] === game.liar) {
      game.phase = 'guess'; bot(`라이어를 찾았어요! ${liarNick}님이 라이어였어요. 마지막 기회! 제시어를 채팅창에 맞혀 보세요.`); pushState();
    } else endGame(`라이어를 못 찾았어요! 라이어는 ${liarNick}님, 제시어는 '${game.word}'였어요. 라이어 승리!`);
  },
  view(id, v) {
    if (game.phase === 'describe') {
      v.text = (id === game.liar ? `당신은 라이어! 주제: ${game.topic}` : `제시어: ${game.word} (주제: ${game.topic})`) + `\n지금 설명 차례: ${game.order[game.idx].nick}`;
    } else if (game.phase === 'vote') {
      if (game.votes[id]) v.text = '투표 완료! 다른 친구들을 기다리는 중...';
      else { v.text = '라이어로 의심되는 사람을 골라 주세요.'; game.players.filter(p => p.id !== id).forEach(p => v.buttons.push({ label: p.nick, action: 'vote', payload: p.id })); }
    } else if (game.phase === 'guess') {
      v.text = id === game.liar ? '들켰어요! 채팅창에 제시어를 맞혀 보세요.' : '라이어가 제시어를 맞히는 중이에요...';
    }
    if (id === game.host) v.buttons.push({ label: '게임 끝내기', action: 'stop', kind: 'danger' });
  },
  act(id, a, payload) {
    if (a === 'stop' && id === game.host) return endGame('라이어 게임을 마쳤어요.');
    if (a === 'vote' && game.phase === 'vote' && !game.votes[id] && inGame(payload) && payload !== id) {
      game.votes[id] = payload; botTo(id, `${nameOf(payload)}님에게 투표했어요.`);
      if (Object.keys(game.votes).length >= game.players.length) LI.tally(); else pushState();
    }
  }
};

/* 마피아 */
const MA = {
  start() {
    const n = game.players.length; const mc = n >= 7 ? 2 : 1;
    shuffle(game.players).forEach((p, i) => { p.role = i < mc ? 'mafia' : 'citizen'; p.alive = true; });
    game.round = 0;
    game.players.forEach(p => botTo(p.id, p.role === 'mafia' ? '당신은 마피아예요! 들키지 않게 시민을 없애세요.' + (mc > 1 ? '동료: ' + game.players.filter(x => x.role === 'mafia' && x !== p).map(x => x.nick).join(', ') : '') : '당신은 시민이에요! 마피아를 찾아내세요.'));
    bot(`마피아 게임 시작! 마피아 ${mc}명이 숨어 있어요. 역할은 각자에게만 몰래 알려드렸어요.`);
    MA.night();
  },
  night() {
    game.phase = 'night'; game.picks = {}; game.round++;
    bot(` ${game.round}번째 밤이 왔어요. 모두 조용히! 마피아는 게임 창에서 한 명을 지목해 주세요.`);
    setT(40000, () => MA.resolve()); pushState();
  },
  alive() { return game.players.filter(p => p.alive); },
  win() {
    const m = MA.alive().filter(p => p.role === 'mafia').length; const c = MA.alive().length - m;
    const list = game.players.filter(p => p.role === 'mafia').map(p => p.nick).join(', ');
    if (m === 0) { endGame(`시민 승리! 마피아는 ${list}님이었어요.`); return true; }
    if (m >= c) { endGame(`마피아 승리! 마피아는 ${list}님이었어요.`); return true; }
    return false;
  },
  resolve() {
    const ch = Object.values(game.picks);
    if (!ch.length) bot('아침이 밝았어요. 조용한 밤이었어요. 아무 일도 없었어요!');
    else { const vic = game.players.find(p => p.id === ch[Math.floor(Math.random() * ch.length)]); vic.alive = false; bot(`아침이 밝았어요. 지난밤 ${vic.nick}님이 마피아에게 당했어요!`); }
    if (MA.win()) return;
    game.phase = 'talk'; bot('토론 시간이에요(90초). 누가 마피아 같은지 이야기해 보세요! 방장이 투표 시작을 누를 수 있어요.');
    setT(90000, () => MA.voteStart()); pushState();
  },
  voteStart() { game.phase = 'vote'; game.votes = {}; bot('투표 시간! 게임 창에서 마피아로 의심되는 사람을 골라 주세요. (40초)'); setT(40000, () => MA.tally()); pushState(); },
  tally() {
    const c = {}; Object.values(game.votes).forEach(t => { if (t !== 'skip') c[t] = (c[t] || 0) + 1; });
    const vals = Object.values(c); const max = vals.length ? Math.max(...vals) : 0;
    const top = Object.keys(c).filter(k => c[k] === max);
    if (max > 0 && top.length === 1) { const p = game.players.find(x => x.id === top[0]); p.alive = false; bot(`투표 결과 ${p.nick}님이 처형됐어요. ${p.nick}님은 ${p.role === 'mafia' ? '마피아' : '시민'}였어요!`); }
    else bot('동점이거나 투표가 없어서 아무도 처형되지 않았어요.');
    if (MA.win()) return;
    MA.night();
  },
  chat(id, text, say) {
    const me = inGame(id);
    if (!me) { botTo(id, '마피아 게임 중에는 참가자만 채팅할 수 있어요.'); return true; }
    if (!me.alive) { botTo(id, '탈락한 사람은 채팅할 수 없어요. 구경만 해 주세요.'); return true; }
    if (game.phase === 'night') { botTo(id, '밤에는 조용히! 채팅할 수 없어요.'); return true; }
    return false;
  },
  view(id, v, me) {
    const mine = me;
    if (!mine.alive) v.text = '탈락했어요. 구경 중이에요.';
    else if (game.phase === 'night') {
      if (mine.role === 'mafia') {
        v.text = game.picks[id] ? '지목 완료! 다른 마피아를 기다리는 중...' : '오늘 밤 누구를 지목할까요?';
        if (!game.picks[id]) game.players.filter(p => p.alive && p.role !== 'mafia').forEach(p => v.buttons.push({ label: p.nick, action: 'kill', payload: p.id }));
      } else v.text = '밤이에요. 눈을 감고 기다려 주세요...';
    } else if (game.phase === 'talk') {
      v.text = '토론 중! 채팅으로 이야기해 보세요.';
      if (id === game.host) v.buttons.push({ label: '투표 시작', action: 'skip' });
    } else if (game.phase === 'vote') {
      if (game.votes[id]) v.text = '투표 완료!';
      else { v.text = '마피아로 의심되는 사람을 골라 주세요.'; game.players.filter(p => p.alive && p.id !== id).forEach(p => v.buttons.push({ label: p.nick, action: 'vote', payload: p.id })); v.buttons.push({ label: '기권', action: 'vote', payload: 'skip' }); }
    }
    v.text += `\n내 역할: ${mine.role === 'mafia' ? '마피아 ' : '시민 '}`;
    if (id === game.host) v.buttons.push({ label: '게임 끝내기', action: 'stop', kind: 'danger' });
  },
  act(id, a, payload) {
    const me = inGame(id);
    if (a === 'stop' && id === game.host) return endGame('마피아 게임을 마쳤어요.');
    if (!me.alive) return;
    if (a === 'kill' && game.phase === 'night' && me.role === 'mafia') {
      const t = inGame(payload); if (!t || !t.alive || t.role === 'mafia') return;
      game.picks[id] = payload; botTo(id, `${t.nick}님을 지목했어요.`);
      if (Object.keys(game.picks).length >= MA.alive().filter(p => p.role === 'mafia').length) { clearT(); MA.resolve(); } else pushState();
    } else if (a === 'skip' && game.phase === 'talk' && id === game.host) MA.voteStart();
    else if (a === 'vote' && game.phase === 'vote' && !game.votes[id]) {
      if (payload !== 'skip') { const t = inGame(payload); if (!t || !t.alive || payload === id) return; }
      game.votes[id] = payload; botTo(id, '투표했어요.');
      if (Object.keys(game.votes).length >= MA.alive().length) { clearT(); MA.tally(); } else pushState();
    }
  }
};
const GAMES = { wordchain: WC, story: ST, liar: LI, mafia: MA };

const OKEXT = ['pdf','txt','csv','doc','docx','xls','xlsx','ppt','pptx','hwp','hwpx'];

io.on('connection', socket => {
  socket.on('join', (nickIn, cb) => {
    const nick = String(nickIn || '').trim().slice(0, 8);
    if (!nick) return cb && cb({ ok: false, err: '이름을 입력해 주세요.' });
    if (isBad(nick)) return cb && cb({ ok: false, err: '쓸 수 없는 이름이에요.' });
    for (const u of users.values()) if (u.nick === nick) return cb && cb({ ok: false, err: '이미 쓰는 이름이에요.' });
    users.set(socket.id, { nick, warn: 0, muteUntil: 0 });
    cb && cb({ ok: true });
    socket.emit('history', recent);
    bot(` ${nick}님이 5학년 4반에 들어왔어요!`);
    io.emit('users', [...users.values()].map(u => u.nick));
    socket.emit('game', view(socket.id));
  });
  socket.on('chat', raw => {
    const u = users.get(socket.id); if (!u) return;
    const text = String(raw || '').trim().slice(0, 200); if (!text) return;
    if (u.muteUntil > Date.now()) return botTo(socket.id, `잠시 쉬는 중이에요. ${Math.ceil((u.muteUntil - Date.now()) / 1000)}초 뒤에 다시 말할 수 있어요.`);
    if (isBad(text)) {
      u.warn++;
      if (u.warn >= 3) { u.warn = 0; u.muteUntil = Date.now() + 60000; return botTo(socket.id, '나쁜 말을 계속해서 60초 동안 채팅이 제한돼요.'); }
      return botTo(socket.id, `나쁜 말은 안 돼요. 경고 ${u.warn}/3 (3번이면 1분 동안 채팅 제한)`);
    }
    const say = () => pub(u.nick, text);
    const h = game && game.phase !== 'lobby' ? GAMES[game.type].chat : null;
    if (h && h(socket.id, text, say)) return;
    say();
  });
  socket.on('photo', (data, cb) => {
    const u = users.get(socket.id); if (!u) return;
    const no = t => cb && cb({ ok: false, err: t });
    if (u.muteUntil > Date.now()) return no('지금은 사진을 보낼 수 없어요.');
    if (game && game.phase !== 'lobby') return no('게임 중에는 사진을 보낼 수 없어요.');
    if (typeof data !== 'string' || data.length > 600000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(data)) return no('사진이 너무 크거나 형식이 맞지 않아요.');
    if (Date.now() - (u.lastPhoto || 0) < 3000) return no('사진은 3초에 한 번만 보낼 수 있어요.');
    u.lastPhoto = Date.now();
    io.emit('msg', { nick: u.nick, image: data });
    cb && cb({ ok: true });
  });
  socket.on('file', (d, cb) => {
    const u = users.get(socket.id); if (!u) return;
    const no = t => cb && cb({ ok: false, err: t });
    if (u.muteUntil > Date.now()) return no('지금은 파일을 보낼 수 없어요.');
    if (game && game.phase !== 'lobby') return no('게임 중에는 파일을 보낼 수 없어요.');
    if (!d || typeof d.name !== 'string' || typeof d.data !== 'string' || d.data.length > 2900000) return no('파일이 너무 크거나 형식이 맞지 않아요.');
    const name = d.name.replace(/[\x00-\x1f\\\/<>"']/g, '').slice(-60);
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (!name.includes('.') || !OKEXT.includes(ext)) return no('올릴 수 없는 파일 종류예요. (pdf, txt, csv, doc, docx, xls, xlsx, ppt, pptx, hwp, hwpx)');
    const m = d.data.match(/^data:[^;,]*;base64,([A-Za-z0-9+\/=]+)$/);
    if (!m) return no('파일 형식이 맞지 않아요.');
    if (Date.now() - (u.lastUp || 0) < 3000) return no('파일은 3초에 한 번만 보낼 수 있어요.');
    u.lastUp = Date.now();
    io.emit('msg', { nick: u.nick, file: { name, size: Math.floor(m[1].length * 3 / 4), data: 'data:application/octet-stream;base64,' + m[1] } });
    cb && cb({ ok: true });
  });
  socket.on('act', d => { try { handleAct(socket.id, d && d.action, d && d.payload); } catch (e) { console.log('act 오류', e); } });
  socket.on('disconnect', () => {
    const u = users.get(socket.id); if (!u) return;
    if (game && inGame(socket.id)) {
      if (game.phase === 'lobby' && socket.id !== game.host) game.players = game.players.filter(p => p.id !== socket.id);
      else { users.delete(socket.id); bot(`${u.nick}님이 나가서 게임이 끝났어요.`); endGame(); }
    }
    users.delete(socket.id);
    bot(`${u.nick}님이 나갔어요.`);
    io.emit('users', [...users.values()].map(x => x.nick));
    pushState();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('방학 이야기 서버 시작:', PORT));
