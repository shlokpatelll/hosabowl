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

/**
 * How often each category comes up, from the official HOSA Bowl test plan:
 * 12% for each of five core areas, and 40% shared by the other eight (5% each).
 * Categories that are not on the plan only appear when a player picks them.
 */
const WEIGHTS = {
  'HOSA': 12,
  'Parliamentary Procedure': 12,
  'Current Health Topics': 12,
  'Medical Terminology': 12,
  'Anatomy & Physiology': 12,
  'History of Medicine': 5,
  'Health Care Systems': 5,
  'Health Careers': 5,
  'Legal & Ethical': 5,
  'Nutrition': 5,
  'Safety': 5,
  'Infection Control': 5,
  'Math Conversions': 5,
  'Pathophysiology & Disease': 0,
  'Pharmacology': 0,
};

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
   * A category is chosen first, using the test plan weights, then a question inside it.
   * When a category runs out of unseen questions, only that category reshuffles.
   * Returns null when nothing matches the filter at all.
   */
  random(filter = {}, seen = new Set(), rng = Math.random) {
    const pool = this.filter(filter);
    if (!pool.length) return null;
    const byCat = new Map();
    for (const q of pool) {
      if (!byCat.has(q.category)) byCat.set(q.category, []);
      byCat.get(q.category).push(q);
    }
    // Off-plan categories get a normal 5% share when the player picked a subset that includes them.
    const picks = (filter.categories || []).length;
    const chosenByPlayer = picks > 0 && picks < CATEGORIES.length;
    let cats = [...byCat.keys()].map((name) => [name, WEIGHTS[name] || (chosenByPlayer ? 5 : 0)]);
    if (!cats.some(([, w]) => w > 0)) cats = cats.map(([name]) => [name, 1]);
    let r = rng() * cats.reduce((sum, [, w]) => sum + w, 0);
    let category = cats.filter(([, w]) => w > 0).pop()[0];
    for (const [name, w] of cats) {
      if (w > 0 && r < w) { category = name; break; }
      r -= w;
    }
    const list = byCat.get(category);
    let fresh = list.filter((q) => !seen.has(q.id));
    if (!fresh.length) {
      for (const q of list) seen.delete(q.id);
      fresh = list;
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

module.exports = { QuestionBank, normalizeQuestion, CATEGORIES, CATEGORY_GROUPS, WEIGHTS };
