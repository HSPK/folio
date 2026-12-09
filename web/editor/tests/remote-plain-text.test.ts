import test from "node:test";
import assert from "node:assert/strict";
import { Schema, type Node } from "@milkdown/prose/model";
import { EditorState, TextSelection } from "@milkdown/prose/state";
import { history, undo } from "@milkdown/prose/history";
import { createBodySerializer } from "../src/body-serialization.ts";
import { documentOffset, parseBody, sourcePositionMap } from "../src/markdown.ts";
import { projectWritingGaps } from "../src/writing-gaps.ts";
import { sessionDocumentOffset, sessionPositionMap } from "../src/editor-session.ts";
import { splitFrontMatter } from "../src/editor-helpers.ts";
import type { EditorSession } from "../src/types/editor.ts";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    heading: { content: "text*", group: "block" },
    paragraph: { content: "text*", group: "block" },
    text: { group: "inline" },
  },
  marks: { strong: {} },
});
const p = (text: string) => schema.node("paragraph", null, text ? schema.text(text) : []);
const doc = (...blocks: Node[]) => schema.node("doc", null, blocks);
const serializer = (document: Node, source: string) =>
  createBodySerializer({
    document,
    source,
    serialize_fn(block) {
      assert.equal(block.childCount, 1, "ordinary edits should never reserialize the rest of the note");
      return block.firstChild!.textContent + "\n";
    },
  });

test("interleaved remote and local steps preserve untouched spelling, mapped selection, offsets and local undo", () => {
  const heading = schema.node("heading", null, schema.text("Title"));
  const marked = schema.node("paragraph", null, schema.text("bold", [schema.mark("strong")]));
  const document = doc(heading, p("alpha:"), p("bravo:"), marked);
  const source = "#   Title  ###\n\nalpha:\n\nbravo:\n\n__bold__\n";
  const cache = serializer(document, source);
  const pos = cache.plainPosition(document, source, source.indexOf("bravo:") + 6)!;
  let state = EditorState.create({
    doc: document,
    selection: TextSelection.create(document, pos),
    plugins: [history()],
  });
  let text = source;
  const peer = (next: string) => {
    const tr = state.tr;
    assert.ok(cache.applyPlainRemote(tr, text, next));
    state = state.apply(tr.setMeta("addToHistory", false));
    text = next;
    assert.equal(cache.serialize(state.doc), text);
  };
  peer(text.replace("alpha:", "alpha:甲😀"));
  assert.equal(state.selection.from, pos + 3);
  state = state.apply(state.tr.insertText("local"));
  text = cache.serialize(state.doc);
  assert.equal(text, source.replace("alpha:", "alpha:甲😀").replace("bravo:", "bravo:local"));
  peer(text.replace("甲😀", "peer"));
  peer(text.replace("eer", ""));
  assert.ok(undo(state, (tr) => (state = state.apply(tr))));
  assert.equal(cache.serialize(state.doc), source.replace("alpha:", "alpha:p"));
  assert.equal(state.doc.firstChild, heading);
  assert.equal(state.doc.lastChild, marked);
  const current = cache.serialize(state.doc);
  const at = current.indexOf("bravo:");
  const full = sourcePositionMap(parseBody(current), current, state.doc);
  for (let offset = at; offset <= at + 6; offset++)
    assert.equal(cache.plainPosition(state.doc, current, offset), documentOffset(full, offset));
  assert.equal(cache.plainPosition(document, source, at), null);
});

test("ambiguous edits refuse the shortcut without advancing its baseline", () => {
  const source = "alpha\n\nbravo\n";
  const document = doc(p("alpha"), p("bravo"));
  const cache = serializer(document, source);
  const state = EditorState.create({ doc: document });
  for (const replacement of [
    "",
    " ",
    " ends",
    "ends ",
    "two\nlines",
    "# header",
    "1. list",
    "1.",
    "www.site.test",
    "Hi x@y.test",
    "<br />",
    "**bold**",
    "[ref]: URL",
    "![[wiki]]",
    "$x$",
    "&copy;",
    "::: warning",
  ]) {
    const tr = state.tr;
    assert.equal(cache.applyPlainRemote(tr, source, source.replace("alpha", replacement)), false, replacement);
    assert.equal(tr.doc, document);
  }
  assert.equal(cache.applyPlainRemote(state.tr, source, "alpha1\n\nbravo2\n"), false);
  assert.equal(cache.serialize(document), source);
  assert.ok(cache.applyPlainRemote(state.tr, source, "中文 42, really?! 😃\n\nbravo\n"));
});

test("unproved local Markdown, multiline boundaries and missing writing gaps require the full projection", () => {
  const document = doc(p("alpha"), p("bravo"));
  const source = "alpha\n\nbravo\n";
  const state = EditorState.create({ doc: document });
  const cache = serializer(document, source);
  const local = state.apply(state.tr.insertText("**x**", 2));
  const unproved = cache.serialize(local.doc);
  assert.equal(cache.applyPlainRemote(local.tr, unproved, unproved.replace("bravo", "bravo2")), false);
  const spaced = "alpha\n\n\n\nbravo\n";
  const gaps = serializer(document, spaced);
  assert.equal(gaps.applyPlainRemote(state.tr, spaced, spaced.replace("bravo", "bravo2")), false);
  const projected = projectWritingGaps(document, parseBody(spaced), spaced);
  gaps.reset(projected.doc, spaced, projected.tree);
  const tr = EditorState.create({ doc: projected.doc }).tr;
  assert.ok(gaps.applyPlainRemote(tr, spaced, spaced.replace("bravo", "bravo2")));
  assert.equal(tr.doc.child(1), projected.doc.child(1));
  assert.equal(tr.doc.child(1).content.size, 0);

  const multiline = "alpha\nsecond line\n\nbravo\n";
  const lines = doc(p("alpha\nsecond line"), p("bravo"));
  assert.equal(
    serializer(lines, multiline).applyPlainRemote(
      EditorState.create({ doc: lines }).tr,
      multiline,
      multiline.replace("line", "lines"),
    ),
    false,
  );
});

test("plain cursor lookups skip stale whole-body caches; a later marked lookup rebuilds them at shifted offsets", () => {
  const source = "alpha\n\nA __bold__ word\n";
  const marked = schema.node("paragraph", null, [
    schema.text("A "),
    schema.text("bold", [schema.mark("strong")]),
    schema.text(" word"),
  ]);
  const document = doc(p("alpha"), marked);
  const body = serializer(document, source);
  const session: EditorSession = {
    bodySource: source,
    bodyAst: parseBody(source),
    bodyAstSource: source,
    bodySerializer: body,
    ticket: 1,
    parts: splitFrontMatter(source),
    originalBody: source,
    path: "",
    outlineSignature: "",
    ready: false,
    view: null,
    editor: null,
    scrollbars: [],
  };
  const view = { state: EditorState.create({ doc: document }) };
  const originalMap = sessionPositionMap(session, view);
  const next = source.replace("alpha", "alpha😀");
  const tr = view.state.tr;
  assert.ok(body.applyPlainRemote(tr, source, next));
  view.state = view.state.apply(tr);
  session.bodySource = next;
  assert.equal(sessionDocumentOffset(session, view, 7), 8);
  assert.equal(session.map, originalMap);
  assert.equal(session.bodyAstSource, source);
  const full = sourcePositionMap(parseBody(next), next, view.state.doc);
  const offset = next.indexOf("bold") + 2;
  assert.equal(sessionDocumentOffset(session, view, offset), documentOffset(full, offset));
  assert.deepEqual(session.map, full);
  assert.equal(session.bodyAstSource, next);
});
