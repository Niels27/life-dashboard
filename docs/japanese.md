# Japanese tab

Tab `#japanese` in the dashboard. Code: `app/japanese.js`, reference strokes `app/ja-kana.js` (KanjiVG, CC BY-SA 3.0, Ulrich Apel), starter lessons `app/ja-seed.js`.

## Behaviour
- One lesson per calendar day, in order. Missed days do not skip lessons: the next lesson is the first one not completed.
- Daily minimum: draw the day's hiragana at or above the pass mark (default 70 percent, editable under Progress) and pass the daily word quiz at the same mark. Then the day counts and the streak grows.
- Drawing: the stroke order animation loops while nothing is drawn (restarts after Clear). "Free draw" gives a 75% wider unscored canvas. Strokes are matched to the reference strokes (shape, direction, position). A matching stroke snaps onto the reference. Score = mean stroke quality minus 4 points per stray stroke. Stroke order costs 15 percent of that stroke's quality.
- After 7 completed lessons a weekly quiz is due, after 21 a big review quiz (lessons 1 to 21, then 22 to 42, and so on). Due quizzes show a banner on the tab and an item in the bell. After 17:00 the bell also lists an unfinished daily lesson.
- Weekly quiz: match the 7 characters to their sounds, 2 words per lesson (meaning, translation or listening), 5 sentences. Big quiz: match 3 sets of 7, 1 word per lesson, 10 sentences.
- Sound: browser speech synthesis (ja-JP). Quality depends on the installed Japanese voice.
- Memory hints: base hints come from the lesson (`mnemonics`); Niels can edit, add and delete. His version is stored in `ja_mnemonics/<id>` and wins; "Restore original hints" deletes it.

## db collections
- `ja_lessons/<day>`: one doc per lesson (written by the lesson-writing Claude). When the collection is empty the 7-day seed is used. When it has documents it replaces the seed.
- `ja_state/progress`: `{passPct, days:{<n>:{drawBest,quizBest,done,date}}, weekly:{<k>:{best,last,attempts,date}}, big:{...}}`.
- `ja_mnemonics/u<hex codepoint>`: `{c, items:[string], updatedAt}`.

## Lesson document
```json
{
  "day": 8,
  "kana": "く",
  "mnemonics": ["hint 1", "hint 2", "hint 3"],
  "words": [{"jp": "くつ", "r": "kutsu", "en": "shoes"}],
  "sentences": [{"jp": "くつ です。", "r": "Kutsu desu.", "en": "They are shoes.", "tokens": ["くつ", "です"]}]
}
```
- `day` consecutive from 1, `kana` one hiragana from the 46 basic ones (see `ja-kana.js`), 3 hints, 2 to 3 words, 1 to 2 sentences.
- `tokens` (optional) is the sentence split into words in correct order. With tokens the quiz asks to put the words in order; without, it asks for the meaning. Words and sentences use only what has been taught, beginner level.
- Every `en` of a word should be unique enough that quiz distractors are not synonyms.
- Write with `db_write` on artifact `b6f96069-58a7-423a-8e70-a1e26b40e94b`, path `ja_lessons/<day>`.

## Quiz rules
- A wrong answer only says wrong, never reveals the answer; the question is repeated until right and a copy is re-queued a few questions later, so the quiz grows. Only first-try answers count toward the score.
- Quizzes can be left with "Back to practice" and resumed from the banner (kept in memory for the open page only).
- Wrong answers are counted in `ja_state/progress.errors` (`w:<word>`, `s:<sentence>`, `k:<kana>`). Weekly and big quizzes pick items weighted by these counts and add extra questions on items with errors.
- Speech: browser text-to-speech, prefers a female ja-JP voice with raised pitch. No Japanese voice installed means silence or poor reading; the tab says so.
