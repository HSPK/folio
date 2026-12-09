import { element } from "../../types/elements";

const FLIP_DURATION_MS = 170;
const animations = new Map<HTMLElement, Animation>();

export function settleSiblings() {
  for (const animation of animations.values()) animation.cancel();
  animations.clear();
}

function reducedMotion(): boolean {
  return (
    document.documentElement.dataset.reducedMotion === "true" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Measure a row's true layout bounds, subtracting any active FLIP translateY on its parent item. */
export function layoutBounds(row: HTMLElement): { top: number; height: number } {
  const rect = row.getBoundingClientRect();
  let offsetY = 0;
  for (let li = row.closest("li"); animations.size && li; li = li.parentElement?.closest("li") ?? null) {
    if (!animations.has(li)) continue;
    const transform = getComputedStyle(li).transform;
    if (transform && transform !== "none") offsetY += new DOMMatrixReadOnly(transform).m42;
  }
  return { top: rect.top - offsetY, height: rect.height };
}

export function createDragGhost(row: HTMLElement, width: number, height: number): HTMLElement {
  const ghost = document.createElement("div");
  ghost.className = "tree-drag-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.style.width = `${Math.round(width)}px`;
  ghost.style.height = `${Math.round(height)}px`;
  const icon = row.querySelector<HTMLElement>(".tree-entry-icon")?.cloneNode(true);
  if (icon instanceof HTMLElement) {
    icon.removeAttribute("role");
    icon.removeAttribute("tabindex");
    if (icon.classList.contains("tree-folder-icon")) {
      const open = row.closest<HTMLDetailsElement>("details.directory")?.open ?? false;
      icon.querySelector(".tree-folder-chevron")?.remove();
      icon.querySelector(open ? ".tree-folder-closed" : ".tree-folder-open")?.remove();
    }
    ghost.append(icon);
  }
  const label = document.createElement("span");
  label.className = "tree-drag-ghost-label";
  label.textContent = row.querySelector<HTMLElement>(".file-name, .directory-label")?.textContent ?? "";
  ghost.append(label);
  document.body.append(ghost);
  return ghost;
}

export function flipSiblings(container: HTMLElement | null, sourceLi: HTMLElement | null, mutate: () => void): void {
  if (!container || reducedMotion()) return mutate();
  const before = new Map<HTMLElement, number>();
  for (const child of container.children) {
    if (child instanceof HTMLElement) before.set(child, child.getBoundingClientRect().top);
  }
  mutate();
  for (const child of container.children) {
    if (!(child instanceof HTMLElement) || child === sourceLi) continue;
    const prevTop = before.get(child);
    if (prevTop === undefined) continue;
    animations.get(child)?.cancel();
    animations.delete(child);
    const delta = prevTop - child.getBoundingClientRect().top;
    if (Math.abs(delta) > 0.5) {
      const animation = child.animate([{ transform: `translateY(${delta}px)` }, { transform: "none" }], {
        duration: FLIP_DURATION_MS,
        easing: "cubic-bezier(.22, 1, .36, 1)",
      });
      animations.set(child, animation);
      animation.onfinish = () => {
        if (animations.get(child) === animation) animations.delete(child);
      };
    }
  }
}

export function treeScrollContainer(): HTMLElement {
  const nav = element("file-nav");
  return nav.querySelector<HTMLElement>("[data-overlayscrollbars-viewport]") ?? nav;
}
