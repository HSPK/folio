import { entryDestination } from "@folio/model";
import { orderId } from "../../models/tree-order";
import { libraryView } from "../../state/library";
import { element } from "../../types/elements";
import { appState } from "../core/bootstrap";
import { projectCanMove } from "../projects/permissions";
import { layoutBounds } from "./drag-visuals";
import type { Placement } from "./order";

export interface Source {
  row: HTMLElement;
  path: string;
  kind: "file" | "directory";
  id?: string;
  current: () => boolean;
}

export interface Target extends Placement {
  marker: HTMLElement;
  destination: string;
}

const rowSelector = ":scope > [data-entry-path], :scope > details > summary[data-entry-path]";
const heading = ".library-heading[data-directory-path]";
type RowHit = { row: HTMLElement; forced?: Placement["position"] };

// Use the layout slots, not the animated pixels or the <ul>/<li> under a gap in the tree.
function rowAt(branch: Element, y: number): RowHit | null {
  const children = branch.children;
  let low = 0,
    high = children.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const bounds = layoutBounds(children[mid] as HTMLElement);
    if (y >= bounds.top + bounds.height) low = mid + 1;
    else high = mid;
  }
  const item = children[Math.min(low, children.length - 1)];
  const row = item?.querySelector<HTMLElement>(rowSelector);
  if (!row) {
    const parent = branch.parentElement;
    const folder =
      !children.length && parent?.matches("details") && parent.querySelector<HTMLElement>(":scope > summary");
    return folder ? { row: folder, forced: "inside" } : null;
  }
  if (low === children.length) return { row, forced: "after" };
  const bounds = layoutBounds(row);
  if (y < bounds.top) return { row, forced: "before" };
  if (row.parentElement instanceof HTMLDetailsElement && row.parentElement.open && y >= bounds.top + bounds.height) {
    const nested = row.parentElement.querySelector(":scope > ul");
    if (nested) return rowAt(nested, y);
  }
  return { row };
}

export function sourceRow(node: Element, y: number) {
  const direct = node.closest<HTMLElement>("[data-entry-path]");
  if (direct) return direct;
  const row = rowAt(element("file-list"), y)?.row;
  if (!row) return null;
  const bounds = layoutBounds(row);
  return y >= bounds.top && y < bounds.top + bounds.height ? row : null;
}

export function hitAt(
  node: Element | null,
  y: number,
  from: Source,
  occupied: (path: string) => boolean,
  synthetic = false,
): Target | "source" | null {
  if (
    !node ||
    !from.current() ||
    !from.row.isConnected ||
    from.row.dataset.entryPath !== from.path ||
    from.row.dataset.resourceId !== from.id
  )
    return null;
  const header = node.closest<HTMLElement>(heading);
  const direct = synthetic ? node.closest<HTMLElement>("[data-entry-path]") : null;
  if (!header && (!node.closest("#file-nav") || node.closest(".os-scrollbar"))) return null;
  const explicit = header ?? direct;
  const hit: RowHit | null = explicit ? { row: explicit } : rowAt(element("file-list"), y);
  if (!hit) return null;
  const { row } = hit;
  // A live-reordered expanded folder occupies a whole subtree. Its last child can now
  // be under the stationary pointer; that's still the source slot, not a move into itself.
  if (row === from.row || (from.kind === "directory" && from.row.parentElement?.contains(row))) return "source";
  const path = row.dataset.entryPath ?? "";
  let position = hit.forced ?? "inside";
  if (path && !hit.forced) {
    const bounds = layoutBounds(row);
    const fraction = bounds.height ? (y - bounds.top) / bounds.height : 0.5;
    if (row.dataset.entryKind === "file") position = fraction < 0.5 ? "before" : "after";
    else if (fraction < 0.25) position = "before";
    else if (fraction > 0.75 && !(row.parentElement as HTMLDetailsElement).open) position = "after";
  }
  const parent = position === "inside" ? path : path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const destination = entryDestination(from.path, parent);
  if (from.kind === "directory" && (parent === from.path || parent.startsWith(`${from.path}/`))) return null;
  if (
    destination !== from.path &&
    (appState.movingEntry ||
      appState.connectionState !== "ready" ||
      !projectCanMove(from.path, from.kind, destination) ||
      occupied(destination))
  )
    return null;
  // Only the destination branch has a provisional order. Other siblings can still be sorted during a slow PATCH.
  const move = libraryView.moving;
  if (move?.preview && parent === move.destination.slice(0, Math.max(0, move.destination.lastIndexOf("/"))))
    return null;
  return {
    marker: position === "inside" ? (row.closest("details") ?? row) : (row.closest("li") ?? row),
    position,
    parent,
    destination,
    anchor: position === "inside" ? null : orderId({ id: row.dataset.resourceId, path }),
  };
}
