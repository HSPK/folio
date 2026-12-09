import test from "node:test";
import assert from "node:assert/strict";
import { createSharedText } from "../src/shared-text.ts";
import { EditorState } from "@codemirror/state";
import { history } from "@codemirror/commands";
import { historyTransaction, liveTransaction, markdownHistory } from "../src/markdown-history.ts";

test("viewport edits retain exact CRDT boundaries in repeated text, including disjoint changes and undo", () => {
  const updates: Uint8Array[] = [];
  const writer = createSharedText((update) => updates.push(update));
  const reader = createSharedText(() => {});
  try {
    writer.replace("😀aaaa");
    reader.apply(updates.shift()!);
    const cursor = reader.relative({ from: 4, to: 4 });
    const ranges = [
      { fromA: 2, toA: 2, fromB: 2, toB: 3 },
      { fromA: 6, toA: 6, fromB: 7, toB: 8 },
    ];
    writer.isolateHistory();
    writer.replace("😀aaaaaa", undefined, { beforeLength: 6, afterLength: 8, ranges });
    const packet = updates.shift()!;
    assert.deepEqual(reader.applyWithChanges(packet), { before: "😀aaaa", ranges });
    assert.equal(reader.applyWithChanges(packet), null);
    assert.deepEqual(reader.resolve(cursor), { from: 5, to: 5 });
    writer.undo();
    reader.apply(updates.shift()!);
    assert.equal(reader.value, "😀aaaa");
    assert.deepEqual(reader.resolve(cursor), { from: 4, to: 4 });
  } finally {
    writer.destroy();
    reader.destroy();
  }
});

test("a stale or surrogate-splitting surface transaction falls back to the replica diff", () => {
  const writer = createSharedText(() => {});
  try {
    writer.replace("😀AB");
    writer.replace("😁AB", undefined, {
      beforeLength: 4,
      afterLength: 4,
      ranges: [{ fromA: 1, toA: 2, fromB: 1, toB: 2 }],
    });
    assert.equal(writer.value, "😁AB");
    writer.replace("😁AC", undefined, {
      beforeLength: 4,
      afterLength: 4,
      ranges: [{ fromA: 2, toA: 3, fromB: 2, toB: 3 }],
    });
    assert.equal(writer.value, "😁AC");
  } finally {
    writer.destroy();
  }
});

test("a continued Live typing group remains separate from adjacent Source typing", () => {
  let state = EditorState.create({ doc: "A", extensions: [history()] });
  state = liveTransaction(state, "A", "AB", "group").state;
  state = liveTransaction(state, "AB", "ABC", "continue").state;
  state = state.update({ changes: { from: 3, insert: "D" }, userEvent: "input.type" }).state;
  const sourceUndo = historyTransaction(state, "undo");
  assert.equal(sourceUndo?.newDoc.toString(), "ABC");
  assert.equal(historyTransaction(sourceUndo!.state, "undo")?.newDoc.toString(), "A");
});

test("handoff replays room then solo edits in order, rebasing through a peer's identical insertion", () => {
  const solo = EditorState.create({ doc: "[]", extensions: [history()] }).update({
    changes: { from: 1, insert: "aaa" },
  }).state;
  const seed = createSharedText(() => {});
  const alice = createSharedText((update) => bob.apply(update));
  const bob = createSharedText((update) => alice.apply(update));
  try {
    seed.replace("[aaa]");
    alice.apply(seed.snapshot());
    bob.apply(seed.snapshot());
    alice.adoptSoloHistory(markdownHistory(solo));
    bob.replace("[aaXa]");
    bob.replace("[aaaa]");
    alice.replace("[aaaa]!");
    alice.undo();
    assert.equal(alice.value, "[aaaa]");
    alice.undo();
    assert.equal(bob.value, "[a]");
    alice.undo(); // nothing else by Alice
    assert.equal(bob.value, "[a]");
    alice.redo();
    assert.equal(bob.value, "[aaaa]");
    alice.redo();
    assert.equal(bob.value, "[aaaa]!");
    bob.undo(); // only Bob can remove the retained fourth 'a'
    assert.equal(alice.value, "[aaa]!");
  } finally {
    seed.destroy();
    alice.destroy();
    bob.destroy();
  }
});

