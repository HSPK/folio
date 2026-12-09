import { changedRange, parseBody } from "./markdown.ts";
import { normalizeSerializedBody } from "./roundtrip.ts";
import type { Node as ProseNode } from "@milkdown/prose/model";
import type { Transaction } from "@milkdown/prose/state";
import type { Root } from "mdast";
import type { Processor } from "unified";
import type { CachedBody, ProseNodeJSON, TextSelectionRange } from "./types/editor.ts";
import { markdownChildren, type MarkdownNode } from "./types/markdown.ts";
import { childFragment } from "./prose-content.ts";
import { writingTree } from "./writing-gaps.ts";

// Other block types can depend on document-level serialization context.
const independentBlock = (node: ProseNode) => ["paragraph", "heading", "image_block"].includes(node.type.name);
const listBlock = (node: ProseNode | null | undefined) =>
  node?.type.name === "bullet_list" || node?.type.name === "ordered_list";
// Typing inside an existing fenced block, quote or table changes only that block's text. The same holds
// for a list unless it touches another list, where the serializer alternates markers to keep the two
// apart. Creating, removing or converting such a block still takes the full pass.
const editedInPlace = (previous: ProseNode, next: ProseNode, index: number) => {
  const node = next.child(index);
  if (previous.child(index).type !== node.type) return false;
  if (["code_block", "blockquote", "table"].includes(node.type.name)) return true;
  return listBlock(node) && !listBlock(next.maybeChild(index - 1)) && !listBlock(next.maybeChild(index + 1));
};

export function createBodyCache() {
  // Keep only pure parse/proof data; node weights include their source positions.
  const entries = new Map<string, { value: CachedBody; weight: number }>();
  const limit = 16 * 1024 * 1024;
  let weight = 0;
  const accepts = (source: string) => source.length <= 512 * 1024;
  const treeWeight = (tree: Root | ProseNodeJSON, nodeSize = 256) => {
    const pending: (MarkdownNode | ProseNodeJSON)[] = [tree];
    let bytes = 0;
    for (let node = pending.pop(); node; node = pending.pop()) {
      bytes += nodeSize;
      if (bytes > limit) break;
      const children = "children" in node ? node.children : "content" in node ? node.content : undefined;
      if (Array.isArray(children)) for (const child of children) pending.push(child);
    }
    return bytes;
  };
  const remove = (source: string) => {
    const entry = entries.get(source);
    if (!entry) return;
    weight -= entry.weight;
    entries.delete(source);
  };
  return {
    accepts,
    get(source: string) {
      const entry = entries.get(source);
      if (!entry) return null;
      entries.delete(source);
      entries.set(source, entry);
      return entry.value;
    },
    set(source: string, value: CachedBody) {
      remove(source);
      if (!accepts(source)) return;
      const size =
        2 * (source.length + value.serialized.length + value.model.length) +
        treeWeight(value.tree) +
        (value.serializedTree === value.tree ? 0 : treeWeight(value.serializedTree)) +
        treeWeight(value.documentJSON, 128);
      if (size > limit) return;
      entries.set(source, { value, weight: size });
      weight += size;
      while (entries.size > 4 || weight > limit) {
        const oldest = entries.keys().next();
        if (oldest.done) throw new Error("The body cache lost its oldest entry.");
        remove(oldest.value);
      }
    },
    clear() {
      entries.clear();
      weight = 0;
    },
  };
}

export function reuseParsedBody({ source, tree }: { source: string; tree: Root }) {
  return function (this: Processor) {
    const parse = this.parser;
    if (!parse) throw new Error("The Markdown parser must be configured before its body cache.");
    // Remark transforms mutate their tree; retain the original source positions.
    this.parser = (text, file) => (text === source ? structuredClone(tree) : parse.call(this, text, file));
  };
}

export function serializedBodyTree({ source, tree, serialized }: { source: string; tree: Root; serialized: string }) {
  if (source === serialized) return tree;
  const body = source.replace(/\n+$/, "");
  const end = tree.children.at(-1)?.position?.end.offset;
  // Newlines inside a literal code/HTML node must still pass the full proof.
  if (
    body === serialized.replace(/\n+$/, "") &&
    (!tree.children.length || (typeof end === "number" && Number.isInteger(end) && end <= body.length))
  )
    return tree;
  return parseBody(serialized);
}

