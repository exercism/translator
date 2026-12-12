#!/usr/bin/env node
//
// translate: one full translation pass over one source of English.
//
// Usage:
//   node scripts/translate.mjs <source> <locale[,locale]> [--dry-run] [--type=<id>]
//   node scripts/translate.mjs track <track> <locale[,locale]> [--dry-run] [--type=<id>]
//
//   <source>  website | problem-specifications | docs | blog | website-copy | track
//
// Options:
//   --dry-run            resolve the work, build every prompt, report counts and token
//                        estimates. Calls nothing, writes nothing, needs no API key.
//   --type=<id>          only this i18n content-type id (scripts/check-routes.mjs lists
//                        them), or `metadata` for the source's names, titles and blurbs
//   --limit=<n>          at most n items (files, or catalog units) per locale per type
//   --repo=<path>        the source checkout to read, instead of the one resolved
//   --ref=<ref>          the ref to read English at (default: origin/main, else HEAD)
//   --scope=<file>       JSON `{ "paths": [...], "units": [...] }`: only those repo-relative
//                        paths and those catalog unit ids are in scope. Written by
//                        scripts/lib/issue-scope.mjs from what the PR requires, never by hand.
//   --hold=<file>        JSON `{ "<unit id>": ["<hash>", ...] }`: a stale catalog unit is left
//                        as it is when its stamp is one of the hashes listed for it, because
//                        that translation was made for an open PR's English. Written by
//                        scripts/catch-up.mjs, never by hand.
//   --list-types         print the type ids this script can run, one per line, and exit
//
// Examples:
//   node scripts/translate.mjs track ruby hu --dry-run
//   node scripts/translate.mjs website hu
//
// ## Steps, for every item, with no agent involved
//
//   resolve    list the source repo's tree at a ref, and derive each file's
//              content type from its path through the i18n repo's registry
//   skip       drop everything the locale already has. The only mode is
//              "translate if absent". Content from git is filed under the blob
//              id of its English, so a translation always matches that exact
//              text, and there is no staleness and no `outdated`, `all` or
//              `tidy` mode. Edited English has a new blob id, so its
//              translation is simply absent.
//   prompt     assemble it in the fixed order described in scripts/lib/prompt.mjs
//   translate  call DeepSeek (scripts/lib/deepseek.mjs)
//   check      run the answer through the i18n repo's check functions, then the
//              few this repo adds (scripts/lib/checks.mjs)
//   repair     when the checker rejects a Markdown answer, copy its code back
//              from the English where each block and span can be paired
//              safely (scripts/lib/repair.mjs), and check it again
//   write      write only what passed. A failed call or a rejected answer is
//              retried (config.json `engine.attempts`), then left absent and
//              reported, and the next run picks it up.
//   index      after the pass, update the i18n repo's translation index for
//              this source repo (index/json/<locale>/<repo>.json) and regenerate
//              its Markdown. Every translatable path whose English the locale
//              now holds records that blob id as its latest translation.
//
// Two things are keyed by name instead of by blob id, and the i18n repo keeps a
// per-unit stamp for both: the two website catalogs, and each source repo's
// metadata catalog (names, titles and blurbs from config.json and
// metadata.toml, at locales/<locale>/metadata/<repo>.json). For these, "absent"
// means a unit the locale does not have. A unit whose stamp no longer matches
// its English (`stale`) is retranslated, with the current translation passed as
// the previous version. English that the locale has already translated in
// another repo's metadata catalog is copied instead of paid for again (see
// reuseIndex). Stamps are written by the i18n repo's `validate.mjs --stamp`,
// which this runs at the end of a catalog pass, pinned to the commit the
// English was read at and naming exactly the units this run rewrote. This
// script never writes a stamp itself.
//
// ## Output
//
// Counts, and a list of failures with paths. Progress goes to stderr, and the
// summary goes to stdout and to state/runs/<run>/summary.json. Translated text
// is never printed, so the orchestrator reads the summary without seeing the
// words. `repaired` counts the files written only after a code repair.
//
// A file still rejected after every attempt is listed under `failures` with
// what is needed to fix it by hand: the source checkout and commit (`repo`,
// `sha`), the English (`englishPath`, `englishId`), where the translation goes
// (`targetPath`), every checker error (`errors`), and the last rejected answer,
// saved under state/runs/<run>/rejected/ (`rejected`). A catalog unit's failure
// carries the unit id (`unit`), its English keys (`english`), and, when the
// checker rejected it, the errors and the rejected keys as JSON.
//
// ## Git
//
// English is read as git objects (`ls-tree`, `cat-file`, `log`). In a blobless
// checkout under this repo's .source/, reading fetches the missing blobs in one
// request, which is what that checkout is for. Nothing is committed anywhere:
// see "Git belongs to the orchestrator" in global/workflow.md.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Failure, ROOT, config, die, envKey, parseArgs } from "./lib/config.mjs";
import { i18n } from "./lib/i18n.mjs";
import { ROUTES, GAPS, SOURCES } from "./lib/routes.mjs";
import { SYSTEM, approxTokens, catalogTail, fileTail, fixedPrefix, paragraphTail, patchTail } from "./lib/prompt.mjs";
import { applyParagraphs, parseParagraphs, plan as paragraphPlan } from "./lib/paragraphs.mjs";
import { applyEdits, changedShare, parseEdits } from "./lib/patch.mjs";
import { USD_PER_CACHE_HIT, USD_PER_CACHE_MISS, USD_PER_OUTPUT, addUsage, call, unfence } from "./lib/deepseek.mjs";
import { checkMarkdown, englishWarnings, wordCount } from "./lib/checks.mjs";
import { repairCode } from "./lib/repair.mjs";
import { carryOver } from "./lib/carry-over.mjs";

const log = (message) => console.error(message);

// ---------------------------------------------------------------- resolve ---

/**
 * The checkout one source's English is read from.
 *
 * Order: `--repo=`, the i18n repo's own env override for that kind of repo, this
 * repo's .source/<name> (scripts/source-checkout.mjs), then a sibling working
 * copy. The i18n repo's .source/ is left out on purpose: those are its blobless
 * caches, and reading English out of one would fetch into it.
 */
function resolveSource(lib, sourceId, name, explicit) {
  const kind = lib.sourceRepos.REPO_KINDS[SOURCES[sourceId].kind];
  const candidates = [explicit, kind.env && process.env[kind.env], path.join(ROOT, ".source", name), path.resolve(ROOT, "..", name)].filter(Boolean);
  for (const candidate of candidates) {
    const dir = path.resolve(candidate);
    if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, "HEAD"))) return dir;
  }
  die(
    `no checkout of exercism/${name} to read English from.\n` +
      `  Looked in: ${candidates.map((candidate) => path.resolve(candidate)).join(", ")}\n` +
      `  Fetch one:  node scripts/source-checkout.mjs ${name}`
  );
}

