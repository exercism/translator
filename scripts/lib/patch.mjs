// patch.mjs: revise an existing translation by line edits instead of a whole new file.
//
// When English is edited and the locale holds a translation of the previous
// English, the model is sent the git diff of the English, the new English and
// the current translation, both with line numbers. It answers with only the
// lines of the translation that have to change. Every line it does not name is
// kept byte for byte, so a native speaker's correction anywhere else survives,
// and the answer is a few lines instead of the whole file.
//
// The answer is JSON:
//
//   { "edits": [
//       { "line": 12, "old": "<line 12 as it is now>", "new": ["<replacement>", ...] },
//       { "after": 12, "new": ["<inserted line>", ...] }
//   ] }
//
// A replace with an empty `new` deletes the line. `after: 0` inserts before the
// first line. The line number says which line an edit replaces, and `old` is a
// guard against a wrong number: it is compared with the line at that number,
// ignoring whitespace. A model that loses count over a long file names the
// line next to the one it means, so a mismatch is put right like this:
//
//   - If one other line holds `old`, that line is used.
//   - If several do (a code fence, a blank line), the number is shifted by as
//     much as the nearest edit whose line is certain was shifted, and if that
//     lands on one of them, it is used. Otherwise the one nearest the number is
//     used.
//
// If no line holds `old`, or two hold it at the same distance from the number,
// the whole answer is refused, and the caller falls back to translating the
// whole file.
//
// An English edit that changes a large share of the file is not sent for line
// edits at all (`changedShare`): the answer would hold most of the file twice,
// once as `old` and once as `new`, and takes far longer than translating the
// whole file.

const norm = (line) => line.replace(/\s+/g, " ").trim();

/** The text as lines, without the final newline, and the line ending it uses. */
export function splitLines(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = text.endsWith("\n") ? text.replace(/\r?\n$/, "") : text;
  return { lines: body === "" ? [] : body.split(/\r?\n/), eol, final: text.endsWith("\n") };
}

/** The text with each line prefixed by its 1-based number, as the model is sent it. */
export function numbered(text) {
  const { lines } = splitLines(text);
  const width = String(lines.length).length;
  return lines.map((line, index) => `${String(index + 1).padStart(width)}| ${line}`).join("\n");
}

/** The edits in an answer, or a Failure-style `{ error }`. Pure. */
export function parseEdits(answer) {
  let text = answer.trim().replace(/^```(?:json)?\s*\n/, "").replace(/\n```\s*$/, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1) return { error: "the answer holds no JSON object" };
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    return { error: `the answer is not valid JSON: ${error.message}` };
  }
  if (!Array.isArray(parsed?.edits)) return { error: "the answer has no `edits` array" };
  for (const edit of parsed.edits) {
    const isReplace = Number.isInteger(edit?.line) && typeof edit.old === "string";
    const isInsert = Number.isInteger(edit?.after);
    if (isReplace === isInsert) return { error: `an edit is neither a replace nor an insert: ${JSON.stringify(edit).slice(0, 200)}` };
    if (!Array.isArray(edit.new) || edit.new.some((line) => typeof line !== "string" || /[\r\n]/.test(line))) {
      return { error: `an edit's \`new\` is not an array of single lines: ${JSON.stringify(edit).slice(0, 200)}` };
    }
  }
  return { edits: parsed.edits };
}

/**
 * The share of the previous English's lines that an English diff touches: its
 * added and removed lines over the previous English's line count. A changed
 * line counts twice, once removed and once added, because a line edit has to
 * copy the old line and write the new one. So rewriting a quarter of a file's
 * lines, or adding half as many lines again, is 0.5. Pure.
 */
export function changedShare(diff, previousEnglish) {
  let changed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") || line.startsWith("-")) changed += 1;
  }
  return changed / Math.max(1, splitLines(previousEnglish).lines.length);
}

/**
 * The translation with the edits applied, or `{ error }`. Pure.
 *
 * `relocated` counts replaces whose line number was wrong and that were put on
 * another line holding their `old` text.
 */
export function applyEdits(translation, edits) {
  const { lines, eol, final } = splitLines(translation);
  const holding = (old) => lines.flatMap((line, at) => (norm(line) === norm(old) ? [at] : []));

  // Each replace's line: certain where the number holds `old` or only one line
  // does, and otherwise a choice among the lines that hold it.
  const replaces = edits.filter((edit) => !("after" in edit)).map((edit) => {
    const index = edit.line - 1;
    if (index >= 0 && index < lines.length && norm(lines[index]) === norm(edit.old)) return { edit, index };
    const matches = holding(edit.old);
    if (matches.length === 0) return { edit, error: `line ${edit.line} does not hold the text the edit names, and no line elsewhere does: ${JSON.stringify(edit.old).slice(0, 120)}` };
    if (matches.length === 1) return { edit, index: matches[0], relocated: true };
    return { edit, matches };
  });
  const certain = replaces.filter((one) => one.index !== undefined);
  for (const one of replaces) {
    if (one.error) return { error: one.error };
    if (!one.matches) continue;
    const want = one.edit.line - 1;
    const anchor = certain.reduce((best, other) => (best && Math.abs(best.edit.line - one.edit.line) <= Math.abs(other.edit.line - one.edit.line) ? best : other), null);
    const shifted = anchor && want + (anchor.index - (anchor.edit.line - 1));
    if (anchor && one.matches.includes(shifted)) {
      one.index = shifted;
    } else {
      const distance = Math.min(...one.matches.map((at) => Math.abs(at - want)));
      const nearest = one.matches.filter((at) => Math.abs(at - want) === distance);
      if (nearest.length > 1) return { error: `line ${one.edit.line} does not hold the text the edit names, and lines ${nearest[0] + 1} and ${nearest[1] + 1} both do: ${JSON.stringify(one.edit.old).slice(0, 120)}` };
      one.index = nearest[0];
    }
    one.relocated = true;
  }

  const targets = new Set();
  const placed = [];
  let relocated = 0;
  let next = 0;
  for (const edit of edits) {
    if ("after" in edit) {
      if (edit.after < 0 || edit.after > lines.length) return { error: `insert after line ${edit.after}, but the translation has ${lines.length} lines` };
      placed.push({ at: edit.after + 0.5, seq: placed.length, apply: (all) => all.splice(edit.after, 0, ...edit.new) });
      continue;
    }
    const { index, relocated: moved } = replaces[next++];
    if (moved) relocated += 1;
    if (targets.has(index)) return { error: `two edits replace line ${index + 1}` };
    targets.add(index);
    placed.push({ at: index + 1, seq: placed.length, apply: (all) => all.splice(index, 1, ...edit.new) });
  }

  // From the bottom up, so an edit never moves the line another one targets.
  // Two inserts after one line are applied last-first, so they land in the
  // order the answer gave them.
  const result = [...lines];
  for (const one of placed.sort((a, b) => b.at - a.at || b.seq - a.seq)) one.apply(result);
  return { text: result.join(eol) + (final ? eol : ""), relocated, edits: edits.length };
}
