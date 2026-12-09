import { projectViewState as projectState } from "./view-state";
import { projectModel } from "../../state/projects";
import { createButton, createIcon } from "@folio/editor-runtime";
import type { Project } from "../../types/domain";
import { element, requireValue } from "../../types/elements";
import { appState } from "../core/bootstrap";
import { notice, setText } from "../core/dom";
import { confirmAction, hasDialogConfirmation, settleDialogConfirmation, showDialog } from "../dialogs/dialogs";
import { listen, onApplicationDispose } from "../lifecycle";
interface ProjectDialogActions {
  openSharing: (project: Project) => Promise<void>;
  switchProject: (id: string | null) => Promise<boolean>;
}
let actions: ProjectDialogActions | null = null;

class ProjectDialogState {
  projectDialog!: HTMLDialogElement;
  projectViews!: HTMLElement[];
  projectView!: string;
  projectParent!: Project | null;
  projectSessionOrigin!: "resource" | "browse";
  projectFormSnapshot!: string | null;
  sharingSaving!: boolean;
  projectAnchor!: { left: number; right: number; top: number; bottom: number; alignRight: boolean } | null;
  positionObserver!: ResizeObserver;
}
export const projectDialogState = new ProjectDialogState();
export function initializeProjectsDialog(ports: ProjectDialogActions): void {
  actions = ports;
  onApplicationDispose(() => {
    if (actions === ports) actions = null;
  });
  projectDialogState.projectDialog = element("projects-dialog");
  projectDialogState.projectViews = [
    ...projectDialogState.projectDialog.querySelectorAll<HTMLElement>("[data-project-view]"),
  ];
  projectDialogState.projectView = "browse";
  projectDialogState.projectParent = null;
  projectDialogState.projectSessionOrigin = "browse";
  projectDialogState.projectFormSnapshot = null;
  projectDialogState.sharingSaving = false;
  projectDialogState.projectAnchor = null;
  listen(element("projects-filter"), "input", renderProjects);
  listen(element("projects-filter"), "keydown", (event) => {
    if (!(event.target instanceof Element)) return;

    if (event.key === "Escape" && element("projects-filter").value) {
      event.preventDefault();
      event.stopPropagation();
      element("projects-filter").value = "";
      renderProjects();
    } else if (event.key === "ArrowDown" || event.key === "Enter") {
      const first = element("projects-list").querySelector<HTMLButtonElement>(".project-open");
      if (!first) return;
      event.preventDefault();
      if (event.key === "Enter") first.click();
      else first.focus();
    }
  });
  listen(element("project-new"), "click", () => void openProjectCreation());
  listen(element("project-back"), "click", () => void backProjectView());
  listen(element("project-create-cancel"), "click", () => void backProjectView({ discard: true }));
  listen(element("project-confirm-cancel"), "click", () =>
    settleDialogConfirmation(projectDialogState.projectDialog, false),
  );
  listen(element("project-confirm-proceed"), "click", () =>
    settleDialogConfirmation(projectDialogState.projectDialog, true),
  );
  listen(projectDialogState.projectDialog, "confirmationchange", refreshProjectBusy);
  listen(element("project-kind"), "change", syncProjectSource);
  listen(element("projects-close"), "click", async () => {
    if (await allowProjectNavigation()) closeProjectManager();
  });
  listen(projectDialogState.projectDialog, "cancel", (event) => {
    if (projectState.projectCreating || projectDialogState.sharingSaving || projectDialogState.projectView !== "browse")
      event.preventDefault();
    if (
      !projectState.projectCreating &&
      !projectDialogState.sharingSaving &&
      projectDialogState.projectView !== "browse"
    )
      void backProjectView();
  });
  listen(projectDialogState.projectDialog, "close", () => {
    if (projectManagerOpen()) return;
    settleDialogConfirmation(projectDialogState.projectDialog, false);
    showProjectBrowse();
  });
  listen(projectDialogState.projectDialog, "click", async (event) => {
    if (!(event.target instanceof Element)) return;

    if (event.target !== projectDialogState.projectDialog) return;
    const bounds = projectDialogState.projectDialog.getBoundingClientRect();
    if (
      event.clientX >= bounds.left &&
      event.clientX <= bounds.right &&
      event.clientY >= bounds.top &&
      event.clientY <= bounds.bottom
    )
      return;
    event.preventDefault();
    if (await allowProjectNavigation()) closeProjectManager();
  });
  projectDialogState.positionObserver = new ResizeObserver(positionProjectDialog);
  const positionObserver = projectDialogState.positionObserver;
  onApplicationDispose(() => positionObserver.disconnect());
  projectDialogState.positionObserver.observe(projectDialogState.projectDialog);
  listen(window, "resize", positionProjectDialog);
}
function positionProjectDialog(): void {
  if (!projectManagerOpen() || !projectDialogState.projectAnchor) return;
  // Browsing, creating and configuring share one compact surface beside the trigger.
  const bounds = projectDialogState.projectDialog.getBoundingClientRect();
  const desiredLeft = projectDialogState.projectAnchor.alignRight
    ? projectDialogState.projectAnchor.right - bounds.width
    : projectDialogState.projectAnchor.left;
  const left = Math.max(12, Math.min(desiredLeft, innerWidth - bounds.width - 12));
  const desiredTop =
    projectDialogState.projectAnchor.bottom + bounds.height + 20 <= innerHeight
      ? projectDialogState.projectAnchor.bottom + 8
      : projectDialogState.projectAnchor.top - bounds.height - 8;
  const top = Math.max(12, Math.min(desiredTop, innerHeight - bounds.height - 12));
  projectDialogState.projectDialog.style.left = `${Math.round(left)}px`;
  projectDialogState.projectDialog.style.top = `${Math.round(top)}px`;
}