/** The older English of one path whose translation this locale holds, or null. */
function previousVersion(lib, { repo, ref, file, locale }) {
  let commits;
  try {
    commits = lib.git.git(["log", "--format=%H", "-n", "30", ref, "--", file.path], repo).split("\n").filter(Boolean);
  } catch {
    return null; // a shallow checkout has no history to walk
  }
  const seen = new Set([file.id]);
  for (const commit of commits) {
    let id;
    try {
      id = lib.git.git(["rev-parse", "--verify", "--quiet", `${commit}:${file.path}`], repo).trim();
    } catch {
      continue;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const held = lib.contentTypes.contentPath(locale, id, file.extension);
    if (!fs.existsSync(held)) continue;
    const english = lib.git.readBlobs(repo, [id]).get(id);
    if (english) return { id, english: english.toString("utf8"), translation: fs.readFileSync(held, "utf8") };
  }
  return null;
}

/**
 * The git diff from the previous English to the new, as the model is sent it.
 * Both sides are blobs, so git labels them with their ids; the path is put back.
 * Every locale holding the same previous version needs the same diff, so it is
 * worked out once.
 */
const diffs = new Map();
function englishDiff(lib, { repo, file, previous }) {
  const key = `${repo}:${previous.id}:${file.id}:${file.path}`;
  if (!diffs.has(key)) {
    const diff = lib.git.git(["diff", "--no-color", "--no-ext-diff", previous.id, file.id], repo);
    diffs.set(key, diff.split(previous.id).join(file.path).split(file.id).join(file.path));
  }
  return diffs.get(key);
}

/**
 * The lines of a diff that need translating, and the lines they replace.
 *
 * The model is sent the whole diff, but the dry run and the issue word cap count
 * only an added line that is prose and really changed. A line inside a fenced
 * code block of the new English is copied, never translated. A line that
 * matches a removed line of its hunk once whitespace is ignored changed only in
 * whitespace. Neither is counted.
 */
function diffSides(diff, english) {
  const code = new Set();
  let fenced = null;
  english.split("\n").forEach((line, index) => {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenced === null && fence) fenced = fence[1][0];
    else if (fenced !== null && fence && fence[1][0] === fenced) code.add(index + 1), (fenced = null);
    if (fenced !== null) code.add(index + 1);
  });
  const squash = (line) => line.replace(/\s+/g, "");
  const added = [];
  const removed = [];
  let next = 0;
  let hunk = [];
  const flush = () => {
    const gone = new Set(hunk.filter((one) => one.sign === "-").map((one) => squash(one.text)));
    for (const one of hunk) {
      if (one.sign === "-") removed.push(one.text);
      else if (!code.has(one.line) && !gone.has(squash(one.text))) added.push(one.text);
    }
    hunk = [];
  };
  for (const line of diff.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      flush();
      next = Number(header[1]);
    } else if (line.startsWith("+++") || line.startsWith("---")) continue;
    else if (line.startsWith("+")) hunk.push({ sign: "+", text: line.slice(1), line: next++ });
    else if (line.startsWith("-")) hunk.push({ sign: "-", text: line.slice(1) });
    else if (line.startsWith(" ")) next += 1;
  }
  flush();
  return { added: added.join("\n"), removed: removed.join("\n") };
}

// ------------------------------------------------------------------ pool ----

/**
 * Run `worker` over `items`: the first one alone, then the rest `size` at a time.
 *
 * The first call of a group goes out alone because it writes the group's shared
 * prefix into the provider's cache. If the first `size` calls went out together,
 * they would all miss the cache on the same several thousand tokens.
 */
