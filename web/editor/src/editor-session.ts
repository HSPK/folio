import type { EditorSession, MetadataBody, ReadyEditorSession } from "./types/editor.ts";
import type { EditorView } from "@milkdown/prose/view";
import { Fragment, type Node as ProseNode } from "@milkdown/prose/model";
import { documentOffset, parseBody, sourceOffset, sourcePositionMap } from "./markdown.ts";

export const sessionSource = (state: EditorSession) => state.parts.prefix + state.bodySource;

export function hasMetadata(state: EditorSession): state is EditorSession & { parts: MetadataBody } {
  return state.parts.hasMetadata;
}

export function isReadySession(state: EditorSession | null | undefined): state is ReadyEditorSession {
  if (!state?.ready) return false;
  if (!state.editor || !state.view || !state.initialDoc || !state.bodySerializer) {
    throw new Error("The formatted editor became ready without its editing state.");
  }
  return true;
}

export function updateLocalBody(state: ReadyEditorSession) {
  const document = state.view.state.doc;
  if (document.eq(state.initialDoc)) {
    // History restored the body (not metadata). Restore its exact spelling
    // AND its ranges before publishing the local change to the host.
    state.bodySource = state.originalBody;
    state.bodySerializer.reset(
      document,
      state.originalBody,
      state.bodyAstSource === state.originalBody ? state.bodyAst : undefined,
    );
  } else {
    state.bodySource = state.bodySerializer.serialize(document);
  }
}

const blockMaps = new WeakMap<ProseNode, { source: string; map: ReturnType<typeof sourcePositionMap> }>();

/** Map a position through its own top-level block, so a caret lookup never re-reads the whole note. */
function blockSourceOffset(state: EditorSession, document: ProseNode, position: number, hasMap: boolean) {
  if (position <= 0 || position >= document.content.size) return null;
  const resolved = document.resolve(position);
  if (resolved.depth < 1) return null;
  const range = state.bodySerializer?.blockRange(document, state.bodySource, resolved.index(0));
  if (!range) return null;
  const block = resolved.node(1);
  const source = state.bodySource.slice(range.from, range.to);
  if (
    block.type.name === "paragraph" &&
    block.childCount === 1 &&
    !block.firstChild?.marks.length &&
    block.firstChild?.text === source
  )
    return range.from + position - resolved.start(1);
  if (hasMap) return null;
  let entry = blockMaps.get(block);
  if (entry?.source !== source) {
    entry = { source, map: sourcePositionMap(parseBody(source), source, document.copy(Fragment.from(block))) };
    blockMaps.set(block, entry);
  }
  return range.from + sourceOffset(entry.map, position - resolved.before(1));
}

export function sessionDocumentOffset(state: EditorSession, view: Pick<EditorView, "state">, offset: number) {
  const plain = state.bodySerializer?.plainPosition(view.state.doc, state.bodySource, offset);
  return plain ?? documentOffset(sessionPositionMap(state, view), offset);
}

export function sessionSourceOffset(state: EditorSession, view: EditorView, position: number) {
  const current = state.map && state.mapDocument === view.state.doc && state.mapSource === state.bodySource;
  const local = blockSourceOffset(state, view.state.doc, position, !!current);
  return local ?? sourceOffset(sessionPositionMap(state, view), position);
}

export function sessionPositionMap(state: EditorSession, view: Pick<EditorView, "state">) {
  if (!state.map || state.mapDocument !== view.state.doc || state.mapSource !== state.bodySource) {
    if (state.bodyAstSource !== state.bodySource) {
      state.bodyAst = parseBody(state.bodySource);
      state.bodyAstSource = state.bodySource;
    }
    state.map = sourcePositionMap(state.bodyAst, state.bodySource, view.state.doc);
    state.mapDocument = view.state.doc;
    state.mapSource = state.bodySource;
  }
  return state.map;
}
