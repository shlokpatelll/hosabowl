'use strict';
/**
 * Answer checker for typed answers.
 *
 * judge(userText, question) -> { verdict: 'correct' | 'incorrect' | 'prompt', reason }
 *
 * Design goals:
 *  - Forgive formatting: case, punctuation, articles, hyphens ("x-ray" == "xray"),
 *    unit spelling ("1000 milliliters" == "1000 mL"), number words ("two" == "2").
 *  - Forgive small typos in long words ("nightengale" ~ "nightingale")...
 *  - ...but NOT when the typo flips meaning, which is common in medical terms
 *    (hyper/hypo, ab/adduction, dysphagia/dysphasia, ileum/ilium).
 *  - Multiple-choice questions accept the letter ("b") or the choice text.
 *  - Partial answers ("shock" for "hypovolemic shock") produce a prompt.
 */

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'in', 'for', 'on', 'by', 'with', 'is', 'are', 'be',
  'its', 'it', 'or', 'as', 'at', 'from', 'that', 'this', 'was', 'called', 'known',
]);

const NUMBER_WORDS = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7',
  eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', thirteen: '13',
  fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18',
  nineteen: '19', twenty: '20', thirty: '30', forty: '40', fifty: '50', sixty: '60',
  seventy: '70', eighty: '80', ninety: '90', hundred: '100', thousand: '1000',
  first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th',
};

const UNIT_SYNONYMS = {
  milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', mls: 'ml', cc: 'ml', ccs: 'ml',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  gram: 'g', grams: 'g', gm: 'g', gms: 'g',
  milligram: 'mg', milligrams: 'mg', mgs: 'mg',
  microgram: 'mcg', micrograms: 'mcg', ug: 'mcg',
  kilogram: 'kg', kilograms: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg',
  pound: 'lb', pounds: 'lb', lbs: 'lb',
  ounce: 'oz', ounces: 'oz',
  centimeter: 'cm', centimeters: 'cm', centimetre: 'cm', centimetres: 'cm',
  millimeter: 'mm', millimeters: 'mm', millimetre: 'mm', millimetres: 'mm',
  meter: 'm', meters: 'm', metre: 'm', metres: 'm',
  kilometer: 'km', kilometers: 'km',
  inch: 'in', inches: 'in', foot: 'ft', feet: 'ft',
  teaspoon: 'tsp', teaspoons: 'tsp', tablespoon: 'tbsp', tablespoons: 'tbsp', tbs: 'tbsp',
  cups: 'cup', minute: 'min', minutes: 'min', mins: 'min',
  hour: 'hr', hours: 'hr', hrs: 'hr', second: 'sec', seconds: 'sec', secs: 'sec',
  fahrenheit: 'f', celsius: 'c', centigrade: 'c', degree: '', degrees: '', deg: '',
  percent: 'percent', pct: 'percent',
  drop: 'gtt', drops: 'gtt', gtts: 'gtt', grain: 'gr', grains: 'gr',
  calorie: 'kcal', calories: 'kcal', kilocalorie: 'kcal', kilocalories: 'kcal', cal: 'kcal',
};

// Substring pairs that look alike but mean different things. If two words differ
// by one of these, a typo-tolerant match is refused.
const CONFUSABLE = [
  ['hyper', 'hypo'], ['phag', 'phas'], ['abduc', 'adduc'], ['inter', 'intra'],
  ['ante', 'anti'], ['ileum', 'ilium'], ['ileal', 'iliac'], ['prostate', 'prostrate'],
  ['exo', 'endo'], ['ecto', 'endo'], ['brady', 'tachy'], ['dys', 'dis'], ['peri', 'para'],
  ['supra', 'supi'], ['medicare', 'medicaid'], ['mitosis', 'meiosis'], ['humeral', 'humoral'],
  ['perineal', 'peroneal'], ['afferent', 'efferent'], ['malleus', 'malleolus'],
  ['ectomy', 'otomy'], ['ostomy', 'otomy'], ['ectomy', 'ostomy'], ['plasia', 'plasty'],
  ['emia', 'uria'], ['itis', 'osis'], ['algia', 'dynia'], ['cele', 'cyte'], ['scope', 'scopy'],
  ['graph', 'gram'], ['trophy', 'tropy'], ['pnea', 'plegia'], ['plegia', 'paresis'],
  ['ure', 'ura'], ['aphagia', 'aphasia'], ['arteri', 'arterio'],
];

