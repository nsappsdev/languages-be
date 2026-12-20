# Sentence explanations

Apply migrations through `20261220090000_publish_sentence_explanations` before deploying the backend, then deploy the admin editor. Existing explanations stay private. To share one, select **Show to learners when published**, save the explanation and publish the lesson. The editor selects this option by default for new explanations.

The admin text workspace returns only explanations matching the current content revision and exact sentence character span. `PUT /api/admin/lessons/:lessonId/texts/:textId/sentences/:sentenceId/explanation` requires an authenticated admin and a strict JSON body with `contentRevisionId`, `expectedDraftVersion`, `sentenceId`, `explanation` (up to 5000 characters) and an optional boolean `showToLearners` that defaults to false. Whitespace-only input clears the note. Stale revisions, sentence plans and text versions are rejected. Changing a span hides its note until the exact span is restored. Replacing source text starts a new revision with no explanations.

Publishing copies shared notes to the optional `texts[].sentences[].explanation` field in the learner manifest. Changing only notes preserves the text release ID, progress, audio and vocabulary. Saving a draft has no effect on a live lesson until publication. Pinned sessions keep their original snapshot until the lesson is withdrawn.

The admin UI shows an optional editor under every saved sentence, independent of audio configuration. It keeps unsaved drafts visible, reports failed saves, and blocks conflicting text/sentence-plan actions while editing.
