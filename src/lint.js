// Well-formedness, intra-document checks, and the regeneration diff
// (SPEC.md §7 / §8 / §10 / §11). Port of `lint_document`, `lint_diff`,
// `_id_index`, `sort_findings`, `has_errors` from linter/markstay_lint.py.

import { bodyHash } from "./hash.js";
import { isBlockStayMarker } from "./markers.js";
import { parseDocument } from "./parse.js";
import { adoptedIds } from "./adoption.js";
import { bodyScoreNormalized, cpLen, normalize } from "./quote.js";

// SPEC.md §11 (v1.11): a kept id has moved off its block when its current block
// scores under RELOCATED_BELOW against its old text and exactly one block in the
// run of free blocks directly above it scores RELOCATED_AT or more against that
// text. A block is free when it carries no block stay id present in both
// documents.
export const RELOCATED_BELOW = 0.5;
export const RELOCATED_AT = 0.8;

const LEVELS = { error: 0, warn: 1, info: 2 };

function finding(level, code, message, id = null, line = null) {
  return { level, code, message, id, line };
}

/**
 * Well-formedness and intra-document invariants over a pre-segmented block list
 * (SPEC.md §7 / §8 / §10). The block list is the only segmentation-dependent
 * input, so this is the single source of the finding logic: the blank-line front
 * end (`lintDocument`) and any tree front end (the remark adapter) both feed
 * their blocks here and get identical findings on segmentations that agree.
 *
 * Each block is { content, markers: [{ id, hash, malformed, line, raw }], index }
 * where index < 0 marks an orphan marker chunk. Returns findings in detection
 * order (use sortFindings for the canonical ordering).
 */
export function lintBlocks(blocks) {
  const findings = [];
  const seen = new Map();

  for (const b of blocks) {
    const orphan = b.index === -1;
    for (const mk of b.markers) {
      if (mk.malformed) {
        findings.push(
          finding("error", "MALFORMED_MARKER",
            `marker has no parseable id: ${JSON.stringify(mk.raw)}`, null, mk.line)
        );
        continue;
      }
      // Duplicate ids are a document-global lexical invariant. Child markers
      // remain in that namespace even though §16 forbids container attribution.
      if (seen.has(mk.id)) {
        findings.push(
          finding("error", "DUPLICATE_ID",
            `id ${mk.id} appears more than once (first at line ${seen.get(mk.id)})`,
            mk.id, mk.line)
        );
      } else {
        seen.set(mk.id, mk.line);
      }
      if (orphan) {
        findings.push(
          finding("error", "ORPHAN_MARKER",
            `marker ${mk.id} has no preceding block to attach to`, mk.id, mk.line)
        );
        continue;
      }
      if (!isBlockStayMarker(mk)) continue;
      if (mk.hash && b.content) {
        const now = bodyHash(b.content, mk.hash.length);
        if (now !== mk.hash) {
          findings.push(
            finding("warn", "HASH_DRIFT",
              `id ${mk.id}: stored sha256:${mk.hash} != current sha256:${now} ` +
                `(content edited since the hash was written)`, mk.id, mk.line)
          );
        }
      }
    }
  }
  return findings;
}

/**
 * Well-formedness and intra-document invariants for a single document.
 * Returns { blocks, findings }. Findings carry { level, code, message, id, line }
 * in detection order (use sortFindings for the canonical ordering).
 */
export function lintDocument(md, mode = "blank-line") {
  const blocks = parseDocument(md, mode);
  return { blocks, findings: lintBlocks(blocks) };
}

/** id -> list of content blocks carrying that id, in document order. */
export function idIndex(blocks) {
  const out = new Map();
  for (const b of blocks) {
    if (b.index < 0) continue;
    for (const mk of b.markers) {
      if (mk.id && isBlockStayMarker(mk)) {
        let arr = out.get(mk.id);
        if (arr === undefined) {
          arr = [];
          out.set(mk.id, arr);
        }
        arr.push(b);
      }
    }
  }
  return out;
}

/**
 * Every well-formed marker on a content block as [id, hasSubhash], in document
 * order. Lexical rather than attached-stay semantics: it answers "does any
 * marker still carry this id", which is the §16 (v1.9) drop check for a child
 * stay and needs no §5.5 or §5.6 segmentation. Orphan chunks are included: an
 * orphan marker still carries its id, and the single-document lint reports the
 * position as ORPHAN_MARKER.
 */
