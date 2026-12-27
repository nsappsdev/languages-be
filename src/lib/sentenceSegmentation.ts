import { diffArrays, diffWordsWithSpace } from 'diff';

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

/** Keep both comparisons bounded. A large paste can exhaust the word diff
 * even when entire sentences on either side or in the middle are unchanged. */
export function retainedRanges(before: string, after: string, language: string) {
  const runs: { start: number; end: number; shift: number }[] = [];
  const limit = { maxEditLength: 1000 };
  const changes = diffWordsWithSpace(before, after, limit);
  let left = 0, right = 0;
  if (changes) {
    for (const change of changes) {
      const size = change.value.length;
      if (!change.added && !change.removed)
        runs.push({ start: left, end: left + size, shift: right - left });
      if (!change.added) left += size;
      if (!change.removed) right += size;
    }
    return runs;
  }

  const oldSpans = splitSentences(before, language);
  const newSpans = splitSentences(after, language);
  const sentences = diffArrays(oldSpans.map(s => s.text), newSpans.map(s => s.text), limit);
  if (!sentences) return;
  for (const change of sentences) {
    if (change.added) right += change.count;
    else if (change.removed) left += change.count;
    else for (let i = 0; i < change.count; i++) {
      const { charStart, charEnd } = oldSpans[left++];
      const shift = newSpans[right++].charStart - charStart;
      const previous = runs[runs.length - 1];
      // A reviewed join can span several natural sentences. Only bridge an identical gap.
      if (previous && previous.shift === shift &&
          before.slice(previous.end, charStart) === after.slice(previous.end + shift, charStart + shift))
        previous.end = charEnd;
      else runs.push({ start: charStart, end: charEnd, shift });
    }
  }
  return runs.length ? runs : undefined;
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
  const ranges = retainedRanges(before, after, language);
  if (!ranges) return;
  const result = new Set(splitSentences(after, language).map(span => span.charEnd));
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
