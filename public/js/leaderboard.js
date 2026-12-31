(function () {
  'use strict';
  const { el, getJSON } = window.HBR;

  function fill(id, rows, column) {
    const table = document.getElementById(id);
    table.replaceChildren();
    if (!rows.length) { table.append(el('tr', null, el('td', { class: 'muted', text: 'No answers yet. Be the first!' }))); return; }
    rows.forEach((r, i) => table.append(el('tr', null,
      el('td', { text: `${i + 1}. ${r.name}` }),
      el('td', { text: column === 'correct' ? `${r.correct} of ${r.answered}` : String(r.answered) }))));
  }

  async function load() {
    try {
      const data = await getJSON('/api/leaderboard');
      fill('board-answered', data.answered, 'answered');
      fill('board-correct', data.correct, 'correct');
    } catch { /* try again on the next tick */ }
  }

  load();
  setInterval(load, 10000);
})();
