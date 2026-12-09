import * as Y from "yjs";
import { diffChars } from "diff";
import { EditorState, Transaction } from "@codemirror/state";
import { redoDepth, undoDepth } from "@codemirror/commands";
import { historyTransaction, type HistoryCommand } from "./markdown-history.ts";
import type { ChangedRange, SourceChanges, TextSelectionRange } from "./types/editor.ts";

export interface RelativeSelection {
  anchor: number[];
  head: number[];
}

export { mergeUpdates as mergeSharedUpdates } from "yjs";

function changedRanges(event: Y.YTextEvent) {
  const ranges: ChangedRange[] = [];
  let a = 0,
    b = 0;
  for (const change of event.delta) {
    if (change.retain) {
      a += change.retain;
      b += change.retain;
    } else {
      const previous = ranges.at(-1);
      const adjacent = previous?.toA === a && previous.toB === b;
      const fromA = a,
        fromB = b;
      a += change.delete ?? 0;
      b += typeof change.insert === "string" ? change.insert.length : 0;
      if (adjacent) {
        previous.toA = a;
        previous.toB = b;
      } else ranges.push({ fromA, toA: a, fromB, toB: b });
    }
  }
  return ranges;
}

// Only use a surface transaction if its unchanged spans still describe this replica.
// IME, recovery and normalized input can legitimately have a different baseline.
function matchesChanges(before: string, after: string, changes: SourceChanges) {
  if (changes.beforeLength !== before.length || changes.afterLength !== after.length) return false;
  let a = 0,
    b = 0;
  const splitsPair = (s: string, i: number) => i > 0 && i < s.length && /[\uDC00-\uDFFF]/.test(s[i]);
  for (const { fromA, toA, fromB, toB } of changes.ranges) {
    if (
      fromA < a ||
      fromB < b ||
      toA < fromA ||
      toB < fromB ||
      toA > before.length ||
      toB > after.length ||
      fromA - a !== fromB - b ||
      before.slice(a, fromA) !== after.slice(b, fromB) ||
      splitsPair(before, fromA) ||
      splitsPair(before, toA) ||
      splitsPair(after, fromB) ||
      splitsPair(after, toB)
    )
      return false;
    a = toA;
    b = toB;
  }
  return before.slice(a) === after.slice(b);
}

