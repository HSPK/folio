import { createButton } from "@folio/editor-runtime";
import { folderAccess, isResourceId, parentDirectory, type Project } from "@folio/model";
import { authenticationSession } from "../../state/authentication";
import { projectModel } from "../../state/projects";
import { element } from "../../types/elements";
import { documentNotice, notice, setText } from "../core/dom";
import { resourceState } from "../documents/resources";
import { applicationSignal } from "../lifecycle";
import { refreshSharingCopy, renderPublicShareFields } from "../sharing/public";
import {
  allowProjectNavigation,
  openProjectManager,
  projectDialogState,
  projectFormState,
  projectManagerOpen,
  setProjectView,
} from "./dialog";
import { projectViewState, type SharingSubject } from "./view-state";

type Request =
  { kind: "folder"; path: string; folder?: string } | { kind: "document"; path: string; document?: string };

function subject(project: Project, request?: Request): SharingSubject | null {
  if (!request) return { kind: "project", path: null };
  const { path } = request;
  if (request.kind === "folder") {
    const folder = request.folder ?? project.folderIds[path];
    return isResourceId(folder) ? { kind: "folder", folder, path } : null;
  }
  const cached = resourceState.resourceLocations.get(resourceState.resourceLocation(project.id, path));
  const document =
    request.document ?? project.documentIds?.[path] ?? (cached?.kind !== "directory" ? cached?.id : null);
  return isResourceId(document) ? { kind: "document", document, path } : null;
}

function renderOverrides(project: Project, show: boolean) {
  const entries: Request[] = show
    ? [
        ...Object.keys(project.folders)
          .sort()
          .map((path): Request => ({ kind: "folder", path })),
        ...[...new Set([...Object.keys(project.pages), ...Object.keys(project.publicLinks ?? {})])]
          .sort()
          .map((path): Request => ({ kind: "document", path })),
      ]
    : [];
  element("sharing-documents").replaceChildren(
    ...entries.map((entry) => {
      const { kind, path } = entry;
      const button = createButton({
        label: path,
        icon: kind === "folder" ? "folder" : project.publicLinks?.[path] ? "globe" : "file",
        text: path,
        onClick: () => void openSharing(project, entry),
      });
      button.dataset.kind = kind;
      button.className = "project-open";
      return button;
    }),
  );
  element("sharing-documents-section").hidden = !entries.length;
}

export async function openSharing(selected: Project, request?: Request): Promise<void> {
  const owner = applicationSignal();
  const scope = authenticationSession.scope;
  if (!(await allowProjectNavigation()) || owner.aborted || !authenticationSession.isCurrent(scope)) return;
  const project = projectModel.get(selected.id);
  if (!project?.owned || authenticationSession.mode !== "users") {
    documentNotice("Project unavailable", "error");
    return;
  }
  const target = subject(project, request);
  if (!target) {
    documentNotice(request?.kind === "folder" ? "Folder unavailable" : "Document unavailable", "error");
    return;
  }
  const { path, kind } = target;
  const previous = projectViewState.sharingTarget;
  projectDialogState.projectParent =
    projectManagerOpen() && projectDialogState.projectView === "sharing" && previous?.kind === "project" && path
      ? previous.project
      : null;
  if (!projectManagerOpen()) projectDialogState.projectSessionOrigin = path ? "resource" : "browse";
  projectViewState.sharingTarget = { project, ...target };
  projectDialogState.projectDialog.dataset.scope = kind;
  const file = kind === "document" && !/\.(md|markdown)$/i.test(path);
  const readOnly = kind === "document" && /\.(pdf|xlsx)$/i.test(path);
  const title =
    kind === "folder"
      ? "Folder permissions"
      : file
        ? "File permissions"
        : path
          ? "Document permissions"
          : "Project settings";
  setText(element("sharing-title"), title);
  setText(element("sharing-description"), path ?? project.name);
  const options = [
    ...(path ? [["inherit", `Inherit from parent (${folderAccess(project, parentDirectory(path))})`]] : []),
    ["private", "Private (owner only)"],
    ["read", "Signed-in users can read"],
    ...(!readOnly ? [["edit", "Signed-in users can edit"]] : []),
    ...(kind === "document" ? [["publicRead", "Public link (no login required)"]] : []),
  ];
  element("sharing-level").replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  const link = kind === "document" ? project.publicLinks?.[path] : null;
  const rules = kind === "folder" ? project.folders : project.pages;
  element("sharing-level").value = link
    ? "publicRead"
    : path
      ? Object.hasOwn(rules, path)
        ? rules[path]
        : "inherit"
      : project.shared;
  element("sharing-public-edit").checked = !file && link?.access === "edit";
  element("sharing-public-edit").disabled = file;
  element("sharing-public-edit").closest("label")!.hidden = file;
  const expiration = link?.expiresAt ? new Date(link.expiresAt) : null;
  element("sharing-expires").value = expiration
    ? new Date(expiration.getTime() - expiration.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : "";
  element("sharing-password").value = "";
  element("sharing-password").disabled = false;
  element("sharing-clear-password").checked = false;
  element("sharing-clear-password-field").hidden = !link?.passwordRequired;
  renderPublicShareFields();
  renderOverrides(project, kind === "project");
  element("sharing-project-fields").hidden = Boolean(path);
  element("sharing-name").value = project.name;
  element("sharing-root").value = project.root ?? "";
  element("sharing-root").readOnly = authenticationSession.user?.role !== "admin";
  element("sharing-image-directory").value = project.imageDirectory;
  element("sharing-name").required = !path;
  element("sharing-root").required = !path;
  element("sharing-image-directory").required = !path;
  notice(element("sharing-error"), "");
  setProjectView("sharing");
  projectDialogState.projectFormSnapshot = projectFormState();
  refreshSharingCopy();
  openProjectManager();
  element(path ? "sharing-level" : "sharing-name").focus();
}
