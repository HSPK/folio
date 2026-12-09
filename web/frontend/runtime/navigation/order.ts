import { buildFileTree, type FileTree } from "@folio/model";
import {
  orderedChildren,
  orderId,
  placeRelative,
  relocateOrderId,
  type BranchOrder,
  type Insertion,
} from "../../models/tree-order";
import { authenticationSession } from "../../state/authentication";
import { libraryCatalog, libraryModel, libraryView } from "../../state/library";
import { projectModel } from "../../state/projects";
import { appState } from "../core/bootstrap";
import { readLayoutPreference, storeLayoutPreference } from "../core/layout";
import { settingsState } from "../preferences/settings";

function preferenceKey() {
  const { mode, scope } = authenticationSession;
  if (scope.signal.aborted || !appState.currentRoot) return null;
  const project = mode === "users" ? projectModel.active?.id : appState.currentRoot;
  if (!project || !(mode === "launchToken" || (mode === "users" && scope.principal))) return null;
  return `folio.tree.order.${JSON.stringify([mode, scope.principal, project])}`;
}

export function restoreTreeOrder(): void {
  const key = preferenceKey();
  const order = new Map<string, string[]>();
  try {
    const saved: unknown = key && JSON.parse(readLayoutPreference(key) ?? "null");
    if (Array.isArray(saved))
      for (const pair of saved) {
        if (!Array.isArray(pair)) continue;
        const [parent, ids] = pair;
        if (typeof parent === "string" && Array.isArray(ids) && ids.every((id) => typeof id === "string"))
          order.set(parent, ids);
      }
  } catch {
    // Ignore malformed local preferences; the authorized server tree is the only source of rows.
  }
  libraryModel.setOrder(order);
}

export function persistTreeOrder(): void {
  const key = preferenceKey();
  if (key) storeLayoutPreference(key, JSON.stringify([...libraryCatalog.order]));
}

export interface Placement {
  parent: string;
  anchor: string | null;
  position: Insertion | "inside";
}

export function planInsertion({ parent, anchor, position }: Placement, source: string): BranchOrder | undefined {
  // A reorder in a filtered view must not discard or shift the other siblings out of their saved order.
  let branch: FileTree | undefined =
    libraryView.query.trim() || settingsState.hiddenPatterns.length || libraryView.moving
      ? buildFileTree([...libraryCatalog.files, ...libraryCatalog.panelFiles], libraryCatalog.directories)
      : libraryView.tree;
  for (const part of parent ? parent.split("/") : []) {
    branch = branch.directories.find((child) => child.name === part);
    if (!branch) return;
  }
  const key = orderId(branch);
  const current = orderedChildren(branch, libraryModel.branchOrder(key, parent)).map(orderId);
  const next = placeRelative(current, source, anchor, position === "before" ? "before" : "after");
  return next ? { key, ids: next } : undefined;
}

export function commitInsertion(order: BranchOrder) {
  libraryModel.setOrder(new Map(libraryCatalog.order).set(order.key, [...order.ids]));
  persistTreeOrder();
}

export function relocateTreeOrder(entry: { path: string; id?: string }, destination: string, placement?: BranchOrder) {
  const remap = (key: string) => relocateOrderId(key, entry.path, destination);
  const source = orderId(entry);
  // Path-keyed descendants (notably panel files) keep their order when their folder moves.
  const order = new Map(
    [...libraryCatalog.order].map(
      ([key, ids]) => [remap(key), (placement ? ids.filter((id) => id !== source) : ids).map(remap)] as const,
    ),
  );
  if (placement) order.set(placement.key, [...placement.ids]);
  libraryModel.setOrder(order);
  persistTreeOrder();
}
