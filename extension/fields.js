/**
 * fields.js
 * Optional values read beside the balance, such as when its points expire.
 * A site config lists them under `fields`:
 *
 *   "fields": {
 *     "balance.expiresOn": { "selector": "...", "pattern": "on (\\S+)", "parse": "date" },
 *     "balance.expiringAmount": { "selector": "...", "parse": "number" }
 *   }
 *
 * `selector` takes the same forms as the main selectors. `pattern` is optional
 * and keeps its first capture group. `parse` names a parser below. Each parser
 * returns null for text it cannot read, so a wrong match saves nothing instead
 * of a wrong value.
 */

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/**
 * Builds a YYYY-MM-DD date, or null if the parts do not form a real date.
 */
function toIsoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const real =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real && year >= 2000 ? date.toISOString().slice(0, 10) : null;
}

/**
 * The month number for a name or its short form ("May", "Sep", "September"), or 0.
 */
function monthOf(name) {
  return MONTHS.findIndex((month) => month.startsWith(name.toLowerCase())) + 1;
}

const PARSERS = {
  text: (text) => text || null,

  // A whole number, with optional thousands commas: "12,500"
  number: (text) =>
    /^\d{1,3}(,\d{3})*$|^\d+$/.test(text) ? parseInt(text.replace(/,/g, ""), 10) : null,

  // "2027-05-01", "5/1/2027" (month first), "May 1, 2027", "1 May 2027"
  date: (text) => {
    let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return toIsoDate(+m[1], +m[2], +m[3]);
    m = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return toIsoDate(+m[3], +m[1], +m[2]);
    m = text.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/);
    if (m && monthOf(m[1])) return toIsoDate(+m[3], monthOf(m[1]), +m[2]);
    m = text.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/);
    if (m && monthOf(m[2])) return toIsoDate(+m[3], monthOf(m[2]), +m[1]);
    return null;
  },

  // A month and year, read as the last day of that month: "Jul. 2029"
  monthEnd: (text) => {
    const m = text.match(/^([A-Za-z]{3,9})\.?,?\s+(\d{4})$/);
    const month = m ? monthOf(m[1]) : 0;
    if (!month) return null;
    return toIsoDate(+m[2], month, new Date(Date.UTC(+m[2], month, 0)).getUTCDate());
  },
};

/**
 * Applies one field rule to the text found on the page. Returns the parsed
 * value, or null when the text is missing or does not fit.
 */
function parseField(text, rule) {
  if (!text || !PARSERS[rule.parse]) return null;
  let value = text.replace(/\s+/g, " ").trim();
  if (rule.pattern) {
    const match = value.match(new RegExp(rule.pattern, "i"));
    if (!match || match[1] === undefined) return null;
    value = match[1].trim();
  }
  return PARSERS[rule.parse](value);
}

/**
 * Reads every field a config declares. `getText` finds a selector's text.
 * A declared field the page does not show comes back as null, so a value
 * that has left the page also leaves storage.
 */
function readFields(fieldRules, getText) {
  const fields = {};
  Object.entries(fieldRules || {}).forEach(([name, rule]) => {
    fields[name] = parseField(getText(rule.selector), rule);
  });
  return fields;
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = { PARSERS, parseField, readFields };
}
