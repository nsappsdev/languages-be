import type { Prisma, TextAlignment, TextVocabularyEntry, WordOccurrence } from '@prisma/client';
import type { ReaderManifest, ReaderText } from '../types/reader';
import { ReaderReleaseError } from './readerRelease';
import { retainedWordMap, SentenceSpan, vocabularyTokens } from './sentenceSegmentation';

// Before origin IDs, a regeneration assigned entirely new vocabulary IDs.
// Recover each legacy word or whole phrase by its one-to-one token positions.
function legacySpans(before: ReaderText, after: {text: string; sourceLanguage: string; sentences: SentenceSpan[]}) {
  const spans = new Map<string, string>();
  if (before.sourceLanguage.trim().toLowerCase() !== after.sourceLanguage.trim().toLowerCase()) return spans;
  const offsets = retainedWordMap(before.text, after.text, before.sourceLanguage,
    { before: before.sentences, after: after.sentences });
  const tokens = vocabularyTokens(after.text);
  const indices = new Map(tokens.map((word, i) => [word.start, i]));
  for (const word of before.occurrences) {
    if (!word.learning || word.learning.originId) continue;
    const index = indices.get(offsets.get(word.charStart) ?? -1);
    if (index === undefined) continue;
    const original = vocabularyTokens(word.text);
    if (original.length && original.every((token, i) => token.key === tokens[index + i]?.key &&
      offsets.get(word.charStart + token.start) === tokens[index + i].start)) {
      spans.set(tokens[index].start + ':' + tokens[index + original.length - 1].end, word.learning.entryId);
    }
  }
  return spans;
}

// Resolve legacy removals before an editor can remove the word from the text.
// The alignment can have changed between the last publication and this upgrade.
export async function legacyRemovalIds(tx: Prisma.TransactionClient, alignment: TextAlignment,
  entries: TextVocabularyEntry[], words: WordOccurrence[]) {
  const result = new Map<string, string>();
  const latest = await tx.lessonPublication.findFirst({
    where: { lesson: { items: { some: { id: alignment.textId } } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { manifest: true },
  });
  const before = (latest?.manifest as unknown as ReaderManifest | undefined)?.texts.find(t => t.textId === alignment.textId);
  if (!before || before.alignmentId === alignment.id) return result;
  const known = new Set(entries.map(entry => entry.originId ?? entry.id));
  if (!before.occurrences.some(w => w.learning && !w.learning.originId && !known.has(w.learning.entryId))) return result;
  const revision = await tx.textContentRevision.findUniqueOrThrow({ where: { id: alignment.contentRevisionId } });
  const legacy = legacySpans(before, { ...revision, sentences: alignment.sentences as unknown as SentenceSpan[] });
  const byId = new Map(words.map(w => [w.id, w]));
  for (const entry of entries) {
    const first = byId.get(entry.occurrenceId), last = byId.get(entry.endOccurrenceId ?? entry.occurrenceId);
    const id = first && last && legacy.get(first.charStart + ':' + last.charEnd);
    if (id && !known.has(id)) result.set(entry.occurrenceId, id);
  }
  return result;
}

// A draft with zero selected words can pass audio readiness. Check the previous
// publication separately so a broken remap cannot publish as an empty list.
export function publicationWordIds(before: ReaderText, after: ReaderText, removedIds: string[], order: number) {
  const removed = new Set(removedIds);
  const selected = after.occurrences.filter(o => o.learning);
  const byOrigin = new Map(selected.map(o => [o.learning!.originId ?? o.learning!.entryId, o]));
  const ids = new Map<string, string>();
  const missing: string[] = [];
  const unmatched = before.occurrences.filter(o => o.learning && !removed.has(o.learning.originId ?? o.learning.entryId));
  if (selected.length && unmatched.some(o => !o.learning!.originId && !byOrigin.has(o.learning!.entryId))) {
    const legacy = legacySpans(before, after);
    for (const next of selected) {
      const id = legacy.get(next.charStart + ':' + next.charEnd);
      if (id && !byOrigin.has(id)) byOrigin.set(id, next);
    }
  }
  const matched = new Set<string>();
  for (const word of unmatched) {
    const next = byOrigin.get(word.learning!.originId ?? word.learning!.entryId);
    if (!next || matched.has(next.id)) missing.push(word.text);
    else {
      matched.add(next.id);
      ids.set(word.id, next.id);
    }
  }
  if (missing.length) {
    const labels = missing.slice(0, 4).map(word => '“' + word + '”').join(', ');
    throw new ReaderReleaseError(422,
      'Text ' + (order + 1) + ' is missing published vocabulary including ' + labels + '. Restore the missing entries or explicitly remove them before publishing.',
      { code: 'VOCABULARY_LOSS', textId: after.textId, order, missingWords: missing });
  }
  return ids;
}