export function projectManagerOpen() {
  return projectDialogState.projectDialog.open;
}

export function openProjectManager(): void {
  if (projectManagerOpen()) return;
  const target = projectDialogState.projectView === "sharing" ? projectState.sharingTarget : null;
  const alignRight = target?.kind === "document";
  const folder =
    target?.kind === "folder"
      ? element("file-list").querySelector<HTMLElement>(`summary[data-directory-path="${CSS.escape(target.path)}"]`)
      : null;
  const trigger = alignRight
    ? document.querySelector<HTMLElement>(
        ".document-area[data-file-open] #panel-more, .document-area:not([data-file-open]) #more-menu > button",
      )
    : (folder ?? element("projects-open").closest<HTMLElement>(".sidebar-footer") ?? element("projects-open"));
  const bounds = requireValue(trigger).getBoundingClientRect();
  projectDialogState.projectAnchor = bounds.width
    ? {
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        bottom: bounds.bottom,
        alignRight,
      }
    : { left: 12, right: innerWidth - 12, top: 12, bottom: 44, alignRight };
  appState.inlineEditor.dismissMenus();
  showDialog(projectDialogState.projectDialog);
  positionProjectDialog();
}

export function closeProjectManager(): void {
  if (projectManagerOpen()) projectDialogState.projectDialog.close();
}

