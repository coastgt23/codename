'use strict';

// Codename Online Battle - zero-dependency HTTP polling relay.
// Designed for free managed hosts (Vercel/Render/Koyeb/Railway), no VPS required.
// Codename Engine 1.0.1 talks to this with openfl.net.URLLoader.

const http = require('http');
const crypto = require('crypto');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 7777);
const MAX_BODY = 16 * 1024;
const MAX_NAME = 24;
const MAX_CODE = 12;
const CLIENT_TTL_MS = 90 * 1000;
const MAX_UPDATES_PER_SEC = 10;
const MAX_SCORE_STEP = 5000;
const START_COUNTDOWN_MS = 4000;
const STALE_GUEST_MS = 12 * 1000;
const SERVICE_VERSION = 3;

/** @type {Map<number, any>} */
const clients = new Map();
/** @type {Map<string, any>} */
const rooms = new Map();
let nextId = 1;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store'
};

function now() {
  return Date.now();
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  }, CORS));
  res.end(body);
}

function ok(res, extra) {
  sendJson(res, 200, Object.assign({ ok: true }, extra || {}));
}

// Client-side URLLoader implementations often turn HTTP 4xx/5xx into ioError
// and hide the JSON body, so application errors are returned as HTTP 200.
function fail(res, message, status) {
  sendJson(res, status || 200, { ok: false, error: String(message) });
}

