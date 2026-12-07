---
description: Translate the canonical practice-exercise texts, titles and blurbs into one language
argument-hint: <locale>
arguments: locale
allowed-tools: Read, Bash
model: sonnet
effort: low
---

IMPORTANT: If all arguments are not provided, STOP and exit immediately with an error.

**Do not run git**, in any repo. See "Git belongs to the orchestrator" in
`global/workflow.md`.

**You decide nothing here, and you translate nothing here.** One script does the whole pass:
it resolves the work, skips what `$locale` already holds, builds every prompt, calls DeepSeek,
checks each answer with the `i18n` repo's checker and writes what passed. You start it, wait
for it, and read back its summary. You never see the translated text and never need to.

- `$locale` = one locale code that has a `languages/<locale>/` folder (several may be given
  comma-separated). Not `all`: a pass is started per language, on purpose.
- Raw arguments: `$ARGUMENTS`

There is **no mode argument**. The one mode is "translate if absent": see "The one mode" in
`global/pass-mechanics.md`. If someone asks for `outdated`, `all`, `tidy` or `missing`, those
modes do not exist here; say so and stop.

## This source

- English: `exercism/problem-specifications`.
- Types: `problem-specification` (`content-types/problem-specifications.md`) and
  `problem-specification-metadata` (`content-types/metadata.md`).
- Output: `../i18n/locales/$locale/content/...` by blob id, and
  `../i18n/locales/$locale/metadata/problem-specifications.json`.
- **This goes before any track.** One translation here serves every track that synced the
  exercise, because identical English has an identical blob id.

## Load

Nothing. The script assembles the whole prompt (rules, voice, how to translate, the language
guide, the whole glossary, the how-to, the text). Loading any of it here pays for it twice and
changes nothing.

## Run

The worker that owns this job runs every step itself, in its own foreground, and waits for
each one to finish. A subagent's background processes die when it ends, so never use
`run_in_background`, `nohup`, `&` or a polling loop.

1. The free dry run, in the foreground. Print its `SUMMARY` block as it is.

   ```
   node scripts/translate.mjs problem-specifications $locale --dry-run
   ```

   If it exits non-zero, print what it said and stop. Do not try to fix it.

2. The real run, in the foreground with the longest Bash timeout (600000 ms), exactly this and
   nothing added:

   ```
   node scripts/translate.mjs problem-specifications $locale
   ```

   It can run for hours. If the call times out before the script exits, run exactly the same
   command again: every item already written is skipped, so each call carries on from where
   the last one stopped. Repeat until the script exits on its own. Never start a second copy
   for the same locale while one is running.

3. When it exits, print its `SUMMARY` block as it is, from `SUMMARY` to the end.

## Report

The two `SUMMARY` blocks, the path after `full summary:`, and the exit code. Exit 1 means at
least one item failed or the checker objected: the failures are listed with their paths, each
one was already retried, and each is simply absent, so **re-running this same command later is
the fix**. Never hand-translate a failed item, never edit a file the script wrote, and never
run a different command to "finish" one.

The script wrote files into `../i18n` and committed nothing. Tell the orchestrator so: the
commit is its job.
