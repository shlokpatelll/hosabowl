(function () {
  'use strict';
  const { el, getName, setName, toast, getJSON } = window.HBR;
  const CODE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

  const nameInput = document.getElementById('name');
  nameInput.value = getName();
  nameInput.addEventListener('change', () => setName(nameInput.value.trim()));

  function ensureName() {
    const v = nameInput.value.trim();
    if (v) setName(v);
    return true; // the room page asks for a name if none is set
  }

  function slugify(s) {
    return s.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/^-+/, '').slice(0, 32);
  }

  document.getElementById('solo-btn').addEventListener('click', async () => {
    ensureName();
    const { code } = await getJSON('/api/new-room-code');
    location.href = `/room/solo-${code}?private=1`;
  });

  document.getElementById('speak-btn').addEventListener('click', async () => {
    ensureName();
    const { code } = await getJSON('/api/new-room-code');
    location.href = `/room/solo-${code}?private=1&speak=1`;
  });

  document.getElementById('create-btn').addEventListener('click', async () => {
    ensureName();
    const raw = document.getElementById('create-code').value;
    const priv = document.getElementById('create-private').checked;
    let code = slugify(raw);
    if (raw.trim() && !CODE_RE.test(code)) { toast('Use letters, numbers and dashes only.', true); return; }
    if (code) {
      const info = await getJSON(`/api/rooms/${encodeURIComponent(code)}`);
      if (info.exists && !confirm(`Room "${code}" already exists. Join it instead?`)) return;
    } else {
      code = (await getJSON('/api/new-room-code')).code;
    }
    location.href = `/room/${encodeURIComponent(code)}${priv ? '?private=1' : ''}`;
  });

  async function join() {
    ensureName();
    const code = slugify(document.getElementById('join-code').value);
    if (!CODE_RE.test(code)) { toast('Enter a valid room code.', true); return; }
    const info = await getJSON(`/api/rooms/${encodeURIComponent(code)}`);
    if (!info.exists && !confirm(`No room named "${code}" is running. Create it?`)) return;
    location.href = `/room/${encodeURIComponent(code)}`;
  }
  document.getElementById('join-btn').addEventListener('click', join);
  document.getElementById('join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

  async function loadRooms() {
    const list = document.getElementById('room-list');
    try {
      const { rooms } = await getJSON('/api/rooms');
      list.replaceChildren();
      if (!rooms.length) {
        list.appendChild(el('li', { class: 'muted' }, 'No public rooms right now — create one!'));
        return;
      }
      for (const r of rooms) {
        list.appendChild(el('li', null,
          el('div', null,
            el('strong', { text: r.code }), ' ',
            el('span', { class: 'muted small', text: `${r.online} online · host ${r.host || '—'} · Q${r.questionNumber}` })),
          el('a', { class: 'btn btn-sm btn-primary', href: `/room/${encodeURIComponent(r.code)}`, onclick: ensureName }, 'Join')));
      }
    } catch {
      list.replaceChildren(el('li', { class: 'muted' }, 'Could not load rooms.'));
    }
  }

  async function loadCategories() {
    try {
      const data = await getJSON('/api/categories');
      document.getElementById('total-count').textContent = `${data.total} questions`;
      const table = document.getElementById('cat-table');
      table.replaceChildren();
      for (const c of data.categories) {
        if (!c.count) continue;
        table.appendChild(el('tr', null,
          el('td', null, el('a', { href: `/browse?category=${encodeURIComponent(c.name)}`, text: c.name })),
          el('td', { text: String(c.count) })));
      }
    } catch {
      document.getElementById('total-count').textContent = '?';
    }
  }

  loadRooms();
  loadCategories();
  setInterval(loadRooms, 8000);
})();
