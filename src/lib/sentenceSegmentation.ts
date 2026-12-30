import { diffArrays, diffWordsWithSpace } from 'diff';

export const DEFAULT_LESSON_SPLIT_PUNCTUATION = '.,:;';
const TITLE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St)\.$/i;

export interface SentenceSpan {
  text: string;
  charStart: number;
  charEnd: number;
}

/** Offsets always refer to the saved source, including its original whitespace. */
export function splitSentences(text: string, language = 'en', endOffsets?: number[]): SentenceSpan[] {
  let ends = endOffsets;
  if (!ends) {
    const Segmenter = (Intl as unknown as {
      Segmenter: new (locale: string, options: { granularity: 'sentence' }) => {
        segment(value: string): Iterable<{ index: number; segment: string }>;
      };
    }).Segmenter;
    const segments = [...new Segmenter(language, { granularity: 'sentence' }).segment(text)];
    ends = segments.filter((part, index) => /[\p{L}\p{N}]/u.test(part.segment) && (index === segments.length - 1 ||
      !TITLE.test(part.segment.trimEnd())))
      .map(part => part.index + part.segment.length);
    if (ends.length) ends[ends.length - 1] = text.length;
  }
  if (!ends.length || ends.length > text.length || ends[ends.length - 1] !== text.length) {
    throw new Error('Sentence boundaries must cover the complete saved text.');
  }
  let cursor = 0;
  return ends.map(end => {
    if (!Number.isInteger(end) || end <= cursor || end > text.length ||
        (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) ||
        (end < text.length && /[\p{L}\p{N}]/u.test(text[end - 1]) && /[\p{L}\p{N}]/u.test(text[end]))) {
      throw new Error('Place sentence breaks between words, in source order.');
    }
    const raw = text.slice(cursor, end);
    const charStart = cursor + raw.length - raw.trimStart().length;
    cursor = end;
    const value = raw.trim();
    if (!/[\p{L}\p{N}]/u.test(value)) throw new Error('Each sentence must contain a word.');
    return { text: value, charStart, charEnd: charStart + value.length };
  });
}

/** Only new text and explicit previews use the current authoring preferences.
 * Existing recordings retain their saved boundaries. */
