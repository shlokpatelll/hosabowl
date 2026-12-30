'use strict';
/** Math conversion questions that get new numbers (1-10) every time they are asked. */

const ROMAN = [[50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
function roman(v) {
  let out = '';
  for (const [value, sym] of ROMAN) while (v >= value) { out += sym; v -= value; }
  return out;
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const round = (v) => Math.round(v * 100) / 100;
const num = (question, value, unit) => ({ question, answer: `${value} ${unit}`.trim(), numeric: value });
const exact = (question, answer, acceptable = []) => ({ question, answer, acceptable, exact: true });

const TEMPLATES = {
  tsp: (n) => num(`Using 1 teaspoon = 5 mL, how many milliliters are in ${plural(n, 'teaspoon', 'teaspoons')}?`, n * 5, 'mL'),
  floz: (n) => num(`Using 1 fluid ounce = 30 mL, how many milliliters are in ${plural(n, 'fluid ounce', 'fluid ounces')}?`, n * 30, 'mL'),
  cups: (n) => num(`Using 1 cup = 240 mL, a patient drinks ${plural(n, 'cup', 'cups')} of juice. How many milliliters should be charted?`, n * 240, 'mL'),
  height: (n) => num(`A patient is 5 feet ${plural(n, 'inch', 'inches')} tall. Using 1 inch = 2.54 cm, what is the patient's height in centimeters?`, round((60 + n) * 2.54), 'cm'),
  lbkg: (n) => num(`Using 1 kg = 2.2 lb, a patient who weighs ${n * 22} pounds weighs how many kilograms?`, n * 10, 'kg'),
  kglb: (n) => num(`Using 1 kg = 2.2 lb, a child who weighs ${n + 10} kg weighs how many pounds?`, round((n + 10) * 2.2), 'lb'),
  ctof: (n) => num(`Using F = (C x 1.8) + 32, convert ${n + 34} degrees Celsius to degrees Fahrenheit.`, round((n + 34) * 1.8 + 32), 'degrees F'),
  ftoc: (n) => num(`Using C = (F - 32) / 1.8, convert ${32 + n * 18} degrees Fahrenheit to degrees Celsius.`, n * 10, 'degrees C'),
  gmg: (n) => num(`A physician orders ${n} g of a medication. How many milligrams is this?`, n * 1000, 'mg'),
  lml: (n) => num(`A patient's 24-hour fluid intake is ${n}.5 liters. How many milliliters is this?`, n * 1000 + 500, 'mL'),
  drops: (n) => num(`Using 15 drops per milliliter, how many drops are in ${n} mL?`, n * 15, 'drops'),
  to24: (n) => {
    const t = `${12 + n}45`;
    return exact(`In 24-hour (military) time, what is ${n}:45 PM?`, t, [`${12 + n}:45`, `${t} hours`]);
  },
  to12: (n) => exact(`In standard 12-hour time, what is ${12 + n}00?`, `${n}:00 PM`, [`${n} PM`, `${n}:00`]),
  fromroman: (n, rng) => {
    const v = (rng() < 0.5 ? 10 : 40) + n;
    return num(`What number does the Roman numeral ${roman(v)} represent?`, v, '');
  },
  toroman: (n, rng) => {
    const v = (rng() < 0.5 ? 10 : 40) + n;
    return exact(`How is the number ${v} written in Roman numerals?`, roman(v));
  },
};

/** Static bank questions that the templates replace (fixed numbers can be memorized). */
const REPLACES = new Set([
  ...[276, 277, 279, 280, 281, 282, 283, 284, 285, 286, 288, 290, 291, 292, 293, 294, 295].map((i) => `hl-0${i}`),
  'nt-0006', 'nt-0010',
]);

function build(key, n, rng) {
  return {
    id: `dy-${key}`,
    category: 'Math Conversions',
    acceptable: [],
    source: 'Randomized practice question',
    origin: 'generated',
    ...TEMPLATES[key](n, rng),
  };
}

/** One entry per template; `make` returns a fresh version, the other fields are a sample for browsing. */
const DYNAMIC = Object.keys(TEMPLATES).map((key) => ({
  ...build(key, 3, () => 0),
  make: (rng = Math.random) => build(key, 1 + Math.floor(rng() * 10), rng),
}));

module.exports = { DYNAMIC, REPLACES };
