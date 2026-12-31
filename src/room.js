'use strict';
const crypto = require('crypto');
const { judge } = require('./answerCheck');
const { CATEGORIES } = require('./questions');

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

const DEFAULT_SETTINGS = Object.freeze({
  readingSpeed: 250,   // milliseconds per word
  answerTime: 10,      // seconds to type an answer after buzzing
  buzzWindow: 5,       // seconds to buzz after the question finishes (HOSA rule 17A)
  categories: [],      // empty = all categories
  questionType: 'all', // 'all' | 'free' | 'mc'
  negs: true,          // -5 for a wrong answer that interrupts the question
  public: true,        // listed in the lobby
  controlled: false,   // if true only the host may change settings / skip / pause
});

const VOICE_ANSWER_MS = 5000;  // time to say an answer
const VOICE_GRACE_MS = 2000;   // lets the transcript arrive after the 5 seconds
const POINTS = { correct: 10, neg: -5 };
const LIMITS = { name: 24, chat: 300, answer: 200, log: 100, history: 50, players: 50 };
const HOST_GRACE_MS = 15000;

function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function cleanText(s, max) {
  if (typeof s !== 'string') return '';
  // Drop control characters, collapse whitespace.
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Split a question into the word tokens that get revealed one at a time. */
function questionToWords(q) {
  const stem = q.question.split(/\s+/).filter(Boolean);
  const words = [...stem];
  const labels = []; // word indexes of the "A)" "B)" ... choice labels
  if (q.choices) {
    q.choices.forEach((c, i) => {
      labels.push(words.length);
      words.push(`${LETTERS[i]})`);
      words.push(...c.split(/\s+/).filter(Boolean));
    });
  }
  return { words, stemCount: stem.length, labels };
}

class Room {
  /**
   * @param {object} opts
   * @param {string} opts.code
   * @param {import('./questions').QuestionBank} opts.bank
   * @param {(event: string, payload: any) => void} opts.broadcast  emit to everyone in the room
   * @param {object} [opts.settings]
   */
  constructor({ code, bank, broadcast, settings = {}, hostGraceMs = HOST_GRACE_MS, onAnswer = () => {} }) {
    this.onAnswer = onAnswer;
    this.code = code;
    this.hostGraceMs = hostGraceMs;
    this.bank = bank;
    this.broadcast = broadcast || (() => {});
    this.settings = { ...DEFAULT_SETTINGS };
    this._applySettings(settings, true);
    this.createdAt = Date.now();

    this.players = new Map(); // publicId -> player
    this.tokens = new Map();  // secret token -> publicId
    this.banned = new Set();  // tokens
    this.hostId = null;

    this.state = 'lobby';     // lobby | reading | buzz | window | revealed
    this.paused = false;
    this.q = null;
    this.words = [];
    this.stemCount = 0;
    this.labels = [];
    this.wordIndex = 0;
    this.questionNumber = 0;
    this.seen = new Set();
    this.buzz = null;         // { playerId, endsAt, liveText, prompted, interrupted }
    this.lockedOut = new Set();
    this.results = [];        // judgments for the current question
    this.windowEndsAt = 0;
    this.windowRemaining = 0; // saved while paused or while someone is answering
    this.log = [];
    this.history = [];
    this.timers = { read: null, window: null, answer: null, host: null };
    this.destroyed = false;
  }

  // ---------------------------------------------------------------- players

  get onlinePlayers() {
    return [...this.players.values()].filter((p) => p.sockets.size > 0);
  }

  /**
   * Add a socket to the room. Reuses the player record if the token matches (reconnect / second tab).
   * @returns {{player?: object, error?: string, isNew?: boolean}}
   */
  join(socketId, { name, token, statKey } = {}) {
    if (this.destroyed) return { error: 'Room is closed.' };
    if (typeof token === 'string' && this.banned.has(token)) return { error: 'You were removed from this room.' };
    let player = typeof token === 'string' && this.tokens.has(token) ? this.players.get(this.tokens.get(token)) : null;
    const cleanName = cleanText(name, LIMITS.name) || `Player ${Math.floor(Math.random() * 900 + 100)}`;
    let isNew = false;
    if (!player) {
      if (this.players.size >= LIMITS.players) return { error: 'Room is full.' };
      const newToken = crypto.randomBytes(16).toString('hex');
      player = {
        id: crypto.randomBytes(6).toString('hex'),
        token: newToken,
        name: cleanName,
        score: 0, correct: 0, negs: 0, incorrect: 0, buzzes: 0,
        sockets: new Set(),
        joinedAt: Date.now(),
      };
      this.players.set(player.id, player);
      this.tokens.set(newToken, player.id);
      isNew = true;
    } else if (cleanName && cleanName !== player.name) {
      player.name = cleanName;
    }
    if (statKey) player.statKey = statKey;   // who this is on the public leaderboard
    const wasOnline = player.sockets.size > 0;
    player.sockets.add(socketId);
    if (!this.hostId || !this.players.has(this.hostId)) this.hostId = player.id;
    if (!wasOnline) this._log('system', `${player.name} ${isNew ? 'joined' : 'rejoined'} the room.`);
    this._emitState();
    return { player, isNew };
  }

  /** Remove one socket. Returns true if the room has no online players left. */
  leave(socketId) {
    const player = this._playerBySocket(socketId);
    if (!player) return this.onlinePlayers.length === 0;
    player.sockets.delete(socketId);
    if (player.sockets.size === 0) {
      this._log('system', `${player.name} left the room.`);
      if (player.id === this.hostId) this._scheduleHostTransfer();
      // If everyone remaining is locked out, the question can end.
      if (this.state === 'reading' || this.state === 'window') this._maybeEndAfterLockout();
    }
    this._emitState();
    return this.onlinePlayers.length === 0;
  }

  _playerBySocket(socketId) {
    for (const p of this.players.values()) if (p.sockets.has(socketId)) return p;
    return null;
  }

  _scheduleHostTransfer() {
    clearTimeout(this.timers.host);
    this.timers.host = setTimeout(() => {
      const host = this.players.get(this.hostId);
      if (host && host.sockets.size > 0) return;
      const next = this.onlinePlayers.sort((a, b) => a.joinedAt - b.joinedAt)[0];
      if (next) {
        this.hostId = next.id;
        this._log('system', `${next.name} is now the host.`);
        this._emitState();
      }
    }, this.hostGraceMs);
    if (this.timers.host.unref) this.timers.host.unref();
  }

  isHost(playerId) { return playerId === this.hostId; }

  _canControl(playerId) {
    return !this.settings.controlled || this.isHost(playerId);
  }

  rename(playerId, name) {
    const p = this.players.get(playerId);
    const clean = cleanText(name, LIMITS.name);
    if (!p || !clean) return { error: 'Invalid name.' };
    if (clean !== p.name) {
      this._log('system', `${p.name} is now known as ${clean}.`);
      p.name = clean;
      this._emitState();
    }
    return { ok: true };
  }

  kick(requesterId, targetId) {
    if (!this.isHost(requesterId)) return { error: 'Only the host can remove players.' };
    if (requesterId === targetId) return { error: 'You cannot remove yourself.' };
    const target = this.players.get(targetId);
    if (!target) return { error: 'Player not found.' };
    const sockets = [...target.sockets];
    this.banned.add(target.token);
    this.tokens.delete(target.token);
    this.players.delete(targetId);
    this.lockedOut.delete(targetId);
    if (this.buzz && this.buzz.playerId === targetId) this._resolveBuzz(this.buzz.liveText, { force: true });
    this._log('system', `${target.name} was removed by the host.`);
    this._emitState();
    return { ok: true, sockets };
  }

  makeHost(requesterId, targetId) {
    if (!this.isHost(requesterId)) return { error: 'Only the host can transfer host.' };
    const target = this.players.get(targetId);
    if (!target) return { error: 'Player not found.' };
    this.hostId = targetId;
    this._log('system', `${target.name} is now the host.`);
    this._emitState();
    return { ok: true };
  }

  resetScores(requesterId) {
    if (!this.isHost(requesterId)) return { error: 'Only the host can reset scores.' };
    for (const p of this.players.values()) Object.assign(p, { score: 0, correct: 0, negs: 0, incorrect: 0, buzzes: 0 });
    this._log('system', 'Scores were reset by the host.');
    this._emitState();
    return { ok: true };
  }

  // ---------------------------------------------------------------- settings

  _applySettings(partial, initial = false) {
    const s = this.settings;
    const changed = [];
    const set = (key, val) => { if (JSON.stringify(s[key]) !== JSON.stringify(val)) { s[key] = val; changed.push(key); } };
    if (partial.readingSpeed !== undefined) set('readingSpeed', clampInt(partial.readingSpeed, 20, 1500, s.readingSpeed));
    if (partial.answerTime !== undefined) set('answerTime', clampInt(partial.answerTime, 3, 60, s.answerTime));
    if (partial.buzzWindow !== undefined) set('buzzWindow', clampInt(partial.buzzWindow, 1, 30, s.buzzWindow));
    if (Array.isArray(partial.categories)) {
      set('categories', CATEGORIES.filter((c) => partial.categories.includes(c)));
    }
    if (['all', 'free', 'mc'].includes(partial.questionType)) set('questionType', partial.questionType);
    if (typeof partial.negs === 'boolean') set('negs', partial.negs);
    if (initial || partial._host) {
      if (typeof partial.public === 'boolean') set('public', partial.public);
      if (typeof partial.controlled === 'boolean') set('controlled', partial.controlled);
    }
    return changed;
  }

  updateSettings(playerId, partial) {
    if (!partial || typeof partial !== 'object') return { error: 'Invalid settings.' };
    const host = this.isHost(playerId);
    if (!this._canControl(playerId)) return { error: 'Only the host can change settings in this room.' };
    if (!host && (partial.public !== undefined || partial.controlled !== undefined)) {
      return { error: 'Only the host can change room visibility or control.' };
    }
    const changed = this._applySettings({ ...partial, _host: host });
    if (changed.length) {
      const p = this.players.get(playerId);
      this._log('system', `${p ? p.name : 'Someone'} changed ${changed.map(labelForSetting).join(', ')}.`);
      this._emitState();
    }
    return { ok: true, changed };
  }

  // ---------------------------------------------------------------- game flow

  /** "Next" button: start a question, or skip the one being read. */
  next(playerId) {
    if (!this._canControl(playerId)) return { error: 'Only the host can advance questions in this room.' };
    if (this.state === 'buzz') return { error: 'Wait for the current answer.' };
    if (this.state === 'reading' || this.state === 'window') {
      const p = this.players.get(playerId);
      this._log('system', `${p ? p.name : 'Someone'} skipped the question.`);
      this._reveal('skipped');
      return { ok: true, skipped: true };
    }
    return this._startQuestion();
  }

  _startQuestion() {
    const q = this.bank.random({ categories: this.settings.categories, type: this.settings.questionType }, this.seen);
    if (!q) {
      this._log('system', 'No questions match the selected categories / question type.');
      this._emitState();
      return { error: 'No questions match the current settings.' };
    }
    this._clearTimers();
    this.seen.add(q.id);
    this.q = q;
    const { words, stemCount, labels } = questionToWords(q);
    this.words = words;
    this.stemCount = stemCount;
    this.labels = labels;
    this.wordIndex = 0;
    this.questionNumber += 1;
    this.buzz = null;
    this.lockedOut = new Set();
    this.results = [];
    this.paused = false;
    this.state = 'reading';
    this._emitState();
    this._scheduleWord(Math.min(400, this.settings.readingSpeed));
    return { ok: true };
  }

  _scheduleWord(delay) {
    clearTimeout(this.timers.read);
    this.timers.read = setTimeout(() => this._readWord(), delay);
  }

  _readWord() {
    if (this.state !== 'reading' || this.paused) return;
    if (this.wordIndex >= this.words.length) { this._finishReading(); return; }
    this.wordIndex++;   // players pace the words themselves; this just keeps the server's place
    if (this.wordIndex >= this.words.length) {
      this._scheduleWord(this.settings.readingSpeed); // short beat, then open the buzz window
    } else {
      this._scheduleWord(this.settings.readingSpeed);
    }
  }

  _finishReading() {
    this.state = 'window';
    this._startWindow(this.settings.buzzWindow * 1000);
    this._emitState();
  }

  _startWindow(ms) {
    clearTimeout(this.timers.window);
    this.windowEndsAt = Date.now() + ms;
    this.windowRemaining = 0;
    this.timers.window = setTimeout(() => {
      if (this.state === 'window' && !this.paused) this._reveal('dead');
    }, ms);
  }

  get readingDone() { return this.wordIndex >= this.words.length; }

  togglePause(playerId) {
    if (!this._canControl(playerId)) return { error: 'Only the host can pause in this room.' };
    if (this.state !== 'reading' && this.state !== 'window') return { error: 'Nothing to pause.' };
    const p = this.players.get(playerId);
    if (!this.paused) {
      this.paused = true;
      clearTimeout(this.timers.read);
      if (this.state === 'window') {
        clearTimeout(this.timers.window);
        this.windowRemaining = Math.max(500, this.windowEndsAt - Date.now());
      }
      this._log('system', `${p ? p.name : 'Someone'} paused.`);
    } else {
      this.paused = false;
      if (this.state === 'reading') this._scheduleWord(this.settings.readingSpeed);
      else this._startWindow(this.windowRemaining || this.settings.buzzWindow * 1000);
      this._log('system', `${p ? p.name : 'Someone'} resumed.`);
    }
    this._emitState();
    return { ok: true, paused: this.paused };
  }

  buzzIn(playerId, { voice = false, shown } = {}) {
    const p = this.players.get(playerId);
    if (!p) return { error: 'Not in room.' };
    if (this.state !== 'reading' && this.state !== 'window') {
      return { error: this.state === 'buzz' ? 'Someone else is answering.' : 'No question to buzz on.' };
    }
    if (this.paused) return { error: 'The question is paused.' };
    if (this.lockedOut.has(playerId)) return { error: 'You already answered this question.' };

    clearTimeout(this.timers.read);
    if (this.state === 'window') {
      clearTimeout(this.timers.window);
    } else if (Number.isInteger(shown)) {
      // The buzzer's screen runs a moment behind the server: resume from what they actually saw.
      this.wordIndex = Math.max(this.wordIndex - 8, 0, Math.min(this.wordIndex, shown));
    }
    // Spoken answers get a fixed 5 seconds.
    const ms = voice ? VOICE_ANSWER_MS : this.settings.answerTime * 1000;
    this.buzz = {
      playerId,
      voice,
      ms,
      endsAt: Date.now() + ms,
      liveText: '',
      prompted: false,
      interrupted: !this.readingDone,
      resumeState: this.state,
    };
    this.state = 'buzz';
    p.buzzes++;
    this._setAnswerTimer(ms + (voice ? VOICE_GRACE_MS : 0));
    this._log('buzz', `${p.name} buzzed.`, p);
    this._emitState();
    return { ok: true };
  }

  _setAnswerTimer(ms) {
    clearTimeout(this.timers.answer);
    this.timers.answer = setTimeout(() => {
      if (this.state === 'buzz' && this.buzz) this._resolveBuzz(this.buzz.liveText, { force: true, timeout: true });
    }, ms);
  }

  /** Live typing from the player who buzzed, shown to everyone. */
  liveAnswer(playerId, text) {
    if (this.state !== 'buzz' || !this.buzz || this.buzz.playerId !== playerId) return { error: 'Not answering.' };
    this.buzz.liveText = cleanText(text, LIMITS.answer);
    this.broadcast('room:live', { playerId, text: this.buzz.liveText });
    return { ok: true };
  }

  submitAnswer(playerId, text, alternatives) {
    if (this.state !== 'buzz' || !this.buzz || this.buzz.playerId !== playerId) return { error: 'You are not answering.' };
    let best = cleanText(text, LIMITS.answer);
    // Speech recognition offers several guesses at what was said; take the one that fits best.
    if (this.buzz.voice && Array.isArray(alternatives)) {
      const guesses = [best, ...alternatives.slice(0, 3).map((a) => cleanText(a, LIMITS.answer))].filter(Boolean);
      const verdictOf = (g) => judge(g, this.q, { allowPrompt: !this.buzz.prompted }).verdict;
      best = guesses.find((g) => verdictOf(g) === 'correct') || guesses.find((g) => verdictOf(g) === 'prompt') || guesses[0] || '';
    }
    return this._resolveBuzz(best);
  }

  _resolveBuzz(text, { force = false, timeout = false } = {}) {
    const buzz = this.buzz;
    const p = this.players.get(buzz.playerId);
    const result = judge(text, this.q, { allowPrompt: !buzz.prompted && !force });

    if (result.verdict === 'prompt') {
      buzz.prompted = true;
      buzz.liveText = text;
      buzz.endsAt = Date.now() + buzz.ms;
      this._setAnswerTimer(buzz.ms + (buzz.voice ? VOICE_GRACE_MS : 0));
      this._log('judge', `${p ? p.name : 'Player'} answered "${text}" — prompt (be more specific).`, p, { verdict: 'prompt' });
      this._emitState();
      return { ok: true, verdict: 'prompt' };
    }

    clearTimeout(this.timers.answer);
    const correct = result.verdict === 'correct';
    let points = 0;
    if (correct) points = POINTS.correct;
    else if (this.settings.negs && buzz.interrupted) points = POINTS.neg;

    const entry = {
      playerId: buzz.playerId,
      name: p ? p.name : 'Player',
      text: text || '',
      verdict: correct ? 'correct' : 'incorrect',
      points,
      interrupted: buzz.interrupted,
      timeout: timeout && !text,
      wordIndex: this.wordIndex,
    };
    this.results.push(entry);
    // Only real answers count for the leaderboard (not silence, and not "I was right" overrides).
    if (p && p.statKey && text) this.onAnswer({ key: p.statKey, name: p.name, correct });
    if (p) {
      p.score += points;
      if (correct) p.correct++;
      else if (points < 0) p.negs++;
      else p.incorrect++;
    }
    const shown = text ? `"${text}"` : '(no answer)';
    this._log('judge', `${entry.name} answered ${shown} — ${correct ? 'correct' : 'incorrect'}${points ? ` (${points > 0 ? '+' : ''}${points})` : ''}.`, p, { verdict: entry.verdict });

    this.buzz = null;
    if (correct) {
      this._reveal('correct');
      return { ok: true, verdict: 'correct', points };
    }
    this.lockedOut.add(entry.playerId);
    this.state = buzz.resumeState === 'window' || this.readingDone ? 'window' : 'reading';
    if (!this._maybeEndAfterLockout()) {
      if (this.state === 'reading') {
        this._emitState();
        this._scheduleWord(this.settings.readingSpeed);
      } else {
        this._startWindow(this.settings.buzzWindow * 1000);
        this._emitState();
      }
    }
    return { ok: true, verdict: 'incorrect', points };
  }

  /** End the question if no online player can still buzz. */
  _maybeEndAfterLockout() {
    const online = this.onlinePlayers;
    if (online.length > 0 && online.every((pl) => this.lockedOut.has(pl.id))) {
      this._reveal('all-locked');
      return true;
    }
    return false;
  }

  _reveal(reason) {
    this._clearTimers();
    this.state = 'revealed';
    this.paused = false;
    this.buzz = null;
    this.wordIndex = this.words.length;
    const entry = {
      number: this.questionNumber,
      id: this.q.id,
      category: this.q.category,
      question: this.q.question,
      choices: this.q.choices || null,
      answer: this.q.answer,
      correctLetter: this._correctLetter(),
      results: this.results,
      reason,
    };
    this.history.unshift(entry);
    if (this.history.length > LIMITS.history) this.history.length = LIMITS.history;
    this.broadcast('room:history', entry);
    this._emitState();
  }

  _correctLetter() {
    if (!this.q || !this.q.choices) return null;
    const i = this.q.choices.indexOf(this.q.answer);
    return i >= 0 ? LETTERS[i] : null;
  }

  /**
   * Mark a wrong judgment as correct ("I was right"). Allowed for the host, or for the player
   * themselves when they are the only player in the room (solo practice).
   */
  override(requesterId, resultIndex) {
    if (this.state !== 'revealed' || !this.history.length) return { error: 'You can only override after the answer is revealed.' };
    const solo = this.players.size === 1;
    if (!this.isHost(requesterId) && !solo) return { error: 'Only the host can override a judgment.' };
    const results = this.history[0].results;
    const idx = Number.isInteger(resultIndex) ? resultIndex : results.map((r) => r.verdict).lastIndexOf('incorrect');
    const r = results[idx];
    if (!r || r.verdict !== 'incorrect') return { error: 'Nothing to override.' };
    const p = this.players.get(r.playerId);
    if (p) {
      p.score += POINTS.correct - r.points;
      if (r.points < 0) p.negs = Math.max(0, p.negs - 1);
      else p.incorrect = Math.max(0, p.incorrect - 1);
      p.correct++;
    }
    r.verdict = 'correct';
    r.overridden = true;
    r.points = POINTS.correct;
    const by = this.players.get(requesterId);
    this._log('system', `${by ? by.name : 'Host'} overrode the judgment: ${r.name}'s answer "${r.text}" counted as correct.`);
    this.broadcast('room:history-update', this.history[0]);
    this._emitState();
    return { ok: true };
  }

  chat(playerId, text) {
    const p = this.players.get(playerId);
    const clean = cleanText(text, LIMITS.chat);
    if (!p || !clean) return { error: 'Empty message.' };
    const now = Date.now();
    if (p.lastChat !== undefined && now - p.lastChat < 300) return { error: 'Slow down.' };
    p.lastChat = now;
    this._log('chat', clean, p);
    return { ok: true };
  }

  // ---------------------------------------------------------------- output

  _log(type, text, player, extra = {}) {
    const entry = { type, text, ts: Date.now(), ...extra };
    if (player) { entry.playerId = player.id; entry.name = player.name; }
    this.log.push(entry);
    if (this.log.length > LIMITS.log) this.log.shift();
    this.broadcast('room:log', entry);
  }

  _emitState() {
    if (this.destroyed) return;
    this.broadcast('room:state', this.snapshot());
  }

  snapshot() {
    const now = Date.now();
    const revealed = this.state === 'revealed';
    let windowRemainingMs = 0;
    if (this.state === 'window') windowRemainingMs = this.paused ? this.windowRemaining : Math.max(0, this.windowEndsAt - now);
    return {
      code: this.code,
      hostId: this.hostId,
      settings: { ...this.settings },
      state: this.state,
      paused: this.paused,
      players: [...this.players.values()]
        .map((p) => ({
          id: p.id, name: p.name, score: p.score, correct: p.correct, negs: p.negs,
          incorrect: p.incorrect, buzzes: p.buzzes, online: p.sockets.size > 0,
        }))
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
      question: this.q ? {
        number: this.questionNumber,
        category: this.q.category,
        hasChoices: !!this.q.choices,
        stemCount: this.stemCount,
        labels: this.labels,
        totalWords: this.words.length,
        words: this.words,
        wordIndex: revealed ? this.words.length : this.wordIndex,
      } : null,
      buzz: this.buzz ? {
        playerId: this.buzz.playerId,
        name: (this.players.get(this.buzz.playerId) || {}).name || 'Player',
        liveText: this.buzz.liveText,
        prompted: this.buzz.prompted,
        remainingMs: Math.max(0, this.buzz.endsAt - now),
        totalMs: this.buzz.ms,
        voice: this.buzz.voice,
      } : null,
      windowRemainingMs,
      windowTotalMs: this.settings.buzzWindow * 1000,
      lockedOut: [...this.lockedOut],
      results: this.results,
      reveal: revealed && this.q ? {
        id: this.q.id,
        answer: this.q.answer,
        acceptable: this.q.acceptable,
        choices: this.q.choices || null,
        correctLetter: this._correctLetter(),
        source: this.q.source,
        origin: this.q.origin,
        license: this.q.license || null,
        reason: this.history[0] ? this.history[0].reason : null,
      } : null,
    };
  }

  summary() {
    return {
      code: this.code,
      players: this.players.size,
      online: this.onlinePlayers.length,
      host: (this.players.get(this.hostId) || {}).name || null,
      questionNumber: this.questionNumber,
      categories: this.settings.categories,
    };
  }

  _clearTimers() {
    clearTimeout(this.timers.read);
    clearTimeout(this.timers.window);
    clearTimeout(this.timers.answer);
  }

  destroy() {
    this._clearTimers();
    clearTimeout(this.timers.host);
    this.destroyed = true;
  }
}

function labelForSetting(key) {
  return {
    readingSpeed: 'reading speed', answerTime: 'answer time', buzzWindow: 'buzz window',
    categories: 'categories', questionType: 'question type', negs: 'negs',
    public: 'room visibility', controlled: 'host control',
  }[key] || key;
}

module.exports = { Room, DEFAULT_SETTINGS, POINTS, questionToWords, LETTERS };
