import { parserCtx, serializerCtx } from "@milkdown/core";
import { historyProviderPlugin } from "@milkdown/plugin-history";
import { splitFrontMatter } from "./editor-helpers.ts";
import { parseBody, unsupportedBody } from "./markdown.ts";
import { proveLiveBody } from "./literal-block.ts";
import type { EditorSession } from "./types/editor.ts";
import { hasPendingImagePreviews, rebaseImagePreviews } from "./image-preview.ts";
import { projectWritingGaps } from "./writing-gaps.ts";

export function replaceRemoteSource(state: EditorSession, source: string, resetHistory = false) {
  const { editor, view, bodySerializer } = state;
  if (!state.ready || !editor || !view || !bodySerializer) return false;
  const parts = splitFrontMatter(source);
  if (parts.hasMetadata !== state.parts.hasMetadata) return false;
  const metadataChanged = parts.prefix !== state.parts.prefix;
  if (parts.body === state.bodySource && !resetHistory) {
    state.parts = parts;
    if (metadataChanged) state.refreshMetadata?.();
    return true;
  }
  if (!metadataChanged && !resetHistory && !view.composing && !hasPendingImagePreviews(view)) {
    const tr = view.state.tr;
    if (bodySerializer.applyPlainRemote(tr, state.bodySource, parts.body)) {
      state.applyingRemote = true;
      try {
        state.parts = parts;
        state.bodySource = state.originalBody = parts.body;
        state.initialDoc = tr.doc;
        // bodyAst and map retain their own source/document keys: only rebuild
        // them on a lookup that actually needs a whole-document projection.
        if (view.state.storedMarks) tr.setStoredMarks(view.state.storedMarks);
        view.dispatch(tr.setMeta("addToHistory", false).setMeta("folio-link-edit", true));
        return view.state.doc === tr.doc ? "plain" : false;
      } finally {
        state.applyingRemote = false;
      }
    }
  }
  const ast = parseBody(parts.body);
  if (unsupportedBody(ast, parts.body)) return false;
  const proof = editor.action((ctx) =>
    proveLiveBody(ctx.get(parserCtx)(parts.body), parts.body, ast, ctx.get(serializerCtx)),
  );
  if (!proof) return false;
  const { doc, tree } = projectWritingGaps(proof.document, ast, parts.body);
  state.applyingRemote = true;
  try {
    state.parts = parts;
    state.bodySource = parts.body;
    state.originalBody = parts.body;
    state.bodyAst = tree;
    state.bodyAstSource = parts.body;
    const before = view.state.doc.content;
    const start = before.findDiffStart(doc.content);
    const end = start === null ? null : before.findDiffEnd(doc.content);
    if (start !== null && end) {
      const overlap = Math.max(0, start - Math.min(end.a, end.b));
      let tr = view.state.tr.replace(start, end.a + overlap, doc.slice(start, end.b + overlap));
      if (!tr.doc.eq(doc)) tr = view.state.tr.replaceWith(0, before.size, doc.content);
      view.dispatch(
        rebaseImagePreviews(tr, view, source, parts, tree)
          .setMeta("addToHistory", false)
          .setMeta("folio-link-edit", true),
      );
    }
    if (!view.state.doc.eq(doc)) return false;
    state.initialDoc = view.state.doc;
    bodySerializer.reset(view.state.doc, parts.body, tree);
    if (resetHistory) {
      // A Markdown history replay supersedes this mount's redo branch. Keep unrelated
      // plugin state (notably pending image bookmarks), only reinitialize PM history.
      const plugins = view.state.plugins;
      const fresh = view.state.reconfigure({
        plugins: plugins.filter((plugin) => plugin !== historyProviderPlugin.plugin()),
      });
      view.updateState(fresh.reconfigure({ plugins }));
    }
    if (metadataChanged && state.metadata && parts.hasMetadata) {
      if (!state.refreshMetadata) throw new Error("The metadata editor is missing its refresh callback.");
      state.refreshMetadata();
    }
  } finally {
    state.applyingRemote = false;
  }
  return true;
}
