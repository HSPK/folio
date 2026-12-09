import type { CursorRect } from "./types/editor.ts";

// Each hard line consumes at least one visual line. This is only an exclusion
// bound; soft wrapping, shaping and bidi resolution are always left to layout.
function prefixEnd(value: string, last: number, lines: number) {
  let start = 0;
  for (let i = 0; i < lines; i++) {
    const end = value.indexOf("\n", start);
    if (end < 0) return value.length;
    if (end >= last || i + 1 === lines) return end;
    start = end + 1;
  }
  return -1;
}

interface Block {
  element: HTMLDivElement;
  node: Text;
  value: string;
  start: number;
}

const targetBlocks = 64;

// Blocks end only at paragraph boundaries. Never split a long wrapped line:
// text after the caret can affect both its wrap and its visual order.
function createMirror(document: Document) {
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  Object.assign(mirror.style, {
    position: "fixed",
    left: "0",
    top: "0",
    height: "0",
    margin: "0",
    padding: "0",
    border: "0",
    boxSizing: "border-box",
    contain: "strict",
    overflow: "clip",
    visibility: "hidden",
    pointerEvents: "none",
  });
  const blocks: Block[] = [];
  let previous: string | null = null;
  function update(value: string) {
    if (value === previous) return;
    previous = value;
    let start = 0;
    let end = value.length;
    let head = 0;
    let tail = blocks.length;
    // Keep clean blocks (and their browser line layouts) on either side of
    // sparse edits, even when offsets or line counts change.
    // Repack occasionally if repeated tiny insertions fragmented the prefix.
    if (blocks.length <= targetBlocks * 2) {
      while (head < tail) {
        const text = blocks[head].value;
        const after = start + text.length;
        if (!value.startsWith(text, start) || (after !== value.length && value[after] !== "\n")) break;
        start = after + 1;
        head++;
      }
      while (tail > head) {
        const text = blocks[tail - 1].value;
        const before = end - text.length;
        if (before < start || !value.endsWith(text, end) || (before && value[before - 1] !== "\n")) break;
        end = before - 1;
        tail--;
      }
    }
    const anchor = blocks[tail]?.element ?? null;
    for (let i = head; i < tail; i++) blocks[i].element.remove();
    const changed: Block[] = [];
    const fragment = document.createDocumentFragment();
    const target = Math.max(32, Math.ceil(value.length / targetBlocks));
    while (start <= end) {
      const newline = start + target < end ? value.indexOf("\n", start + target) : -1;
      const to = newline >= 0 && newline < end ? newline : end;
      const text = value.slice(start, to);
      const element = document.createElement("div");
      element.style.unicodeBidi = "inherit";
      // pre-wrap otherwise drops the line box of a final empty line.
      const node = document.createTextNode(!text || text.endsWith("\n") ? text + "\u200b" : text);
      element.append(node);
      fragment.append(element);
      changed.push({ element, node, value: text, start });
      start = to + 1;
    }
    mirror.insertBefore(fragment, anchor);
    blocks.splice(head, tail - head, ...changed);
    for (let i = head + changed.length; i < blocks.length; i++) {
      const prior = blocks[i - 1];
      blocks[i].start = prior ? prior.start + prior.value.length + 1 : 0;
    }
  }
  function blockAt(position: number) {
    let lo = 0;
    let hi = blocks.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (blocks[mid].start <= position) lo = mid;
      else hi = mid;
    }
    return blocks[lo];
  }
  function destroy() {
    mirror.remove();
    mirror.replaceChildren();
    blocks.length = 0;
    previous = null;
  }
  return { mirror, update, blockAt, destroy };
}

const textProperties = [
  "direction",
  "unicode-bidi",
  "text-align",
  "text-indent",
  "text-transform",
  "text-rendering",
  "font-family",
  "font-size",
  "font-size-adjust",
  "font-style",
  "font-weight",
  "font-stretch",
  "font-variant",
  "font-kerning",
  "font-feature-settings",
  "font-variation-settings",
  "font-optical-sizing",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "tab-size",
  "word-break",
  "line-break",
  "hyphens",
  "padding-left",
  "padding-right",
];

