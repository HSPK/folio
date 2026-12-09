import { element } from "../../types/elements";
import { errorContext } from "../../types/errors";
import { appState } from "./bootstrap";

export function initializeCoreLayout(): void {
  appState.preferredSidebarWidth = Number.parseInt(readLayoutPreference(appState.SIDEBAR_WIDTH_KEY) ?? "", 10);
  if (!Number.isFinite(appState.preferredSidebarWidth)) appState.preferredSidebarWidth = appState.SIDEBAR_DEFAULT;
  appState.commandShortcut = readLayoutPreference(appState.COMMAND_SHORTCUT_KEY) ?? "primary-k";
  if (!["primary-k", "primary-shift-p"].includes(appState.commandShortcut)) appState.commandShortcut = "primary-k";
  setSidebarWidth(appState.preferredSidebarWidth);
  setPageWidth(readLayoutPreference(appState.PAGE_WIDTH_KEY));
}

export function readLayoutPreference(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch (errorCause) {
    const error = errorContext(errorCause);

    console.warn(`Could not read ${key}.`, error);
    return null;
  }
}

export function storeLayoutPreference(key: string, value: string | number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch (errorCause) {
    const error = errorContext(errorCause);

    console.warn(`Could not save ${key}.`, error);
  }
}

function dockAnchor(panes: HTMLElement) {
  if (panes.dataset.view === "rich") return panes.querySelector<HTMLElement>(".folio-live-page");
  if (panes.dataset.view === "preview") return element("preview");
  return panes.querySelector<HTMLElement>(".is-virtual-source .cm-content") ?? element("editor");
}

export function setSidebarDock(open: boolean, animate: boolean): void {
  const state = open ? "open" : "closed";
  if (document.body.dataset.sidebar === state) return;
  const panes = element("document-panes");
  const motion =
    animate && !appState.compactLayout.matches && document.body.dataset.sidebar ? getComputedStyle(panes) : null;
  const duration = parseFloat(
    motion?.getPropertyValue(open ? "--motion-layout-duration" : "--motion-panel-duration") ?? "0",
  );
  const anchor =
    duration && !panes.hidden && !panes.parentElement?.hasAttribute("data-file-open") ? dockAnchor(panes) : null;
  // Measure the visible text edge, including an unfinished slide. Commit wrapping once,
  // then move only the painted pane; menus and the sidebar toggle stay at their real anchors.
  const textEdge = (node: HTMLElement) =>
    node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft);
  const before = anchor && anchor.getClientRects().length ? textEdge(anchor) : null;
  appState.sidebarDockAnimation?.cancel();
  appState.sidebarDockAnimation = undefined;
  document.body.dataset.sidebar = state;
  if (before === null || !anchor || !motion) return;
  const delta = before - textEdge(anchor);
  if (Math.abs(delta) > 0.5) {
    appState.sidebarDockAnimation = panes.animate([{ translate: `${delta}px 0` }, { translate: "0px 0" }], {
      duration,
      easing: motion.getPropertyValue(open ? "--motion-easing" : "--motion-exit-easing").trim(),
    });
  }
}

function visibleSidebarWidth(width: number) {
  const viewportMaximum = Math.max(appState.SIDEBAR_MIN, window.innerWidth - 320);
  return Math.round(Math.min(appState.SIDEBAR_MAX, viewportMaximum, Math.max(appState.SIDEBAR_MIN, width)));
}

export function setSidebarWidth(width: number, persist = false): void {
  appState.preferredSidebarWidth = Math.round(Math.min(appState.SIDEBAR_MAX, Math.max(appState.SIDEBAR_MIN, width)));
  const visible = visibleSidebarWidth(appState.preferredSidebarWidth);
  if (element("app-shell").style.getPropertyValue("--sidebar-width") !== `${visible}px`) {
    for (const node of [element("app-shell"), element("sidebar"), element("settings-dialog")])
      node.style.setProperty("--sidebar-width", `${visible}px`);
    element("sidebar-resizer").setAttribute("aria-valuenow", String(visible));
  }
  if (persist) storeLayoutPreference(appState.SIDEBAR_WIDTH_KEY, appState.preferredSidebarWidth);
}

export function setPageWidth(value: string | null | undefined, persist = false): void {
  const width = typeof value === "string" && appState.pageWidths.has(value) ? value : "balanced";
  document.documentElement.dataset.pageWidth = width;
  for (const button of document.querySelectorAll<HTMLElement>("[data-page-width]")) {
    button.setAttribute("aria-pressed", String(button.dataset.pageWidth === width));
  }
  if (persist) storeLayoutPreference(appState.PAGE_WIDTH_KEY, width);
}
