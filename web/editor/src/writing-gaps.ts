import { Fragment, type Node as ProseNode } from "@milkdown/prose/model";
import type { Root } from "mdast";

const maxBlankParagraphsPerGap = 64;

// Markdown parsers discard empty paragraphs. In an editor the gap left by
// Enter is a real insertion point, including at the end of the document.
export function writingTree(tree: Root, source: string) {
  if (tree.children.length && !source.startsWith("\n\n") && !source.endsWith("\n\n") && !source.includes("\n\n\n\n"))
    return tree;
  const children: Root["children"] = [];
  let end = 0;
  let line = 1;
  for (let i = 0; i <= tree.children.length; i++) {
    const node = tree.children[i];
    const start = node?.position?.start.offset ?? source.length;
    const first = end + (i ? 2 : 0);
    const last = start - (node ? 2 : 0);
    if (first <= last && /^\n*$/.test(source.slice(end, start))) {
      // Do not turn pasted whitespace into an unbounded number of DOM nodes.
      for (let at = first; at <= last && at < first + 2 * maxBlankParagraphsPerGap; at += 2) {
        const point = { line: line + at - end, column: 1, offset: at };
        children.push({ type: "paragraph", children: [], position: { start: point, end: point } });
      }
    }
    if (node) {
      children.push(node);
      end = node.position?.end.offset ?? start;
      line = node.position?.end.line ?? line;
    }
  }
  return children.length === tree.children.length ? tree : { ...tree, children };
}

export function projectWritingGaps(doc: ProseNode, tree: Root, source: string) {
  if (doc.childCount !== tree.children.length && tree.children.length) return { doc, tree };
  const spaced = writingTree(tree, source);
  if (spaced === tree) return { doc, tree };
  let index = 0;
  const blocks = spaced.children.map((block) =>
    block === tree.children[index] ? doc.child(index++) : doc.type.schema.nodes.paragraph.create(),
  );
  return { doc: doc.copy(Fragment.fromArray(blocks)), tree: spaced };
}
