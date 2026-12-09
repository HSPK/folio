import { entryDestination } from "@folio/model";
import { orderId } from "../../models/tree-order";
import { authenticationSession } from "../../state/authentication";
import { libraryCatalog, libraryModel, libraryView } from "../../state/library";
import { projectModel } from "../../state/projects";
import { element, entryKind } from "../../types/elements";
import { setSidebar } from "../accounts/authentication";
import { appState, rootChanged } from "../core/bootstrap";
import { listen, onApplicationDispose } from "../lifecycle";
import { createDragGhost, flipSiblings, settleSiblings, treeScrollContainer } from "./drag-visuals";
import { hitAt, sourceRow, type Source, type Target } from "./drag-target";
import { moveLibraryEntry } from "./files";
import { commitInsertion, planInsertion } from "./order";

const MOUSE_THRESHOLD = 3;
const TOUCH_HOLD_MS = 180;
const TOUCH_CANCEL_DRIFT = 8;
const FOLDER_EXPAND_MS = 420;
const AUTO_SCROLL_EDGE = 44;
const AUTO_SCROLL_MAX = 14;

interface PendingPointer {
  pointerId: number;
  pointerType: string;
  source: Source;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  native: boolean;
  holdTimer: number | null;
}

export function initializeTreeDrag(): void {
  let source: Source | null = null;
  let marker: HTMLElement | null = null;
  let paths = new Set<string>();
  let version = -1;

  // Pointer drag state (desktop mouse/pen + mobile touch long-press).
  let pending: PendingPointer | null = null;
  let activePointer: {
    pointerId: number;
    pointerType: string;
    offsetX: number;
    offsetY: number;
    lastX: number;
    lastY: number;
    ghost: HTMLElement;
  } | null = null;
  let expandTimer: number | null = null;
  let expandTarget: HTMLDetailsElement | null = null;
  let scrollFrame: number | null = null;
  let suppressClickScope: HTMLElement | null = null;

  // Mobile sidebar horizontal swipe-to-close state.
  let sidebarSwipe: {
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    origin: number;
    travel: number;
    lastX: number;
    lastTime: number;
    speed: number;
  } | null = null;

  const occupied = (path: string) => {
    if (version !== libraryModel.version) {
      paths = new Set(
        [...libraryCatalog.files, ...libraryCatalog.panelFiles, ...libraryCatalog.directories].map(
          (entry) => entry.path,
        ),
      );
      version = libraryModel.version;
    }
    return paths.has(path) || libraryView.pending.some((entry) => entryDestination(entry.name, entry.parent) === path);
  };

  function makeSource(row: HTMLElement): Source | null {
    const { scope, mode } = authenticationSession;
    const project = projectModel.selection;
    const root = appState.currentRoot;
    const current = () =>
      Boolean(root && root === appState.currentRoot && !rootChanged() && libraryCatalog.loaded) &&
      authenticationSession.isCurrent(scope) &&
      project === projectModel.selection;
    if (
      !current() ||
      !(mode === "launchToken" || (mode === "users" && scope.principal && projectModel.active)) ||
      row.closest("[inert]") ||
      !row.dataset.entryPath
    )
      return null;
    return { row, id: row.dataset.resourceId, path: row.dataset.entryPath, kind: entryKind(row), current };
  }

  function mark(target: Target | null) {
    const value = target?.position === "inside" ? "true" : target?.position;
    if (marker === target?.marker && marker?.dataset.dropTarget === value) return;
    marker?.removeAttribute("data-drop-target");
    marker = target?.marker ?? null;
    if (marker && value) marker.dataset.dropTarget = value;
  }

  function clearExpandTimer() {
    if (expandTimer !== null) {
      window.clearTimeout(expandTimer);
      expandTimer = null;
    }
    expandTarget = null;
  }

  function scheduleFolderExpand(target: Target | null) {
    const details =
      target?.position === "inside" && target.marker instanceof HTMLDetailsElement && !target.marker.open
        ? target.marker
        : null;
    if (!details) {
      clearExpandTimer();
      return;
    }
    if (expandTarget === details) return;
    clearExpandTimer();
    expandTarget = details;
    const folderPath = target!.parent;
    expandTimer = window.setTimeout(() => {
      expandTimer = null;
      if (activePointer && source?.current() && details.isConnected && !details.open) {
        libraryModel.setCollapsed(folderPath, false);
        details.open = true;
      }
      expandTarget = null;
    }, FOLDER_EXPAND_MS);
  }

  function stopAutoScroll() {
    if (scrollFrame !== null) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
    }
  }

  function tickAutoScroll() {
    scrollFrame = null;
    if (!activePointer) return;
    const scroller = treeScrollContainer();
    const rect = scroller.getBoundingClientRect();
    const y = activePointer.lastY;
    if (activePointer.lastX < rect.left || activePointer.lastX > rect.right || y < rect.top || y > rect.bottom) return;
    let delta = 0;
    if (y < rect.top + AUTO_SCROLL_EDGE) {
      delta = -Math.ceil(((rect.top + AUTO_SCROLL_EDGE - y) / AUTO_SCROLL_EDGE) * AUTO_SCROLL_MAX);
    } else if (y > rect.bottom - AUTO_SCROLL_EDGE) {
      delta = Math.ceil(((y - (rect.bottom - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE) * AUTO_SCROLL_MAX);
    }
    if (delta !== 0) {
      const before = scroller.scrollTop;
      scroller.scrollTop += delta;
      if (scroller.scrollTop !== before) {
        updatePointerDrag(activePointer.lastX, activePointer.lastY);
      }
    }
  }

  function armClickSuppression(scope: HTMLElement) {
    suppressClickScope = scope;
  }

  function cancelPending() {
    if (!pending) return;
    if (pending.holdTimer !== null) window.clearTimeout(pending.holdTimer);
    pending = null;
  }

  function clearPointerDrag() {
    cancelPending();
    clearExpandTimer();
    stopAutoScroll();
    if (activePointer) {
      activePointer.ghost.remove();
      const { pointerId } = activePointer;
      activePointer = null;
      const list = element("file-list");
      if (list.hasPointerCapture(pointerId)) list.releasePointerCapture(pointerId);
    }
    settleSiblings();
    delete document.body.dataset.draggingTree;
  }

  function clear() {
    clearPointerDrag();
    source?.row.removeAttribute("data-dragging");
    source = null;
    paths.clear();
    version = -1;
    mark(null);
  }

  function positionGhost(x: number, y: number) {
    if (!activePointer) return;
    const liftY = activePointer.pointerType === "touch" ? 28 : 0;
    const left = Math.round(x - activePointer.offsetX);
    const top = Math.round(y - activePointer.offsetY - liftY);
    activePointer.ghost.style.transform = `translate3d(${left}px, ${top}px, 0) scale(1.015)`;
  }

  function updatePointerDrag(clientX: number, clientY: number) {
    if (!activePointer || !source) return;
    activePointer.lastX = clientX;
    activePointer.lastY = clientY;
    positionGhost(clientX, clientY);

    const scroller = treeScrollContainer();
    const rect = scroller.getBoundingClientRect();
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom &&
      (clientY < rect.top + AUTO_SCROLL_EDGE || clientY > rect.bottom - AUTO_SCROLL_EDGE) &&
      scrollFrame === null
    ) {
      scrollFrame = requestAnimationFrame(tickAutoScroll);
    }

    const under = document.elementFromPoint(clientX, clientY);
    const hit = hitAt(under, clientY, source, occupied);
    const target = hit === "source" ? null : hit;
    scheduleFolderExpand(target);

    if (target && target.position !== "inside" && target.destination === source.path) {
      const sourceLi = source.row.closest("li");
      const list = sourceLi?.parentElement ?? null;
      const preview = planInsertion(target, orderId(source));
      if (preview) flipSiblings(list, sourceLi, () => libraryModel.sort(preview));
      mark(null);
      return;
    }
    mark(target);
  }

  function startPointerDrag(next: PendingPointer, clientX: number, clientY: number) {
    pending = null;
    if (next.holdTimer !== null) window.clearTimeout(next.holdTimer);
    if (!next.source.current() || !next.source.row.isConnected) return;
    clear();
    source = next.source;
    source.row.dataset.dragging = "true";
    document.body.dataset.draggingTree = "true";
    const ghost = createDragGhost(source.row, next.width, next.height);
    activePointer = {
      pointerId: next.pointerId,
      pointerType: next.pointerType,
      offsetX: next.offsetX,
      offsetY: next.offsetY,
      lastX: clientX,
      lastY: clientY,
      ghost,
    };
    // Capture on the stable list, not the row Solid may move during live sorting.
    if (next.native) element("file-list").setPointerCapture(next.pointerId);
    if (next.pointerType === "touch") navigator.vibrate?.(10);
    updatePointerDrag(clientX, clientY);
  }

  function commitDrop(from: Source, target: ReturnType<typeof hitAt>) {
    if (from.current() && (target === "source" || target?.destination === from.path)) {
      const final = (target !== "source" && planInsertion(target, orderId(from))) || libraryView.sorting;
      if (final) commitInsertion(final);
    }
    libraryModel.sort(null);
    if (from.current() && target && target !== "source" && target.destination !== from.path)
      void moveLibraryEntry(from, target.destination, { placement: target });
  }

  function cancelActivePointerDrag() {
    if (!activePointer || !source) {
      cancelPending();
      return;
    }
    libraryModel.sort(null);
    armClickSuppression(element("file-list"));
    clear();
  }

  function resetSidebarSwipe() {
    if (sidebarSwipe?.active) {
      const sidebar = element("sidebar");
      sidebar.removeAttribute("data-swiping");
      sidebar.style.removeProperty("--sidebar-drag-x");
    }
    sidebarSwipe = null;
  }

  onApplicationDispose(() => {
    libraryModel.sort(null);
    clear();
    suppressClickScope = null;
    resetSidebarSwipe();
  });

  listen(
    window,
    "contextmenu",
    (event) => {
      if (!activePointer) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );

  // Prevent trailing click after pointer drag (so dragging a file/folder never opens or toggles it).
  listen(
    window,
    "pointerdown",
    () => {
      suppressClickScope = null;
    },
    true,
  );
  listen(
    window,
    "click",
    (event) => {
      if (
        !event.detail ||
        !suppressClickScope ||
        !(event.target instanceof Node) ||
        !suppressClickScope.contains(event.target)
      )
        return;
      suppressClickScope = null;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );

  // Mobile sidebar swipe-left-to-close gesture (yields to vertical scrolling and item long-press drag).
  listen(element("sidebar"), "pointerdown", (event) => {
    if (event.pointerType !== "touch" || !appState.compactLayout.matches) return;
    if (document.body.dataset.sidebar !== "open") return;
    if (sidebarSwipe || activePointer) {
      resetSidebarSwipe();
      cancelPending();
      return;
    }
    if (event.target instanceof Element && event.target.closest("input, textarea, select")) return;
    sidebarSwipe = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      origin: 0,
      travel: 0,
      lastX: event.clientX,
      lastTime: event.timeStamp,
      speed: 0,
    };
  });

  // Pointer-driven live drag on #file-list.
  listen(element("file-list"), "pointerdown", (event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (!(event.target instanceof Element)) return;
    if (event.target.closest(".directory-actions, .tree-inline-rename, input")) return;
    if (activePointer || (pending && pending.pointerId !== event.pointerId)) return;
    const row = sourceRow(event.target, event.clientY);
    if (!row) return;
    const nextSource = makeSource(row);
    if (!nextSource) return;
    cancelPending();
    if (event.isTrusted && event.pointerType !== "touch") event.target.setPointerCapture(event.pointerId);
    const rect = row.getBoundingClientRect();
    const state: PendingPointer = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      source: nextSource,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
      native: event.isTrusted,
      holdTimer: null,
    };
    pending = state;
    if (event.pointerType === "touch") {
      state.holdTimer = window.setTimeout(() => {
        if (pending === state) {
          sidebarSwipe = null;
          startPointerDrag(state, state.lastX, state.lastY);
        }
      }, TOUCH_HOLD_MS);
    }
  });

  listen(window, "pointermove", (event) => {
    if (activePointer && event.pointerId === activePointer.pointerId) {
      updatePointerDrag(event.clientX, event.clientY);
      return;
    }
    if (pending && event.pointerId === pending.pointerId) {
      pending.lastX = event.clientX;
      pending.lastY = event.clientY;
      const dx = event.clientX - pending.startX;
      const dy = event.clientY - pending.startY;
      const dist = Math.hypot(dx, dy);
      if (pending.pointerType === "touch") {
        if (dist > TOUCH_CANCEL_DRIFT) cancelPending();
      } else if (dist >= MOUSE_THRESHOLD) {
        startPointerDrag(pending, event.clientX, event.clientY);
        return;
      }
    }
    if (sidebarSwipe && event.pointerId === sidebarSwipe.pointerId && !activePointer) {
      if (!appState.compactLayout.matches || document.body.dataset.sidebar !== "open") {
        resetSidebarSwipe();
        return;
      }
      const dx = event.clientX - sidebarSwipe.startX;
      const dy = event.clientY - sidebarSwipe.startY;
      if (!sidebarSwipe.active) {
        if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx)) {
          sidebarSwipe = null;
          return;
        }
        if (dx < -8 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          cancelPending();
          const sidebar = element("sidebar");
          const rect = sidebar.getBoundingClientRect();
          sidebarSwipe.active = true;
          sidebarSwipe.origin = rect.left - sidebar.offsetLeft;
          sidebarSwipe.travel = rect.width + sidebar.offsetLeft;
          sidebar.setAttribute("data-swiping", "");
        }
      }
      if (sidebarSwipe.active) {
        const x = Math.max(-sidebarSwipe.travel, Math.min(0, sidebarSwipe.origin + dx));
        element("sidebar").style.setProperty("--sidebar-drag-x", `${x}px`);
        if (event.timeStamp > sidebarSwipe.lastTime) {
          sidebarSwipe.speed = (sidebarSwipe.lastX - event.clientX) / (event.timeStamp - sidebarSwipe.lastTime);
          sidebarSwipe.lastX = event.clientX;
          sidebarSwipe.lastTime = event.timeStamp;
        }
      }
    }
  });

  listen(
    element("sidebar"),
    "touchmove",
    (event) => {
      if (activePointer || sidebarSwipe?.active) event.preventDefault();
    },
    { passive: false },
  );

  listen(window, "pointerup", (event) => {
    if (sidebarSwipe && event.pointerId === sidebarSwipe.pointerId) {
      const distance = sidebarSwipe.startX - event.clientX;
      const flick = distance >= 24 && sidebarSwipe.speed > 0.5 && event.timeStamp - sidebarSwipe.lastTime < 80;
      const shouldClose = sidebarSwipe.active && (distance >= 56 || flick);
      const wasActive = sidebarSwipe.active;
      resetSidebarSwipe();
      if (wasActive) armClickSuppression(element("sidebar"));
      if (shouldClose) setSidebar(false, true);
    }
    if (pending && event.pointerId === pending.pointerId) {
      const { source: from, startX, startY, pointerType } = pending;
      cancelPending();
      if (pointerType !== "touch" && Math.hypot(event.clientX - startX, event.clientY - startY) >= MOUSE_THRESHOLD) {
        armClickSuppression(element("sidebar"));
        commitDrop(from, hitAt(document.elementFromPoint(event.clientX, event.clientY), event.clientY, from, occupied));
      }
    }
    if (!activePointer || event.pointerId !== activePointer.pointerId || !source) return;
    const from = source;
    const target = hitAt(document.elementFromPoint(event.clientX, event.clientY), event.clientY, from, occupied);
    armClickSuppression(element("sidebar"));
    clear();
    commitDrop(from, target);
  });

  listen(element("file-list"), "lostpointercapture", (event) => {
    if (event.target === element("file-list") && activePointer?.pointerId === event.pointerId)
      cancelActivePointerDrag();
  });
  listen(window, "blur", () => {
    resetSidebarSwipe();
    cancelActivePointerDrag();
  });
  listen(appState.compactLayout, "change", resetSidebarSwipe);

  listen(window, "pointercancel", (event) => {
    if (sidebarSwipe && event.pointerId === sidebarSwipe.pointerId) resetSidebarSwipe();
    if (pending && event.pointerId === pending.pointerId) cancelPending();
    if (activePointer && event.pointerId === activePointer.pointerId) cancelActivePointerDrag();
  });

  listen(window, "keydown", (event) => {
    if (event.key === "Escape" && activePointer) {
      event.preventDefault();
      event.stopPropagation();
      cancelActivePointerDrag();
    }
  });

  // Retain synthetic DragEvent support for programmatic drag benchmarks and automation.
  listen(element("file-list"), "dragstart", (event) => {
    const node = event.target;
    const row = node instanceof Element ? node.closest<HTMLElement>("[data-entry-path]") : null;
    if (!row) return;
    const nextSource = makeSource(row);
    if (
      event.isTrusted ||
      !nextSource ||
      (node instanceof Element && node.closest(".directory-actions")) ||
      !event.dataTransfer
    ) {
      event.preventDefault();
      return;
    }
    clear();
    source = nextSource;
    row.dataset.dragging = "true";
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-folio-tree-entry", "move");
  });
  listen(element("file-list"), "dragend", () => {
    if (source && !activePointer) clear();
  });
  listen(element("app-shell"), "dragover", (event) => {
    if (!source || activePointer || !event.dataTransfer) return;
    const target = event.target instanceof Element ? hitAt(event.target, event.clientY, source, occupied, true) : null;
    mark(target === "source" ? null : target);
    event.dataTransfer.dropEffect = target ? "move" : "none";
    if (target) event.preventDefault();
  });
  listen(element("app-shell"), "dragleave", (event) => {
    if (
      source &&
      !activePointer &&
      (!(event.relatedTarget instanceof Node) || !element("app-shell").contains(event.relatedTarget))
    )
      mark(null);
  });
  listen(element("app-shell"), "drop", (event) => {
    if (!source || activePointer) return;
    event.preventDefault();
    const from = source;
    const target = event.target instanceof Element ? hitAt(event.target, event.clientY, from, occupied, true) : null;
    clear();
    commitDrop(from, target);
  });
}