export function stayMarkerIds(blocks) {
  const out = [];
  for (const b of blocks) {
    for (const mk of b.markers) {
      if (mk.id && !mk.malformed) out.push([mk.id, mk.hasSubhash === true]);
    }
  }
  return out;
}

/** [id, hasSubhash] pairs as id -> list of hasSubhash, in document order. */
function carriersById(markers) {
  const out = new Map();
  for (const [mid, child] of markers) {
    if (!out.has(mid)) out.set(mid, []);
    out.get(mid).push(child);
  }
  return out;
}

/**
 * Regeneration diff (SPEC.md §11): what an edit did to the ids. Catches the
 * AI-rewrite failure mode (dropped markers) plus duplication and relocation:
 * an exact swap, or an id moved off its block (v1.11). Returns findings in
 * detection order.
 */
export function lintDiff(beforeMd, afterMd, mode = "blank-line") {
  const beforeBlocks = parseDocument(beforeMd, mode);
  const afterBlocks = parseDocument(afterMd, mode);
  return lintDiffBlocks(beforeBlocks, afterBlocks, {
    adopted: (gone) => adoptedIds(beforeMd, afterMd, gone),
  });
}

/**
 * Regeneration diff over two pre-segmented block lists (the segmentation-neutral
 * core of `lintDiff`). The blank-line front end and the tree adapter both build
 * their before/after blocks and call this, so the diff verdict is single-sourced.
 *
 * `opts.adopted(ids)` answers SPEC.md §16's (v1.10) in-place adoption test for
 * the ids that would otherwise be dropped, returning the Set kept. The test
 * reads source, which blocks do not carry, so each front end supplies it;
 * without it every such id is a drop.
 */
