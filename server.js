const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PEOPLE = 4;
const ROOM_IDS = [1, 2, 3];
const COLORS = ['#38bdf8', '#fb923c', '#a78bfa', '#34d399'];
const ACTIONS = new Set(['power', 'tempUp', 'tempDown', 'mode', 'fan', 'swing', 'night', 'broken']);

let nextId = 1;

function freshAc() {
  return {
    on: false,
    temp: 24,
    modeIndex: 0,
    fanIndex: 1,
    swing: false,
    night: false,
    broken: false,
  };
}

function makeRoom(id) {
  return {
    id,
    ac: freshAc(),
    monitor: freshMonitor(),
    timer: null,
    alarm: null,
    alarmTimer: null,
    alarmAt: 0,
    ...freshExtras(),
    powerAt: 0,
    locked: true,
    hostId: null,
    people: [],
    clients: new Map(),
  };
}

const rooms = Object.fromEntries(ROOM_IDS.map((id) => [id, makeRoom(id)]));
const sockets = new Set();

function publicRoom(room) {
  return {
    id: room.id,
    ac: room.ac,
    monitor: room.monitor,
    serverNow: Date.now(),
    repair: room.repair,
    ambient: room.ambient,
    votes: room.votes,
    kwh: room.kwh,
    locked: room.locked,
    hostId: room.hostId,
    people: room.people.map((person) => ({
      id: person.id,
      name: person.name,
      seat: person.seat,
      color: person.color,
      idle: person.idle,
    })),
  };
}

function lobbySnapshot() {
  return ROOM_IDS.map((id) => {
    const room = rooms[id];
    return {
      id,
      count: room.people.length,
      max: MAX_PEOPLE,
      names: room.people.map((person) => person.name),
    };
  });
}

function send(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastLobby() {
  const payload = { type: 'lobby', rooms: lobbySnapshot() };
  for (const ws of sockets) send(ws, payload);
}

function broadcastRoom(room, extra = {}) {
  const payload = { type: 'room', room: publicRoom(room), ...extra };
  for (const client of room.clients.values()) send(client, payload);
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max);
}
const cleanName = (value) => cleanText(value, 20);

function freshMonitor() {
  return { queue: [], currentIndex: 0, volume: 80, muted: false, loop: false, startedAt: null, endsAt: null };
}

function parseMedia(raw) {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, '');
  if (host.startsWith('[') || /(^|\.)(localhost|local)$/.test(host)
    || /^(0|10|127)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(host)) return null;
  const yt = host.replace(/^(www|m|music)\./, '');
  let id = null;
  if (yt === 'youtu.be') id = url.pathname.slice(1);
  if (yt === 'youtube.com') id = url.searchParams.get('v') || (url.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/) || [])[1];
  if (id) return /^[a-zA-Z0-9_-]{11}$/.test(id) ? { type: 'youtube', url: url.href, videoId: id } : null;
  return { type: /\.(mp4|webm|ogg)$/i.test(url.pathname) ? 'video' : 'image', url: url.href };
}

// Starts the current item. Images get 5s; videos wait for a client to report the duration.
function play(room) {
  const m = room.monitor;
  clearTimeout(room.timer);
  const item = m.queue[m.currentIndex];
  m.startedAt = item ? Date.now() : null;
  m.endsAt = null;
  room.votes = [];
  if (item && item.durationSec) schedule(room, item.durationSec);
}

function schedule(room, seconds) {
  const m = room.monitor;
  m.endsAt = m.startedAt + seconds * 1000;
  clearTimeout(room.timer);
  room.timer = setTimeout(() => { advance(room); broadcastRoom(room); }, Math.max(0, m.endsAt - Date.now()));
}

// Finished items leave the queue unless loop is on.
function advance(room) {
  const m = room.monitor;
  if (m.loop) m.currentIndex = (m.currentIndex + 1) % (m.queue.length || 1);
  else m.queue.splice(m.currentIndex, 1);
  if (m.currentIndex >= m.queue.length) m.currentIndex = 0;
  play(room);
}

