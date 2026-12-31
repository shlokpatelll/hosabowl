/* Shared helpers for all pages. No user-provided text is ever inserted as HTML. */
(function () {
  'use strict';

  const NAME_KEY = 'hbr:name';

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, v);
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return node;
  }

  function getName() {
    try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; }
  }
  function setName(name) {
    try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ }
  }
  function getToken(code) {
    try { return localStorage.getItem(`hbr:token:${code}`) || ''; } catch { return ''; }
  }
  function setToken(code, token) {
    try { localStorage.setItem(`hbr:token:${code}`, token); } catch { /* ignore */ }
  }

  /** A random id for this browser, so leaderboard totals add up across rooms. */
  let playerId = '';
  function getPlayerId() {
    if (playerId) return playerId;
    try { playerId = localStorage.getItem('hbr:pid') || ''; } catch { /* ignore */ }
    if (!/^[a-f0-9]{32}$/.test(playerId)) {
      playerId = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem('hbr:pid', playerId); } catch { /* ignore */ }
    }
    return playerId;
  }

  let toastTimer = null;
  function toast(message, isError) {
    let t = document.querySelector('.toast');
    if (!t) { t = el('div', { class: 'toast', role: 'status' }); document.body.appendChild(t); }
    t.textContent = message;
    t.classList.toggle('error', !!isError);
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2800);
  }

  async function getJSON(url) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Request failed: ${res.status}`);
    return res.json();
  }

  /** Ask for a display name with a small modal. Resolves with the name. */
  function askName(defaultName) {
    return new Promise((resolve) => {
      const input = el('input', { type: 'text', maxlength: '24', placeholder: 'Your name', value: defaultName || '', id: 'name-modal-input' });
      const done = () => {
        const v = input.value.trim().slice(0, 24);
        if (!v) { input.focus(); return; }
        setName(v);
        backdrop.remove();
        resolve(v);
      };
      const backdrop = el('div', { class: 'modal-backdrop' },
        el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
          el('h2', { text: 'What should we call you?' }),
          el('p', { class: 'muted small', text: 'Your name is shown to other players in the room.' }),
          input,
          el('button', { class: 'btn btn-primary', id: 'name-modal-ok', onclick: done }, 'Continue')));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(); });
      document.body.appendChild(backdrop);
      input.focus();
    });
  }

  window.HBR = { getPlayerId, el, getName, setName, getToken, setToken, toast, getJSON, askName };
})();
