import { serializeEditorText } from "@folio/model";
import { decodedDocument, decodedObject, decodedString } from "../../api/contracts";
import { authenticationSession } from "../../state/authentication";
import { activePanelPath } from "../../state/library";
import { projectModel } from "../../state/projects";
import { documentSession } from "../../state/document";
import { element, requiredQuery } from "../../types/elements";
import { errorContext } from "../../types/errors";
import { copyPlainText } from "../../../shared/clipboard";
import { closeMenus } from "../accounts/authentication";
import { api } from "../core/api";
import { appState } from "../core/bootstrap";
import { documentNotice } from "../core/dom";
import { navigateTo } from "../documents/navigation";
import { currentResourceId, entryResourceId } from "../documents/resources";
import { listen } from "../lifecycle";
import { refreshFiles } from "./library";
import { nameTaken } from "./creation";
import { closeFileContextMenu, openFileContextMenu, showFileDetails, startTreeRename } from "./files";
import { initializeFileProperties } from "./file-properties";
import { leaveFilePanel, openFilePanel, pdfFileUrl } from "./panels";
import { relocateEntryIcons } from "./icons";
import { openSharing } from "../projects/projects";
import { projectCanCreateAt } from "../projects/permissions";
import { publicShareUrl, publicState } from "../sharing/public";
import { changeWorkspace } from "../workspace/workspace";
import { workspaceModel } from "../../state/workspace";
import { openDocumentTags } from "../workspace/controls";
import { openHistory } from "../documents/history";
import { openBacklinks } from "../documents/related";

async function noteSource(path: string) {
  const id = currentResourceId(path);
  return documentSession.current?.id === id
    ? appState.editor.value
    : (
        await api(`/api/document?id=${encodeURIComponent(id)}&render=source`, {
          decode: decodedDocument,
          signal: authenticationSession.scope.signal,
        })
      ).content;
}

export async function duplicatePanelFile(path: string) {
  const scope = projectModel.selection;
  const extension = path.slice(path.lastIndexOf(".")),
    stem = path.slice(0, -extension.length);
  let destination = `${stem} copy${extension}`;
  for (let n = 2; nameTaken(destination); n++) destination = `${stem} copy ${n}${extension}`;
  try {
    if (!projectCanCreateAt(destination)) throw new Error("Cannot create here");
    const result = decodedObject(
      await api("/api/panel-file", {
        method: "POST",
        signal: authenticationSession.scope.signal,
        body: { path, destination },
      }),
      "duplicate",
    );
    if (scope !== projectModel.selection) return;
    relocateEntryIcons(path, decodedString(result.path, "duplicate path"), true);
    await refreshFiles();
    if (scope !== projectModel.selection) return;
    await startTreeRename({ path: decodedString(result.path, "duplicate path"), kind: "file" });
  } catch (cause) {
    if (scope === projectModel.selection) documentNotice(`Duplicate failed: ${errorContext(cause).message}`, "error");
  }
}