const containsDefinition = (node: MarkdownNode): boolean =>
  node.type === "definition" || markdownChildren(node).some(containsDefinition);

function blockRanges(document: ProseNode, tree: Root, source: string) {
  if (tree.children.length !== document.childCount) return null;
  if (source.includes("]:") && containsDefinition(tree)) return null;
  const ranges: TextSelectionRange[] = [];
  for (let index = 0; index < document.childCount; index += 1) {
    const block = tree.children[index];
    const node = document.child(index);
    const type = node.type.name;
    const wrappedHtml =
      block.type === "html" &&
      type === "paragraph" &&
      node.childCount === 1 &&
      node.firstChild?.type.name === "html" &&
      node.firstChild.attrs.value === block.value;
    if (independentBlock(node) && block.type !== (type === "image_block" ? "imageBlock" : type) && !wrappedHtml)
      return null;
    const from = block.position?.start.offset;
    const to = block.position?.end.offset;
    if (typeof from !== "number" || typeof to !== "number" || !Number.isInteger(from) || !Number.isInteger(to))
      return null;
    if (from < (ranges.at(-1)?.to ?? 0) || to < from || to > source.length) return null;
    ranges.push({ from, to });
  }
  return ranges;
}

// A deliberately small Markdown language: one unindented, nonempty line of
// prose, with no possible inline delimiters, escapes, references or HTML. Of
// the remaining punctuation, "." can start a GFM www link or an ordered list.
const plainLine = (text: string) =>
  text.length <= 4096 &&
  /^[\p{L}\p{N}\p{Extended_Pictographic}][\p{L}\p{M}\p{N}\p{Extended_Pictographic} ,.!?:;'’。，！？；：、-]*$/u.test(
    text,
  ) &&
  !text.endsWith(" ") &&
  !/www\.|^\d+\.(?: |$)/i.test(text);

function plainBlock(node: ProseNode, source: string, range: TextSelectionRange) {
  const { from, to } = range;
  const text = node.firstChild;
  return (
    node.type.name === "paragraph" &&
    node.childCount === 1 &&
    text?.isText === true &&
    !text.marks.length &&
    text.text?.length === to - from &&
    plainLine(text.text) &&
    source.startsWith(text.text, from) &&
    (from === 0 || source.endsWith("\n\n", from)) &&
    (to === source.length || source.startsWith("\n\n", to) || (to === source.length - 1 && source[to] === "\n"))
  );
}

function rangeIndex(ranges: TextSelectionRange[], offset: number) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].to < offset) low = middle + 1;
    else high = middle;
  }
  return low < ranges.length && ranges[low].from <= offset ? low : -1;
}

function shiftTail(ranges: TextSelectionRange[], from: number, delta: number) {
  // Don't rebuild tens of thousands of untouched ranges on each keystroke.
  if (delta)
    for (let i = from; i < ranges.length; ++i) {
      ranges[i].from += delta;
      ranges[i].to += delta;
    }
}