export function lintDiffBlocks(beforeBlocks, afterBlocks, opts = {}) {
  const beforeIdx = idIndex(beforeBlocks);
  const before = new Map();
  for (const [mid, blks] of beforeIdx) {
    if (blks.length === 1) before.set(mid, blks[0]);
  }
  const after = idIndex(afterBlocks);
  // Every marker by id, whatever it sits on: whether it is a child's.
  const beforeMarkers = stayMarkerIds(beforeBlocks);
  const carriers = carriersById(beforeMarkers);
  const still = carriersById(stayMarkerIds(afterBlocks));
  const findings = [];

  const gone = [...before.keys()].filter((mid) => !after.has(mid));
  // SPEC.md §16 (v1.10): a block stay rewritten in place as its list item's
  // child stay is kept, and said so: the test is lexical, so a shape it
  // misjudges is printed rather than passed in silence.
  const adopted = gone.length && opts.adopted ? opts.adopted(gone) : new Set();
  for (const mid of gone) {
    if (adopted.has(mid)) {
      findings.push(
        finding("warn", "ADOPTED_ID",
          `id ${mid} was rewritten in place as a child stay and is kept; ` +
            `check it sits on the list item it names`, mid)
      );
    } else {
      // A child or an orphan marker is not a block stay, so the id is dropped
      // either way, and the message says what still carries it.
      const on = still.get(mid);
      let message = `id ${mid} was in the baseline but is gone after the edit (silent loss)`;
      if (on) {
        const what =
          on.length > 1 ? `${on.length} markers carry it, none of them a block stay`
          : on[0] ? "only a child marker carries it"
          : "only a marker attached to no block carries it";
        message = `id ${mid} was a block stay in the baseline, but after the edit ${what}`;
      }
      findings.push(finding("error", "DROPPED_ID", message, mid));
    }
  }

  for (const [mid, blks] of after) {
    if (blks.length > 1) {
      findings.push(
        finding("error", "DUPLICATED_ID",
          `id ${mid} appears ${blks.length} times after the edit ` +
            `(copy without re-mint, or a regeneration collision)`, mid)
      );
    }
  }

  for (const mid of after.keys()) {
    if (!before.has(mid)) {
      // An id the baseline duplicates is not tested (SPEC.md §11), and one it
      // carried only on a child or an orphan marker has no baseline block to
      // test against, so both land here and the message says why.
      const on = carriers.get(mid);
      let message = `id ${mid} is new (not in the baseline)`;
      if (on) {
        const why =
          on.length > 1 ? `is duplicated in the baseline (carried ${on.length} times)`
          : on[0] ? "was on a child marker in the baseline"
          : "was on a marker attached to no block in the baseline";
        message = `id ${mid} ${why}, so it is not checked for drift or relocation`;
      }
      findings.push(finding("info", "NEW_ID", message, mid));
    }
  }

  // content-keyed before index, for exact-swap relocation detection
  const beforeByContent = new Map();
  for (const [mid, b] of before) {
    if (b.content) {
      const h = bodyHash(b.content);
      if (!beforeByContent.has(h)) beforeByContent.set(h, mid);
    }
  }

  let window = null; // built on the first drifted id that needs it

  for (const [mid, blks] of after) {
    if (!before.has(mid) || blks.length !== 1) continue;
    const a = blks[0];
    const b0 = before.get(mid);
    if (!a.content || !b0.content) continue;
    if (bodyHash(a.content) === bodyHash(b0.content)) continue; // unchanged
    const movedFrom = beforeByContent.get(bodyHash(a.content));
    if (movedFrom && movedFrom !== mid) {
      findings.push(
        finding("error", "RELOCATED_ID",
          `id ${mid} now sits on content that previously carried id ${movedFrom} ` +
            `(markers look swapped or relocated)`, mid)
      );
    } else if (movedOff(b0.content, a, () => (window ??= relocationWindow(beforeIdx, beforeBlocks, afterBlocks)))) {
      findings.push(
        finding("error", "RELOCATED_ID",
          `id ${mid} now sits on different content, and its old text survives on another ` +
            `block that carries no kept id (a block inserted above its marker?)`, mid)
      );
    } else {
      findings.push(
        finding("warn", "HASH_DRIFT",
          `id ${mid}: content changed between versions (edited in place)`, mid)
      );
    }
  }

  // SPEC.md §16 (v1.9): a child stay is a stay, so its loss is reported too,
  // under its own code so the reader rule holds (a `subhash` marker is never
  // reported as its container's stay). Lexical: the id sat on exactly one
  // marker in the baseline, that marker carried `subhash`, and no marker of any
  // kind carries it after the edit.
  for (const [mid, child] of beforeMarkers) {
    if (child && carriers.get(mid).length === 1 && !still.has(mid)) {
      findings.push(
        finding("error", "DROPPED_CHILD_ID",
          `child id ${mid} was in the baseline but no marker carries it after the edit ` +
            `(silent loss)`, mid)
      );
    }
  }
  return findings;
}

/**
 * The after-edit content blocks, each marked free or owned. A block carrying a
 * kept id is that id's, so it is never another id's surviving text, and it ends
 * the window above any block below it. Every block stay id on an after-edit
 * content block is in the after index, so "present in both" reduces to "present
 * in the baseline". Bodies are hashed and normalized on first use.
 */
function relocationWindow(beforeIdx, beforeBlocks, afterBlocks) {
  const blocks = afterBlocks.filter((b) => b.index >= 0);
  const at = new Map(blocks.map((b, i) => [b, i]));
  const owned = blocks.map((b) =>
    b.markers.some((mk) => mk.id && isBlockStayMarker(mk) && beforeIdx.has(mk.id))
  );
  // How many free blocks sit directly above each block.
  const run = blocks.map(() => 0);
  for (let i = 1; i < blocks.length; i++) run[i] = owned[i - 1] ? 0 : run[i - 1] + 1;
  // How many baseline content blocks have each body hash.
  const beforeHashes = new Map();
  for (const b of beforeBlocks) {
    if (b.index < 0 || !b.content) continue;
    const h = bodyHash(b.content);
    beforeHashes.set(h, (beforeHashes.get(h) ?? 0) + 1);
  }
  const hashes = new Map();
  const norms = new Map();
  /**
   * Normalized bodies, as `{ body, len }`, of the free blocks directly above `block`, nearest first,
   * leaving out any block unchanged from a baseline block other than the one
   * `old` names: that block was there before the edit, so the edit did not
   * strand it.
   */
  function* candidates(block, old) {
    const own = bodyHash(old);
    for (let i = at.get(block) - 1; i >= 0 && !owned[i]; i--) {
      if (!blocks[i].content) continue;
      if (!hashes.has(i)) hashes.set(i, bodyHash(blocks[i].content));
      const h = hashes.get(i);
      if ((beforeHashes.get(h) ?? 0) - (h === own ? 1 : 0) > 0) continue;
      if (!norms.has(i)) {
        const body = normalize(blocks[i].content);
        norms.set(i, { body, len: cpLen(body) });
      }
      yield norms.get(i);
    }
  }
  /**
   * Whether the lengths alone show that no candidate scores RELOCATED_AT against
   * an old body of `lq` code points. A run of more blocks than the two bodies
   * have code points is not looked over, so ids piled on one block do not each
   * walk a long run; false then, as when undecided. Each body is normalized once
   * for all ids.
   */
  function rulesOut(block, old, lq, lc) {
    if (run[at.get(block)] > lq + lc) return false;
    for (const f of candidates(block, old)) {
      if (scoreCeiling(lq, f.len) >= RELOCATED_AT) return false;
    }
    return true;
  }
  return { candidates, rulesOut };
}