function handleMonitor(ws, room, message) {
  const m = room.monitor;
  const fail = (text) => send(ws, { type: 'error', message: text });
  const current = m.queue[m.currentIndex];
  if (message.type === 'queueAdd') {
    const media = parseMedia(message.url);
    if (!media) return fail('That link is not allowed. Use a public http or https link.');
    if (m.queue.filter((q) => q.addedById === ws.id).length >= 2) return fail('You already have 2 links in the queue.');
    m.queue.push({
      ...media,
      id: `q${nextId++}`,
      title: cleanText(message.title, 80) || media.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 80),
      addedById: ws.id,
      addedByName: ws.name,
      addedAt: Date.now(),
      durationSec: media.type === 'image' ? 5 : null,
    });
    if (m.queue.length === 1) play(room);
  } else if (message.type === 'queueRemove') {
    const i = m.queue.findIndex((q) => q.id === message.id);
    if (i < 0) return;
    if (m.queue[i].addedById !== ws.id && room.hostId !== ws.id) return fail('You can only remove your own links.');
    const wasCurrent = i === m.currentIndex;
    m.queue.splice(i, 1);
    if (i < m.currentIndex) m.currentIndex -= 1;
    if (m.currentIndex >= m.queue.length) m.currentIndex = 0;
    if (wasCurrent) play(room);
  } else if (message.type === 'duration') {
    const sec = Number(message.durationSec);
    if (!current || current.id !== message.id || current.durationSec || !(sec >= 1 && sec <= 21600)) return;
    current.durationSec = sec;
    schedule(room, sec);
  } else {
    if (room.locked && room.hostId !== ws.id) return fail('Only the room head can control the TV.');
    if (message.type === 'next') {
      if (!current || message.id !== current.id) return;
      advance(room);
    } else {
      const v = Number(message.volume);
      if (message.volume !== undefined && v >= 0 && v <= 100) m.volume = Math.round(v);
      if (typeof message.muted === 'boolean') m.muted = message.muted;
      if (typeof message.loop === 'boolean') m.loop = message.loop;
    }
  }
  broadcastRoom(room);
}

function setAlarm(room, alarm) {
  clearTimeout(room.alarmTimer);
  room.alarm = alarm;
  for (const client of room.clients.values()) send(client, { type: 'fireAlarm', active: Boolean(alarm), ...alarm });
  if (alarm) room.alarmTimer = setTimeout(() => setAlarm(room, null), 8000);
}

function freshExtras() {
  return { repair: null, ambient: { rain: false, lofi: false, thunder: false }, votes: [], kwh: 0, safeUntil: 0 };
}

const fx = (room, kind, text = '') => {
  for (const client of room.clients.values()) send(client, { type: 'fx', kind, text });
};

function breakAc(room) {
  room.ac.broken = true;
  room.ac.on = false;
  room.kwh = 0;
  room.repair = { progress: 0, target: 10, lastSlapBy: null, bucketActive: false };
  fx(room, 'broke', '⚠️ The AC overworked and broke! Team up to fix it!');
}

function fixAc(room, text) {
  room.ac.broken = false;
  room.repair = null;
  room.kwh = 0;
  room.safeUntil = Date.now() + 150000;
  fx(room, 'fixed', text);
}

function checkVotes(room) {
  const item = room.monitor.queue[room.monitor.currentIndex];
  if (item && room.votes.length > room.people.length / 2) advance(room);
}

const COOLDOWNS = { fixTap: 250, slapAc: 1000, toggleBucket: 500, setAmbient: 300, powerOut: 1000, swapSeat: 1200, voteSkip: 500, emote: 800 };
const EMOTES = ['🥶', '🥵', '🔥', '😂'];

function handleExtra(ws, room, message) {
  const { type } = message;
  const now = Date.now();
  if (now - (ws.last[type] || 0) < COOLDOWNS[type]) return;
  ws.last[type] = now;
  const person = room.people.find((p) => p.id === ws.id);
  const repair = room.repair;

  if (type === 'fixTap') {
    if (!repair) return;
    repair.progress += 1;
    if (repair.progress >= repair.target) fixAc(room, '🔧 The team fixed the AC!');
    else fx(room, 'clank');
  } else if (type === 'slapAc') {
    if (!repair) return;
    repair.lastSlapBy = ws.name;
    if (Math.random() < 0.5) fixAc(room, `👋 ${ws.name} slapped the AC and it worked!`);
    else fx(room, 'worse', `👋 ${ws.name} slapped it... made it worse!`);
  } else if (type === 'toggleBucket') {
    if (!repair) return;
    repair.bucketActive = !repair.bucketActive;
  } else if (type === 'setAmbient') {
    if (!Object.hasOwn(room.ambient, message.key) || typeof message.on !== 'boolean') return;
    room.ambient[message.key] = message.on;
  } else if (type === 'powerOut') {
    if (now - room.powerAt < 30000) {
      send(ws, { type: 'error', message: `Breaker is cooling down (${Math.ceil((30000 - now + room.powerAt) / 1000)}s).` });
      return;
    }
    room.powerAt = now;
    fx(room, 'blackout', `⚡ ${ws.name} tripped the breaker!`);
  } else if (type === 'swapSeat') {
    const { seat } = message;
    if (!Number.isInteger(seat) || seat < 0 || seat >= MAX_PEOPLE || room.people.some((p) => p.seat === seat)) return;
    person.seat = seat;
  } else if (type === 'voteSkip') {
    const item = room.monitor.queue[room.monitor.currentIndex];
    if (!item || message.id !== item.id) return;
    room.votes = room.votes.includes(ws.id) ? room.votes.filter((id) => id !== ws.id) : [...room.votes, ws.id];
    checkVotes(room);
  } else if (type === 'emote') {
    if (!EMOTES.includes(message.emote)) return;
    for (const client of room.clients.values()) send(client, { type: 'fx', kind: 'emote', id: ws.id, text: message.emote });
  }
  broadcastRoom(room);
}