function cleanString(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function cleanCode(value) {
  return cleanString(value, MAX_CODE).toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function randomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 5; i++) out += alphabet[crypto.randomInt(0, alphabet.length)];
  return out;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(value, min, max) {
  return Math.max(min, Math.min(max, Math.floor(num(value, min))));
}

function readBody(req) {
  // Vercel may parse JSON bodies before calling the function. Reuse that
  // object instead of waiting on a stream that has already been consumed.
  if (req.body != null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      return Promise.resolve(req.body);
    }
    if (Buffer.isBuffer(req.body)) req.body = req.body.toString('utf8');
    if (typeof req.body === 'string') {
      try {
        const parsed = JSON.parse(req.body);
        return Promise.resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (_) {
        return Promise.reject(new Error('Invalid JSON body.'));
      }
    }
  }

  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > MAX_BODY) {
        reject(new Error('Request body too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (_) {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function getClient(id) {
  const client = clients.get(Number(id));
  if (!client) return null;
  client.lastSeen = now();
  return client;
}

function peerInfo(id) {
  if (id == null) return null;
  const client = clients.get(id);
  if (!client) return null;
  return { id: client.id, name: client.name };
}

function roomOf(client) {
  if (!client || !client.roomCode) return null;
  const room = rooms.get(client.roomCode);
  if (!room) {
    client.roomCode = null;
    return null;
  }
  return room;
}

function inRoom(room, client) {
  return room && client && (room.hostId === client.id || room.guestId === client.id);
}

function bump(room) {
  room.seq = (room.seq || 0) + 1;
  room.updated = now();
}

function resetMatch(room) {
  room.phase = 'waiting';
  room.scores = {};
  room.finals = {};
  room.finished = {};
  room.result = null;
  room.startAt = null;
  room.startedAt = null;
}

function leaveRoom(client, result) {
  const room = roomOf(client);
  if (!room) return;

  if (room.hostId === client.id) room.hostId = null;
  if (room.guestId === client.id) room.guestId = null;
  client.roomCode = null;

  if (room.hostId == null && room.guestId == null) {
    rooms.delete(room.code);
    return;
  }

  // Promote the remaining player so a room is never left without a host.
  if (room.hostId == null && room.guestId != null) {
    room.hostId = room.guestId;
    room.guestId = null;
  }
  if (room.guestId === room.hostId) room.guestId = null;

  if (result) {
    room.phase = 'finished';
    room.result = result;
    room.startAt = null;
  } else {
    resetMatch(room);
  }
  bump(room);
}

function rowFor(room, id) {
  if (id == null) return null;
  const info = peerInfo(id);
  const score = (room.finals && room.finals[id]) || (room.scores && room.scores[id]) || {
    s: 0, a: 0, m: 0, c: 0
  };
  return Object.assign({}, score, {
    id,
    name: info ? info.name : 'Player'
  });
}

function stateFor(room, client) {
  const rivalId = room.hostId === client.id ? room.guestId : room.hostId;
  const startInMs = room.phase === 'playing' && room.startAt
    ? Math.max(0, room.startAt - now())
    : 0;

  return {
    ok: true,
    t: 'state',
    code: room.code,
    seq: room.seq,
    round: room.round || 0,
    host: peerInfo(room.hostId),
    guest: peerInfo(room.guestId),
    you: peerInfo(client.id),
    isHost: room.hostId === client.id,
    rival: rivalId != null ? peerInfo(rivalId) : null,
    song: room.song,
    diff: room.diff,
    phase: room.phase,
    peerConnected: rivalId != null,
    rivalScore: rivalId != null ? (room.scores[rivalId] || null) : null,
    rivalFinished: rivalId != null && room.finished[rivalId] === true,
    result: room.result || null,
    startAt: room.startAt || null,
    startInMs,
    serverTime: now()
  };
}

function makeScore(payload) {
  return {
    s: clampInt(payload.s, 0, 100000000),
    a: Math.max(0, Math.min(1, num(payload.a, 0))),
    m: clampInt(payload.m, 0, 1000000),
    c: clampInt(payload.c, 0, 1000000),
    at: now()
  };
}

function applyScore(room, client, payload, isFinal) {
  const next = makeScore(payload);
  const prev = room.scores[client.id];
  if (prev) {
    if (next.s < prev.s) next.s = prev.s;
    if (next.m < prev.m) next.m = prev.m;
    if (!isFinal && next.s > prev.s + MAX_SCORE_STEP) {
      next.s = prev.s + MAX_SCORE_STEP;
    }
  }
  next.a = Math.max(0, Math.min(1, next.a));
  room.scores[client.id] = next;
  return next;
}

function decideWinnerId(room) {
  const aId = room.hostId;
  const bId = room.guestId;
  const a = room.finals[aId];
  const b = room.finals[bId];
  if (!a || !b) return null;

  if (a.s !== b.s) return a.s > b.s ? aId : bId;
  if (a.a !== b.a) return a.a > b.a ? aId : bId;
  if (a.m !== b.m) return a.m < b.m ? aId : bId;
  return null;
}

function makeResult(room, winnerId, reason) {
  const winner = winnerId != null ? rowFor(room, winnerId) : null;
  return {
    winnerId: winnerId != null ? winnerId : null,
    winnerName: winner ? winner.name : null,
    reason: reason || 'score',
    rows: [rowFor(room, room.hostId), rowFor(room, room.guestId)]
  };
}

function handleHealth(_req, res) {
  ok(res, {
    service: 'codename-online-battle',
    version: SERVICE_VERSION,
    uptime: process.uptime(),
    rooms: rooms.size,
    players: clients.size
  });
}

function handleHost(req, res, body) {
  const client = getClient(body.id);
  if (!client) return fail(res, 'Unknown session. Restart the mod.');

  client.name = cleanString(body.name, MAX_NAME) || ('Player ' + client.id);
  let code = cleanCode(body.code) || randomCode();

  const existing = rooms.get(code);
  if (existing && existing.hostId !== client.id) {
    const host = clients.get(existing.hostId);
    const hostActive = host && now() - host.lastSeen < STALE_GUEST_MS;
    if (hostActive || now() - existing.updated < 5000) {
      return fail(res, 'Room code ' + code + ' is already in use. Change HOST_CODE.');
    }
    rooms.delete(code);
  }

  leaveRoom(client);
  if (rooms.has(code)) rooms.delete(code);

  const room = {
    code,
    hostId: client.id,
    guestId: null,
    song: cleanString(body.song, 64) || 'unknown',
    diff: cleanString(body.diff, 32) || 'normal',
    phase: 'waiting',
    scores: {},
    finals: {},
    finished: {},
    result: null,
    round: 0,
    startAt: null,
    startedAt: null,
    seq: 0,
    created: now(),
    updated: now()
  };

  rooms.set(code, room);
  client.roomCode = code;
  bump(room);
  ok(res, { id: client.id, code: room.code, song: room.song, diff: room.diff, round: room.round });
  console.log(`[room] ${code} hosted by ${client.name} (${room.song}/${room.diff})`);
}

function handleJoin(req, res, body) {
  const client = getClient(body.id);
  if (!client) return fail(res, 'Unknown session. Restart the mod.');

  client.name = cleanString(body.name, MAX_NAME) || ('Player ' + client.id);
  const code = cleanCode(body.code);
  const room = rooms.get(code);
  if (!room) return fail(res, 'Room ' + (code || '?') + ' does not exist.');
  if (room.hostId === client.id) return fail(res, 'You are already hosting that room.');

  if (room.guestId != null && room.guestId !== client.id) {
    const existingGuest = clients.get(room.guestId);
    if (existingGuest && now() - existingGuest.lastSeen < STALE_GUEST_MS) {
      return fail(res, 'That room is full.');
    }
  }

  leaveRoom(client);
  room.guestId = client.id;
  client.roomCode = code;
  resetMatch(room);
  bump(room);
  ok(res, { id: client.id, code: room.code, song: room.song, diff: room.diff, round: room.round });
  console.log(`[room] ${client.name} joined ${code}`);
}

function handleSession(req, res, body) {
  const name = cleanString(body.name, MAX_NAME) || 'Player';
  const client = {
    id: nextId++,
    name,
    roomCode: null,
    lastSeen: now(),
    rateSecond: 0,
    rateCount: 0
  };
  clients.set(client.id, client);
  ok(res, { id: client.id, name: client.name });
}

function handleStart(req, res, body) {
  const client = getClient(body.id);
  const room = roomOf(client);
  if (!inRoom(room, client)) return fail(res, 'Join or host a room first.');
  if (room.hostId !== client.id) return fail(res, 'Only the host can start the match.');
  if (room.guestId == null) return fail(res, 'Waiting for a rival to join.');

  room.song = cleanString(body.song, 64) || room.song;
  room.diff = cleanString(body.diff, 32) || room.diff;
  room.round = (room.round || 0) + 1;
  room.phase = 'playing';
  room.scores = {};
  room.finals = {};
  room.finished = {};
  room.result = null;
  room.startedAt = now();
  room.startAt = now() + START_COUNTDOWN_MS;
  bump(room);

  ok(res, {
    started: true,
    round: room.round,
    startAt: room.startAt,
    startInMs: START_COUNTDOWN_MS,
    serverTime: now(),
    song: room.song,
    diff: room.diff
  });
  console.log(`[match] ${room.code} round ${room.round} starts ${room.song}/${room.diff}`);
}

function handleScore(req, res, body) {
  const client = getClient(body.id);
  const room = roomOf(client);
  if (!inRoom(room, client)) return fail(res, 'Join or host a room first.');
  if (room.phase !== 'playing') return ok(res, { ignored: true });
  if (room.startAt != null && now() < room.startAt) {
    return ok(res, { ignored: true, reason: 'countdown' });
  }

  const song = cleanString(body.song, 64);
  const diff = cleanString(body.diff, 32);
  if (song && song !== room.song) return fail(res, 'Song mismatch. Both players must play the same song.');
  if (diff && diff !== room.diff) return fail(res, 'Difficulty mismatch. Both players must play the same chart.');

  const second = Math.floor(now() / 1000);
  if (client.rateSecond === second) {
    client.rateCount++;
    if (client.rateCount > MAX_UPDATES_PER_SEC) return ok(res, { ignored: true });
  } else {
    client.rateSecond = second;
    client.rateCount = 1;
  }

  applyScore(room, client, body, false);
  bump(room);
  ok(res, { accepted: true });
}

function handleFinish(req, res, body) {
  const client = getClient(body.id);
  const room = roomOf(client);
  if (!inRoom(room, client)) return fail(res, 'Join or host a room first.');
  if (room.phase === 'finished' && room.result && room.result.reason === 'forfeit') {
    return ok(res, { result: room.result, alreadyFinished: true });
  }
  if (room.phase !== 'playing' && room.phase !== 'finished') {
    return ok(res, { ignored: true });
  }

  const score = applyScore(room, client, body, true);
  room.finals[client.id] = Object.assign({}, score);
  room.finished[client.id] = true;
  bump(room);

  if (!room.finished[room.hostId] || !room.finished[room.guestId]) {
    return ok(res, { waitingForRival: true, round: room.round });
  }

  const winnerId = decideWinnerId(room);
  room.phase = 'finished';
  room.startAt = null;
  room.result = makeResult(room, winnerId, 'score');
  bump(room);
  ok(res, { result: room.result, round: room.round });
  console.log(`[match] ${room.code} round ${room.round} finished: ${winnerId != null ? winnerId : 'tie'}`);
}

function handleState(req, res, body) {
  const code = cleanCode(body.code);
  const client = getClient(body.id);
  if (!client) return fail(res, 'Unknown session. Restart the mod.');
  if (!code) return fail(res, 'Missing room code.');

  const room = rooms.get(code);
  if (!room) return fail(res, 'Room does not exist.');
  if (!inRoom(room, client)) return fail(res, 'You are not in that room.');

  room.updated = now();
  ok(res, stateFor(room, client));
}

function handleLeave(req, res, body) {
  const client = getClient(body.id);
  if (!client) return ok(res, { left: true });

  const room = roomOf(client);
  let result = null;

  if (room && room.phase === 'playing' && room.hostId != null && room.guestId != null && inRoom(room, client)) {
    const otherId = room.hostId === client.id ? room.guestId : room.hostId;
    const other = rowFor(room, otherId);
    result = {
      winnerId: otherId,
      winnerName: other ? other.name : null,
      reason: 'forfeit',
      rows: [rowFor(room, room.hostId), rowFor(room, room.guestId)]
    };
  }

  leaveRoom(client, result);
  ok(res, { left: true, result });
}

async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  const url = new URL(req.url || '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && (path === '/' || path === '/api')) {
    return ok(res, {
      service: 'codename-online-battle',
      version: SERVICE_VERSION,
      endpoints: ['/health', '/api/session', '/api/host', '/api/join', '/api/start', '/api/score', '/api/finish', '/api/state', '/api/leave']
    });
  }
  if (req.method === 'GET' && path === '/health') return handleHealth(req, res);
  if (req.method === 'GET' && path === '/api/state') {
    return handleState(req, res, {
      code: url.searchParams.get('code'),
      id: url.searchParams.get('id')
    });
  }
  if (req.method !== 'POST') return fail(res, 'Not found.', 404);

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return fail(res, err.message);
  }

  switch (path) {
    case '/api/session': return handleSession(req, res, body);
    case '/api/host': return handleHost(req, res, body);
    case '/api/join': return handleJoin(req, res, body);
    case '/api/start': return handleStart(req, res, body);
    case '/api/score': return handleScore(req, res, body);
    case '/api/finish': return handleFinish(req, res, body);
    case '/api/leave': return handleLeave(req, res, body);
    case '/api/state': return handleState(req, res, body);
    default: return fail(res, 'Not found.', 404);
  }
}

function handler(req, res) {
  handleRequest(req, res).catch(err => {
    console.error(err);
    if (!res.headersSent) fail(res, 'Internal server error.', 500);
    else res.end();
  });
}

const server = http.createServer(handler);

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Codename Online Battle server listening on http://${HOST}:${PORT}`);
    console.log('No VPS needed. Deploy this folder to a free Node web service.');
  });

  setInterval(() => {
    const cutoff = now() - CLIENT_TTL_MS;
    for (const [id, client] of clients.entries()) {
      if (client.lastSeen < cutoff) {
        leaveRoom(client);
        clients.delete(id);
      }
    }
    for (const [code, room] of rooms.entries()) {
      if (room.hostId == null && room.guestId == null) rooms.delete(code);
      else if (room.updated < now() - 30 * 60 * 1000) rooms.delete(code);
    }
  }, 30000).unref();
}

module.exports = { handler, server, handleRequest };
