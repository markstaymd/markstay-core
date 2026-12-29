// SPEC.md §5.7 (v1.13): one leading byte-order mark is not part of the document.
//
// The shared corpus reaches the rule through whole documents, and the core's own
// functions work on text whose mark is already gone, so neither can see a public
// helper that reads the mark wrongly. These call the helpers directly. Most of what
// can go wrong is a second strip, which only a text opening with two marks shows.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  adoptedIds,
  bodyHash,
  codeLines,
  fenceState,
  findMarkers,
  parseDocument,
  repairDuplicates,
  restamp,
  segmentBlankLine,
  stamp,
  stripMarkersOutsideCode,
} from "../src/index.js";
import { markerOutsideCode, scanMarkerRecords } from "../src/markers.js";

const MARK = "\uFEFF";
const sorted = (set) => [...set].sort((a, b) => a - b);

test("fenceState reads a fence on line 1 behind one mark, and text behind two", () => {
  const fence = "```\nx\n```\n\nBody.\n";
  for (const doc of [fence, MARK + fence]) {
    const { inside, openAfter } = fenceState(doc);
    assert.deepEqual([sorted(inside), sorted(openAfter)], [[1, 2, 3], [1, 2]]);
  }
  // Behind two marks line 1 is text, so the closing line opens a fence instead.
  const { inside, openAfter } = fenceState(MARK + MARK + fence);
  assert.deepEqual([sorted(inside), sorted(openAfter)], [[3, 4, 5, 6], [3, 4, 5, 6]]);
});

test("codeLines reads a fence on line 1 behind one mark, and text behind two", () => {
  const fence = "```\n<!-- stay:shown -->\n```\n\nBody.\n";
  assert.deepEqual(sorted(codeLines(fence)), [1, 2, 3]);
  assert.deepEqual(sorted(codeLines(MARK + fence)), [1, 2, 3]);
  assert.deepEqual(sorted(codeLines(MARK + MARK + fence)), [3, 4, 5, 6]);
});

test("codeLines returns columns in the text it was given, as the marker scan does", () => {
  const body = "See `<!-- stay:shown -->` and ``x`` <!-- stay:live -->\nThen `y`.\n";
  for (const mark of ["", MARK, MARK + MARK]) {
    for (const eol of ["\n", "\r\n"]) {
      const text = mark + body.replaceAll("\n", eol);
      const lines = text.split(eol);
      const code = codeLines(text);
      const quoted = (n) => code.spans.get(n).map(([a, b]) => lines[n - 1].slice(a, b));
      assert.deepEqual(quoted(1), ["<!-- stay:shown -->", "x"]);
      assert.deepEqual(quoted(2), ["y"]);

      const [shown, live] = scanMarkerRecords(text);
      assert.deepEqual(code.spans.get(1)[0], [shown.column, shown.column + shown.marker.raw.length]);
      assert.deepEqual([markerOutsideCode(shown, code), markerOutsideCode(live, code)], [false, true]);
      assert.deepEqual(findMarkers(text).map((m) => m.id), ["shown", "live"]);
      assert.equal(stripMarkersOutsideCode(text, code), text.replace("<!-- stay:live -->", ""));
      assert.deepEqual(parseDocument(text)[0].markers.map((m) => m.id), ["live"]);
    }
  }
});

test("codeLines sees an HTML block behind one mark, and text behind two", () => {
  const md = "<pre>\n\n`<!-- stay:live -->`\n";
  assert.deepEqual([...codeLines(md).spans], []);
  assert.deepEqual([...codeLines(MARK + md).spans], []);
  assert.deepEqual([...codeLines(MARK + MARK + md).spans], [[3, [[1, 19]]]]);
});

test("a function that reads a string rather than a document leaves the mark in it", () => {
  assert.deepEqual(segmentBlankLine(`${MARK}One.\n`), [[1, `${MARK}One.`]]);
  assert.notEqual(bodyHash(`${MARK}One.`), bodyHash("One."));
});

test("adoptedIds hands a caller's segmenter the text after the mark", () => {
  const seen = [];
  const segment = (text) => {
    seen.push(text);
    return segmentBlankLine(text);
  };
  const before = "- a <!-- stay:A -->\n";
  const after = "- a <!-- stay:A subhash=sha256:aa -->\n";
  const opts = { segmentBefore: segment, segmentAfter: segment };
  assert.deepEqual([...adoptedIds(MARK + before, MARK + MARK + after, ["A"], opts)], []);
  assert.deepEqual([...adoptedIds(MARK + before, MARK + after, ["A"], opts)], ["A"]);
  assert.deepEqual(seen, [before, MARK + after, before, after]);
});

test("a writer with nothing to do, or nowhere to write, returns the mark it was given", () => {
  const shaped = "---\ntitle: t\n\nstatus: s\n---\n";
  for (const mark of ["", MARK, MARK + MARK]) {
    // What two marks leave behind is a block, so there is no empty case for them.
    for (const body of mark === MARK + MARK ? [] : ["", "\n", "```\nx\n", shaped]) {
      const { text, minted, refusedFrontmatter } = stamp(mark + body);
      assert.deepEqual([text, minted], [mark + body, []]);
      assert.deepEqual(refusedFrontmatter, body === shaped ? { start: 1, end: 5 } : null);
    }
    for (const body of ["", "\n", "One.\n<!-- stay:a -->\n", shaped]) {
      assert.deepEqual(restamp(mark + body), { text: mark + body, refreshed: [] });
      assert.deepEqual(repairDuplicates(mark + body), { text: mark + body, renamed: [] });
    }
  }
  assert.throws(() => stamp(`${MARK}One.\n`, { mode: "commonmark" }), /unknown parse mode/);
});

test("a writer keeps the mark ahead of CRLF text, which it normalizes as before", () => {
  const doc = `${MARK}---\r\ntitle: t\r\n---\r\nOne.\r\n`;
  const { text } = stamp(doc, { newId: () => "n" });
  assert.equal(text, `${MARK}---\ntitle: t\n---\nOne.\n<!-- stay:n hash=sha256:${bodyHash("One.", 12)} -->\n`);
  assert.equal(restamp(text.replaceAll("\n", "\r\n")).text, text);
  assert.equal(repairDuplicates(text.replaceAll("\n", "\r\n")).text, text);
});

test("a second mark is text to every writer", () => {
  let n = 0;
  const { text } = stamp(`${MARK}${MARK}\`\`\`\n\nMore.\n`, { newId: () => `n${n++}` });
  assert.ok(text.startsWith(`${MARK}${MARK}\`\`\`\n<!-- stay:n0 `));
  const blocks = parseDocument(text);
  assert.deepEqual(blocks.map((b) => b.content), [`${MARK}\`\`\``, "More."]);
  assert.equal(blocks[0].markers[0].hash, bodyHash(`${MARK}\`\`\``, 12));
  assert.equal(restamp(text).text, text);
  assert.equal(repairDuplicates(text).text, text);
});