export function createSharedText(onUpdate: (update: Uint8Array) => void) {
  const doc = new Y.Doc();
  const text = doc.getText("markdown");
  const local = {};
  const handoff = {};
  const undo = new Y.UndoManager(text, { trackedOrigins: new Set([local]), captureTimeout: 500 });
  let prior: EditorState | null = null;
  let priorRedos = 0;
  let cached: string | null = null;
  const valueOfText = () => (cached ??= text.toString());
  text.observe((event) => {
    cached = null;
    if (!prior || event.transaction.origin === handoff) return;
    // Map the solo inverses through the actual CRDT deltas (not a string diff: identical
    // characters can have different owners). Neither peer edits nor room undo enter this stack.
    let offset = 0;
    const changes = [];
    for (const part of event.delta) {
      if (part.retain) offset += part.retain;
      else if (part.delete) {
        changes.push({ from: offset, to: offset + part.delete });
        offset += part.delete;
      } else if (typeof part.insert === "string") changes.push({ from: offset, insert: part.insert });
    }
    prior = prior.update({ changes, annotations: Transaction.addToHistory.of(false) }).state;
    if (event.transaction.origin === local) priorRedos = 0;
  });
  const replayPrior = (kind: HistoryCommand) => {
    const tr = prior && historyTransaction(prior, kind);
    if (!tr) return false;
    prior = tr.state;
    priorRedos += kind === "undo" ? 1 : -1;
    doc.transact(() => {
      tr.changes.iterChanges((fromA, toA, fromB, _toB, insert) => {
        if (toA > fromA) text.delete(fromB, toA - fromA);
        if (insert.length) text.insert(fromB, insert.toString());
      });
    }, handoff);
    return true;
  };
  doc.on("update", (update, origin) => {
    if (origin === local || origin === undo || origin === handoff) onUpdate(update);
  });
  const absolute = (bytes: number[]) => {
    if (!Array.isArray(bytes) || bytes.length > 256) return null;
    const position = Y.createAbsolutePositionFromRelativePosition(
      Y.decodeRelativePosition(Uint8Array.from(bytes)),
      doc,
    );
    return position?.type === text ? position.index : null;
  };
  return {
    get value() {
      return valueOfText();
    },
    replace(value: string, caret?: number, changeset?: SourceChanges) {
      const previous = valueOfText();
      if (previous === value) return;
      if (changeset && text.length === previous.length && matchesChanges(previous, value, changeset)) {
        doc.transact(() => {
          for (const { fromA, toA, fromB, toB } of changeset.ranges) {
            if (toA > fromA) text.delete(fromB, toA - fromA);
            if (toB > fromB) text.insert(fromB, value.slice(fromB, toB));
          }
        }, local);
        return;
      }
      let start = 0;
      let a = previous.length;
      let b = value.length;
      // Equal characters on either side of the edit are distinct CRDT items.
      // Prefer the writer's actual boundary when it explains the entire splice.
      const delta = b - a;
      const at = caret === undefined ? -1 : caret - Math.max(0, delta);
      if (
        delta &&
        at >= 0 &&
        at <= Math.min(a, b) &&
        previous.slice(0, at) === value.slice(0, at) &&
        previous.slice(at - Math.min(0, delta)) === value.slice(at + Math.max(0, delta))
      ) {
        start = at;
        a = at - Math.min(0, delta);
        b = at + Math.max(0, delta);
      } else {
        while (start < a && start < b && previous.charCodeAt(start) === value.charCodeAt(start)) start++;
        while (a > start && b > start && previous.charCodeAt(a - 1) === value.charCodeAt(b - 1)) {
          a--;
          b--;
        }
      }
      // Y.Text offsets are UTF-16, but its items cannot be split inside a surrogate pair.
      if (start && /[\uD800-\uDBFF]/.test(previous[start - 1])) start--;
      if (a < previous.length && /[\uDC00-\uDFFF]/.test(previous[a])) {
        a++;
        b++;
      }
      const insert = value.slice(start, b);
      const changes = a > start && insert ? diffChars(previous.slice(start, a), insert, { timeout: 200 }) : [];
      if (!changes) throw new Error("Edit too large to merge");
      doc.transact(() => {
        if (!changes.length) {
          if (a > start) text.delete(start, a - start);
          if (insert) text.insert(start, insert);
          return;
        }
        let index = start;
        for (const change of changes) {
          if (change.added) text.insert(index, change.value);
          else if (change.removed) text.delete(index, change.value.length);
          if (!change.removed) index += change.value.length;
        }
      }, local);
    },
    apply(update: Uint8Array) {
      Y.applyUpdate(doc, update, "remote");
    },
    applyWithChanges(update: Uint8Array) {
      const before = valueOfText();
      const plain = text.length === before.length;
      const deltas: ChangedRange[][] = [];
      const capture = (event: Y.YTextEvent) => deltas.push(changedRanges(event));
      text.observe(capture);
      try {
        Y.applyUpdate(doc, update, "remote");
        // Multiple transactions have different coordinate spaces. Embedded
        // items also occupy Y.Text offsets without appearing in its string.
        return plain && deltas.length === 1 && text.length === valueOfText().length
          ? { before, ranges: deltas[0] }
          : null;
      } finally {
        text.unobserve(capture);
      }
    },
    snapshot() {
      return Y.encodeStateAsUpdate(doc);
    },
    changesSince(update: Uint8Array) {
      return Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(update));
    },
    relative(selection: TextSelectionRange | null) {
      if (!selection) return null;
      const position = (index: number, assoc: number) =>
        Array.from(
          Y.encodeRelativePosition(
            Y.createRelativePositionFromTypeIndex(text, Math.max(0, Math.min(text.length, index)), assoc),
          ),
        );
      // Stay after one's own preceding character, not after future peer typing.
      // For a range, bind both ends to the selected text, in either direction.
      const anchor = position(selection.from, selection.from < selection.to ? 0 : -1);
      return {
        anchor,
        head: selection.from === selection.to ? anchor : position(selection.to, selection.to < selection.from ? 0 : -1),
      };
    },
    resolve(cursor: RelativeSelection | null) {
      if (!cursor) return null;
      const from = absolute(cursor.anchor);
      const to = absolute(cursor.head);
      return from === null || to === null ? null : { from, to };
    },
    adoptSoloHistory(state: EditorState | null) {
      if (!state || (!undoDepth(state) && !redoDepth(state)) || state.doc.toString() !== text.toString()) return;
      // Only the server's untouched, single-insert seed proves which characters the solo
      // offsets referred to. A previously edited room can even have identical visible text.
      const clocks = [...Y.decodeStateVector(Y.encodeStateVector(doc)).values()];
      if (clocks.length > 1 || (clocks[0] ?? 0) !== text.length) return;
      prior = state;
      priorRedos = redoDepth(state);
    },
    undo() {
      undo.stopCapturing();
      if (!undo.undo()) replayPrior("undo");
    },
    isolateHistory() {
      undo.stopCapturing();
    },
    watchRemoteImageEdits(notify: (ranges: ChangedRange[], next: string) => void) {
      const observe = (event: Y.YTextEvent) => {
        if (
          event.transaction.origin !== "remote" &&
          event.transaction.origin !== undo &&
          event.transaction.origin !== handoff
        )
          return;
        notify(changedRanges(event), valueOfText());
      };
      text.observe(observe);
      return () => text.unobserve(observe);
    },
    redo() {
      undo.stopCapturing();
      if (!priorRedos || !replayPrior("redo")) undo.redo();
    },
    destroy() {
      undo.destroy();
      doc.destroy();
    },
  };
}
