import { authenticationSession } from "../../state/authentication";
import { documentSession } from "../../state/document";
import { shell } from "../../state/shell";
import { element, requireValue } from "../../types/elements";

import { refreshControls } from "../accounts/authentication";
import { appState, dirty } from "../core/bootstrap";
import { notice, setText } from "../core/dom";
import { listen, onApplicationDispose } from "../lifecycle";
import { publicState } from "../sharing/public";
import {
  collaboration,
  connectCollaboration,
  saveCollaboration,
  startCollaboration,
  stopCollaboration,
} from "./collaboration";
import { documentParticipation, stopDocumentParticipation } from "./participation";

let peerColors: number;
let cursorFrame: number | null;
let publishTimer: number | null;
let lastPublished: number;

export function initializeCollaborationPresence(): void {
  peerColors = 12;
  cursorFrame = null;
  publishTimer = null;
  lastPublished = -Infinity;
  onApplicationDispose(() => {
    if (cursorFrame !== null) cancelAnimationFrame(cursorFrame);
    if (publishTimer !== null) clearTimeout(publishTimer);
    cursorFrame = null;
    publishTimer = null;
  });
  listen(document, "selectionchange", publishCollaborativeCursor);
  listen(element("document-panes"), "scroll", schedulePeerCursors, true);
  listen(document, "folio-node-panel-layout", schedulePeerCursors);
  listen(window, "resize", schedulePeerCursors);
  const source = element("editor");
  const resize = new ResizeObserver(() => {
    if (!hasPeerCursors()) return;
    if (cursorFrame !== null) cancelAnimationFrame(cursorFrame);
    drawPeerCursors();
  });
  resize.observe(source);
  resize.observe(element("document-panes"));
  const appearance = new MutationObserver(schedulePeerCursors);
  appearance.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style", "class", "dir", "lang"],
  });
  appearance.observe(source, { attributes: true, attributeFilter: ["wrap", "style", "dir", "lang", "class"] });
  onApplicationDispose(() => {
    resize.disconnect();
    appearance.disconnect();
  });
  listen(document.fonts, "loadingdone", schedulePeerCursors);
  listen(document.fonts, "loadingerror", schedulePeerCursors);
  listen(appState.compactLayout, "change", renderCollaborators);
  listen(element("collaboration-join"), "click", () => {
    if (documentParticipation?.preparing && !collaboration) {
      stopDocumentParticipation();
      collaborationNotice("Collaboration paused");
      renderCollaborators();
      refreshControls();
      return;
    }
    if (collaboration?.connected) {
      if (dirty() || collaboration.pending.size || collaboration.saving) {
        collaborationNotice("Save shared changes first", true);
        saveCollaboration();
        return;
      }
      stopDocumentParticipation();
      stopCollaboration();
      refreshControls();
    } else if (collaboration) void connectCollaboration(collaboration);
    else void startCollaboration();
  });
}
export function collaborationNotice(message: string, error = false): void {
  notice(element("collaboration-message"), message, error ? "warning" : "");
}

export function renderCollaborators(): void {
  const current = collaboration;
  const preparing = Boolean(documentParticipation?.preparing);
  element("collaboration-join").hidden =
    !documentSession.resourceId ||
    (!current && !preparing && (authenticationSession.mode === "users" || publicState.publicView));
  element("collaboration-join").disabled = Boolean(current?.connecting);
  setText(
    element("collaboration-join"),
    current?.connected
      ? appState.compactLayout.matches
        ? `${Math.max(1, current.users?.length ?? 1)} online`
        : "Collaborating"
      : current
        ? "Reconnect"
        : preparing
          ? "Preparing"
          : "Collaborate",
  );
  element("collaboration-join").setAttribute("aria-pressed", String(Boolean(current?.connected)));
  const people = element("collaboration-people");
  const users = current?.users ?? [];
  element("collaboration-join").setAttribute(
    "aria-label",
    current?.connected
      ? `Collaborating with ${users.map((user) => user.name).join(", ")}. Leave collaborative editing`
      : element("collaboration-join").textContent,
  );
  const limit = appState.compactLayout.matches ? 2 : 5;
  for (const [index, user] of users.slice(0, limit).entries()) {
    let avatar = people.children[index] as HTMLElement | undefined;
    if (avatar?.dataset.peer !== user.id) {
      const element = document.createElement("span");
      element.dataset.peer = user.id;
      element.setAttribute("role", "img");
      if (avatar) avatar.replaceWith(element);
      else people.append(element);
      avatar = element;
    }
    const color = `collaboration-avatar peer-color-${(user.color ?? 0) % peerColors}`;
    const label = `${user.name}${user.id === requireValue(current).me?.id ? " (you)" : ""}`;
    if (avatar.className !== color) avatar.className = color;
    if (avatar.getAttribute("aria-label") !== label) avatar.setAttribute("aria-label", label);
    setText(avatar, user.name.slice(0, 2).toUpperCase());
  }
  if (users.length > limit) {
    let more = people.children[limit] as HTMLElement | undefined;
    if (!more || more.dataset.peer) {
      const element = document.createElement("span");
      element.className = "collaboration-avatar";
      if (more) more.replaceWith(element);
      else people.append(element);
      more = element;
    }
    setText(more, `+${users.length - limit}`);
  }
  while (people.children.length > Math.min(users.length, limit + 1)) people.lastElementChild!.remove();
  schedulePeerCursors();
}