// Any deliberate action wakes a person up.
function touch(ws) {
  const room = rooms[ws.roomId];
  const person = room && room.people.find((p) => p.id === ws.id);
  if (!person) return;
  person.lastActiveAt = Date.now();
  if (person.idle) {
    person.idle = false;
    broadcastRoom(room);
  }
}

setInterval(() => {
  for (const room of Object.values(rooms)) {
    let changed = false;
    for (const p of room.people) {
      if (!p.idle && Date.now() - p.lastActiveAt > 60000) { p.idle = true; changed = true; }
    }
    if (changed) broadcastRoom(room);
    const { on, broken, temp, fanIndex } = room.ac;
    if (!on && room.kwh) room.kwh = 0;
    else if (on && !broken) room.kwh += ((0.6 + (30 - temp) * 0.08) * (0.7 + fanIndex * 0.3)) / 3600;
    else continue;
    for (const client of room.clients.values()) send(client, { type: 'kwh', kwh: room.kwh });
  }
}, 1000);

// Random overheat.
setInterval(() => {
  for (const room of Object.values(rooms)) {
    const { on, broken, temp, fanIndex } = room.ac;
    if (!room.people.length || !on || broken || Date.now() < room.safeUntil) continue;
    if (Math.random() < (temp === 16 && fanIndex === 3 ? 0.07 : 0.025)) {
      breakAc(room);
      broadcastRoom(room);
    }
  }
}, 17000);

function freeSeat(room) {
  const taken = new Set(room.people.map((person) => person.seat));
  for (let seat = 0; seat < MAX_PEOPLE; seat += 1) {
    if (!taken.has(seat)) return seat;
  }
  return -1;
}

function resetRoomIfEmpty(room) {
  if (room.people.length > 0) return;
  room.ac = freshAc();
  clearTimeout(room.timer);
  clearTimeout(room.alarmTimer);
  room.monitor = freshMonitor();
  room.alarm = null;
  Object.assign(room, freshExtras());
  room.locked = true;
  room.hostId = null;
}

function removeFromRoom(ws, { leaving } = {}) {
  const room = rooms[ws.roomId];
  if (!room) return;
  const person = room.people.find((entry) => entry.id === ws.id);
  room.people = room.people.filter((entry) => entry.id !== ws.id);
  room.clients.delete(ws.id);
  const wasHost = room.hostId === ws.id;
  if (wasHost) {
    room.hostId = room.people[0] ? room.people[0].id : null;
    room.locked = true;
  }
  ws.roomId = null;
  room.votes = room.votes.filter((id) => id !== ws.id);
  if (room.votes.length) checkVotes(room);
  resetRoomIfEmpty(room);
  if (person) {
    broadcastRoom(room, { leaveId: person.id });
  }
  broadcastLobby();
  if (leaving) send(ws, { type: 'left' });
}

function applyAction(ac, action) {
  if (ac.broken && action !== 'broken' && action !== 'night') {
    return false;
  }
  switch (action) {
    case 'power':
      ac.on = !ac.on;
      return true;
    case 'tempUp':
      if (ac.temp < 30) ac.temp += 1;
      return true;
    case 'tempDown':
      if (ac.temp > 16) ac.temp -= 1;
      return true;
    case 'mode':
      ac.modeIndex = (ac.modeIndex + 1) % 4;
      return true;
    case 'fan':
      ac.fanIndex = (ac.fanIndex + 1) % 4;
      return true;
    case 'swing':
      ac.swing = !ac.swing;
      return true;
    case 'night':
      ac.night = !ac.night;
      return true;
    case 'broken':
      ac.broken = !ac.broken;
      if (ac.broken) ac.on = false;
      return true;
    default:
      return false;
  }
}