test("handoff declines equal-looking text from a previously edited room", () => {
  const solo = EditorState.create({ doc: "", extensions: [history()] }).update({
    changes: { from: 0, insert: "a" },
  }).state;
  const seed = createSharedText(() => {});
  const alice = createSharedText(() => {});
  try {
    seed.replace("a");
    seed.replace("");
    seed.replace("a");
    alice.apply(seed.snapshot());
    alice.adoptSoloHistory(solo);
    alice.undo();
    assert.equal(alice.value, "a");
  } finally {
    seed.destroy();
    alice.destroy();
  }
});

test("narrow replacements preserve emoji boundaries and concurrent edits between separate changes", () => {
  const seed = createSharedText(() => {});
  const a: Uint8Array[] = [];
  const b: Uint8Array[] = [];
  const alice = createSharedText((update) => a.push(update));
  const bob = createSharedText((update) => b.push(update));
  try {
    seed.replace("😀 start | 中 | end 😀");
    alice.apply(seed.snapshot());
    bob.apply(seed.snapshot());
    alice.replace("😁 start | 中 | end 🈀");
    bob.replace("😀 start | 中文 | end 😀");
    a.forEach(bob.apply);
    b.forEach(alice.apply);
    assert.equal(alice.value, "😁 start | 中文 | end 🈀");
    assert.equal(bob.value, alice.value);
    alice.undo();
    assert.equal(alice.value, "😀 start | 中文 | end 😀");
    alice.replace("𓈀 start | 中文 | end 😀");
    assert.equal(alice.value, "𓈀 start | 中文 | end 😀");
  } finally {
    seed.destroy();
    alice.destroy();
    bob.destroy();
  }
});

test("shared Markdown merges independent edits with local-only undo and stable Unicode cursors", () => {
  const seed = createSharedText(() => {});
  const aliceUpdates: Uint8Array<ArrayBufferLike>[] = [];
  const bobUpdates: Uint8Array<ArrayBufferLike>[] = [];
  const alice = createSharedText((update) => aliceUpdates.push(update));
  const bob = createSharedText((update) => bobUpdates.push(update));
  try {
    seed.replace("---\ntitle: Shared\n---\n\n# 中文😀\n\nAlpha\n\nBeta\n");
    alice.apply(seed.snapshot());
    bob.apply(seed.snapshot());
    const cursor = bob.relative({ from: bob.value.indexOf("Beta"), to: bob.value.indexOf("Beta") });
    alice.replace(alice.value.replace("Alpha", "**Alpha**"));
    bob.replace(bob.value.replace("Beta", "Beta $x^2$"));
    for (const update of aliceUpdates.splice(0)) bob.apply(update);
    for (const update of bobUpdates.splice(0)) alice.apply(update);
    assert.equal(alice.value, bob.value);
    assert.match(alice.value, /\*\*Alpha\*\*[\s\S]*Beta \$x\^2\$/);
    const resolved = bob.resolve(cursor);
    assert.ok(resolved);
    assert.equal(resolved.to, bob.value.indexOf("Beta"));
    alice.undo();
    for (const update of aliceUpdates.splice(0)) bob.apply(update);
    assert.match(bob.value, /Alpha\n\nBeta \$x\^2\$/);
    alice.redo();
    for (const update of aliceUpdates.splice(0)) bob.apply(update);
    assert.equal(alice.value, bob.value);
    assert.match(bob.value, /\*\*Alpha\*\*/);
  } finally {
    seed.destroy();
    alice.destroy();
    bob.destroy();
  }
});

test("backward selections exclude peer insertions at either boundary, even in identical text", () => {
  const peer = createSharedText(() => {});
  const local = createSharedText((update) => peer.apply(update));
  try {
    local.replace("😀aaaa");
    const selection = peer.relative({ from: 6, to: 4 });
    const eof = peer.relative({ from: 6, to: 6 });
    const start = peer.relative({ from: 0, to: 0 });
    local.replace("😀aaaaa", 5);
    local.replace("😀aaaaa!", 8);
    local.replace("x😀aaaaa!", 1);
    assert.deepEqual(peer.resolve(selection), { from: 8, to: 6 });
    assert.deepEqual(peer.resolve(eof), { from: 8, to: 8 });
    assert.deepEqual(peer.resolve(start), { from: 0, to: 0 });
    local.replace("x😀aaaa!", 3);
    assert.deepEqual(peer.resolve(selection), { from: 7, to: 5 });
  } finally {
    local.destroy();
    peer.destroy();
  }
});