async function pool(items, size, worker) {
  if (items.length === 0) return;
  await worker(items[0], 0);
  let next = 1;
  const lanes = Array.from({ length: Math.min(size, items.length - 1) }, async () => {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
}

// ---------------------------------------------------------------- content ---

async function translateContent({ lib, run, sourceId, name, repo, ref, sha, locale, flags }) {
  const kindId = SOURCES[sourceId].kind;
  // The whole tree, so the reader can see a track's config.json and
  // docs/config.json, which leave out `wip` exercises and the docs the website
  // never shows.
  let files = lib.completeness.translatableFiles(kindId, lib.git.lsTree(repo, ref), lib.git.refReader(repo, ref).readMany);

  if (typeof flags.type === "string") files = files.filter((file) => file.type === flags.type);
  if (run.scope) files = files.filter((file) => run.scope.paths.includes(file.path));

  // One blob id is one file to translate, however many paths share it.
  const byId = new Map();
  for (const file of files) if (!byId.has(file.id)) byId.set(file.id, file);

  const typeOrder = Object.keys(ROUTES);
  const groups = new Map();
  for (const file of byId.values()) {
    const counts = run.count(locale, file.type);
    counts.total += 1;
    if (file.extension !== ".md") {
      counts.failed += 1;
      run.failures.push({ locale, type: file.type, source: `${name}:${file.path}`, target: null, reason: `only Markdown is translatable today, not "${file.extension}"` });
      continue;
    }
    if (fs.existsSync(lib.contentTypes.contentPath(locale, file.id, file.extension))) {
      counts.held += 1;
      continue;
    }
    if (!groups.has(file.type)) groups.set(file.type, []);
    groups.get(file.type).push(file);
  }

  const limit = Number(flags.limit) || Infinity;
  const hasStore = fs.existsSync(lib.contentTypes.contentRoot(locale));

  // Each type has its own prefix and warms its own cache entry, so the types
  // run side by side.
  await Promise.all(typeOrder.filter((id) => groups.has(id)).map(async (type) => {
    const work = groups.get(type).sort((a, b) => (a.path < b.path ? -1 : 1)).slice(0, limit);
    const counts = run.count(locale, type);
    const prefix = fixedPrefix({ locale, howto: ROUTES[type].howto, shape: "file" });
    const patchPrefix = fixedPrefix({ locale, howto: ROUTES[type].howto, shape: "patch" });
    const paragraphPrefix = fixedPrefix({ locale, howto: ROUTES[type].howto, shape: "paragraphs" });
    const blobs = lib.git.readBlobs(repo, work.map((file) => file.id));
    const unread = work.find((file) => !blobs.get(file.id));
    if (unread) throw new Error(`the English blob of ${name}:${unread.path} (${unread.id}) is not in ${repo}`);
    log(`${locale} ${type}: ${work.length} to translate (${counts.held} already held)`);

    await pool(work, config().engine.concurrency, async (file) => {
      const target = lib.contentTypes.contentPath(locale, file.id, file.extension);
      const fail = (reason, detail = {}) => {
        counts.failed += 1;
        run.failures.push({ locale, type, source: `${name}:${file.path}`, target: path.relative(lib.dir, target), reason, repo, sha, englishPath: file.path, englishId: file.id, targetPath: target, ...detail });
      };
      const bytes = blobs.get(file.id);
      const english = bytes.toString("utf8");
      // An empty English file needs an empty translation, which i18n accepts
      // under git's empty blob id.
      if (bytes.length === 0) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (!fs.existsSync(target)) fs.writeFileSync(target, "");
        counts.copied += 1;
        return;
      }
      if (english.trim() === "") {
        counts.skipped += 1;
        return;
      }

      const check = (text) => {
        const found = lib.checks.checkContentFile({ id: file.id, extension: file.extension, bytes: Buffer.from(text, "utf8") }, bytes);
        return found.filter((one) => one.level === lib.checks.ERROR).map((one) => one.message).concat(checkMarkdown(english, text));
      };

      const previous = hasStore ? previousVersion(lib, { repo, ref, file, locale }) : null;

      // An edit that only touches lines the previous translation kept verbatim
      // (new rows in a table of slugs) is applied to that translation directly.
      // See scripts/lib/carry-over.mjs.
      const carried = previous && carryOver({ oldEnglish: previous.english, newEnglish: english, oldTranslation: previous.translation });
      if (carried && check(carried).length === 0) {
        counts.copied += 1;
        if (run.dryRun) return;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, carried, { flag: "wx" });
        run.written.push(path.relative(lib.dir, target));
        return;
      }

      // A whole file comes back in one answer, so a file too large for that is
      // not sent: a truncated answer would be paid for and then rejected. See
      // config.json.
      if (approxTokens(english) > config().engine.max_text_tokens) {
        return fail(`too large for one call (~${approxTokens(english)} tokens of English, the limit is ${config().engine.max_text_tokens}); chunking is not built, so this file needs iHiD`);
      }

      // The English is the same for every locale, so it is reported once. A
      // warning is about the source repo, and nothing here can act on it.
      for (const message of englishWarnings(english)) {
        if (!run.englishWarnings.some((one) => one.source === file.path && one.message === message)) run.englishWarnings.push({ source: file.path, message });
      }

      if (previous) counts.revised += 1;

      // Edited English whose previous version this locale holds is revised,
      // not retranslated: first paragraph by paragraph (scripts/lib/paragraphs.mjs),
      // then, if the paragraphs do not line up or the answer is refused, by line
      // edits (scripts/lib/patch.mjs). Only if both fail is the whole file
      // translated, with the previous version beside it. An edit that changes a
      // large share of the file goes straight to the whole file. See "Revising
      // an edited file" in global/pass-mechanics.md.
      const diff = previous ? englishDiff(lib, { repo, file, previous }) : null;
      const share = previous ? changedShare(diff, previous.english) : 0;
      const rewritten = share >= config().engine.whole_file_share;
      if (rewritten) {
        counts.rewritten += 1;
        log(`${locale} ${file.path}: the English edit changed ${Math.round(share * 100)}% of its lines; translating the whole file`);
      }
      const keep = (how, record, text, repaired = false) => {
        const kept = path.join(run.dir, "patches", locale, `${file.path}.${how}.json`);
        fs.mkdirSync(path.dirname(kept), { recursive: true });
        fs.writeFileSync(kept, `${JSON.stringify({ englishPath: file.path, from: previous.id, to: file.id, how, ...record }, null, 2)}\n`);
        if (text === undefined) return false;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try {
          // `wx` so that this never overwrites a file, even if two runs race.
          fs.writeFileSync(target, text, { flag: "wx" });
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          fail("another run wrote this file first");
          return true;
        }
        counts.written += 1;
        counts[how] += 1;
        if (repaired) counts.repaired += 1;
        run.written.push(path.relative(lib.dir, target));
        return true;
      };

      if (previous && !rewritten) {
        const planned = paragraphPlan({ previousEnglish: previous.english, english, translation: previous.translation });
        if (planned) {
          const tail = paragraphTail({ sourcePath: file.path, send: planned.send });
          if (run.dryRun) {
            // Only the paragraphs sent cost words. A file whose only changes are
            // to code is a write with no call, which the dry run counts as a copy.
            if (planned.send.length > 0) run.estimate(locale, type, { prefix: paragraphPrefix, tail, english: planned.send.map((one) => one.english).join("\n"), echoed: planned.send.map((one) => one.translation).join("\n") });
            else counts.copied += 1;
            return;
          }
          const result = await reviseParagraphs({ run, prompt: paragraphPrefix + tail, planned, english, translation: previous.translation, check });
          if (keep("paragraphs", result.record, result.text, result.repaired)) return;
          log(`${locale} ${file.path}: paragraph revision refused (${result.reason}); trying line edits`);
        }

        const tail = patchTail({ sourcePath: file.path, diff, english, translation: previous.translation });
        if (run.dryRun) {
          const sides = diffSides(diff, english);
          run.estimate(locale, type, { prefix: patchPrefix, tail, english: sides.added, echoed: sides.removed });
          return;
        }
        const patched = await revise({ run, prompt: patchPrefix + tail, english, translation: previous.translation, check });
        if (keep("lines", patched.record, patched.text, patched.repaired)) return;
        counts.fellBack += 1;
        log(`${locale} ${file.path}: line edits refused (${patched.reason}); translating the whole file`);
      }

      const prompt = prefix + fileTail({ sourcePath: file.path, english, previous });
      // A file translated whole because most of it changed still counts only
      // the diff's new prose words, as line edits would, so the threshold does
      // not change which issues wait for the word cap.
      run.estimate(locale, type, { prefix, tail: prompt.slice(prefix.length), ...(rewritten ? { english: diffSides(diff, english).added, echoed: english } : { english }) });
      if (run.dryRun) return;

      let reason = "";
      let rejected = null;
      for (let attempt = 1; attempt <= config().engine.attempts; attempt++) {
        try {
          const { text, usage } = await run.call({ apiKey: run.apiKey, system: SYSTEM, prompt });
          addUsage(run.usage, usage);
          let answer = unfence(text);
          if (!english.endsWith("\n")) answer = answer.replace(/\n$/, "");
          // Code is compared byte for byte, line endings included, and the
          // model answers with bare newlines whatever the English uses.
          if (english.includes("\r\n")) answer = answer.replace(/\r?\n/g, "\r\n");

          let errors = check(answer);
          let repaired = false;
          if (errors.length > 0) {
            const repair = repairCode(english, answer);
            if (repair.blocks + repair.spans > 0) {
              answer = repair.text;
              errors = check(answer);
              repaired = true;
            }
          }
          if (errors.length > 0) {
            reason = `rejected by the checker${repaired ? " after code repair" : ""}: ${errors.join("; ")}`;
            rejected = { answer, errors, repaired };
            continue;
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          // `wx` so that this never overwrites a file, even if two runs race.
          fs.writeFileSync(target, answer, { flag: "wx" });
          counts.written += 1;
          if (repaired) counts.repaired += 1;
          run.written.push(path.relative(lib.dir, target));
          return;
        } catch (error) {
          if (error.usage) addUsage(run.usage, error.usage);
          if (!(error instanceof Failure) && error.code !== "EEXIST") throw error;
          reason = error.code === "EEXIST" ? "another run wrote this file first" : error.message;
          if (error.code === "EEXIST") break;
        }
      }
      if (!rejected || reason.startsWith("another run")) return fail(reason);
      // The last rejected answer is kept beside the run, so whoever fixes it by
      // hand starts from it instead of from nothing.
      const saved = path.join(run.dir, "rejected", locale, lib.contentTypes.contentRelativePath(file.id, file.extension));
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.writeFileSync(saved, rejected.answer);
      fail(reason, { errors: rejected.errors, repaired: rejected.repaired, rejected: saved });
    });
  }));
}

/** One file revised paragraph by paragraph, or the reason it could not be. */
async function reviseParagraphs({ run, prompt, planned, english, translation, check }) {
  const attempts = [];
  const ids = planned.send.map((one) => String(one.index + 1));
  let reason = "";
  for (let attempt = 1; attempt <= (ids.length === 0 ? 1 : config().engine.attempts); attempt++) {
    let map = {};
    if (ids.length > 0) {
      let text;
      try {
        const answer = await run.call({ apiKey: run.apiKey, system: SYSTEM, prompt, json: true });
        addUsage(run.usage, answer.usage);
        text = answer.text;
      } catch (error) {
        if (error.usage) addUsage(run.usage, error.usage);
        if (!(error instanceof Failure)) throw error;
        reason = error.message;
        attempts.push({ reason });
        continue;
      }
      const parsed = parseParagraphs(text, ids);
      if (parsed.error) {
        reason = parsed.error;
        attempts.push({ reason, answer: text.slice(0, 4000) });
        continue;
      }
      map = parsed.map;
    }
    const replacements = [...planned.copies, ...planned.send.filter((one) => map[String(one.index + 1)] !== null).map((one) => ({ index: one.index, text: map[String(one.index + 1)] }))];
    let result = applyParagraphs(translation, planned.ranges, replacements);
    if (english.endsWith("\n") && !result.endsWith("\n")) result += "\n";
    if (!english.endsWith("\n")) result = result.replace(/\r?\n$/, "");
    let errors = check(result);
    let repaired = false;
    if (errors.length > 0) {
      const repair = repairCode(english, result);
      if (repair.blocks + repair.spans > 0) {
        result = repair.text;
        errors = check(result);
        repaired = true;
      }
    }
    if (errors.length > 0) {
      reason = `rejected by the checker: ${errors.join("; ")}`;
      attempts.push({ reason, paragraphs: map });
      continue;
    }
    attempts.push({ sent: ids.length, copied: planned.copies.length, paragraphs: map, repaired });
    return { text: result, repaired, record: { outcome: "patched", attempts } };
  }
  return { reason, record: { outcome: "fell back", attempts } };
}

/**
 * One file revised by line edits, or the reason it could not be.
 *
 * Returns `{ text, repaired, record }` when the edited translation passes every
 * check, and `{ reason, record }` otherwise. `record` is what the run keeps
 * under state/runs/<run>/patches/ for a person to read: the edits of every
 * attempt and why any was refused.
 */
async function revise({ run, prompt, english, translation, check }) {
  const attempts = [];
  let reason = "";
  for (let attempt = 1; attempt <= config().engine.attempts; attempt++) {
    let text;
    try {
      const answer = await run.call({ apiKey: run.apiKey, system: SYSTEM, prompt, json: true });
      addUsage(run.usage, answer.usage);
      text = answer.text;
    } catch (error) {
      if (error.usage) addUsage(run.usage, error.usage);
      if (!(error instanceof Failure)) throw error;
      reason = error.message;
      attempts.push({ reason });
      continue;
    }
    const parsed = parseEdits(text);
    if (parsed.error) {
      reason = parsed.error;
      attempts.push({ reason, answer: text.slice(0, 4000) });
      continue;
    }
    const applied = applyEdits(translation, parsed.edits);
    if (applied.error) {
      reason = applied.error;
      attempts.push({ reason, edits: parsed.edits });
      continue;
    }
    let result = applied.text;
    if (english.endsWith("\n") && !result.endsWith("\n")) result += english.includes("\r\n") ? "\r\n" : "\n";
    if (!english.endsWith("\n")) result = result.replace(/\r?\n$/, "");
    let errors = check(result);
    let repaired = false;
    if (errors.length > 0) {
      const repair = repairCode(english, result);
      if (repair.blocks + repair.spans > 0) {
        result = repair.text;
        errors = check(result);
        repaired = true;
      }
    }
    if (errors.length > 0) {
      reason = `rejected by the checker${repaired ? " after code repair" : ""}: ${errors.join("; ")}`;
      attempts.push({ reason, edits: parsed.edits });
      continue;
    }
    attempts.push({ edits: parsed.edits, relocated: applied.relocated, repaired });
    return { text: result, repaired, record: { outcome: "patched", attempts } };
  }
  return { reason, record: { outcome: "fell back", attempts } };
}

// --------------------------------------------------------------- catalogs ---

/**
 * Translations this locale already has of identical English, keyed by the hash
 * of that English.
 *
 * A blurb synced from problem-specifications into eighty tracks appears byte for
 * byte in eighty metadata catalogs. Translating it eighty times would cost eighty
 * times as much and produce eighty different wordings of one sentence. The i18n
 * repo leaves deduplication to this script and makes it cheap: a unit's stamp is
 * the git blob id of its English string, so identical English has an identical
 * stamp in every `*.meta.json`. Only stamped units are indexed, because the stamp
 * is the only record of which English a translation belongs to.
 *
 * This is why problem-specifications is translated before any track.
 */
function reuseIndex(lib, locale, exceptFile) {
  const index = new Map();
  for (const name of lib.metadata.heldMetadataRepos(locale)) {
    const file = lib.metadata.metadataPath(locale, name);
    if (file === exceptFile) continue;
    const tree = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const [key, hash] of Object.entries(lib.catalogs.readStamps(file))) {
      if (typeof tree[key] === "string" && !index.has(hash)) index.set(hash, tree[key]);
    }
  }
  return index;
}

