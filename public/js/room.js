(function () {
  'use strict';
  const { el, getName, setName, getToken, setToken, toast, getJSON, askName } = window.HBR;
  const $ = (id) => document.getElementById(id);
  const CODE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

  const code = decodeURIComponent(location.pathname.split('/')[2] || '').toLowerCase();
  const params = new URLSearchParams(location.search);
  const wantPrivate = params.get('private') === '1';

  let me = null;          // { id, token, name }
  let S = null;           // latest room snapshot from the server
  let words = [];         // every word of question number `qn`
  let shown = 0;          // how many of them are on screen
  let nextWordAt = 0;     // when the next one appears
  let wordEls = [];       // the on-screen span for each word
  let qn = 0;
  let categories = [];    // [{name, count}]
  let groups = {};
  let history = [];
  let timer = null;       // { kind, endsAt, total, paused, remaining }
  let lastAnsweringId = null;
  let pendingBuzz = false;    // buzz sent, waiting for the server to confirm
  let pendingSubmit = false;  // Enter pressed before the buzz was confirmed
  let joined = false;

  // Speaking mode is a personal choice, so it lives in this browser and not in the room settings.
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const MODE_KEY = 'hbr:answerMode';
  const SPEAK_MS = 5000;
  const speakLink = params.get('speak') === '1';
  let speakMode = false;
  try { speakMode = !!SR && (speakLink || localStorage.getItem(MODE_KEY) === 'speak'); } catch { speakMode = !!SR && speakLink; }
  let voice = null;           // the current listening turn

  const socket = io({ autoConnect: false, transports: ['websocket', 'polling'] });

  // ------------------------------------------------------------------ setup

  function fatal(message) {
    $('room-grid').classList.add('hidden');
    const box = $('fatal');
    box.classList.remove('hidden');
    box.replaceChildren(el('h2', { text: message }), el('a', { class: 'btn btn-primary', href: '/' }, 'Back to home'));
  }

  async function init() {
    if (!CODE_RE.test(code)) { fatal('That room name is not valid.'); return; }
    $('room-code').textContent = code;
    document.title = `${code} — HOSA Bowl Reader`;
    try {
      const data = await getJSON('/api/categories');
      categories = data.categories.filter((c) => c.count > 0);
      groups = data.groups;
    } catch { /* settings still work without counts */ }
    buildCategoryControls();
    let name = getName();
    if (!name) name = await askName('');
    me = { name };
    initSpeakControls();
    socket.connect();
  }

  socket.on('connect', () => {
    socket.emit('room:join', { code, pid: window.HBR.getPlayerId(), name: getName() || me.name, token: getToken(code), create: { public: !wantPrivate } }, (res) => {
      if (!res || res.error) { fatal((res && res.error) || 'Could not join the room.'); socket.disconnect(); return; }
      me = res.you;
      setToken(code, me.token);
      joined = true;
      history = res.history || [];
      renderHistory();
      $('log').replaceChildren();
      (res.log || []).forEach(addLog);
      qn = 0; // force a full redraw of the question
      applyState(res.state);
      // The "Speaking practice" button on the home page starts without multiple choice.
      if (speakLink && !qn && code.startsWith('solo-') && isHost()) send('room:settings', { questionType: 'free' });
    });
  });

  socket.on('disconnect', (reason) => {
    if (joined && reason !== 'io client disconnect') toast('Connection lost — reconnecting…', true);
  });

  socket.on('room:state', (s) => { if (joined) applyState(s); });
  socket.on('room:live', ({ playerId, text }) => {
    if (S && S.buzz && S.buzz.playerId === playerId) {
      S.buzz.liveText = text;
      renderLive();
    }
  });
  socket.on('room:log', (entry) => { if (joined) addLog(entry); });
  socket.on('room:history', (entry) => {
    history.unshift(entry);
    history = history.slice(0, 30);
    renderHistory();
  });
  socket.on('room:history-update', (entry) => {
    const i = history.findIndex((h) => h.number === entry.number);
    if (i !== -1) history[i] = entry;
    renderHistory();
  });
  socket.on('room:kicked', ({ message }) => {
    joined = false;
    socket.disconnect();
    fatal(message);
  });

  function send(event, payload) {
    return new Promise((resolve) => {
      socket.emit(event, payload, (res) => {
        if (res && res.error) toast(res.error, true);
        resolve(res || {});
      });
    });
  }

  // ------------------------------------------------------------------ state

  const isHost = () => S && me && S.hostId === me.id;
  const canControl = () => S && (!S.settings.controlled || isHost());
  const myAnswerTurn = () => S && S.state === 'buzz' && S.buzz && S.buzz.playerId === me.id;

  function applyState(s) {
    const prev = S;
    S = s;
    if (s.question) {
      const speed = s.settings.readingSpeed;
      const at = s.question.wordIndex;
      if (s.question.number !== qn) {
        qn = s.question.number;
        words = s.question.words.slice();
        shown = at;                                        // above 0 only when joining mid-question
        nextWordAt = performance.now() + Math.min(400, speed);
      } else if (s.state === 'revealed') {
        shown = words.length;
      } else if (s.state === 'buzz') {
        shown = Math.max(shown, at);                       // freeze, never take words back
      } else if (!prev || prev.state === 'buzz' || prev.paused) {
        nextWordAt = performance.now() + speed;            // reading again
      }
    }

    // Timer for answering / buzz window.
    if (s.state === 'buzz' && s.buzz) {
      timer = { kind: 'answer', endsAt: performance.now() + s.buzz.remainingMs, total: s.buzz.totalMs };
    } else if (s.state === 'window') {
      timer = s.paused
        ? { kind: 'window', paused: true, remaining: s.windowRemainingMs, total: s.windowTotalMs }
        : { kind: 'window', endsAt: performance.now() + s.windowRemainingMs, total: s.windowTotalMs };
    } else {
      timer = null;
    }

    // Answer box: open + focus when it becomes my turn.
    const mine = myAnswerTurn();
    const form = $('answer-form');
    const input = $('answer-input');
    if (mine) {
      const newTurn = lastAnsweringId !== me.id || !prev || prev.state !== 'buzz';
      form.classList.remove('hidden');
      // Keep anything typed while the buzz was in flight (the box opens optimistically).
      if (newTurn && !s.buzz.prompted && !pendingBuzz) input.value = '';
      if (!s.buzz.voice) input.focus();
      // A prompt ("be more specific") opens the mic again.
      else if (s.buzz.prompted && !(prev && prev.buzz && prev.buzz.prompted)) startListening();
    } else if (!pendingBuzz) {
      stopListening();
      form.classList.add('hidden');
      if (document.activeElement === input) input.blur();
    }
    lastAnsweringId = s.buzz ? s.buzz.playerId : null;
    $('prompt-note').classList.toggle('hidden', !(mine && s.buzz.prompted));

    renderControls();
    renderStatus();
    renderQuestionText();
    renderLive();
    renderReveal();
    renderScoreboard();
    renderSettings();
  }

  // ------------------------------------------------------------------ rendering

  function renderControls() {
    const next = $('next-btn');
    const label = { lobby: 'Start', reading: 'Skip', window: 'Skip', buzz: 'Next', revealed: 'Next' }[S.state] || 'Next';
    next.replaceChildren(label, el('kbd', { text: 'N' }));
    next.disabled = S.state === 'buzz' || !canControl();

    const pause = $('pause-btn');
    pause.replaceChildren(S.paused ? 'Resume' : 'Pause', el('kbd', { text: 'P' }));
    pause.disabled = !(S.state === 'reading' || S.state === 'window') || !canControl();

    const buzz = $('buzz-btn');
    const locked = S.lockedOut.includes(me.id);
    buzz.disabled = !((S.state === 'reading' || S.state === 'window') && !S.paused && !locked);
    buzz.replaceChildren(locked && S.state !== 'revealed' ? 'Locked out' : speakMode ? '🎤 Buzz & speak' : 'Buzz', el('kbd', { text: 'Space' }));
  }

  function renderStatus() {
    const line = $('status-line');
    line.replaceChildren();
    if (!S.question) {
      line.append(el('span', null, 'Press ', el('strong', { text: 'Start' }), ' (or ', el('kbd', { text: 'N' }), ') to read the first question.'));
      return;
    }
    line.append(el('strong', { text: `Question ${S.question.number}` }), el('span', { class: 'badge', text: S.question.category }));
    if (S.question.hasChoices) line.append(el('span', { class: 'badge gray', text: 'multiple choice — type the letter or the answer' }));
    let text = '';
    if (S.paused) text = 'Paused';
    else if (S.state === 'reading') text = 'Reading…';
    else if (S.state === 'buzz') text = S.buzz.playerId === me.id ? 'Your answer!' : `${S.buzz.name} is answering…`;
    else if (S.state === 'window') text = 'Buzz now!';
    else if (S.state === 'revealed') text = 'Answer revealed — press Next';
    line.append(el('span', { text: `· ${text}` }));
  }

  function renderQuestionText() {
    const box = $('question-text');
    box.replaceChildren();
    if (!S || !S.question) {
      box.append(el('span', { class: 'placeholder', text: 'Questions are revealed one word at a time. Buzz as soon as you know the answer!' }));
      return;
    }
    const revealed = S.state === 'revealed';
    const correctLetter = revealed && S.reveal ? S.reveal.correctLetter : null;
    const marks = new Map();
    for (const r of S.results || []) {
      const at = Math.min(r.wordIndex, words.length);
      if (!marks.has(at)) marks.set(at, []);
      marks.get(at).push(r);
    }
    const markEl = (r) => el('span', { class: `buzz-mark ${r.verdict}`, title: `${r.name}: ${r.text || '(no answer)'}`, text: r.verdict === 'correct' ? '✓' : '✗' });

    // Every word is laid out up front (hidden), so lines never jump while it is being read.
    const labels = new Set(S.question.labels || []);
    let current = el('span');
    box.append(current);
    const add = (node) => {
      if (current.childNodes.length) current.append(' ');
      current.append(node);
    };
    wordEls = words.map((w, i) => {
      (marks.get(i) || []).forEach((r) => add(markEl(r)));
      if (S.state === 'buzz' && i === shown) add(bell());
      const span = el('span', { class: i < shown ? 'w' : 'w hid', text: w });
      if (labels.has(i)) {
        current = el('span', { class: `choice${correctLetter && w[0] === correctLetter ? ' correct' : ''}` });
        box.append(current);
        current.append(span);
      } else {
        add(span);
      }
      return span;
    });
    for (const [at, list] of marks) if (at >= words.length) list.forEach((r) => add(markEl(r)));
    if (S.state === 'buzz' && shown >= words.length) add(bell());
  }

  function bell() {
    return el('span', { class: 'buzz-mark', style: 'background:#b7791f;color:#fff', text: '🔔' });
  }

  /** Put words on screen on a steady clock, independent of the network. */
  function revealWords(now) {
    if (!S || !S.question || S.paused || pendingBuzz) return;
    if (S.state !== 'reading' && S.state !== 'window') return;
    if (shown >= words.length || now < nextWordAt) return;
    const speed = S.settings.readingSpeed;
    if (wordEls[shown]) wordEls[shown].classList.remove('hid');
    shown += 1;
    // Keep an even rhythm; after a long stall (hidden tab) restart the beat instead of rushing.
    nextWordAt = now - nextWordAt > speed ? now + speed : nextWordAt + speed;
  }

  function renderLive() {
    const box = $('live-answer');
    if (S && S.state === 'buzz' && S.buzz && S.buzz.playerId !== me.id) {
      box.classList.remove('hidden');
      box.replaceChildren(el('strong', { text: S.buzz.name }), ` is answering${S.buzz.prompted ? ' (prompted)' : ''}: `, el('span', { text: S.buzz.liveText || '…' }));
    } else {
      box.classList.add('hidden');
    }
  }

  function renderReveal() {
    const card = $('reveal');
    if (S.state !== 'revealed' || !S.reveal) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    const r = S.reveal;
    $('reveal-answer').textContent = r.correctLetter ? `${r.correctLetter}) ${r.answer}` : r.answer;
    $('reveal-alts').textContent = r.acceptable && r.acceptable.length ? `Also accepted: ${r.acceptable.join('; ')}` : '';
    const list = $('reveal-verdicts');
    list.replaceChildren();
    const reasonText = { dead: 'Nobody buzzed in time.', skipped: 'Question skipped.', 'all-locked': 'Everyone answered incorrectly.' }[r.reason];
    if (!S.results.length && reasonText) list.append(el('li', { class: 'muted', text: reasonText }));
    for (const res of S.results) {
      list.append(el('li', null,
        el('strong', { text: res.name }), ': ', el('span', { text: res.text ? `"${res.text}"` : '(no answer)' }), ' — ',
        el('span', { class: res.verdict === 'correct' ? 'v-correct' : 'v-incorrect', text: res.verdict + (res.overridden ? ' (override)' : '') }),
        res.points ? el('span', { class: 'muted', text: ` (${res.points > 0 ? '+' : ''}${res.points})` }) : null));
    }
    const mine = S.results.filter((x) => x.playerId === me.id);
    card.classList.toggle('correct', mine.some((x) => x.verdict === 'correct'));
    card.classList.toggle('incorrect', mine.length > 0 && !mine.some((x) => x.verdict === 'correct'));
    const canOverride = S.results.some((x) => x.verdict === 'incorrect') && (isHost() || S.players.length === 1);
    $('override-btn').classList.toggle('hidden', !canOverride);
    const src = $('reveal-source');
    src.replaceChildren();
    if (r.source) {
      src.append('Source: ', linkify(r.source));
      const originLabel = {
        scraped: 'published sample question',
        generated: 'written from source material',
        oer: 'from an openly licensed textbook',
        dataset: 'from an open question dataset',
        custom: 'added by you',
      }[r.origin] || r.origin;
      if (originLabel) src.append(el('span', { text: ` · ${originLabel}` }));
      if (r.license) src.append(el('span', { text: ` · ${r.license}` }));
    }
  }

  /** Turn http(s) URLs into links without ever using innerHTML. */
  function linkify(text) {
    const frag = document.createDocumentFragment();
    const re = /https?:\/\/[^\s)]+/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      frag.append(text.slice(last, m.index));
      frag.append(el('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer', text: m[0] }));
      last = m.index + m[0].length;
    }
    frag.append(text.slice(last));
    return frag;
  }

  function renderScoreboard() {
    const body = $('scoreboard');
    body.replaceChildren();
    for (const p of S.players) {
      const actions = el('span', { class: 'player-actions' });
      if (isHost() && p.id !== me.id) {
        actions.append(
          el('button', { title: 'Make host', onclick: () => send('room:make-host', { playerId: p.id }) }, 'host'),
          el('button', { title: 'Remove from room', onclick: () => { if (confirm(`Remove ${p.name}?`)) send('room:kick', { playerId: p.id }); } }, 'kick'));
      }
      const locked = S.lockedOut.includes(p.id) && S.state !== 'revealed';
      body.append(el('tr', { class: `${p.id === me.id ? 'me' : ''} ${locked ? 'locked' : ''}`, dataset: { player: p.id } },
        el('td', null, el('span', { class: 'pname' },
          el('span', { class: `dot${p.online ? ' on' : ''}` }),
          el('span', { text: p.name }),
          S.hostId === p.id ? el('span', { title: 'Host', text: ' ★' }) : null,
          p.id === me.id ? el('span', { class: 'muted small', text: ' (you)' }) : null)),
        el('td', { class: 'num', text: String(p.score) }),
        el('td', { class: 'num small muted', text: `${p.correct}/${p.negs}/${p.incorrect}` }),
        el('td', { class: 'num' }, actions)));
    }
    $('reset-btn').classList.toggle('hidden', !isHost());
  }

  function speedToSlider(ms) { return 840 - ms; }
  function sliderToSpeed(v) { return 840 - Number(v); }

  function renderSettings() {
    const st = S.settings;
    $('settings-fs').disabled = !canControl();
    $('host-fs').disabled = !isHost();
    $('controlled-badge').classList.toggle('hidden', !st.controlled);
    const setVal = (id, v) => { const n = $(id); if (document.activeElement !== n) n.value = v; };
    setVal('s-speed', speedToSlider(st.readingSpeed));
    $('s-speed-label').textContent = `${st.readingSpeed} ms/word (~${Math.round(60000 / st.readingSpeed)} wpm)`;
    setVal('s-answer', st.answerTime);
    setVal('s-window', st.buzzWindow);
    setVal('s-type', st.questionType);
    $('s-negs').checked = st.negs;
    $('s-public').checked = st.public;
    $('s-controlled').checked = st.controlled;
    const all = st.categories.length === 0;
    for (const box of document.querySelectorAll('#cat-list input')) box.checked = all || st.categories.includes(box.value);
    $('cat-summary').textContent = all ? 'all' : `${st.categories.length} selected`;
  }

  function buildCategoryControls() {
    const list = $('cat-list');
    list.replaceChildren();
    for (const c of categories) {
      const box = el('input', { type: 'checkbox', value: c.name });
      box.addEventListener('change', onCategoryChange);
      list.append(el('label', null, el('span', null, box, ' ', c.name), el('span', { class: 'count', text: String(c.count) })));
    }
    const quick = $('cat-quick');
    quick.replaceChildren(el('button', { class: 'btn btn-sm', type: 'button', onclick: () => send('room:settings', { categories: [] }) }, 'All'));
    for (const [label, cats] of Object.entries(groups)) {
      const present = cats.filter((c) => categories.some((x) => x.name === c));
      if (!present.length) continue;
      quick.append(el('button', { class: 'btn btn-sm', type: 'button', onclick: () => send('room:settings', { categories: present }) }, label));
    }
  }

  function onCategoryChange() {
    const checked = [...document.querySelectorAll('#cat-list input:checked')].map((b) => b.value);
    if (!checked.length) { toast('Select at least one category.', true); renderSettings(); return; }
    send('room:settings', { categories: checked.length === categories.length ? [] : checked });
  }

  function addLog(entry) {
    const log = $('log');
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    let node;
    if (entry.type === 'chat') {
      node = el('div', { class: 'entry chat' }, el('span', { class: 'who', text: `${entry.name}: ` }), el('span', { text: entry.text }));
    } else {
      node = el('div', { class: `entry ${entry.type} ${entry.verdict || ''}`, text: entry.text });
    }
    log.append(node);
    while (log.childNodes.length > 150) log.firstChild.remove();
    if (nearBottom) log.scrollTop = log.scrollHeight;
  }

  function renderHistory() {
    const box = $('history');
    box.replaceChildren();
    if (!history.length) { box.append(el('p', { class: 'muted small', text: 'Nothing yet.' })); return; }
    for (const h of history) {
      const mine = me ? h.results.filter((r) => r.playerId === me.id) : [];
      const icon = mine.some((r) => r.verdict === 'correct') ? '✅' : mine.length ? '❌' : '·';
      const body = el('div', { class: 'h-body' }, el('div', { class: 'q-text', text: h.question }));
      if (h.choices) {
        body.append(el('ol', { type: 'A' }, h.choices.map((c) => el('li', { class: c === h.answer ? 'v-correct' : '', text: c }))));
      }
      body.append(el('div', null, 'Answer: ', el('strong', { text: h.correctLetter ? `${h.correctLetter}) ${h.answer}` : h.answer })));
      for (const r of h.results) {
        body.append(el('div', { class: 'small' }, el('strong', { text: r.name }), `: "${r.text}" — `,
          el('span', { class: r.verdict === 'correct' ? 'v-correct' : 'v-incorrect', text: r.verdict })));
      }
      box.append(el('details', null,
        el('summary', null, el('span', { text: icon }), el('strong', { text: `#${h.number}` }), el('span', { class: 'badge', text: h.category }),
          el('span', { class: 'muted', text: h.answer })),
        body));
    }
  }

  // ------------------------------------------------------------------ timer animation

  function tick() {
    revealWords(performance.now());
    const bar = $('timer');
    const label = $('timer-label');
    if (!timer) {
      bar.classList.add('hidden');
      label.textContent = S && S.state === 'reading' && S.paused ? 'Paused' : '';
    } else {
      const remaining = timer.paused ? timer.remaining : Math.max(0, timer.endsAt - performance.now());
      bar.classList.remove('hidden');
      bar.classList.toggle('answer', timer.kind === 'answer');
      bar.firstElementChild.style.width = `${Math.max(0, Math.min(100, (remaining / timer.total) * 100))}%`;
      const secs = (remaining / 1000).toFixed(1);
      label.textContent = timer.kind === 'answer'
        ? `${myAnswerTurn() ? 'Your' : `${S.buzz ? S.buzz.name : ''}'s`} time to answer: ${secs}s`
        : `${timer.paused ? 'Paused — ' : ''}Time to buzz: ${secs}s`;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ------------------------------------------------------------------ actions

  /**
   * Buzz. The answer box opens and takes focus immediately, so the first keystrokes typed right
   * after pressing Space aren't lost while the server confirms the buzz.
   */
  function doBuzz() {
    if (!S || $('buzz-btn').disabled || pendingBuzz) return;
    pendingBuzz = true;
    pendingSubmit = false;
    const input = $('answer-input');
    input.value = '';
    $('answer-form').classList.remove('hidden');
    const spoken = speakMode;
    // The mic has to start inside the click itself or some browsers refuse it.
    if (spoken) startListening(); else input.focus();
    send('room:buzz', { voice: spoken, shown }).then((res) => {
      pendingBuzz = false;
      if (res.ok && myAnswerTurn()) {
        if (input.value) socket.emit('room:live', { text: input.value });
        if (voice && voice.done) finishListening();
        else if (pendingSubmit) submitAnswer();
      } else if (!myAnswerTurn()) {
        stopListening();
        $('answer-form').classList.add('hidden');
        if (document.activeElement === input) input.blur();
      }
      pendingSubmit = false;
    });
  }
  function submitAnswer() {
    clearTimeout(liveTimer);
    liveTimer = null;
    const alternatives = voice ? voice.alternatives : undefined;
    stopListening();
    send('room:answer', { text: $('answer-input').value, alternatives });
  }

  // ------------------------------------------------------------------ speaking

  /** Spoken letters often come back as words ("bee", "see"). */
  function spokenLetter(text) {
    if (!S || !S.question || !S.question.hasChoices) return text;
    const t = text.trim().toLowerCase().replace(/[.!?]$/, '').replace(/^(letter|option|choice) /, '');
    const letters = { a: 'a', ay: 'a', hey: 'a', b: 'b', be: 'b', bee: 'b', c: 'c', see: 'c', sea: 'c', d: 'd', dee: 'd' };
    return Object.prototype.hasOwnProperty.call(letters, t) ? letters[t] : text;
  }

  function startListening() {
    stopListening();
    const turn = { heard: '', alternatives: [], done: false, rec: new SR() };
    voice = turn;
    const rec = turn.rec;
    rec.lang = 'en-US';
    rec.interimResults = true;
    rec.maxAlternatives = 4;
    rec.onresult = (e) => {
      if (voice !== turn) return;
      const results = [...e.results];
      turn.heard = spokenLetter(results.map((r) => r[0].transcript).join(' ').trim());
      turn.alternatives = results.length === 1 ? [...results[0]].slice(1).map((a) => spokenLetter(a.transcript.trim())) : [];
      $('answer-input').value = turn.heard;
      if (myAnswerTurn()) socket.emit('room:live', { text: turn.heard });
    };
    rec.onerror = (e) => {
      if (voice !== turn || e.error === 'no-speech' || e.error === 'aborted') return;
      toast(e.error === 'not-allowed' || e.error === 'service-not-allowed'
        ? 'Microphone is blocked. Allow it in your browser, or type your answer.'
        : 'Could not hear you. Type your answer instead.', true);
      voice = null;
      clearTimeout(turn.timer);
      $('answer-input').placeholder = 'Type your answer and press Enter';
      $('answer-input').focus();
    };
    // Recognition ends by itself after a pause in speech.
    rec.onend = () => {
      if (voice !== turn) return;
      if (!turn.heard && performance.now() < turn.until) {
        try { rec.start(); return; } catch { /* fall through and submit */ }
      }
      finishListening();
    };
    turn.until = performance.now() + SPEAK_MS;
    turn.timer = setTimeout(() => {
      try { rec.stop(); } catch { /* already stopped */ }
      turn.timer = setTimeout(() => { if (voice === turn) finishListening(); }, 1200);
    }, SPEAK_MS);
    $('answer-input').placeholder = 'Listening… say your answer';
    try { rec.start(); } catch { rec.onerror({ error: 'start-failed' }); }
  }

  function finishListening() {
    if (!voice) return;
    voice.done = true;
    if (pendingBuzz) return;      // sent once the server confirms the buzz
    if (!myAnswerTurn()) { stopListening(); return; }
    $('answer-input').value = voice.heard;
    submitAnswer();
  }

  function stopListening() {
    if (!voice) return;
    const turn = voice;
    voice = null;
    clearTimeout(turn.timer);
    $('answer-input').placeholder = 'Type your answer and press Enter';
    try { turn.rec.abort(); } catch { /* already stopped */ }
  }

  /** Ask for the mic ahead of time so the permission box doesn't eat the 5 seconds. */
  async function warmUpMic() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      toast('Allow the microphone to answer by speaking.', true);
    }
  }

  function initSpeakControls() {
    const select = $('s-mode');
    if (!SR) {
      select.querySelector('[value="speak"]').disabled = true;
      $('mode-note').textContent = 'Speaking needs Chrome, Edge or Safari.';
      return;
    }
    select.value = speakMode ? 'speak' : 'type';
    select.addEventListener('change', () => {
      speakMode = select.value === 'speak';
      try { localStorage.setItem(MODE_KEY, select.value); } catch { /* ignore */ }
      if (speakMode) warmUpMic();
      select.blur();
      if (S) renderControls();
    });
    if (speakMode) warmUpMic();
  }
  function doNext() {
    if (!S || $('next-btn').disabled) return;
    send('room:next');
  }
  function doPause() {
    if (!S || $('pause-btn').disabled) return;
    send('room:pause');
  }

  $('buzz-btn').addEventListener('click', doBuzz);
  $('next-btn').addEventListener('click', doNext);
  $('pause-btn').addEventListener('click', doPause);

  let liveTimer = null;
  $('answer-input').addEventListener('input', () => {
    if (liveTimer) return;
    liveTimer = setTimeout(() => {
      liveTimer = null;
      if (myAnswerTurn()) socket.emit('room:live', { text: $('answer-input').value });
    }, 80);
  });
  $('answer-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (pendingBuzz) { pendingSubmit = true; return; }
    if (myAnswerTurn()) submitAnswer();
  });

  $('override-btn').addEventListener('click', () => send('room:override', {}));
  $('reset-btn').addEventListener('click', () => { if (confirm('Reset all scores to zero?')) send('room:reset-scores'); });
  $('rename-btn').addEventListener('click', async () => {
    const name = await askName(getName());
    setName(name);
    send('room:rename', { name });
  });
  $('copy-link').addEventListener('click', async () => {
    const url = `${location.origin}/room/${encodeURIComponent(code)}`;
    try { await navigator.clipboard.writeText(url); toast('Invite link copied!'); } catch { prompt('Copy this link:', url); }
  });

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) { input.blur(); return; }
    send('room:chat', { text });
    input.value = '';
  });
  $('chat-input').addEventListener('keydown', (e) => { if (e.key === 'Escape') e.target.blur(); });

  // Settings inputs
  $('s-speed').addEventListener('input', () => {
    $('s-speed-label').textContent = `${sliderToSpeed($('s-speed').value)} ms/word (~${Math.round(60000 / sliderToSpeed($('s-speed').value))} wpm)`;
  });
  $('s-speed').addEventListener('change', () => send('room:settings', { readingSpeed: sliderToSpeed($('s-speed').value) }));
  $('s-answer').addEventListener('change', () => send('room:settings', { answerTime: Number($('s-answer').value) }));
  $('s-window').addEventListener('change', () => send('room:settings', { buzzWindow: Number($('s-window').value) }));
  $('s-type').addEventListener('change', () => send('room:settings', { questionType: $('s-type').value }));
  $('s-negs').addEventListener('change', () => send('room:settings', { negs: $('s-negs').checked }));
  $('s-public').addEventListener('change', () => send('room:settings', { public: $('s-public').checked }));
  $('s-controlled').addEventListener('change', () => send('room:settings', { controlled: $('s-controlled').checked }));

  // After changing a dropdown / checkbox / slider, give focus back to the page so N, P and Space work.
  for (const id of ['s-speed', 's-type', 's-negs', 's-public', 's-controlled']) {
    $(id).addEventListener('change', (e) => e.target.blur());
  }
  $('cat-list').addEventListener('change', (e) => e.target.blur());

  // Keyboard shortcuts (ignored while typing in a text field).
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    const typing = t && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' ||
      (t.tagName === 'INPUT' && ['text', 'number', 'search'].includes(t.type)));
    if (typing || document.querySelector('.modal-backdrop')) return;
    if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); doBuzz(); }
    else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); doNext(); }
    else if (e.key === 'p' || e.key === 'P') { e.preventDefault(); doPause(); }
    else if (e.key === 'Enter') { e.preventDefault(); $('chat-input').focus(); }
  });

  init();
})();