export function collaborativeSelection(model = false) {
  const mode = shell.view;
  if (mode === "rich") return appState.inlineEditor.getSelection({ model });
  if (mode === "editor" || mode === "split") return appState.editor.getSelection();
  return null;
}

function drawPeerCursors(): void {
  cursorFrame = null;
  const current = collaboration;
  const mode = shell.view;
  const container = element("collaboration-cursors");
  const remaining = new Map(
    Array.from(container.children, (node) => {
      const cursor = node as HTMLElement;
      return [cursor.dataset.peer!, cursor] as const;
    }),
  );
  const visible = [];
  if (current?.connected && mode !== "preview") {
    const viewport = mode === "rich" ? appState.inlineEditor.viewportRect() : appState.editor.viewportRect();
    const peers = current.users.flatMap((user) => {
      const selection = user.id !== current.me?.id && user.cursor ? current.shared.resolve(user.cursor) : null;
      return selection ? [{ user, position: selection.to }] : [];
    });
    const rects =
      mode === "rich"
        ? peers.map(({ position }) => appState.inlineEditor.cursorRect(position))
        : appState.editor.peerCursorRects(
            peers.map(({ position }) => position),
            viewport,
          );
    for (const [i, { user }] of peers.entries()) {
      const rect = rects[i];
      if (
        !rect ||
        rect.top < viewport.top ||
        rect.bottom > viewport.bottom ||
        rect.left < viewport.left ||
        rect.left > viewport.right
      )
        continue;
      visible.push({ user, rect });
    }
  }
  // Finish measuring all editors before moving any overlays.
  const origin = visible.length ? container.getBoundingClientRect() : null;
  for (const { user, rect } of visible) {
    let cursor = remaining.get(user.id);
    if (!cursor) {
      cursor = document.createElement("span");
      cursor.dataset.peer = user.id;
      cursor.setAttribute("aria-hidden", "true");
      const name = document.createElement("span");
      name.className = "collaboration-caret-name";
      cursor.append(name);
      container.append(cursor);
    }
    remaining.delete(user.id);
    const color = `collaboration-caret peer-color-${(user.color ?? 0) % peerColors}`;
    if (cursor.className !== color) cursor.className = color;
    const label = cursor.firstElementChild!;
    if (label.textContent !== user.name) label.textContent = user.name;
    cursor.style.left = `${rect.left - origin!.left}px`;
    cursor.style.top = `${rect.top - origin!.top}px`;
    cursor.style.height = `${Math.max(14, rect.bottom - rect.top)}px`;
  }
  for (const node of remaining.values()) node.remove();
}

function hasPeerCursors() {
  const current = collaboration;
  return (
    element("collaboration-cursors").childElementCount ||
    (current?.connected && current.users.some((user) => user.id !== current.me?.id && user.cursor))
  );
}

export function schedulePeerCursors(): void {
  if (cursorFrame === null && hasPeerCursors()) cursorFrame = requestAnimationFrame(drawPeerCursors);
}

export function publishCollaborativeCursor(): void {
  if (!collaboration?.connected || publishTimer !== null) return;
  // Presence is disposable; a fast pointer on a 144 Hz display must not
  // exhaust the socket's message budget or delay reliable document edits.
  publishTimer = window.setTimeout(
    () => {
      publishTimer = null;
      sendCursor();
    },
    Math.max(0, lastPublished + 1000 / 30 - performance.now()),
  );
}

function sendCursor(): void {
  const current = collaboration;
  if (!current?.connected || current.socket?.readyState !== WebSocket.OPEN || current.applying || current.composing)
    return;
  const selection = current.shared.relative(collaborativeSelection());
  const cursor = selection ? { ...selection, mode: shell.view } : null;
  const signature = JSON.stringify(cursor);
  if (signature === current.cursorSignature) return;
  lastPublished = performance.now();
  current.cursorSignature = signature;
  current.socket.send(JSON.stringify({ type: "cursor", cursor }));
}
