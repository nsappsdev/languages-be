import { retainedRanges, type SentenceSpan } from './sentenceSegmentation';

export type SavedSentenceSpan = SentenceSpan & { take?: number };

/** Recording numbers are scoped to identical text. Reserve the numbers of
 * surviving lines first so an insertion cannot steal an existing take.
 * Historical alignments used ordinal among occurrences of the same text. */
export function sentenceTakes(before: string | undefined, previous: SavedSentenceSpan[] | undefined,
  text: string, spans: SentenceSpan[], language: string): number[] {
  // Most lessons have no duplicates. Avoid diffing the whole lesson twice.
  if (previous?.every(span => span.take === 0) && new Set(spans.map(s => s.text)).size === spans.length)
    return spans.map(() => 0);
  const used = new Map<string, Set<number>>();
  const takes = new Array<number>(spans.length);
  if (previous?.length && before !== undefined) {
    const byStart = new Map(spans.map((span, index) => [span.charStart, index]));
    const ranges = retainedRanges(before, text, language, [], { before: previous, after: spans });
    const ordinal = new Map<string, number>();
    for (const old of previous) {
      const count = ordinal.get(old.text) ?? 0;
      ordinal.set(old.text, count + 1);
      const shift = ranges?.find(r => r.start <= old.charStart && old.charEnd <= r.end)?.shift;
      if (shift === undefined) continue;
      const index = byStart.get(old.charStart + shift);
      if (index === undefined || spans[index].text !== old.text) continue;
      const take = old.take ?? count;
      const taken = used.get(old.text) ?? new Set<number>();
      if (taken.has(take)) continue;
      taken.add(take);
      used.set(old.text, taken);
      takes[index] = take;
    }
  }
  const next = new Map<string, number>();
  return spans.map(({ text }, index) => {
    if (takes[index] !== undefined) return takes[index];
    let number = next.get(text) ?? 0;
    while (used.get(text)?.has(number)) number++;
    next.set(text, number + 1);
    return number;
  });
}