export function projectFormState() {
  const form =
    projectDialogState.projectView === "create"
      ? element("project-create-form")
      : projectDialogState.projectView === "sharing"
        ? element("sharing-form")
        : null;
  return form
    ? JSON.stringify(
        [...form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")]
          .filter(
            (control) =>
              !control.closest("[hidden]") &&
              !control.disabled &&
              !(control instanceof HTMLInputElement && control.readOnly),
          )
          .map((control) => [control.id, control.type === "checkbox" ? control.checked : control.value]),
      )
    : null;
}

function clearSharingCredentials(): void {
  element("sharing-password").value = "";
}

export function refreshProjectBusy(): void {
  const busy = projectState.projectCreating || projectDialogState.sharingSaving;
  projectDialogState.projectDialog.setAttribute("aria-busy", String(busy));
  const blocked = busy || hasDialogConfirmation(projectDialogState.projectDialog);
  element("projects-close").disabled = busy;
  element("project-back").disabled = blocked;
  element("project-new").disabled = blocked;
  for (const view of projectDialogState.projectViews) view.inert = blocked;
}

export function setProjectView(view: string): void {
  if (!["browse", "create", "sharing"].includes(view)) throw new Error(`Unknown project view: ${view}`);
  projectDialogState.projectView = view;
  projectDialogState.projectDialog.dataset.view = view;
  for (const node of projectDialogState.projectViews) node.hidden = node.dataset.projectView !== view;
  element("project-back").hidden = view === "browse";
  element("project-back").setAttribute(
    "aria-label",
    projectDialogState.projectParent ? "Back to project settings" : "Back to projects",
  );
  element("project-new").hidden = view !== "browse";
  setText(
    element("projects-title"),
    view === "browse"
      ? "Projects"
      : view === "create"
        ? "New project"
        : (element("sharing-title").textContent ?? "Project settings"),
  );
  notice(element("project-error"), "");
  refreshProjectBusy();
  positionProjectDialog();
}

export function showProjectBrowse(): void {
  clearSharingCredentials();
  projectState.sharingTarget = null;
  projectDialogState.projectFormSnapshot = null;
  projectDialogState.projectParent = null;
  projectDialogState.projectSessionOrigin = "browse";
  setProjectView("browse");
  renderProjects();
  if (projectManagerOpen()) focusProjectList();
}

/** Opening the switcher lands on the project in use, never in the search field. */
export function focusProjectList(): void {
  const list = element("projects-list");
  (
    list.querySelector<HTMLElement>('.project-open[aria-current="true"]') ??
    list.querySelector<HTMLElement>(".project-open") ??
    element("projects-close")
  ).focus({ preventScroll: true });
}

export function confirmProjectAction(message: string, options: Parameters<typeof confirmAction>[1] = {}) {
  if (!projectManagerOpen()) {
    showProjectBrowse();
    openProjectManager();
  }
  return confirmAction(message, { ...options, dialog: projectDialogState.projectDialog });
}

export async function allowProjectNavigation(signal?: AbortSignal) {
  if (signal?.aborted) return false;
  if (projectState.projectCreating || projectDialogState.sharingSaving) return false;
  return (
    projectDialogState.projectFormSnapshot === null ||
    projectDialogState.projectFormSnapshot === projectFormState() ||
    (await confirmProjectAction("Discard the unsaved changes in this form?", {
      label: "Discard changes",
      tone: "destructive",
      signal,
    }))
  );
}

export async function backProjectView({ discard = false }: { discard?: boolean } = {}): Promise<void> {
  if (
    projectState.projectCreating ||
    projectDialogState.sharingSaving ||
    (!discard && !(await allowProjectNavigation()))
  )
    return;
  if (
    projectDialogState.projectView === "sharing" &&
    projectState.sharingTarget?.path &&
    projectDialogState.projectParent
  ) {
    const parent =
      projectModel.items.find((project) => project.id === requireValue(projectDialogState.projectParent).id) ??
      projectDialogState.projectParent;
    projectDialogState.projectParent = null;
    projectDialogState.projectFormSnapshot = null;
    await requireValue(actions, "Project dialog actions").openSharing(parent);
  } else showProjectBrowse();
}

export function syncProjectSource(): void {
  const kind = element("project-kind").value;
  element("project-source-field").hidden = kind === "new";
  element("project-source").required = kind !== "new";
}

async function openProjectCreation(): Promise<void> {
  if (!(await allowProjectNavigation())) return;
  element("project-create-form").reset();
  syncProjectSource();
  setProjectView("create");
  projectDialogState.projectFormSnapshot = projectFormState();
  element("project-name").focus();
}

export function renderProjects(): void {
  const query = element("projects-filter").value.trim().toLowerCase();
  const visible = projectModel.items.filter((project) =>
    `${project.name} ${project.owner ?? ""}`.toLowerCase().includes(query),
  );
  const rows = visible.map((project) => {
    const row = document.createElement("div");
    row.className = "project-row";
    row.setAttribute("role", "listitem");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "project-open";
    open.dataset.project = project.id;
    open.setAttribute("aria-current", String(project.id === projectModel.active?.id));
    const symbol = document.createElement("span");
    symbol.className = "project-symbol";
    symbol.setAttribute("aria-hidden", "true");
    symbol.append(createIcon("folder"));
    const text = document.createElement("span");
    text.className = "project-label";
    const name = document.createElement("strong");
    name.textContent = project.name;
    const access = project.owned ? project.shared : project.access;
    const accessLabel =
      access === "private"
        ? project.owned
          ? "Private"
          : Object.keys(project.folders).length
            ? "Shared items"
            : "Shared pages"
        : project.owned
          ? access === "edit"
            ? "Shared · edit"
            : "Shared · read"
          : access === "edit"
            ? "Can edit"
            : "Read only";
    // One quiet line carries who owns the project and what the reader may do with it.
    const detail = document.createElement("small");
    detail.className = "project-access";
    detail.textContent = project.owned
      ? accessLabel
      : `${accessLabel} · ${project.owner ? `by ${project.owner}` : "shared with you"}`;
    text.append(name, detail);
    const check = document.createElement("span");
    check.className = "project-check";
    check.setAttribute("aria-hidden", "true");
    check.append(createIcon("check"));
    open.append(symbol, text, check);
    open.addEventListener(
      "click",
      () => void requireValue(actions, "Project dialog actions").switchProject(project.id),
    );
    row.append(open);
    if (project.owned) {
      const manage = createButton({
        label: `Manage ${project.name}`,
        icon: "settings",
        onClick: () => void requireValue(actions, "Project dialog actions").openSharing(project),
      });
      manage.className = "project-manage";
      row.append(manage);
    }
    return row;
  });
  const list = element("projects-list");
  // A background catalog refresh with the same rows must not detach the focused project.
  if (list.children.length !== rows.length || rows.some((row, i) => !row.isEqualNode(list.children[i])))
    list.replaceChildren(...rows);
  element("projects-empty").hidden = visible.length > 0;
  setText(element("projects-empty"), query ? "No matching projects" : "No projects");
}
