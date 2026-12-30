const { Point, Range } = require("lumine");
const MAX_WORD_UNITS = 4096;
const CACHE = new WeakMap();

// Like Cursor.wordRegExp, except punctuation is never itself a target.
function separatorFor(editor, position) {
  const characters = editor.getNonWordCharacters(position) ?? "";
  const cached = CACHE.get(editor);
  if (cached?.characters === characters) return cached.regex;
  const regex = new RegExp(`[\\s${RegExp.escape(characters)}]`);
  CACHE.set(editor, { characters, regex });
  return regex;
}

function wordRangeAt(editor, position) {
  const point = Point.fromObject(position);
  const { row, column } = point;
  const length = editor.getBuffer().lineLengthForRow(row);
  // Mouse coordinates in the blank area after a short line clamp to its end.
  if (!Number.isFinite(length) || column < 0 || column >= length) return null;
  const separator = separatorFor(editor, point);

  // Most identifiers fit in the first window even on a minified line. Only
  // expand if we cannot see a boundary. Never return a truncated identifier.
  for (const radius of [64, MAX_WORD_UNITS + 1]) {
    const from = Math.max(0, column - radius);
    const to = Math.min(length, column + radius);
    const text = editor.getTextInBufferRange([
      [row, from],
      [row, to],
    ]);
    let start = column - from;
    if (separator.test(text[start])) return null;
    let end = start + 1;
    while (start > 0 && !separator.test(text[start - 1])) start--;
    while (end < text.length && !separator.test(text[end])) end++;
    if (end - start > MAX_WORD_UNITS) return null;
    if ((start === 0 && from > 0) || (end === text.length && to < length)) continue;
    return new Range(new Point(row, from + start), new Point(row, from + end));
  }
  return null;
}

module.exports = { wordRangeAt, MAX_WORD_UNITS };
