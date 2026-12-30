import { PrismaClient } from '@prisma/client';
import { lockText } from './authoringTransaction';
import { inspectReaderDraft, ReaderReleaseError } from './readerRelease';
import { retainedWordMap, SentenceSpan } from './sentenceSegmentation';
import { copyVocabularyEntry, mappedSelection } from './textMap';
import { sentenceClipBounds } from './wordClipExtraction';

// Recovery is opt-in. Only fill gaps from the latest more complete alignment
// of this exact text. Never overwrite current edits or revive a removed item.
export function restoreVocabulary(prisma: PrismaClient, textId: string, expectedDraftVersion: number) {
  return prisma.$transaction(async tx => {
    await lockText(tx, textId);
    const draft = await inspectReaderDraft(tx, textId);
    const { workspace, alignment, revision, entries, narration } = draft;
    if (!revision || !alignment || workspace.draftVersion !== expectedDraftVersion ||
        await tx.audioJob.findFirst({ where: { textId, status: { in: ['QUEUED', 'RUNNING'] } } }))
      throw new ReaderReleaseError(409, 'The draft changed or audio is processing. Refresh before restoring.');
    const history = await tx.textAlignment.findMany({
      where: { textId, createdAt: { lt: alignment.createdAt },
        contentRevision: { sourceLanguage: { equals: revision.sourceLanguage, mode: 'insensitive' } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, _count: { select: { entries: { where: { selected: true, archivedAt: null } } } } },
    });
    const prior = history.find(item => item._count.entries > entries.filter(e => e.selected).length);
    const none = new ReaderReleaseError(422, 'No matching missing selections were found in the previous draft.');
    if (!prior) throw none;
    const source = await tx.textAlignment.findUniqueOrThrow({ where: { id: prior.id }, include: {
      contentRevision: true, occurrences: true,
      entries: { where: { selected: true, archivedAt: null }, include: {
        translations: true, wordClips: { where: { extractionVersion: 1 } },
      } },
    } });
    const offsets = retainedWordMap(source.contentRevision.text, revision.text, revision.sourceLanguage, {
      before: source.sentences as unknown as SentenceSpan[], after: alignment.sentences as unknown as SentenceSpan[],
    });
    const from = new Map(source.occurrences.map(w => [w.id, w]));
    const ordinals = new Map(source.occurrences.map(w => [w.ordinal, w]));
    const to = new Map(alignment.occurrences.map(w => [w.charStart, w]));
    const excluded = new Set([...workspace.removedVocabularyIds, ...entries.map(e => e.originId ?? e.id)]);
    const reserved = new Set(entries.map(e => e.occurrenceId));
    for (const entry of entries.filter(e => e.selected && e.endOccurrenceId)) {
      const first = alignment.occurrences.findIndex(w => w.id === entry.occurrenceId);
      const last = alignment.occurrences.findIndex(w => w.id === entry.endOccurrenceId);
      for (const w of alignment.occurrences.slice(first, last + 1)) reserved.add(w.id);
    }
    let restoredCount = 0;
    for (const entry of source.entries) {
      if (excluded.has(entry.originId ?? entry.id)) continue;
      const old = from.get(entry.occurrenceId);
      const match = old && mappedSelection(old, from.get(entry.endOccurrenceId ?? entry.occurrenceId), to, offsets, ordinals);
      if (!match || match.first.sentenceId !== match.last.sentenceId) continue;
      const { first, last } = match;
      const members = alignment.occurrences.slice(first.ordinal, last.ordinal + 1);
      if (members.some(w => reserved.has(w.id))) continue;
      const take = draft.recordings.find(s => s.charStart <= first.charStart && s.charEnd >= last.charEnd);
      const bounds = take?.assetId ? sentenceClipBounds(take, alignment.occurrences, first.ordinal, last.ordinal, null)
        : draft.cuts.has(first.ordinal) && draft.cuts.has(last.ordinal)
          ? { startSample: draft.cuts.get(first.ordinal)!.startSample, endSample: draft.cuts.get(last.ordinal)!.endSample }
          : undefined;
      const clip = await copyVocabularyEntry(tx, entry, first, last, narration?.id ?? null,
        take?.assetId ?? narration?.assetId, bounds);
      if (clip) await tx.wordClip.create({ data: clip });
      for (const member of members) reserved.add(member.id);
      restoredCount++;
    }
    if (!restoredCount) throw none;
    await tx.textWorkspace.update({ where: { textId }, data: { draftVersion: { increment: 1 }, approvedTextReleaseId: null } });
    return { restoredCount };
  }, { timeout: 60000 });
}
