import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { automaticSentenceEnds, retainedRanges, retainedWordMap, revisedSentenceEnds, splitSentences } from '../sentenceSegmentation';
import { assembleSentences, mapSentenceRecordings } from '../sentenceNarration';
import { buildTextAlignment } from '../textOccurrenceAlignment';

describe('sentence audio boundaries and assembly', () => {
  it('keeps every selected offset when one edit also splits 335 sentences into 670 units', () => {
    const before = Array.from({ length: 335 }, (_, i) => 'Word' + i + ', here we go.').join(' ');
    const after = before.replace('here', 'there');
    const units = {
      before: splitSentences(before, 'en', automaticSentenceEnds(before, 'en', '.')),
      after: splitSentences(after, 'en', automaticSentenceEnds(after, 'en', '.,')),
    };
    assert.equal(units.before.length, 335);
    assert.equal(units.after.length, 670);
    const matches = retainedWordMap(before, after, 'en', units);
    for (const word of before.matchAll(/Word\d+/g)) {
      assert.equal(matches.get(word.index!), word.index! === 0 ? 0 : word.index! + 1);
    }
    assert.equal(matches.size, 335 * 4 - 1);
  });

  it('splits at all four authoring marks by default and keeps natural questions and exclamations', () => {
    const text = 'Wait, listen: first; second. then stop! Ready? Go.';
    const parts = (punctuation?: string) => splitSentences(text, 'en', automaticSentenceEnds(text, 'en', punctuation))
      .map(span => span.text);
    assert.deepEqual(parts(), ['Wait,', 'listen:', 'first;', 'second.', 'then stop!', 'Ready?', 'Go.']);
    assert.deepEqual(parts('.'), ['Wait, listen: first; second.', 'then stop!', 'Ready?', 'Go.']);
    assert.deepEqual(parts('.:;'), ['Wait, listen:', 'first;', 'second.', 'then stop!', 'Ready?', 'Go.']);
  });

  it('keeps abbreviations, numbers, times and domains intact during automatic splitting', () => {
    const text = 'Dr. Smith paid 1,234.50 at 12:30, e.g. via example.org and docs2.example.com; check again.';
    const spans = splitSentences(text, 'en', automaticSentenceEnds(text, 'en'));
    assert.deepEqual(spans.map(span => span.text),
      ['Dr. Smith paid 1,234.50 at 12:30,', 'e.g. via example.org and docs2.example.com;', 'check again.']);
  });

  it('keeps adjacent punctuation and closing quotes together at the original source offsets', () => {
    const text = '  “Hi 😀,”\t wait...  now:;go,again.\n  ';
    const ends = automaticSentenceEnds(text, 'en');
    assert.deepEqual(ends, [text.indexOf('”') + 1, text.indexOf('...') + 3, text.indexOf(';') + 1,
      text.lastIndexOf(',') + 1, text.length]);
    const spans = splitSentences(text, 'en', ends);
    assert.deepEqual(spans.map(span => span.text), ['“Hi 😀,”', 'wait...', 'now:;', 'go,', 'again.']);
    for (const span of spans) assert.equal(text.slice(span.charStart, span.charEnd), span.text);
  });

  it('anchors an unchanged sentence before matching a shared opening phrase', () => {
    const text = 'The bank approves loans.';
    const added = 'The bank of the river is wet. ';
    const runs = retainedRanges(text, added + text, 'en');
    assert.deepEqual(runs, [{ start: 0, end: text.length, shift: added.length }]);
  });

  it('keeps a manual break on the original comma-delimited unit after a similar opening is inserted', () => {
    const before = 'The bank approves loans, and we pay.';
    const prefix = 'The bank of the river is wet, ';
    const after = prefix + before;
    const ends = [before.indexOf(' approves'), ...automaticSentenceEnds(before, 'en')];
    const updated = revisedSentenceEnds(before, after, 'en', ends, '.,:;');
    assert.deepEqual(splitSentences(after, 'en', updated).map(s => s.text),
      [prefix.trim(), 'The bank', 'approves loans,', 'and we pay.']);
  });

  it('retains phrases in small edits next to a large replacement', () => {
    const before = 'Keep this. We look up. ' + 'Old '.repeat(510) + 'end.';
    const after = 'Keep this. We look up today. ' + 'New '.repeat(510) + 'end.';
    const from = before.indexOf('look up');
    const runs = retainedRanges(before, after, 'en');
    assert.ok(runs?.some(run => run.start <= from && run.end >= from + 7 && run.shift === 0));
  });

  it('rejects an unresolved protected span even if another whole sentence matches', () => {
    const before = 'Keep this. ' + 'Old '.repeat(510) + 'look up.';
    const after = 'Keep this. ' + 'New '.repeat(510) + 'look up.';
    const span = { charStart: before.indexOf('look up'), charEnd: before.length - 1 };
    assert.equal(retainedRanges(before, after, 'en', [span]), undefined);
  });

  it('preserves reviewed splits and joins after a large replacement', () => {
    const tail = 'Keep, going. Also here.';
    const before = 'Old '.repeat(501) + 'end. ' + tail;
    const after = 'Newer '.repeat(501) + 'end. ' + tail;
    const ends = [before.indexOf('end.') + 4, before.indexOf('Keep,') + 5, before.length];
    const updated = revisedSentenceEnds(before, after, 'en', ends);
    assert.deepEqual(splitSentences(after, 'en', updated).slice(1).map(s => s.text), ['Keep,', 'going. Also here.']);
  });

  it('moves custom splits and joins past inserted text while detecting new sentences', () => {
    const original = 'First. Keep, going. Also here. Last.';
    const after = 'Inserted. First. Keep, going. Also here. Last.';
    const ends = ['First.', 'Keep,', 'Also here.', 'Last.'].map(part => original.indexOf(part) + part.length);
    const updated = revisedSentenceEnds(original, after, 'en', ends);
    assert.deepEqual(splitSentences(after, 'en', updated).map(span => span.text),
      ['Inserted.', 'First.', 'Keep,', 'going. Also here.', 'Last.']);
  });

  it('clamps end rounding up to half a millisecond but rejects larger overruns', () => {
    const text = 'SPY';
    const recorded = (frameCount: number) => ({ assetId: 'sentence-rounding',
      audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16, frameCount, samples: new Int16Array(frameCount) },
      alignment: { characters: ['S', 'P', 'Y'], character_start_times_seconds: [1.637, 1.695, 1.811],
        character_end_times_seconds: [1.695, 1.811, 2.74] } });
    const spans = splitSentences(text);
    const result = mapSentenceRecordings(text, spans, [recorded(65759)]);
    assert.equal(result.mapping.status, 'OK');
    assert.equal(result.mapping.occurrences[0].speechEndSample, 65759);
    assert.equal(result.sentences[0].alignmentIssue, undefined);
    const exact = mapSentenceRecordings(text, spans, [recorded(65760)]);
    assert.equal(exact.mapping.occurrences[0].speechEndSample, 65760);
    const boundary = mapSentenceRecordings(text, spans, [recorded(65748)]);
    assert.equal(boundary.mapping.status, 'OK');
    assert.equal(boundary.mapping.occurrences[0].speechEndSample, 65748);
    const invalid = mapSentenceRecordings(text, spans, [recorded(65747)]);
    assert.equal(invalid.mapping.status, 'NEEDS_REVIEW');
    assert.equal(invalid.sentences[0].alignmentIssue, 'Word "SPY" ends at 2.740000 s, after the recording ends at 2.739458 s (13 samples beyond the audio).');
    assert.equal(invalid.mapping.occurrences[0].speechEndSample, null);
  });

  it('accepts the real Law 14 SPY endpoint without changing raw timings or audio', () => {
    const alignment = { characters: ['S', 'P', 'Y'], character_start_times_seconds: [1.591, 1.649, 1.741],
      character_end_times_seconds: [1.649, 1.741, 2.508] };
    const original = structuredClone(alignment);
    const samples = new Int16Array(60186).fill(7);
    const result = mapSentenceRecordings('SPY', splitSentences('SPY'), [{ assetId: 'law14-existing-heading', alignment,
      audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16, frameCount: samples.length, samples } }]);
    assert.equal(result.mapping.status, 'OK');
    assert.equal(result.mapping.occurrences[0].speechEndSample, 60186);
    assert.equal(result.sentences[0].assetId, 'law14-existing-heading');
    assert.equal(result.sentences[0].alignmentIssue, undefined);
    assert.deepEqual(alignment, original);
    assert.ok(samples.every(sample => sample === 7));
  });

  it('still rejects words with no duration, including after end clamping', () => {
    for (const [start, end] of [[0.01, 0.01], [1, 1.0005]] as const) {
      const result = mapSentenceRecordings('A', splitSentences('A'), [{ assetId: 'invalid-word',
        audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16, frameCount: 24000, samples: new Int16Array(24000) },
        alignment: { characters: ['A'], character_start_times_seconds: [start], character_end_times_seconds: [end] } }]);
      assert.equal(result.mapping.status, 'NEEDS_REVIEW');
      assert.match(result.sentences[0].alignmentIssue!, /no positive duration/);
      assert.equal(result.mapping.diagnostics[0].code, 'INVALID_WORD_TIMING');
    }
  });

  it('keeps abbreviations, decimals, closing quotes and original source offsets', () => {
    const text = '  Dr. Smith paid 3.50 dollars. "Really?"  Yes!  ';
    const spans = splitSentences(text);
    assert.deepEqual(spans.map(span => span.text), ['Dr. Smith paid 3.50 dollars.', '"Really?"', 'Yes!']);
    for (const span of spans) assert.equal(text.slice(span.charStart, span.charEnd), span.text);
    assert.equal(splitSentences(text, 'en', [text.length]).length, 1);
    assert.throws(() => splitSentences(text, 'en', [8, text.length]), /between words/);
    assert.throws(() => splitSentences(text, 'en', [10]), /complete saved text/);
  });

  it('joins exact samples and rebases real character timings across whitespace and Unicode', () => {
    const text = ' Hi 😀.\n\nHello! ';
    const spans = splitSentences(text);
    const recordings = spans.map((span, index) => {
      const characters = Array.from(span.text);
      const samples = new Int16Array((characters.length + 2) * 240).fill(index + 1);
      return { assetId: `sentence-${index}`, audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16, frameCount: samples.length, samples },
        alignment: { characters, character_start_times_seconds: characters.map((_, i) => i * 0.01),
          character_end_times_seconds: characters.map((_, i) => (i + 1) * 0.01) } };
    });
    const result = assembleSentences(text, spans, recordings);
    assert.deepEqual(result.audio.samples, Int16Array.from(recordings.flatMap(item => [...item.audio.samples])));
    assert.equal(result.alignment!.characters.join(''), text);
    const mapping = buildTextAlignment({ text, alignment: result.alignment, algorithmVersion: 1, sentenceSpans: spans });
    assert.equal(mapping.status, 'OK');
    assert.equal(mapping.occurrences[1].surfaceText, 'Hello');
    assert.equal(mapping.occurrences[1].speechStartSample, recordings[0].audio.frameCount);
    assert.equal(result.sentences[1].startSample, recordings[0].audio.frameCount);
    const invalid = assembleSentences(text, spans, [{ ...recordings[0], alignment: null }, recordings[1]]);
    assert.equal(invalid.alignment, null);
  });
});