function stripDiacritics(s) {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

/** Lowercase + canonicalize, return array of tokens (stopwords removed except final token). */
function tokenize(text) {
  if (typeof text !== 'string') return [];
  let s = stripDiacritics(text).toLowerCase();
  s = s.replace(/[‘’'`]/g, '')             // apostrophes: "it's" -> "its"
    .replace(/&/g, ' and ')
    .replace(/%/g, ' percent ')
    .replace(/°/g, ' ')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')            // 1,000 -> 1000
    .replace(/\btwo[\s-]+thirds?\b/g, '2/3')
    .replace(/\bone[\s-]+half\b/g, '1/2')
    .replace(/\bone[\s-]+third\b/g, '1/3')
    .replace(/\bthree[\s-]+fourths?\b/g, '3/4')
    .replace(/\bone[\s-]+fourth\b|\bone[\s-]+quarter\b/g, '1/4')
    .replace(/(\d)\s*\/\s*(\d)/g, '$1/$2');
  const raw = s.match(/[a-z0-9]+(?:[./][0-9]+)*/g) || [];
  const mapped = [];
  for (let t of raw) {
    if (Object.prototype.hasOwnProperty.call(NUMBER_WORDS, t)) t = NUMBER_WORDS[t];
    if (Object.prototype.hasOwnProperty.call(UNIT_SYNONYMS, t)) t = UNIT_SYNONYMS[t];
    if (t === '') continue;
    mapped.push(t);
  }
  // Remove stopwords, but keep a stopword that is the final token (e.g. "Vitamin A", "Hepatitis A").
  const out = mapped.filter((t, i) => !(STOPWORDS.has(t) && i !== mapped.length - 1));
  // If everything was a stopword, keep the original list rather than return nothing.
  return out.length ? out : mapped;
}

function compact(tokens) {
  return tokens.join('').replace(/[./]/g, '');
}

function levenshtein(a, b, max = Infinity) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function isConfusable(a, b) {
  for (const [x, y] of CONFUSABLE) {
    if ((a.includes(x) && b.includes(y) && !a.includes(y) && !b.includes(x)) ||
        (a.includes(y) && b.includes(x) && !a.includes(x) && !b.includes(y))) {
      return true;
    }
  }
  return false;
}

/** Typo-tolerant equality for single words / compact strings. */
function fuzzyEq(a, b) {
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false;      // numbers must match exactly
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen < 5) return false;                        // short words must be exact
  if (a.slice(0, 3) !== b.slice(0, 3)) return false;   // prefixes carry meaning in medicine
  if (isConfusable(a, b)) return false;
  const allowed = maxLen >= 12 ? 2 : 1;
  return levenshtein(a, b, allowed) <= allowed;
}

function hasDigit(t) { return /\d/.test(t); }

/**
 * Compare user tokens to one candidate answer's tokens.
 * Returns 'correct' | 'partial' | 'none'.
 */
function matchCandidate(userTokens, candTokens) {
  if (!userTokens.length || !candTokens.length) return 'none';
  const uc = compact(userTokens);
  const cc = compact(candTokens);
  if (uc === cc) return 'correct';

  const candDigits = candTokens.filter(hasDigit).sort();
  const userDigits = userTokens.filter(hasDigit).sort();

  if (candDigits.length) {
    // Numeric answer: the numbers must match exactly; units may be omitted but not changed.
    if (candDigits.join('|') !== userDigits.join('|')) return 'none';
    const candWords = new Set(candTokens.filter((t) => !hasDigit(t)));
    const userWords = userTokens.filter((t) => !hasDigit(t));
    if (userWords.every((w) => candWords.has(w) || [...candWords].some((c) => fuzzyEq(w, c)))) return 'correct';
    return 'none';
  }
  if (userDigits.length) return 'none';

  // Whole-string fuzzy (single-word typos, "bloodpressure" vs "blood pressure"). Not allowed when a
  // short token is involved: "vitamin a" vs "vitamin c" differ by one letter but are different answers.
  const noShort = (ts) => ts.every((t) => t.length >= 3);
  if (noShort(userTokens) && noShort(candTokens) && fuzzyEq(uc, cc)) return 'correct';

  // Token-level matching.
  const used = new Set();
  let matched = 0;
  for (const c of candTokens) {
    const idx = userTokens.findIndex((u, i) => !used.has(i) && fuzzyEq(u, c));
    if (idx !== -1) { used.add(idx); matched++; }
  }
  const extras = userTokens.filter((_, i) => !used.has(i));
  if (matched === candTokens.length) {
    // All answer words present. Allow a few harmless extra words ("hypovolemic shock" for "hypovolemic"),
    // but not specifiers like letters, numbers, or negations.
    const badExtra = extras.some((t) => t.length === 1 || hasDigit(t) || ['not', 'non', 'no', 'never', 'without', 'anti'].includes(t));
    const limit = Math.max(1, Math.ceil(candTokens.length / 2) + 1);
    if (!badExtra && extras.length <= limit) return 'correct';
    return 'none';
  }
  // Partial: everything the user said is part of the answer, but not all of it.
  if (matched > 0 && extras.length === 0 && candTokens.length >= 2) return 'partial';
  return 'none';
}

const LETTERS = ['a', 'b', 'c', 'd', 'e', 'f'];

/** If text is just a choice letter ("b", "B)", "(b)", "b."), return its index, else -1. */
function parseLetter(text, nChoices) {
  const m = /^\s*\(?\s*([a-f])\s*[).:]?\s*$/i.exec(text);
  if (!m) return -1;
  const idx = LETTERS.indexOf(m[1].toLowerCase());
  return idx < nChoices ? idx : -1;
}

/**
 * Judge a typed answer.
 * @param {string} userText
 * @param {{answer: string, acceptable?: string[], choices?: string[]}} q
 * @param {{allowPrompt?: boolean}} [opts]
 */
function judge(userText, q, opts = {}) {
  const allowPrompt = opts.allowPrompt !== false;
  const text = typeof userText === 'string' ? userText.trim().slice(0, 300) : '';
  if (!text) return { verdict: 'incorrect', reason: 'blank' };

  // Generated math questions are strict: the value must match, not just the digits.
  if (typeof q.numeric === 'number') {
    const spaced = (s) => tokenize(s.replace(/(\d)(?=[a-z])/gi, '$1 '));
    const tokens = spaced(text);
    const numbers = tokens.filter(hasDigit);
    const units = new Set(spaced(q.answer));
    const value = numbers.length === 1 ? Number(numbers[0]) : NaN;
    // Two-decimal answers may be rounded to one decimal.
    const rounded = Math.round(q.numeric * 10) / 10;
    const ok = (Math.abs(value - q.numeric) < 1e-9 || Math.abs(value - rounded) < 1e-9)
      && tokens.every((t) => hasDigit(t) || units.has(t));
    return { verdict: ok ? 'correct' : 'incorrect', reason: 'number' };
  }
  if (q.exact) {
    const said = compact(tokenize(text));
    const ok = [q.answer, ...(q.acceptable || [])].some((a) => compact(tokenize(a)) === said);
    return { verdict: ok ? 'correct' : 'incorrect', reason: 'exact' };
  }

  const choices = Array.isArray(q.choices) && q.choices.length ? q.choices : null;
  if (choices) {
    const correctIdx = choices.findIndex((c) => c === q.answer);
    // Pure letter answer.
    const li = parseLetter(text, choices.length);
    if (li !== -1) return { verdict: li === correctIdx ? 'correct' : 'incorrect', reason: 'letter' };
    // An exact match with an accepted answer wins over letter parsing ("C. difficile" is not "letter C").
    const exact = compact(tokenize(text));
    const accepted = [q.answer, ...(Array.isArray(q.acceptable) ? q.acceptable : [])];
    if (accepted.some((a) => typeof a === 'string' && compact(tokenize(a)) === exact)) return { verdict: 'correct', reason: 'match' };
    // "b) hypovolemic" / "b - hypovolemic": judge by the letter.
    const lm = /^\s*\(?([a-f])\s*[).:\-]\s*\S/i.exec(text);
    if (lm) {
      const idx = LETTERS.indexOf(lm[1].toLowerCase());
      if (idx < choices.length) return { verdict: idx === correctIdx ? 'correct' : 'incorrect', reason: 'letter' };
    }
    // Text exactly naming a wrong choice is wrong, even if it overlaps the right one.
    const userTokens = tokenize(text);
    for (let i = 0; i < choices.length; i++) {
      if (i === correctIdx) continue;
      if (compact(tokenize(choices[i])) === compact(userTokens)) return { verdict: 'incorrect', reason: 'other-choice' };
    }
  }

  const userTokens = tokenize(text);
  const candidates = [q.answer, ...(Array.isArray(q.acceptable) ? q.acceptable : [])].filter((c) => typeof c === 'string' && c.trim());
  let partial = false;
  for (const cand of candidates) {
    const r = matchCandidate(userTokens, tokenize(cand));
    if (r === 'correct') return { verdict: 'correct', reason: 'match' };
    if (r === 'partial') partial = true;
  }
  if (partial && allowPrompt) return { verdict: 'prompt', reason: 'partial' };
  return { verdict: 'incorrect', reason: 'no-match' };
}

module.exports = { judge, tokenize, fuzzyEq, levenshtein, matchCandidate, parseLetter };