/**
 * A lower bound on the body score, in linear time and over code points, as the
 * ratio is. The matcher takes the longest common run first, and that run is at
 * least as long as the common prefix or the common suffix, so M in 2*M/T is at
 * least either one.
 */
function scoreFloor(q, c) {
  if (!q || !c) return 0;
  const a = Array.from(q);
  const b = Array.from(c);
  const n = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < n && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < n && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return (2.0 * Math.max(pre, suf)) / (a.length + b.length);
}

/**
 * An upper bound on the body score of two bodies of `lq` and `lc` code points: M
 * is at most the shorter body, and the containment floor (shorter over longer) is
 * never above 2 * shorter / (shorter + longer).
 */
function scoreCeiling(lq, lc) {
  return lq && lc ? (2.0 * Math.min(lq, lc)) / (lq + lc) : 0;
}

/**
 * Whether the body score is `threshold` or more. The ratio is quadratic in the
 * body length, so it is computed only when neither bound settles it.
 */
function scoreReaches(q, lq, c, lc, threshold) {
  if (scoreCeiling(lq, lc) < threshold) return false;
  return scoreFloor(q, c) >= threshold || bodyScoreNormalized(q, c) >= threshold;
}

/**
 * SPEC.md §11's relocation test for a kept id whose block changed: (1) its
 * current block scores under RELOCATED_BELOW against the old text, by §9's body
 * score without context; (2) exactly one candidate in the run of free blocks
 * directly above the current block scores RELOCATED_AT or more against the old
 * text, where a block unchanged from another baseline block is not a candidate;
 * (3) the current block's normalized text is not inside the old text, so typing a
 * blank line into a paragraph (the marker stays on a short tail) is drift, not
 * relocation. The window is the shape the rule names, a block inserted between
 * another block and its trailing marker. Each free block sits in the run above
 * at most one block, so the scan costs at most the free blocks times the most
 * kept ids any one block carries: linear while ids sit one to a block, and
 * quadratic when an edit piles every marker onto one block. All three clauses
 * must hold, so the linear checks run first: an ordinary edit to a long list is
 * settled without computing the quadratic ratio. `getWindow` builds the window on
 * first use.
 */
function movedOff(old, block, getWindow) {
  const q = normalize(old);
  const c = normalize(block.content);
  if (scoreFloor(q, c) >= RELOCATED_BELOW || q.includes(c)) return false;
  const lq = cpLen(q);
  const lc = cpLen(c);
  const window = getWindow();
  if (window.rulesOut(block, old, lq, lc)) return false;
  if (scoreReaches(q, lq, c, lc, RELOCATED_BELOW)) return false;
  let hits = 0;
  for (const f of window.candidates(block, old)) {
    if (scoreReaches(q, lq, f.body, f.len, RELOCATED_AT) && ++hits > 1) return false;
  }
  return hits === 1;
}

/** Canonical finding order: (level rank, line, code). Stable. */
export function sortFindings(findings) {
  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...findings].sort(
    (x, y) =>
      ((LEVELS[x.level] ?? 9) - (LEVELS[y.level] ?? 9)) ||
      ((x.line || 0) - (y.line || 0)) ||
      cmpStr(x.code, y.code)
  );
}

export function hasErrors(findings) {
  return findings.some((f) => f.level === "error");
}
