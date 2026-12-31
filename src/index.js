import { DurableObject } from 'cloudflare:workers';
import crypto from 'node:crypto';
import questions from './questions.js';
import dynamic from './dynamic.js';
import roomModule from './room.js';
import health from '../data/questions/health.json';
import parli from '../data/questions/hosa_parli.json';
import notes from '../data/questions/notes.json';
import sources from '../data/questions/sources.json';

const { QuestionBank, CATEGORY_GROUPS } = questions;
const { Room } = roomModule;
const bank = new QuestionBank([...health, ...parli, ...notes, ...sources].filter((q) => !dynamic.REPLACES.has(q.id)));
bank.addDynamic(dynamic.DYNAMIC);

const ROOM_CODE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_ROOMS = 2000;
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000;
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' };

function normalizeCode(code) {
  return typeof code === 'string' ? code.trim().toLowerCase() : '';
}

function randomCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (const b of crypto.randomBytes(5)) s += alphabet[b % alphabet.length];
  return s;
}

/** One Durable Object holds every room, like the single Node process did. */
export class Hub extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.rooms = new Map();
    this.emptyTimers = new Map();
    this.sockets = new Map(); // socket id -> socket
    // Leaderboard totals are the one thing that must survive restarts and deploys.
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stats (
      key TEXT PRIMARY KEY, name TEXT NOT NULL, answered INTEGER NOT NULL, correct INTEGER NOT NULL)`);
  }

  recordAnswer({ key, name, correct }) {
    try {
      this.sql.exec(`INSERT INTO stats (key, name, answered, correct) VALUES (?, ?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET name = excluded.name, answered = answered + 1, correct = correct + excluded.correct`,
      key, name, correct ? 1 : 0);
    } catch (err) {
      console.error('Leaderboard write failed:', err);
    }
  }

  leaderboard(column) {
    const tiebreak = column === 'correct' ? 'answered ASC' : 'correct DESC';
    return this.sql.exec(`SELECT name, answered, correct FROM stats WHERE ${column} > 0
      ORDER BY ${column} DESC, ${tiebreak}, name LIMIT 25`).toArray();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const origin = request.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return new Response('Forbidden', { status: 403 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      this.connect(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return this.api(url);
  }

  api(url) {
    const { rooms } = this;
    const json = (data, status = 200) => Response.json(data, { status, headers: SECURITY });
    const path = url.pathname;
    if (path === '/healthz') return json({ ok: true, questions: bank.size, rooms: rooms.size });
    if (path === '/api/leaderboard') return json({ answered: this.leaderboard('answered'), correct: this.leaderboard('correct') });
    if (path === '/api/categories') return json({ total: bank.size, categories: bank.categoryCounts(), groups: CATEGORY_GROUPS });
    if (path === '/api/rooms') {
      const list = [...rooms.values()]
        .filter((r) => r.settings.public && r.onlinePlayers.length > 0)
        .map((r) => r.summary())
        .sort((a, b) => b.online - a.online);
      return json({ rooms: list });
    }
    if (path.startsWith('/api/rooms/')) {
      const room = rooms.get(normalizeCode(path.slice('/api/rooms/'.length)));
      return json(room ? { exists: true, ...room.summary() } : { exists: false });
    }
    if (path === '/api/new-room-code') {
      let code;
      do { code = randomCode(); } while (rooms.has(code));
      return json({ code });
    }
    if (path === '/api/questions') {
      const p = url.searchParams;
      return json(bank.search({
        query: (p.get('q') || '').slice(0, 200), category: p.get('category') || '', type: p.get('type') || 'all',
        limit: p.get('limit') ?? undefined, offset: p.get('offset') ?? undefined,
      }));
    }
    return json({ error: 'Not found' }, 404);
  }

  emitTo(socket, event, payload) {
    try { socket.ws.send(JSON.stringify({ e: event, p: payload })); } catch { /* closed */ }
  }

  getOrCreateRoom(code, settings) {
    let room = this.rooms.get(code);
    if (room) return room;
    if (this.rooms.size >= MAX_ROOMS) return null;
    room = new Room({
      code,
      bank,
      settings,
      onAnswer: (a) => this.recordAnswer(a),
      broadcast: (event, payload) => {
        for (const s of this.sockets.values()) if (s.channel === code) this.emitTo(s, event, payload);
      },
    });
    this.rooms.set(code, room);
    return room;
  }

  scheduleEmptyCheck(room) {
    clearTimeout(this.emptyTimers.get(room.code));
    this.emptyTimers.set(room.code, setTimeout(() => {
      this.emptyTimers.delete(room.code);
      if (room.onlinePlayers.length === 0) {
        room.destroy();
        this.rooms.delete(room.code);
      }
    }, EMPTY_ROOM_TTL_MS));
  }

  connect(ws) {
    const socket = { id: crypto.randomUUID(), ws, data: {}, channel: null };
    this.sockets.set(socket.id, socket);
    const { rooms, emptyTimers } = this;
    const ctx = () => {
      const room = socket.data.roomCode ? rooms.get(socket.data.roomCode) : null;
      return room && room.players.has(socket.data.playerId) ? { room, playerId: socket.data.playerId } : null;
    };
    const handlers = {};
    const reply = (ack, result) => { if (typeof ack === 'function') ack(result); };
    // Simple token bucket: ~30 events/second sustained, bursts up to 60.
    let tokens = 60;
    let last = Date.now();
    const allow = () => {
      const now = Date.now();
      tokens = Math.min(60, tokens + ((now - last) / 1000) * 30);
      last = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    };

    handlers['room:join'] = (payload, ack) => {
      payload = payload && typeof payload === 'object' ? payload : {};
      const code = normalizeCode(payload.code);
      if (!ROOM_CODE_RE.test(code)) return reply(ack, { error: 'Room names may only use letters, numbers and dashes (max 32).' });
      if (socket.data.roomCode) return reply(ack, { error: 'Already in a room.' });
      const settings = {};
      if (payload.create && typeof payload.create === 'object') {
        if (typeof payload.create.public === 'boolean') settings.public = payload.create.public;
      }
      const room = this.getOrCreateRoom(code, settings);
      if (!room) return reply(ack, { error: 'The server is full. Try again later.' });
      socket.channel = code; // join the channel first so this socket also receives the broadcast state
      const pid = typeof payload.pid === 'string' && /^[a-f0-9]{32}$/.test(payload.pid) ? payload.pid : '';
      const statKey = pid ? crypto.createHash('sha256').update(pid).digest('hex') : '';
      const res = room.join(socket.id, { name: payload.name, token: payload.token, statKey });
      if (res.error) {
        socket.channel = null;
        if (room.players.size === 0) { room.destroy(); rooms.delete(code); }
        return reply(ack, { error: res.error });
      }
      socket.data.roomCode = code;
      socket.data.playerId = res.player.id;
      clearTimeout(emptyTimers.get(code));
      reply(ack, {
        ok: true,
        you: { id: res.player.id, token: res.player.token, name: res.player.name },
        state: room.snapshot(),
        log: room.log.slice(-60),
        history: room.history.slice(0, 30),
        serverNow: Date.now(),
      });
    };

    Object.assign(handlers, {
      'room:next': (c) => c.room.next(c.playerId),
      'room:buzz': (c, p) => c.room.buzzIn(c.playerId, { voice: !!(p && p.voice), shown: p && p.shown }),
      'room:live': (c, p) => c.room.liveAnswer(c.playerId, p && p.text),
      'room:answer': (c, p) => c.room.submitAnswer(c.playerId, p && p.text, p && p.alternatives),
      'room:pause': (c) => c.room.togglePause(c.playerId),
      'room:settings': (c, p) => c.room.updateSettings(c.playerId, p),
      'room:chat': (c, p) => c.room.chat(c.playerId, p && p.text),
      'room:rename': (c, p) => c.room.rename(c.playerId, p && p.name),
      'room:override': (c, p) => c.room.override(c.playerId, p && Number.isInteger(p.index) ? p.index : undefined),
      'room:reset-scores': (c) => c.room.resetScores(c.playerId),
      'room:make-host': (c, p) => c.room.makeHost(c.playerId, p && p.playerId),
      'room:kick': (c, p) => {
        const res = c.room.kick(c.playerId, p && p.playerId);
        if (res.ok) {
          for (const sid of res.sockets) {
            const s = this.sockets.get(sid);
            if (s) {
              this.emitTo(s, 'room:kicked', { message: 'You were removed from the room by the host.' });
              s.channel = null;
              s.data.roomCode = null;
              s.data.playerId = null;
            }
          }
          return { ok: true };
        }
        return res;
      },
    });

    const guarded = (event, fn) => (payload, ack) => {
      if (!allow()) return reply(ack, { error: 'Too many requests — slow down.' });
      const c = ctx();
      if (!c) return reply(ack, { error: 'Join a room first.' });
      let result;
      try {
        result = fn(c, payload);
      } catch (err) {
        console.error(`Error handling ${event}:`, err);
        result = { error: 'Server error.' };
      }
      reply(ack, result);
    };

    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string' || ev.data.length > 1e5) return ws.close(1009);
      if (ev.data === 'ping') return ws.send('pong');
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || typeof m.e !== 'string') return;
      const ack = (r) => { try { ws.send(JSON.stringify({ a: m.id, r })); } catch { /* closed */ } };
      if (m.e === 'room:join') return handlers['room:join'](m.p, ack);
      if (Object.hasOwn(handlers, m.e)) guarded(m.e, handlers[m.e])(m.p, ack);
    });

    let gone = false;
    const onClose = () => {
      if (gone) return;
      gone = true;
      this.sockets.delete(socket.id);
      const code = socket.data.roomCode;
      const room = code ? rooms.get(code) : null;
      if (!room) return;
      if (room.leave(socket.id)) this.scheduleEmptyCheck(room);
    };
    ws.addEventListener('close', () => { onClose(); try { ws.close(1000); } catch { /* done */ } });
    ws.addEventListener('error', onClose);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (/^\/room\/[^/]+$/.test(url.pathname)) {
      const page = await env.ASSETS.fetch(new URL('/room', url));
      return new Response(page.body, { status: page.status, headers: { ...Object.fromEntries(page.headers), ...SECURITY } });
    }
    if (url.pathname === '/ws' || url.pathname === '/healthz' || url.pathname.startsWith('/api/')) {
      return env.HUB.get(env.HUB.idFromName('hub')).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