export function createBodySerializer({
  document,
  source,
  tree = parseBody(source),
  serialize_fn,
}: {
  document: ProseNode;
  source: string;
  tree?: Root;
  serialize_fn: (document: ProseNode) => string;
}) {
  let previous: ProseNode;
  let current: string;
  let ranges: TextSelectionRange[] | null;
  let proven = false;
  // reset is only called with a whole-document proof (initial load, history
  // baseline or full remote parse). Unprojected empty paragraphs need that
  // full remote path once before we may reuse their model.
  const reset = (document: ProseNode, source: string, tree = parseBody(source)) => {
    previous = document;
    current = source;
    ranges = blockRanges(document, tree, source);
    proven = !!ranges && writingTree(tree, source) === tree;
  };
  const plainAt = (doc: ProseNode, source: string, offset: number) => {
    if (!proven || !ranges || previous !== doc || source !== current) return null;
    const index = rangeIndex(ranges, offset);
    if (index < 0 || !plainBlock(doc.child(index), source, ranges[index])) return null;
    const range = ranges[index];
    return { index, range, base: doc.resolve(0).posAtIndex(index) + 1 - range.from };
  };
  reset(document, source, tree);
  return {
    reset,
    /** Where one top-level block sits in `source`, when that is the text this serializer last produced. */
    blockRange(document: ProseNode, source: string, index: number) {
      return ranges && document === previous && source === current ? (ranges[index] ?? null) : null;
    },
    plainPosition(document: ProseNode, source: string, offset: number) {
      const block = plainAt(document, source, offset);
      return block ? block.base + offset : null;
    },
    // Both sides must be the same isolated paragraph of literal, unmarked
    // text. The common prefix/suffix prove every other source byte unchanged.
    // Advance the serializer *with* the transaction, before dispatch callbacks.
    applyPlainRemote(tr: Transaction, source: string, next: string) {
      if (!proven || !ranges || tr.doc !== previous || current !== source) return false;
      const { fromA, toA, toB } = changedRange(source, next);
      const block = plainAt(previous, source, fromA);
      if (!block) return false;
      const { index, range, base } = block;
      const delta = next.length - source.length;
      if (toA > range.to || !plainLine(next.slice(range.from, range.to + delta))) return false;
      // Replacing half of a shared surrogate pair is not a valid text step.
      if (/[\uDC00-\uDFFF]/.test(source[fromA] ?? "") || /[\uDC00-\uDFFF]/.test(source[toA] ?? "")) return false;
      const text = next.slice(fromA, toB);
      if (text) tr.replaceWith(base + fromA, base + toA, previous.type.schema.text(text));
      else tr.delete(base + fromA, base + toA);
      previous = tr.doc;
      current = next;
      range.to += delta;
      shiftTail(ranges, index + 1, delta);
      return true;
    },
    serialize(next: ProseNode) {
      if (next === previous) return current;
      let from = 0;
      let endA = previous.childCount;
      let endB = next.childCount;
      while (from < Math.min(endA, endB) && previous.child(from) === next.child(from)) from += 1;
      while (endA > from && endB > from && previous.child(endA - 1) === next.child(endB - 1)) {
        endA -= 1;
        endB -= 1;
      }
      const isolated =
        ranges &&
        from < endA &&
        from < endB &&
        ((Array.from({ length: endA - from }, (_, index) => previous.child(from + index)).every(independentBlock) &&
          Array.from({ length: endB - from }, (_, index) => next.child(from + index)).every(independentBlock)) ||
          (endA === endB &&
            Array.from({ length: endB - from }, (_, index) => from + index).every(
              (index) =>
                (independentBlock(previous.child(index)) && independentBlock(next.child(index))) ||
                editedInPlace(previous, next, index),
            )));
      // Original (not just canonical) Markdown may rely on lazy continuations,
      // indentation, or a single newline at a block boundary. Don't splice there.
      if (
        isolated &&
        ranges &&
        (ranges[from].from === 0 || current.endsWith("\n\n", ranges[from].from)) &&
        (ranges[endA - 1].to === current.length ||
          current.startsWith("\n\n", ranges[endA - 1].to) ||
          (endA === previous.childCount && /^\r?\n?$/.test(current.slice(ranges[endA - 1].to))))
      ) {
        const fragment = next.copy(childFragment(next, from, endB));
        const replacement = normalizeSerializedBody(serialize_fn(fragment), fragment).replace(/\n+$/, "");
        const local = blockRanges(fragment, parseBody(replacement), replacement);
        if (local) {
          const start = ranges[from].from;
          const end = ranges[endA - 1].to;
          const delta = replacement.length - (end - start);
          // A successful serialization alone is not a proof that reparsing
          // recreates the model. Only carry the proof through the same narrow
          // literal substitution used for remote text.
          proven =
            proven &&
            endA === from + 1 &&
            endB === endA &&
            previous.sameMarkup(next) &&
            previous.child(from).sameMarkup(next.child(from)) &&
            plainBlock(previous.child(from), current, ranges[from]) &&
            plainBlock(next.child(from), replacement, { from: 0, to: replacement.length });
          current = current.slice(0, start) + replacement + current.slice(end);
          shiftTail(ranges, endA, delta);
          ranges.splice(
            from,
            endA - from,
            ...local.map((range) => ({ from: range.from + start, to: range.to + start })),
          );
          previous = next;
          return current;
        }
      }
      const serialized = normalizeSerializedBody(serialize_fn(next), next);
      previous = next;
      current = serialized;
      ranges = blockRanges(next, parseBody(serialized), serialized);
      proven = false;
      return current;
    },
  };
}
