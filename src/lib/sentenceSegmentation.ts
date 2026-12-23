import { diffWordsWithSpace } from 'diff';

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
      !/\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St)\.$/i.test(part.segment.trimEnd())))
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

/** Keep reviewed splits and joins where their surrounding source survived the edit.
 * New and replaced passages still get the ordinary sentence detector. */
export function revisedSentenceEnds(before: string, after: string, language: string, ends: number[]) {
  const reviewed = splitSentences(before, language, ends);
  const original = splitSentences(before, language);
  const oldEnds = new Set(original.map(span => span.charEnd));
  const savedEnds = new Set(reviewed.map(span => span.charEnd));
  const splits = [...savedEnds].filter(end => !oldEnds.has(end));
  const joins = [...oldEnds].filter(end => !savedEnds.has(end));
  if (!splits.length && !joins.length) return;
  const changes = diffWordsWithSpace(before, after, { maxEditLength: 1000 });
  if (!changes) return;
  const result = new Set(splitSentences(after, language).map(span => span.charEnd));
  let left = 0, right = 0;
  for (const change of changes) {
    const size = change.value.length;
    if (!change.added && !change.removed) {
      const retained = (end: number) => left < end && end <= left + size;
      for (const end of splits.filter(retained)) result.add(right + end - left);
      for (const end of joins.filter(retained)) result.delete(right + end - left);
    }
    if (!change.added) left += size;
    if (!change.removed) right += size;
  }
  const offsets = [...result].filter(end => end < after.trimEnd().length).sort((a, b) => a - b);
  offsets.push(after.length);
  try { splitSentences(after, language, offsets); return offsets; }
  catch { return undefined; } // Never keep a break through a word or an empty sentence.
}
