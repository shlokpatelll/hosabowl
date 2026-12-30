'use strict';
const fs = require('fs');
const path = require('path');

/** Display order of categories, matching the HOSA Bowl test plan. */
const CATEGORIES = [
  'HOSA',
  'Parliamentary Procedure',
  'Current Health Topics',
  'Medical Terminology',
  'Anatomy & Physiology',
  'History of Medicine',
  'Health Care Systems',
  'Health Careers',
  'Legal & Ethical',
  'Nutrition',
  'Safety',
  'Infection Control',
  'Math Conversions',
  'Pathophysiology & Disease',
  'Pharmacology',
];

const CATEGORY_GROUPS = {
  'HOSA Related': ['HOSA'],
  'Parliamentary Procedure': ['Parliamentary Procedure'],
  'Current Health Topics': ['Current Health Topics'],
  'Health Related': CATEGORIES.filter((c) => !['HOSA', 'Parliamentary Procedure', 'Current Health Topics'].includes(c)),
};

const MAX_LEN = { question: 1200, answer: 200, choice: 300, source: 600 };

/**
 * Validate and normalize one raw question. Returns { question } or { error }.
 */
function normalizeQuestion(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'not an object' };
  const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
  const q = {
    id: clean(raw.id),
    category: clean(raw.category),
    question: clean(raw.question),
    answer: clean(raw.answer),
    acceptable: Array.isArray(raw.acceptable) ? raw.acceptable.map(clean).filter(Boolean) : [],
    source: clean(raw.source),
    origin: clean(raw.origin) || 'unknown',
  };
  const license = clean(raw.license);
  if (license) q.license = license.slice(0, 80);
  if (!q.id) return { error: 'missing id' };
  if (!q.question) return { error: `${q.id}: missing question` };
  if (!q.answer) return { error: `${q.id}: missing answer` };
  if (q.question.length > MAX_LEN.question) return { error: `${q.id}: question too long` };
  if (q.answer.length > MAX_LEN.answer) return { error: `${q.id}: answer too long` };
  if (!CATEGORIES.includes(q.category)) return { error: `${q.id}: unknown category "${q.category}"` };
  if (raw.choices !== undefined && raw.choices !== null) {
    if (!Array.isArray(raw.choices)) return { error: `${q.id}: choices must be an array` };
    const choices = raw.choices.map(clean);
    if (choices.length < 2 || choices.length > 6) return { error: `${q.id}: need 2-6 choices` };
    if (choices.some((c) => !c || c.length > MAX_LEN.choice)) return { error: `${q.id}: empty/long choice` };
    if (new Set(choices).size !== choices.length) return { error: `${q.id}: duplicate choices` };
    if (!choices.includes(q.answer)) return { error: `${q.id}: answer is not one of the choices` };
    q.choices = choices;
  }
  q.source = q.source.slice(0, MAX_LEN.source);
  return { question: q };
}

class QuestionBank {
  constructor(questions = []) {
    this.questions = [];
    this.byId = new Map();
    this.errors = [];
    this.add(questions);
  }

  /** Load every *.json file (array of questions) in a directory. */
  static fromDir(dir) {
    const bank = new QuestionBank();
    if (!fs.existsSync(dir)) return bank;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    for (const f of files) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      } catch (e) {
        bank.errors.push(`${f}: invalid JSON (${e.message})`);
        continue;
      }
      if (!Array.isArray(data)) { bank.errors.push(`${f}: expected an array`); continue; }
      bank.add(data, f);
    }
    return bank;
  }

  add(list, label = 'input') {
    let added = 0;
    for (const raw of list) {
      const { question, error } = normalizeQuestion(raw);
      if (error) { this.errors.push(`${label}: ${error}`); continue; }
      if (this.byId.has(question.id)) { this.errors.push(`${label}: duplicate id ${question.id}`); continue; }
      this.questions.push(question);
      this.byId.set(question.id, question);
      added++;
    }
    return added;
  }

  /** Add already-valid questions that carry a `make()` generator. */
  addDynamic(list) {
    for (const q of list) { this.questions.push(q); this.byId.set(q.id, q); }
  }

  get size() { return this.questions.length; }

  categoryCounts() {
    const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
    for (const q of this.questions) counts[q.category]++;
    return CATEGORIES.map((name) => ({ name, count: counts[name] }));
  }

  /** Filter by settings: categories (empty = all) and type ('all' | 'free' | 'mc'). */
  filter({ categories = [], type = 'all' } = {}) {
    const cats = new Set(categories);
    return this.questions.filter((q) => {
      if (cats.size && !cats.has(q.category)) return false;
      if (type === 'free' && q.choices) return false;
      if (type === 'mc' && !q.choices) return false;
      return true;
    });
  }

  /**
   * Pick a random question matching the filter that is not in `seen`.
   * If every matching question has been seen, `seen` is cleared for that pool (the deck reshuffles).
   * Returns null when nothing matches the filter at all.
   */
  random(filter = {}, seen = new Set(), rng = Math.random) {
    const pool = this.filter(filter);
    if (!pool.length) return null;
    let fresh = pool.filter((q) => !seen.has(q.id));
    if (!fresh.length) {
      for (const q of pool) seen.delete(q.id);
      fresh = pool;
    }
    const picked = fresh[Math.floor(rng() * fresh.length)];
    return picked.make ? picked.make(rng) : picked;
  }

  search({ query = '', category = '', type = 'all', limit = 25, offset = 0 } = {}) {
    const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    let pool = this.filter({ categories: category ? [category] : [], type });
    if (terms.length) {
      pool = pool.filter((q) => {
        const hay = `${q.question} ${q.answer} ${(q.choices || []).join(' ')} ${q.acceptable.join(' ')}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
    }
    limit = Math.max(1, Math.min(100, Number(limit) || 25));
    offset = Math.max(0, Number(offset) || 0);
    return { total: pool.length, results: pool.slice(offset, offset + limit) };
  }
}

module.exports = { QuestionBank, normalizeQuestion, CATEGORIES, CATEGORY_GROUPS };
