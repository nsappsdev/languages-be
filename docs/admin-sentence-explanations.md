# Admin sentence explanations

Apply `20261202090000_admin_sentence_explanations` before starting the updated backend. It creates an empty, additive table: existing text revisions, sentence plans, audio, releases, and learner manifests are unchanged; old drafts return `sentenceExplanations: []` until an admin saves a note. No backfill is required.

The admin text workspace returns only explanations matching the current content revision and exact sentence character span. `PUT /api/admin/lessons/:lessonId/texts/:textId/sentences/:sentenceId/explanation` requires an authenticated admin and a strict JSON body with `contentRevisionId`, `expectedDraftVersion`, `sentenceId`, and `explanation` (up to 5000 characters). Whitespace-only input clears the note. Stale revisions, sentence plans, or text versions are rejected. Saving a different sentence plan hides notes for changed spans; restoring an identical span restores its annotation. Replacing source text starts a new revision with no explanations. Notes are not added to reader releases, learner APIs, or the mobile app.

The admin UI shows an optional editor under every saved sentence, independent of audio configuration. It keeps unsaved drafts visible, reports failed saves, and blocks conflicting text/sentence-plan actions while editing.
