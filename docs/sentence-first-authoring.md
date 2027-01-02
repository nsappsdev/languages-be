# Sentence authoring and saved vocabulary

A saved text has a word map before it has audio. The admin can select words and consecutive phrases, translate them, and import vocabulary immediately. Two identical spellings can carry different meanings and different recordings.

## Recording a text

1. Review the automatic boundaries or save explicit breaks. The API uses offsets into the full saved string. A unit cannot divide a selected phrase.
2. Queue a first take with `sentenceIndex`, a replacement with `regenerateSentenceIndex`, or omit both to fill gaps. Indices start at zero. A changed neighbor does not require a new take. Successful units remain available if another fails.
3. Correct timing issues before preparing missing vocabulary audio. A timing repair uses the existing WAV. For an uncertain provider result, review the provider history before requesting another take.
4. Choose the [audio method](../AUDIO_AUTHORING.md#lesson-authoring-defaults) for missing clips. An admin can also trim a single cut or replace one pronunciation after previewing it.
5. Publish the complete lesson. Sentence-only texts use a virtual timeline with an authenticated asset per sentence. The server can still read legacy full-track recordings.

## What survives an edit

| Change | Expected result |
| --- | --- |
| Insert, reorder or edit other sentences | Retain matched occurrences, their translations and clips. Matching intact repeated units retain their recording numbers. |
| Split or join around a selected phrase, or retake a sentence | Reuse saved clips. Update their timing in the new narration when the audio is ready. |
| Remove a selected word, change words inside a phrase or break through it | Reject the edit. An admin must explicitly remove the selection first. |
| Update a translation | Keep the clip and unedited languages. |
| Publish a new revision | Check against the prior publication, including after withdrawal. Carry matched learner word choices. A changed text release gets its own reading position. |

If a previous draft already lost words, use **Restore missing words**. Recovery checks the most recent earlier alignment of the same text and language with more selected entries. It copies matching free ranges, including available translations and recordings. It skips recorded removals and occupied ranges. If no suitable history or match exists, the admin must review the original material and add the missing entries manually.

See [API and verification](../AUDIO_AUTHORING.md#api), [selection mapping](../src/lib/textMap.ts), [recovery](../src/lib/restoreVocabulary.ts) and [publication safeguards](../src/lib/publicationVocabulary.ts).