export function createTextareaCaretGeometry(textarea: HTMLTextAreaElement) {
  const document = textarea.ownerDocument;
  const { mirror, update, blockAt, destroy } = createMirror(document);
  const range = document.createRange();
  let mirroredValue: string | null = null;
  let mirroredEnd = -1;
  const styles = new Map<string, string>();
  const set = (name: string, value: string) => {
    if (styles.get(name) === value) return;
    styles.set(name, value);
    mirror.style.setProperty(name, value);
  };
  function measure(positions: readonly number[], bounds: DOMRect, visibleOnly: boolean) {
    const result: (CursorRect | null)[] = new Array(positions.length).fill(null);
    if (!positions.length || !bounds.width || !bounds.height) return result;
    const style = getComputedStyle(textarea);
    const lineHeight = parseFloat(style.lineHeight);
    const top = bounds.top + textarea.clientTop + parseFloat(style.paddingTop) - textarea.scrollTop;
    const left = bounds.left + textarea.clientLeft - textarea.scrollLeft;
    const value = textarea.value;
    const offsets = positions.map((p) => Math.min(value.length, Math.max(0, p)));
    const last = offsets.reduce((a, b) => Math.max(a, b));
    // Round down to account for engines quantizing fractional line heights.
    const minimum = Math.floor(lineHeight);
    const budget = visibleOnly && minimum > 0 ? Math.max(1, Math.ceil((bounds.bottom - top) / minimum) + 1) : Infinity;
    const alreadyMirrored = value === mirroredValue && last <= mirroredEnd;
    const limit = alreadyMirrored || !visibleOnly ? value.length : prefixEnd(value, last, budget);
    const wanted = offsets.reduce((end, p) => (p <= limit ? Math.max(end, p) : end), -1);
    if (wanted < 0) return result;
    const lang = textarea.closest("[lang]")?.getAttribute("lang") ?? "";
    const width = textarea.clientWidth + bounds.width - textarea.offsetWidth;
    const properties = textProperties.map((name) => style.getPropertyValue(name));
    if (value !== mirroredValue || wanted > mirroredEnd) {
      const newline = value.indexOf("\n", wanted);
      mirroredEnd = newline < 0 ? value.length : newline;
      update(value.slice(0, mirroredEnd));
      mirroredValue = value;
    }
    if (mirror.lang !== lang) mirror.lang = lang;
    set("width", `${width}px`);
    set("white-space", textarea.wrap === "off" ? "pre" : "pre-wrap");
    set("overflow-wrap", textarea.wrap === "off" ? "normal" : "break-word");
    textProperties.forEach((name, i) => set(name, properties[i]));
    if (!mirror.isConnected) document.body.append(mirror);

    const measured = new Map<number, CursorRect | null>();
    const intersects = new Map<Block, boolean>();
    for (const [i, offset] of offsets.entries()) {
      if (offset > limit) continue;
      if (!measured.has(offset)) {
        const block = blockAt(offset);
        if (visibleOnly && !intersects.has(block)) {
          const box = block.element.getBoundingClientRect();
          intersects.set(block, top + box.bottom >= bounds.top && top + box.top <= bounds.bottom);
        }
        let rect: CursorRect | null = null;
        if (!visibleOnly || intersects.get(block)) {
          range.setStart(block.node, offset - block.start);
          range.collapse(true);
          const boxes = range.getClientRects();
          let caret = boxes[0];
          const downstream = boxes[boxes.length - 1];
          // A soft-wrap offset has two boxes. Prefer the start of the next
          // visual line, not the end of the preceding line.
          if (downstream && downstream.top >= caret.bottom) caret = downstream;
          if (!caret && range.startOffset < block.node.length) {
            // Some engines omit the collapsed box at an empty line or after
            // preserved spaces. Its newline (or final sentinel) has zero width.
            range.setEnd(block.node, range.startOffset + 1);
            caret = range.getClientRects()[0];
          }
          if (caret) {
            const x = left + caret.left;
            const y = top + caret.top;
            rect = { left: x, right: x, top: y, bottom: y + (lineHeight || caret.height) };
          }
        }
        measured.set(offset, rect);
      }
      result[i] = measured.get(offset)!;
    }
    return result;
  }
  return {
    measure,
    destroy() {
      destroy();
      mirroredValue = null;
      mirroredEnd = -1;
    },
  };
}
