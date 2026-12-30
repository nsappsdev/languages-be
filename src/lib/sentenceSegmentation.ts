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
  const sentences = diffArrays(oldSpans.map(s => s.text), newSpans.map(s => s.text), limit);
  if (!sentences) return;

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
  return runs;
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