/**
 * One key-based catalog: a website catalog, or one source repo's metadata.
 *
 * @param {object} spec
 * @param {string} spec.type     the row this is counted under
 * @param {"backend"|"frontend"|"metadata"} spec.kind  the kind, as the checker names it
 * @param {string} spec.file     the catalog on disk, in the i18n repo
 * @param {{catalog, arrays}} spec.english
 * @param {string} spec.howto
 * @param {string[]} spec.validate  the arguments that make validate.mjs read the same English
 * @param {Map|null} spec.reuse  see reuseIndex
 */
async function translateCatalog({ lib, run, locale, flags, spec }) {
  const { type, kind, file, english, howto } = spec;
  const { catalogs, plurals, checks } = lib;
  const units = catalogs.englishUnits(kind, english.catalog);

  const flatTarget = fs.existsSync(file) ? catalogs.flattenCatalog(kind, JSON.parse(fs.readFileSync(file, "utf8"))) : {};
  const stamps = catalogs.readStamps(file);
  const cardinal = plurals.requiredCategories(locale);
  const ordinal = plurals.requiredCategories(locale, { ordinal: true });
  if (cardinal === null) die(`this runtime has no CLDR plural data for "${locale}", so plural groups cannot be translated`);

  const counts = run.count(locale, type);
  const rewritten = [];
  let work = [];
  for (const unit of units.values()) {
    if (run.scope && !run.scope.units.includes(unit.id)) continue;
    counts.total += 1;
    const entries = catalogs.targetEntries(kind, unit, flatTarget);
    const state = catalogs.unitState(unit, entries, stamps);
    if (state === catalogs.STALE && run.hold?.[unit.id]?.includes(stamps[unit.id])) {
      counts.kept += 1;
      continue;
    }
    const needed = unit.plural ? (unit.ordinal ? ordinal : cardinal) : [];
    const short = unit.plural && Object.keys(entries).length > 0 && needed.some((category) => !(category in entries));
    if (state === catalogs.MISSING || state === catalogs.STALE || short) work.push({ unit, previous: state === catalogs.MISSING ? null : entries });
    else counts.held += 1;
  }

  const write = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Merged into the existing file: every key it already had is still in
    // `flatTarget`, so a pass never removes anything under locales/.
    fs.writeFileSync(file, `${JSON.stringify(catalogs.unflattenCatalog(kind, flatTarget, new Set(english.arrays ?? [])), null, 2)}\n`);
  };

  // English this locale has already translated is copied instead of paid for
  // again. Copies are counted separately from `written`, so the summary shows
  // what was paid for. `twins` are units whose English matches an earlier unit
  // in the same catalog: the first is translated, and the rest are filled from
  // it afterwards.
  const learned = new Map();
  const twins = [];
  if (spec.reuse) {
    const remaining = [];
    const first = new Set();
    for (const item of work) {
      const hash = item.unit.plural ? null : catalogs.unitHash(item.unit);
      const copy = hash === null ? undefined : spec.reuse.get(hash);
      if (copy === undefined) {
        if (hash !== null && first.has(hash)) {
          twins.push({ item, hash });
          if (run.dryRun) counts.copied += 1;
        } else {
          if (hash !== null) first.add(hash);
          remaining.push(item);
        }
        continue;
      }
      counts.copied += 1;
      if (run.dryRun) continue;
      flatTarget[item.unit.id] = copy;
      rewritten.push(item.unit.id);
    }
    work = remaining;
    if (!run.dryRun && rewritten.length > 0) write();
  }

  const limited = work.slice(0, Number(flags.limit) || Infinity);
  const size = config().engine.catalog_batch_units;
  const batches = [];
  for (let i = 0; i < limited.length; i += size) batches.push(limited.slice(i, i + size));
  log(`${locale} ${type}: ${limited.length} unit(s) to translate in ${batches.length} batch(es) (${counts.held} already held${counts.kept ? `, ${counts.kept} kept for an open PR` : ""}${counts.copied ? `, ${counts.copied} copied from identical English` : ""})`);

  const prefix = fixedPrefix({ locale, howto, shape: "catalog", plural: { cardinal, ordinal: kind === "frontend" ? ordinal : null } });
  const spelling = plurals.PLURAL_SPELLING[kind];

  const runBatch = async (batch) => {
    const payload = {};
    const previous = {};
    for (const { unit, previous: before } of batch) {
      payload[unit.id] = unit.plural ? unit.entries : unit.entries[""];
      if (before) previous[unit.id] = unit.plural ? before : before[""];
    }
    const tail = catalogTail({ catalog: type, batch: payload, previous });
    run.estimate(locale, type, { prefix, tail, english: Object.values(payload).map((value) => (typeof value === "string" ? value : Object.values(value).join(" "))).join(" "), units: batch.length, echoed: Object.keys(payload).join('"": "",') });
    if (run.dryRun) return [];

    let answer;
    try {
      const { text, usage } = await run.call({ apiKey: run.apiKey, system: SYSTEM, prompt: prefix + tail, json: true });
      addUsage(run.usage, usage);
      answer = JSON.parse(unfence(text));
    } catch (error) {
      if (error.usage) addUsage(run.usage, error.usage);
      if (!(error instanceof Failure) && !(error instanceof SyntaxError)) throw error;
      return batch.map((item) => ({ item, reason: error instanceof SyntaxError ? "the answer was not valid JSON" : error.message }));
    }

    // Each unit is checked on its own against its English with the i18n repo's
    // checkCatalog, so one bad unit does not cause its neighbours to be rejected.
    const rejected = [];
    for (const item of batch) {
      const { unit } = item;
      const value = answer?.[unit.id];
      const candidate = {};
      if (!unit.plural && typeof value === "string") candidate[unit.id] = value;
      if (unit.plural && value && typeof value === "object") {
        for (const [category, text] of Object.entries(value)) if (plurals.CATEGORIES.includes(category)) candidate[spelling.join(unit.base, category, unit.ordinal)] = text;
      }
      if (Object.keys(candidate).length === 0) {
        rejected.push({ item, reason: "the answer did not hold this unit, or held it in the wrong shape" });
        continue;
      }
      const subEnglish = Object.fromEntries(unit.keys.map((key) => [key, english.catalog[key]]));
      const errors = checks.checkCatalog(subEnglish, candidate, { kind, locale, requireComplete: true }).issues.filter((one) => one.level === checks.ERROR);
      if (errors.length > 0) {
        rejected.push({ item, reason: `rejected by the checker: ${errors.map((one) => one.message).join("; ")}`, answer: candidate, errors: errors.map((one) => one.message) });
        continue;
      }
      Object.assign(flatTarget, candidate);
      rewritten.push(unit.id);
      counts.written += 1;
      if (item.previous) counts.revised += 1;
      // For the same sentence later in this catalog (two exercises sharing a source line).
      if (spec.reuse && !unit.plural) learned.set(catalogs.unitHash(unit), candidate[unit.id]);
    }
    write();
    return rejected;
  };

  let pending = batches;
  let failed = [];
  for (let attempt = 1; attempt <= config().engine.attempts && pending.length > 0; attempt++) {
    failed = [];
    await pool(pending, config().engine.concurrency, async (batch) => failed.push(...(await runBatch(batch))));
    if (run.dryRun) return;
    pending = [];
    for (let i = 0; i < failed.length; i += size) pending.push(failed.slice(i, i + size).map((entry) => entry.item));
  }
  for (const { item, hash } of twins) {
    if (learned.has(hash)) {
      flatTarget[item.unit.id] = learned.get(hash);
      rewritten.push(item.unit.id);
      counts.copied += 1;
    } else {
      failed.push({ item, reason: "its English is identical to a unit that failed in this run" });
    }
  }
  if (twins.length > 0) write();
  // As for a whole file, a hand fix starts from the unit's English and the last
  // answer the checker rejected, saved under rejected/.
  for (const { item, reason, answer, errors } of failed) {
    counts.failed += 1;
    const detail = { english: Object.fromEntries(item.unit.keys.map((key) => [key, english.catalog[key]])) };
    if (answer) {
      const saved = path.join(run.dir, "rejected", locale, type.replace(/[^A-Za-z0-9.-]/g, "_"), `${encodeURIComponent(item.unit.id)}.json`);
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.writeFileSync(saved, `${JSON.stringify(answer, null, 2)}\n`);
      Object.assign(detail, { errors, rejected: saved });
    }
    run.failures.push({ locale, type, source: `${spec.label}:${item.unit.id}`, target: path.relative(lib.dir, file), reason, unit: item.unit.id, ...detail });
  }

  if (rewritten.length === 0) return;
  run.written.push(path.relative(lib.dir, file), path.relative(lib.dir, catalogs.metaPath(file)));

  // The checker writes the stamps. It is pointed at the commit this run
  // translated, and `--stamp-units` lists the units that were rewritten, which is
  // the only way a stale unit can be stamped again.
  const slug = type.replace(/[^A-Za-z0-9.-]/g, "_");
  const unitsFile = path.join(run.dir, `${locale}.${slug}.stamp-units.json`);
  fs.writeFileSync(unitsFile, JSON.stringify(rewritten));
  const result = spawnSync("node", [path.join(lib.dir, "scripts", "validate.mjs"), locale, "--stamp", `--stamp-units=@${unitsFile}`, ...spec.validate], { encoding: "utf8", env: process.env });
  const logFile = path.join(run.dir, `${locale}.${slug}.validate.log`);
  fs.writeFileSync(logFile, `${result.stdout}\n${result.stderr}`);
  const stamped = [...result.stdout.matchAll(/stamped (\d+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  run.checker.push({ locale, type, exit: result.status, stamped, log: path.relative(ROOT, logFile) });
}

/** The catalogs one source has: the website's two, or one source repo's metadata. */
async function catalogSpecs({ lib, sourceId, name, repo, ref, sha, locale, flags }) {
  const wanted = (type) => typeof flags.type !== "string" || flags.type === type;
  const specs = [];
  if (SOURCES[sourceId].catalogs) {
    for (const kind of lib.catalogs.CATALOG_KINDS) {
      const type = `website-${kind}`;
      if (!wanted(type)) continue;
      const english = (await lib.websiteEnglish.buildWebsiteEnglish(lib.git.refReader(repo, ref), { kinds: [kind] }))[kind];
      specs.push({ type, kind, label: "website", file: lib.catalogs.catalogPath(locale, kind), english, howto: ROUTES[type].howto, reuse: null, validate: [`--type=${type}`, `--source-repo=${repo}`, `--source-ref=${sha}`] });
    }
    return specs;
  }
  const kindId = SOURCES[sourceId].kind;
  const metadataTypes = Object.keys(ROUTES).filter((id) => ROUTES[id].source === sourceId && ROUTES[id].metadata);
  if (!lib.metadata.METADATA_REPO_KINDS.includes(kindId) || !(typeof flags.type !== "string" || flags.type === "metadata" || metadataTypes.includes(flags.type))) return specs;
  if (path.basename(repo) !== name) die(`the i18n checker finds a metadata catalog's English by the checkout's directory name, so ${repo} must be a directory called "${name}"`);
  const english = lib.metadata.buildMetadataEnglish(kindId, lib.git.lsTree(repo, ref), lib.git.refReader(repo, ref).readMany);
  const file = lib.metadata.metadataPath(locale, name);
  specs.push({ type: `metadata/${name}`, kind: lib.metadata.METADATA_KIND, label: name, file, english: { catalog: english.catalog, arrays: [] }, howto: "metadata", reuse: reuseIndex(lib, locale, file), validate: [`--type=${lib.metadata.METADATA_TYPE_ID}`, `--content-repos=${repo}:${kindId}@${sha}`] });
  return specs;
}

// ------------------------------------------------------------------ index ---

/**
 * Brings the i18n repo's translation index for one source repo up to date with
 * the tree this pass read, and regenerates that repo's page and the README.
 * The index module (scripts/lib/translation-index.mjs in the i18n repo) owns the
 * format and the Markdown.
 */
function updateIndex({ lib, run, sourceId, name, repo, ref, locale }) {
  const kindId = SOURCES[sourceId].kind;
  const entries = lib.git.lsTree(repo, ref);
  const read = lib.git.refReader(repo, ref).readMany;
  const files = lib.completeness.translatableFiles(kindId, entries, read);
  const catalogFile = lib.metadata.metadataPath(locale, name);
  const catalog = fs.existsSync(catalogFile) ? JSON.parse(fs.readFileSync(catalogFile, "utf8")) : {};
  const index = lib.translationIndex;
  const names = index.displayNames(kindId, entries, read, locale, catalog);
  const current = index.syncIndex(index.readIndex(locale, name, kindId), files, index.heldIn(locale), names);
  for (const file of index.saveRepoIndex(current)) run.indexed.push(path.relative(lib.dir, file));
}

// ------------------------------------------------------------------- main ---

/**
 * The engine: DeepSeek. scripts/test.mjs can substitute a fake one, so the write,
 * check and stamp steps run for real without a paid call.
 *
 * The fake is refused unless the i18n tree being written to is a test fixture:
 * EXERCISM_I18N_ROOT must be set, must not be the i18n checkout itself, and must
 * contain the marker file the test creates. So a fake engine cannot write into
 * the real locales/.
 */
async function engine(lib) {
  const fake = process.env.TRANSLATOR_TEST_ENGINE;
  if (!fake) return call;
  const root = process.env.EXERCISM_I18N_ROOT ? path.resolve(process.env.EXERCISM_I18N_ROOT) : null;
  if (!root || root === path.resolve(lib.dir) || !fs.existsSync(path.join(root, ".translator-test-root"))) {
    die("TRANSLATOR_TEST_ENGINE is only honoured against a test fixture (EXERCISM_I18N_ROOT holding .translator-test-root)");
  }
  return (await import(path.resolve(fake))).default;
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (flags["list-types"]) {
    console.log(Object.keys(ROUTES).join("\n"));
    return;
  }

  const sourceId = positional[0];
  if (!SOURCES[sourceId]) die(`usage: translate.mjs <${Object.keys(SOURCES).join("|")}> [<track>] <locale> [--dry-run]. Unknown source "${sourceId ?? ""}".`);
  const named = SOURCES[sourceId].named;
  const name = named ? positional[1] : sourceId;
  const localeArg = positional[named ? 2 : 1];
  if (!name || !localeArg) die(`usage: translate.mjs ${sourceId}${named ? " <track>" : ""} <locale> [--dry-run]`);
  if (named && (config().github.singletons.includes(name) || !/^[a-z0-9][a-z0-9-]*$/.test(name))) die(`"${name}" is not a track slug`);

  const lib = await i18n();
  if (typeof flags.type === "string") {
    if (GAPS[flags.type]) die(`"${flags.type}" cannot be translated yet: ${GAPS[flags.type]}`);
    if (flags.type === "metadata") {
      if (SOURCES[sourceId].catalogs) die(`the website has no metadata catalog: its copy is its two catalogs`);
    } else if (!ROUTES[flags.type]) die(`unknown --type "${flags.type}". Known: ${Object.keys(ROUTES).join(", ")}`);
    if (flags.type !== "metadata" && ROUTES[flags.type].source !== sourceId) die(`type "${flags.type}" comes from the "${ROUTES[flags.type].source}" source, not "${sourceId}"`);
  }

  const dryRun = Boolean(flags["dry-run"]);
  const locales = localeArg.split(",").filter(Boolean).sort();
  for (const locale of locales) {
    if (!fs.existsSync(path.join(ROOT, "languages", locale, "guide.md"))) die(`languages/${locale}/ is not set up (no guide.md). Use /bootstrap-language first.`);
    if (!lib.constants.TARGET_LOCALES.includes(locale)) {
      const message = `"${locale}" is not in the i18n repo's locales.json "targets", so its checker refuses the locale`;
      if (!dryRun) die(`${message}. Adding it is a commit in the i18n repo, made by the orchestrator, in the same change that brings the content.`);
      log(`note: ${message}. A real run will stop here; a dry run does not need it.`);
    }
  }

  const repo = resolveSource(lib, sourceId, name, typeof flags.repo === "string" ? flags.repo : undefined);
  const ref = typeof flags.ref === "string" ? flags.ref : lib.sourceRepos.defaultRef(repo);
  const sha = lib.git.resolveSha(repo, ref);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const run = {
    dryRun,
    call: await engine(lib),
    apiKey: dryRun || process.env.TRANSLATOR_TEST_ENGINE ? null : envKey("DEEPSEEK_API_KEY"),
    dir: path.join(ROOT, "state", "runs", `${stamp}-${name}`),
    scope: typeof flags.scope === "string" ? JSON.parse(fs.readFileSync(path.resolve(flags.scope), "utf8")) : null,
    hold: typeof flags.hold === "string" ? JSON.parse(fs.readFileSync(path.resolve(flags.hold), "utf8")) : null,
    counts: {},
    estimates: {},
    failures: [],
    englishWarnings: [],
    written: [],
    indexed: [],
    checker: [],
    usage: {},
    count(locale, type) {
      return ((this.counts[locale] ??= {})[type] ??= { total: 0, held: 0, kept: 0, copied: 0, written: 0, repaired: 0, revised: 0, paragraphs: 0, lines: 0, rewritten: 0, fellBack: 0, skipped: 0, failed: 0 });
    },
    estimate(locale, type, { prefix, tail, english, units = 1, echoed = "" }) {
      const row = ((this.estimates[locale] ??= {})[type] ??= { calls: 0, items: 0, words: 0, prefixTokens: approxTokens(SYSTEM + prefix), tailTokens: 0, textTokens: 0 });
      // A catalog answer repeats every unit id, so its output is more than its text.
      row.textTokens += approxTokens(echoed);
      row.calls += 1;
      row.items += units;
      row.words += wordCount(english);
      row.tailTokens += approxTokens(tail);
      row.textTokens += approxTokens(english);
    }
  };
  fs.mkdirSync(run.dir, { recursive: true });
  log(`English: exercism/${name} at ${repo} @ ${ref} (${sha})${dryRun ? "  [DRY RUN: nothing is called, nothing is written]" : ""}`);

  // One locale at a time, so consecutive calls share the longest prefix.
  for (const locale of locales) {
    // Catalogs, which for a content source are its metadata (names, titles,
    // blurbs), and content run side by side.
    const catalogs = (async () => {
      for (const spec of await catalogSpecs({ lib, sourceId, name, repo, ref, sha, locale, flags })) {
        await translateCatalog({ lib, run, locale, flags, spec });
      }
    })();
    if (SOURCES[sourceId].catalogs || flags.type === "metadata" || ROUTES[flags.type]?.metadata) {
      await catalogs;
      if (!dryRun && !SOURCES[sourceId].catalogs) updateIndex({ lib, run, sourceId, name, repo, ref, locale });
      continue;
    }

    const before = run.written.length;
    await Promise.all([catalogs, translateContent({ lib, run, sourceId, name, repo, ref, sha, locale, flags })]);
    if (!dryRun) updateIndex({ lib, run, sourceId, name, repo, ref, locale });
    if (!dryRun && run.written.length > before) {
      const result = spawnSync("node", [path.join(lib.dir, "scripts", "validate.mjs"), locale, "--type=content", `--content-repos=${repo}:${SOURCES[sourceId].kind}@${sha}`], { encoding: "utf8", env: process.env });
      const logFile = path.join(run.dir, `${locale}.content.validate.log`);
      fs.writeFileSync(logFile, `${result.stdout}\n${result.stderr}`);
      run.checker.push({ locale, type: "content", exit: result.status, fails: (result.stdout.match(/^\s+ERROR /gm) ?? []).length, log: path.relative(ROOT, logFile) });
    }
  }

  const repaired = Object.values(run.counts).flatMap((types) => Object.values(types)).reduce((sum, row) => sum + row.repaired, 0);
  const summary = { source: `exercism/${name}`, ref, sha, dryRun, model: config().engine.model, repaired, counts: run.counts, failures: run.failures, englishWarnings: run.englishWarnings, written: run.written.length, indexed: run.indexed.length, checker: run.checker };
  if (dryRun) summary.estimates = withCosts(run.estimates);
  else summary.usage = run.usage;
  fs.writeFileSync(path.join(run.dir, "summary.json"), `${JSON.stringify({ ...summary, writtenPaths: run.written, indexPaths: run.indexed }, null, 2)}\n`);
  report(summary, path.relative(ROOT, path.join(run.dir, "summary.json")));
  // A dry run that resolved exits 0 whatever it found. A file too large to send
  // is reported, and the command carries on.
  process.exit(!dryRun && (run.failures.length > 0 || run.checker.some((one) => one.exit !== 0)) ? 1 : 0);
}

/**
 * Dollar figures for a dry run. Each group's prefix is priced as a cache miss
 * once and a cache hit on every later call, which is what the fixed prompt order
 * allows. Output is an estimate (the text again, plus half for a language wordier
 * than English) and excludes thinking tokens, which are billed as output and
 * cannot be known without calling. Treat the figure as a lower bound.
 */
function withCosts(estimates) {
  for (const types of Object.values(estimates)) {
    for (const row of Object.values(types)) {
      row.inputTokens = row.calls * row.prefixTokens + row.tailTokens;
      row.cacheMissTokens = row.prefixTokens + row.tailTokens;
      row.cacheHitTokens = row.inputTokens - row.cacheMissTokens;
      row.outputTokensExThinking = Math.round(row.textTokens * 1.5);
      row.usdFloor = Number((row.cacheMissTokens * USD_PER_CACHE_MISS + row.cacheHitTokens * USD_PER_CACHE_HIT + row.outputTokensExThinking * USD_PER_OUTPUT).toFixed(4));
      row.usdIfNothingCached = Number((row.inputTokens * USD_PER_CACHE_MISS + row.outputTokensExThinking * USD_PER_OUTPUT).toFixed(4));
    }
  }
  return estimates;
}

function report(summary, file) {
  const lines = ["", `SUMMARY ${summary.dryRun ? "(dry run) " : ""}${summary.source} @ ${summary.sha.slice(0, 10)}  model ${summary.model}`];
  for (const [locale, types] of Object.entries(summary.counts)) {
    const order = Object.keys(ROUTES);
    const rank = (type) => (order.indexOf(type) === -1 ? -1 : order.indexOf(type));
    for (const [type, c] of Object.entries(types).sort(([a], [b]) => rank(a) - rank(b))) {
      const estimate = summary.estimates?.[locale]?.[type];
      const todo = c.total - c.held - c.kept - c.copied - c.written - c.skipped - c.failed;
      lines.push(
        `  ${locale.padEnd(6)} ${type.padEnd(30)} total ${String(c.total).padStart(5)}  held ${String(c.held).padStart(5)}  ` +
          (c.copied ? `copied ${String(c.copied).padStart(5)}  ` : "") +
          (c.kept ? `kept for an open PR ${String(c.kept).padStart(5)}  ` : "") +
          (summary.dryRun ? `to translate ${String(estimate?.items ?? 0).padStart(5)}` : `written ${String(c.written).padStart(5)}  failed ${String(c.failed).padStart(4)}`) +
          (c.repaired ? `  (${c.repaired} written after code repair)` : "") +
          (c.skipped ? `  empty in English ${c.skipped}` : "") +
          (c.revised ? `  (${c.revised} with a previous version)` : "") +
          (c.paragraphs ? `  (${c.paragraphs} by paragraphs)` : "") +
          (c.lines ? `  (${c.lines} by line edits)` : "") +
          (c.rewritten ? `  (${c.rewritten} mostly rewritten, so translated whole)` : "") +
          (c.fellBack ? `  (${c.fellBack} fell back to the whole file)` : "") +
          (!summary.dryRun && todo > 0 ? `  not attempted ${todo}` : "")
      );
      if (estimate) {
        lines.push(
          `         ${"".padEnd(30)} ${estimate.calls} call(s), ${estimate.words} words, prefix ~${estimate.prefixTokens} tok/call, ` +
            `input ~${estimate.inputTokens} tok (~${estimate.cacheMissTokens} uncached), output ~${estimate.outputTokensExThinking} tok ex thinking, floor $${estimate.usdFloor}`
        );
      }
    }
  }
  if (summary.usage?.input) {
    const u = summary.usage;
    lines.push(`  tokens: ${u.input} in (cache hit ${u.cacheHit}, miss ${u.cacheMiss}), ${u.output} out (${u.thinking} thinking), $${u.cost.toFixed(4)} off-peak`);
  }
  if (summary.indexed) lines.push(`  index: ${summary.indexed} file(s) updated under index/`);
  for (const one of summary.checker) lines.push(`  checker ${one.locale} ${one.type}: exit ${one.exit}${"stamped" in one ? `, stamped ${one.stamped}` : ""}${one.fails ? `, ${one.fails} ERROR line(s)` : ""} (${one.log})`);
  if (summary.englishWarnings?.length > 0) {
    lines.push(`  English worth a look: ${summary.englishWarnings.length}  (nothing here can fix it; it lives in the source repo)`);
    for (const warning of summary.englishWarnings.slice(0, 20)) lines.push(`    ${warning.source}: ${warning.message}`);
  }
  lines.push(`  failures: ${summary.failures.length}`);
  for (const failure of summary.failures.slice(0, 200)) lines.push(`    ${failure.locale} ${failure.type} ${failure.source}${failure.target ? ` -> ${failure.target}` : ""}: ${failure.reason}`);
  if (summary.failures.length > 200) lines.push(`    ... and ${summary.failures.length - 200} more, in ${file}`);
  lines.push(`  full summary: ${file}`);
  console.log(lines.join("\n"));
}

main().catch((error) => {
  console.error(`error: ${error.stack ?? error.message}`);
  process.exit(1);
});
