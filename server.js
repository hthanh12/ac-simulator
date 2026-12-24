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
    locked: room.locked,
    hostId: room.hostId,
    people: room.people.map((person) => ({
      id: person.id,
      name: person.name,
      seat: person.seat,
      color: person.color,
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

function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 20);
}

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
      color: COLORS[seat],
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
    const before = JSON.stringify(room.ac);
    if (!applyAction(room.ac, message.action)) {
      send(ws, { type: 'error', message: 'The air conditioner is broken.' });
      return;
    }
    const changed = JSON.stringify(room.ac) !== before;
    broadcastRoom(room, { action: message.action, actorId: ws.id, changed });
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
  // 'http://localhost:3000',
];

const wss = new WebSocketServer({
  server,
  maxPayload: 1024, // 1KB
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
  sockets.add(ws);
  send(ws, { type: 'hello', id: ws.id });
  send(ws, { type: 'lobby', rooms: lobbySnapshot() });

  ws.on('message', (data) => handleMessage(ws, data.toString()));
  ws.on('close', () => {
    sockets.delete(ws);
    if (ws.roomId) removeFromRoom(ws);
  });
});

server.listen(PORT, () => {
  console.log(`AC simulator listening on http://localhost:${PORT}`);
});
