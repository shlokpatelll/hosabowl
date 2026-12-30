/* Small Socket.IO-style client over a plain WebSocket (only what room.js uses). */
(function (root) {
  'use strict';
  root.io = function io(base, opts) {
    if (typeof base === 'object') { opts = base; base = undefined; }
    const origin = typeof base === 'string' ? base : root.location.origin;
    const url = origin.replace(/^http/, 'ws') + '/ws';
    const handlers = {};
    const acks = new Map();
    let ws = null, nextId = 1, wanted = false, retry = 500, ping = null, timer = null;
    const fire = (e, p) => (handlers[e] || []).forEach((fn) => fn(p));

    function open() {
      const s = new root.WebSocket(url);
      ws = s;
      s.onopen = () => {
        retry = 500;
        ping = setInterval(() => s.send('ping'), 25000);
        fire('connect');
      };
      s.onmessage = (ev) => {
        if (ev.data === 'pong') return;
        const m = JSON.parse(ev.data);
        if (m.a !== undefined) {
          const fn = acks.get(m.a);
          acks.delete(m.a);
          if (fn) fn(m.r);
        } else fire(m.e, m.p);
      };
      s.onclose = () => {
        if (ws !== s) return;
        drop('transport close');
        if (wanted) { timer = setTimeout(open, retry); retry = Math.min(5000, retry * 2); }
      };
    }
    function drop(reason) {
      clearInterval(ping);
      acks.clear();
      ws = null;
      fire('disconnect', reason);
    }

    const socket = {
      on(e, fn) { (handlers[e] = handlers[e] || []).push(fn); return socket; },
      emit(e, p, ack) {
        if (typeof p === 'function') { ack = p; p = undefined; }
        if (!ws || ws.readyState !== 1) { if (ack) ack({ error: 'Not connected yet.' }); return socket; }
        const id = nextId++;
        if (ack) acks.set(id, ack);
        ws.send(JSON.stringify({ id, e, p }));
        return socket;
      },
      connect() { if (!wanted) { wanted = true; open(); } return socket; },
      disconnect() {
        wanted = false;
        clearTimeout(timer);
        const s = ws;
        if (s) { drop('io client disconnect'); s.close(1000); }
        return socket;
      },
    };
    if (!opts || opts.autoConnect !== false) socket.connect();
    return socket;
  };
})(typeof window !== 'undefined' ? window : globalThis);