function handleMessage(ws, raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'join') {
    const name = cleanName(message.name);
    const roomId = Number(message.roomId);
    const room = rooms[roomId];
    if (!name) {
      send(ws, { type: 'error', message: 'Type a name first.' });
      return;
    }
    if (!room) {
      send(ws, { type: 'error', message: 'That room does not exist.' });
      return;
    }
    if (ws.roomId) removeFromRoom(ws);
    if (room.people.length >= MAX_PEOPLE) {
      send(ws, { type: 'error', message: 'That room is full.' });
      broadcastLobby();
      return;
    }
    const seat = freeSeat(room);
    const person = {
      id: ws.id,
      name,
      seat,
      color: COLORS.find((c) => !room.people.some((p) => p.color === c)),
      lastActiveAt: Date.now(),
      idle: false,
    };
    const isFirst = room.people.length === 0;
    room.people.push(person);
    room.clients.set(ws.id, ws);
    ws.roomId = roomId;
    ws.name = name;
    if (isFirst || !room.hostId) {
      room.hostId = person.id;
      room.locked = true;
    }
    broadcastRoom(room, { arriveId: person.id });
    if (room.alarm) send(ws, { type: 'fireAlarm', active: true, ...room.alarm });
    broadcastLobby();
    return;
  }

  if (message.type === 'leave') {
    if (ws.roomId) removeFromRoom(ws, { leaving: true });
    return;
  }

  if (message.type === 'action') {
    const room = rooms[ws.roomId];
    if (!room) return;
    if (room.locked && room.hostId !== ws.id) {
      send(ws, { type: 'error', message: 'Only the room head can use the remote.' });
      return;
    }
    if (!ACTIONS.has(message.action)) return;
    touch(ws);
    if (message.action === 'broken') {
      if (!room.ac.broken) breakAc(room);
      broadcastRoom(room);
      return;
    }
    const before = JSON.stringify(room.ac);
    if (!applyAction(room.ac, message.action)) {
      send(ws, { type: 'error', message: 'The air conditioner is broken.' });
      return;
    }
    const changed = JSON.stringify(room.ac) !== before;
    broadcastRoom(room, { action: message.action, actorId: ws.id, changed });
    return;
  }

  const here = rooms[ws.roomId];
  if (!here) return;
  if (message.type !== 'duration') touch(ws);
  if (Object.hasOwn(COOLDOWNS, message.type)) {
    handleExtra(ws, here, message);
    return;
  }
  if (['queueAdd', 'queueRemove', 'duration', 'next', 'monitorSet'].includes(message.type)) {
    handleMonitor(ws, here, message);
    return;
  }
  if (message.type === 'fireAlarm') {
    const wait = 10000 - (Date.now() - here.alarmAt);
    if (wait > 0) {
      send(ws, { type: 'error', message: `Alarm is cooling down (${Math.ceil(wait / 1000)}s).` });
      return;
    }
    here.alarmAt = Date.now();
    setAlarm(here, { triggeredByName: ws.name, byId: ws.id });
    return;
  }
  if (message.type === 'resetAlarm') {
    if (here.alarm && (here.hostId === ws.id || here.alarm.byId === ws.id)) setAlarm(here, null);
    return;
  }

  if (message.type === 'setLock') {
    const room = rooms[ws.roomId];
    if (!room || room.hostId !== ws.id) return;
    room.locked = Boolean(message.locked);
    broadcastRoom(room, {});
  }
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath !== '/' && urlPath !== '/index.html') {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

const ALLOWED_ORIGINS = [
  'https://hthanh12.github.io',
  // 'https://ac-simulator.onrender.com',
  // 'http://localhost:3000',
];

const wss = new WebSocketServer({
  server,
  maxPayload: 2048,
  verifyClient: (info, done) => {
    const origin = info.origin || '';
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return done(true);
    return done(false, 403, 'Forbidden');
  },
});

wss.on('connection', (ws) => {
  ws.id = `p${nextId}`;
  nextId += 1;
  ws.roomId = null;
  ws.last = {};
  sockets.add(ws);
  send(ws, { type: 'hello', id: ws.id });
  send(ws, { type: 'lobby', rooms: lobbySnapshot() });

  let windowStart = 0;
  let count = 0;
  ws.on('error', () => {}); // e.g. oversized payload; the socket closes itself
  ws.on('message', (data) => {
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; count = 0; }
    if (++count <= 10) handleMessage(ws, data.toString());
  });
  ws.on('close', () => {
    sockets.delete(ws);
    if (ws.roomId) removeFromRoom(ws);
  });
});

server.listen(PORT, () => {
  console.log(`AC simulator listening on http://localhost:${PORT}`);
});