export function automaticSentenceEnds(text: string, language: string, punctuation = DEFAULT_LESSON_SPLIT_PUNCTUATION) {
  const ends: number[] = [];
  for (const span of splitSentences(text, language)) {
    const source = span.text;
    let start = 0;
    for (const match of source.matchAll(/([.,:;]+)[”’"')\]}»]*/gu)) {
      const mark = match[1];
      const at = match.index!;
      const end = at + match[0].length;
      if (end === source.length || ![...mark].some(char => punctuation.includes(char))) continue;
      // Keep 3.50, 1,000, 12:30, domains and common abbreviations together.
      if (mark !== ';' && /\d/.test(source[at - 1]) && /\d/.test(source[end])) continue;
      if (mark === ':' && source.startsWith('//', end)) continue;
      if (mark === '.' && (TITLE.test(source.slice(Math.max(0, at - 8), at + 1))
        || /(?:\b[A-Za-z]\.){2,}$/.test(source.slice(Math.max(0, at - 12), at + 1))
        || (/[\p{L}\p{N}]/u.test(source[at - 1]) && /[\p{L}\p{N}]/u.test(source[end])))) continue;
      if (!/[\p{L}\p{N}]/u.test(source.slice(start, at))) continue;
      if (!/[\p{L}\p{N}]/u.test(source.slice(end))) break;
      ends.push(span.charStart + end);
      start = end;
    }
    ends.push(span.charEnd);
  }
  ends[ends.length - 1] = text.length;
  return ends;
}

// Diffing identical units can pair an edited first copy with an unchanged
// last copy. Reserve both intact ends before asking the diff about the middle.
function anchoredDiff(left: string[], right: string[]) {
  let prefix = 0, suffix = 0;
  const common = Math.min(left.length, right.length);
  while (prefix < common && left[prefix] === right[prefix]) prefix++;
  while (suffix < common - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++;
  const middle = diffArrays(left.slice(prefix, left.length - suffix), right.slice(prefix, right.length - suffix),
    { maxEditLength: 1000 });
  if (!middle) return;
  return [{ count: prefix, added: false, removed: false }, ...middle,
    { count: suffix, added: false, removed: false }].filter(change => change.count);
}

type SourceSpan = Pick<SentenceSpan, 'charStart' | 'charEnd'>;

/** Anchor intact units first. Otherwise a new unit with the same opening
 * can steal the translation and learner status of the original. */
export function retainedRanges(before: string, after: string, language: string, protectedSpans: SourceSpan[] = [],
  units?: { before: SentenceSpan[]; after: SentenceSpan[] }) {
  if (before === after) return [{ start: 0, end: before.length, shift: 0 }];
  const runs: { start: number; end: number; shift: number }[] = [];
  const limit = { maxEditLength: 1000 };
  const oldSpans = units?.before ?? splitSentences(before, language);
  const newSpans = units?.after ?? splitSentences(after, language);
  const sentences = anchoredDiff(oldSpans.map(s => s.text), newSpans.map(s => s.text));

  function retain(start: number, end: number, shift: number) {
    const previous = runs[runs.length - 1];
    // A manually joined passage may span several natural sentences.
    if (previous && previous.shift === shift && previous.end === start) previous.end = end;
    else runs.push({ start, end, shift });
  }
  function compareWords(left: number, end: number, right: number, newEnd: number) {
    if (left === end || right === newEnd) return true;
    const changes = diffWordsWithSpace(before.slice(left, end), after.slice(right, newEnd), limit);
    if (!changes) return false;
    for (const change of changes) {
      const size = change.value.length;
      if (!change.added && !change.removed) retain(left, left + size, right - left);
      if (!change.added) left += size;
      if (!change.removed) right += size;
    }
    return true;
  }

  // Changing punctuation settings can change thousands of sentence breaks
  // even when the actual text differs by only one word.
  if (!sentences) return compareWords(0, before.length, 0, after.length) ? runs : undefined;
  let oldIndex = 0, newIndex = 0;
  function compareGap(oldEnd: number, newEnd: number) {
    const left = oldSpans[oldIndex - 1]?.charEnd ?? 0;
    const right = newSpans[newIndex - 1]?.charEnd ?? 0;
    const end = oldSpans[oldEnd]?.charStart ?? before.length;
    const newLimit = newSpans[newEnd]?.charStart ?? after.length;
    if (compareWords(left, end, right, newLimit)) return true;
    // Isolate small edits next to an oversized replacement. Never accept
    // a partial match that silently drops vocabulary in an unresolved gap.
    const safeToSkip = (start: number, stop: number) =>
      !protectedSpans.some(span => span.charStart < stop && start < span.charEnd);
    if (oldEnd - oldIndex !== newEnd - newIndex || oldEnd - oldIndex < 2) return safeToSkip(left, end);
    for (let i = oldIndex; i < oldEnd; i++) {
      const a = oldSpans[i], b = newSpans[newIndex + i - oldIndex];
      if (!compareWords(a.charStart, a.charEnd, b.charStart, b.charEnd) && !safeToSkip(a.charStart, a.charEnd)) return false;
    }
    return true;
  }

  let left = 0, right = 0;
  for (const change of sentences) {
    if (change.added) right += change.count;
    else if (change.removed) left += change.count;
    else {
      if (!compareGap(left, right)) return;
      for (let i = 0; i < change.count; i++) {
        const a = oldSpans[left++], b = newSpans[right++];
        if (i > 0) compareWords(oldSpans[left - 2].charEnd, a.charStart, newSpans[right - 2].charEnd, b.charStart);
        retain(a.charStart, a.charEnd, b.charStart - a.charStart);
      }
      oldIndex = left;
      newIndex = right;
    }
  }
  if (!compareGap(oldSpans.length, newSpans.length)) return;
  // A sequence diff reports a move as deletion + insertion. Recover unique,
  // intact moved units ahead of any incidental matches in their former gaps.
  function unique(spans: SentenceSpan[]) {
    const index = new Map<string, SentenceSpan | null>();
    for (const span of spans) index.set(span.text, index.has(span.text) ? null : span);
    return index;
  }
  const targets = unique(newSpans);
  const moved = [];
  let runIndex = 0;
  for (const [text, old] of unique(oldSpans)) {
    const next = targets.get(text);
    if (!old || !next) continue;
    const shift = next.charStart - old.charStart;
    while (runs[runIndex]?.end <= old.charStart) runIndex++;
    const run = runs[runIndex];
    if (!run || run.start > old.charStart || old.charEnd > run.end || run.shift !== shift)
      moved.push({ start: old.charStart, end: old.charEnd, shift });
  }
  return moved.concat(runs);
}

export function vocabularyTokens(text: string) {
  return [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)]
    .map(match => ({ start: match.index!, end: match.index! + match[0].length,
      key: match[0].replace(/’/g, "'").toLowerCase() }));
}

/** One-to-one offsets, never a spelling-only lookup. Match unchanged spans
 * first, then allow casing, spacing and apostrophe changes within edited gaps. */
export function retainedWordMap(before: string, after: string, language: string,
  units: { before: SentenceSpan[]; after: SentenceSpan[] },
  runs = retainedRanges(before, after, language, [], units)) {
  const result = new Map<number, number>();
  const left = vocabularyTokens(before), right = vocabularyTokens(after);
  const target = new Map(right.map(word => [word.start, word]));
  const used = new Set<number>();
  if (runs) for (const run of runs) {
    // Moved sentences take precedence and can arrive out of document order.
    let low = 0, high = left.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (left[mid].start < run.start) low = mid + 1;
      else high = mid;
    }
    for (let index = low; index < left.length && left[index].end <= run.end; index++) {
      const word = left[index];
      if (result.has(word.start)) continue;
      const next = target.get(word.start + run.shift);
      if (next?.key !== word.key || used.has(next.start)) continue;
      result.set(word.start, next.start);
      used.add(next.start);
    }
  }
  if (left.length === result.size || right.length === result.size) return result;
  // Existing pairs serve as unique anchors so a word deleted on one side of
  // an unchanged sentence cannot migrate into an unrelated insertion.
  const changes = anchoredDiff(left.map(w => result.has(w.start) ? '#' + result.get(w.start) : w.key),
    right.map(w => used.has(w.start) ? '#' + w.start : w.key));
  let i = 0, j = 0;
  for (const change of changes ?? []) {
    if (change.added) j += change.count;
    else if (change.removed) i += change.count;
    else for (let k = 0; k < change.count; k++) {
      const a = left[i++], b = right[j++];
      if (!result.has(a.start) && !used.has(b.start)) result.set(a.start, b.start);
    }
  }
  return result;
}

/** Keep reviewed splits and joins where their surrounding source survived the edit.
 * New and replaced passages still get the ordinary sentence detector. */
export function revisedSentenceEnds(before: string, after: string, language: string, ends: number[], punctuation?: string) {
  const reviewed = splitSentences(before, language, ends);
  const automatic = (text: string) => splitSentences(text, language,
    punctuation ? automaticSentenceEnds(text, language, punctuation) : undefined);
  const original = automatic(before);
  const oldEnds = new Set(original.map(span => span.charEnd));
  const savedEnds = new Set(reviewed.map(span => span.charEnd));
  const splits = [...savedEnds].filter(end => !oldEnds.has(end));
  const joins = [...oldEnds].filter(end => !savedEnds.has(end));
  if (!splits.length && !joins.length) return;
  const updated = automatic(after);
  const ranges = retainedRanges(before, after, language, [], { before: original, after: updated });
  if (!ranges) return;
  const result = new Set(updated.map(span => span.charEnd));
  for (const range of ranges) {
    const retained = (end: number) => range.start < end && end <= range.end;
    for (const end of splits.filter(retained)) result.add(end + range.shift);
    for (const end of joins.filter(retained)) result.delete(end + range.shift);
  }
  const offsets = [...result].filter(end => end < after.trimEnd().length).sort((a, b) => a - b);
  offsets.push(after.length);
  try { splitSentences(after, language, offsets); return offsets; }
  catch { return undefined; } // Never keep a break through a word or an empty sentence.
}
