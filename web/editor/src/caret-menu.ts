import type { EditorView } from "@milkdown/prose/view";
import type { Lifetime } from "../../shared/lifetime.ts";

export function createCaretMenuPositioner(
  menu: HTMLElement,
  anchor: () => { view: EditorView; position: number } | null,
  close: () => void,
  lifetime: Lifetime,
) {
  let frame = 0;
  let placement: "above" | "below" | null = null;
  let listening = false;
  function reset() {
    cancelAnimationFrame(frame);
    frame = 0;
    placement = null;
    menu.style.removeProperty("max-height");
    window.removeEventListener("scroll", scroll, true);
    listening = false;
  }
  function scroll(event: Event) {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    position();
  }
  function position() {
    if (!listening) {
      window.addEventListener("scroll", scroll, true);
      listening = true;
    }
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const target = anchor();
      if (menu.hidden || !target) return;
      const coordinates = target.view.coordsAtPos(target.position);
      const viewport = target.view.dom.closest("[data-editor-scroller]")?.getBoundingClientRect();
      if (
        coordinates.bottom <= Math.max(0, viewport?.top ?? 0) ||
        coordinates.top >= Math.min(innerHeight, viewport?.bottom ?? innerHeight) ||
        coordinates.right < 0 ||
        coordinates.left > innerWidth
      ) {
        close();
        return;
      }
      const below = Math.max(0, innerHeight - 12 - coordinates.bottom - 8);
      const above = Math.max(0, coordinates.top - 8 - 12);
      if (placement === null) {
        const height = menu.getBoundingClientRect().height;
        placement = height <= below || below >= above ? "below" : "above";
      }
      menu.style.maxHeight = `${Math.min(352, placement === "below" ? below : above)}px`;
      const bounds = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(12, Math.min(coordinates.left, innerWidth - bounds.width - 12))}px`;
      menu.style.top = placement === "above" ? "auto" : `${coordinates.bottom + 8}px`;
      menu.style.bottom =
        placement === "above"
          ? `${Math.min(innerHeight - 12 - bounds.height, innerHeight - coordinates.top + 8)}px`
          : "auto";
    });
  }
  lifetime.defer(reset);
  return { position, reset };
}