function triggerDownload(href: string, filename: string) {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  triggerDownload(url, filename);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadCurrentDocument() {
  const current = documentSession.current;
  if (!current) return;
  closeMenus();
  const content = serializeEditorText(current, appState.editor.value);
  triggerBlobDownload(
    new Blob([content], { type: "text/markdown;charset=utf-8" }),
    current.path.slice(current.path.lastIndexOf("/") + 1),
  );
}

async function downloadFile(path: string) {
  const filename = path.slice(path.lastIndexOf("/") + 1);
  if (/\.pdf$/i.test(path)) {
    triggerDownload(pdfFileUrl(path, true), filename);
    return;
  }
  let blob: Blob;
  const scope = projectModel.selection;
  if (/\.(md|markdown)$/i.test(path)) {
    const id = currentResourceId(path);
    const content =
      documentSession.current?.id === id
        ? serializeEditorText(documentSession.current, appState.editor.value)
        : (
            await api(`/api/document?id=${encodeURIComponent(id)}&render=source`, {
              decode: decodedDocument,
              signal: authenticationSession.scope.signal,
            })
          ).content;
    blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  } else {
    const data = await api(`/api/panel-file?${new URLSearchParams({ path, download: "true" })}`, {
      responseType: "blob",
    });
    if (!(data instanceof Blob)) throw new Error("Unreadable file.");
    blob = data;
  }
  if (scope !== projectModel.selection) return;
  triggerBlobDownload(blob, filename);
}

export function initializeFileActions() {
  initializeFileProperties();
  const more = requiredQuery(document, "#panel-more", HTMLButtonElement);
  listen(more, "click", (event) => {
    if (more.getAttribute("aria-expanded") === "true") return closeFileContextMenu();
    const path = activePanelPath();
    if (path) openFileContextMenu(event, path, "file", undefined, more);
  });
  listen(element("file-context-menu"), "click", async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>("[data-file-action],[data-note-action]");
    const entry = appState.contextFile;
    if (!entry || !button) return;
    const scope = projectModel.selection,
      path = entry.path;
    closeFileContextMenu(false);
    if (entry.selection && entry.selection !== scope) return;
    try {
      if (button.dataset.noteAction) {
        const id = currentResourceId(path);
        if (button.dataset.noteAction === "copy-text") {
          await copyPlainText(await noteSource(path));
          if (scope === projectModel.selection) documentNotice("Markdown copied", "success");
        } else if (button.dataset.noteAction === "document-tags-open") await openDocumentTags(id);
        else if (button.dataset.noteAction === "backlinks-open") await openBacklinks(id);
        else if (button.dataset.noteAction === "history-open") await openHistory(id);
      } else if (button.dataset.fileAction === "copy-path") {
        await copyPlainText(path);
        if (scope === projectModel.selection) documentNotice("Path copied", "success");
      } else if (button.dataset.fileAction === "folder-permissions" && entry.kind === "directory") {
        const project = projectModel.active;
        if (!project?.owned || authenticationSession.mode !== "users" || publicState.publicView) return;
        await openSharing(project, { kind: "folder", folder: entry.id, path });
      } else if (button.dataset.fileAction === "share" && entry.kind === "file") {
        const project = projectModel.active,
          id = await entryResourceId(path);
        if (project && scope === projectModel.selection)
          await openSharing(project, { kind: "document", path, document: id });
      } else if (button.dataset.fileAction === "copy-link") {
        if (publicState.publicView) await copyPlainText(publicShareUrl(publicState.publicToken));
        else {
          const project = projectModel.active,
            id = await entryResourceId(path);
          if (!project || scope !== projectModel.selection) return;
          const link = project.publicLinks?.[path];
          const url = new URL("/", location.href);
          url.searchParams.set("project", project.id);
          url.searchParams.set(/\.(md|markdown)$/i.test(path) ? "document" : "asset", id);
          await copyPlainText(link ? publicShareUrl(link.token) : url.href);
        }
        if (scope === projectModel.selection) documentNotice("Link copied", "success");
      } else if (button.dataset.fileAction === "favorite") {
        const project = projectModel.active,
          id = await entryResourceId(path);
        if (project && scope === projectModel.selection) {
          const value = !workspaceModel.lists.favorites.some((file) => file.project === project.id && file.id === id);
          await changeWorkspace({
            action: "favorite",
            project: project.id,
            id,
            value,
          });
          if (scope === projectModel.selection)
            documentNotice(value ? "Added to favorites" : "Removed from favorites", "success");
        }
      } else if (button.dataset.fileAction === "tags") {
        appState.contextFile = entry;
        await showFileDetails();
        requiredQuery(document, "#file-property-tags", HTMLInputElement).focus();
      } else if (button.dataset.fileAction === "download") await downloadFile(path);
      else if (button.dataset.fileAction === "reload") {
        if (/\.(md|markdown)$/i.test(path)) await navigateTo(currentResourceId(path), "", { reload: true });
        else {
          if (activePanelPath() === path && !(await leaveFilePanel())) return;
          if (scope === projectModel.selection) await openFilePanel(path);
        }
      }
    } catch (cause) {
      if (scope === projectModel.selection) documentNotice(errorContext(cause).message, "error");
    }
  });
}
