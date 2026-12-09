import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "@folio/pdf-runtime";
import { errorContext } from "../../types/errors";

const MAX_RENDERED_PAGES = 12;
const MAX_CANVAS_PIXELS = 8_000_000;
const MAX_CANVAS_EDGE = 4096;
const MAX_PAGE_WIDTH = 960;

export function needsInlinePdfViewer(): boolean {
  if (navigator.pdfViewerEnabled === false) return true;
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports a macOS desktop user agent while still using WebKit's single-page iframe PDF view.
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function pageRenderWidth(body: HTMLElement): number {
  const width = body.clientWidth || body.parentElement?.clientWidth || window.innerWidth || 360;
  return Math.max(220, Math.min(Math.floor(width - 20), MAX_PAGE_WIDTH));
}

function boundedScale(pageWidth: number, pageHeight: number, targetCssWidth: number) {
  const cssScale = targetCssWidth / pageWidth;
  const cssHeight = pageHeight * cssScale;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  const maxEdge = Math.max(targetCssWidth * dpr, cssHeight * dpr);
  if (maxEdge > MAX_CANVAS_EDGE) dpr *= MAX_CANVAS_EDGE / maxEdge;
  const pixels = targetCssWidth * dpr * (cssHeight * dpr);
  if (pixels > MAX_CANVAS_PIXELS) dpr *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
  return { cssScale, dpr: Math.max(1, dpr) };
}

function releaseCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

export async function openInlinePdfViewer(options: {
  url: string;
  title: string;
  body: HTMLDivElement;
  tools: HTMLDivElement;
  status: HTMLParagraphElement;
  signal: AbortSignal;
}) {
  const { url, title, body, tools, status, signal } = options;
  body.setAttribute("aria-busy", "true");
  let loadingTask: PDFDocumentLoadingTask | null = null;
  let pdf: PDFDocumentProxy | null = null;
  let activeRender: RenderTask | null = null;
  let intersection: IntersectionObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let resizeTimer: number | undefined;
  const slots: HTMLDivElement[] = [];

  const cleanup = () => {
    window.clearTimeout(resizeTimer);
    intersection?.disconnect();
    resizeObserver?.disconnect();
    try {
      activeRender?.cancel();
    } catch {
      // Ignore already-completed render tasks during teardown.
    }
    activeRender = null;
    for (const slot of slots) releaseCanvas(slot.querySelector("canvas"));
    slots.length = 0;
    void pdf?.destroy();
    void loadingTask?.destroy();
    pdf = null;
    loadingTask = null;
  };
  signal.addEventListener("abort", cleanup, { once: true });

  try {
    const pdfjs = await import("@folio/pdf-runtime");
    if (signal.aborted) return;
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.mjs";
    loadingTask = pdfjs.getDocument({
      url,
      cMapUrl: "/pdf-cmaps/",
      cMapPacked: true,
      isEvalSupported: false,
      useSystemFonts: true,
    });
    pdf = await loadingTask.promise;
    if (signal.aborted) return;

    const totalPages = pdf.numPages;
    const firstPage = await pdf.getPage(1);
    if (signal.aborted) return;
    const firstViewport = firstPage.getViewport({ scale: 1 });
    const defaultAspect = `${firstViewport.width} / ${firstViewport.height}`;

    const viewer = document.createElement("div");
    viewer.className = "pdf-viewer";
    viewer.setAttribute("role", "document");
    viewer.setAttribute("aria-label", title);

    const indicator = document.createElement("span");
    indicator.className = "pdf-page-indicator";
    indicator.textContent = `1 / ${totalPages}`;
    tools.prepend(indicator);

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const slot = document.createElement("div");
      slot.className = "pdf-page-slot";
      slot.dataset.page = String(pageNumber);
      slot.setAttribute("aria-label", `Page ${pageNumber} of ${totalPages}`);
      slot.style.aspectRatio = defaultAspect;
      viewer.append(slot);
      slots.push(slot);
    }
    body.replaceChildren(viewer);

    let targetWidth = pageRenderWidth(body);
    let currentPage = 1;
    let draining = false;
    const inWindow = new Set<number>([1]);
    if (totalPages > 1) inWindow.add(2);
    const renderedWidths = new Map<number, number>();
    const queued = new Set<number>(inWindow);

    const updateCurrentPage = () => {
      if (signal.aborted || !slots.length) return;
      const viewTop = body.scrollTop;
      const viewBottom = viewTop + body.clientHeight;
      let best = currentPage;
      if (viewTop <= 2) {
        best = 1;
      } else if (viewBottom >= body.scrollHeight - 2) {
        best = totalPages;
      } else {
        let bestVisible = -1;
        for (let i = 0; i < slots.length; i++) {
          const top = slots[i].offsetTop;
          const bottom = top + slots[i].offsetHeight;
          const visible = Math.min(bottom, viewBottom) - Math.max(top, viewTop);
          if (visible > bestVisible) {
            bestVisible = visible;
            best = i + 1;
          }
        }
      }
      if (best !== currentPage) {
        currentPage = best;
        indicator.textContent = `${currentPage} / ${totalPages}`;
      }
    };

    const evictDistantPages = () => {
      while (renderedWidths.size > MAX_RENDERED_PAGES) {
        let candidate: number | null = null;
        let maxDistance = -1;
        for (const pageNumber of renderedWidths.keys()) {
          if (inWindow.has(pageNumber)) continue;
          const distance = Math.abs(pageNumber - currentPage);
          if (distance > maxDistance) {
            maxDistance = distance;
            candidate = pageNumber;
          }
        }
        if (candidate === null) break;
        renderedWidths.delete(candidate);
        releaseCanvas(slots[candidate - 1]?.querySelector("canvas") ?? null);
      }
    };

    const nextQueuedPage = (): number | null => {
      let best: number | null = null;
      let bestScore = Infinity;
      for (const pageNumber of queued) {
        if (renderedWidths.get(pageNumber) === targetWidth) {
          queued.delete(pageNumber);
          continue;
        }
        const score = Math.abs(pageNumber - currentPage) + (inWindow.has(pageNumber) ? 0 : 1000);
        if (score < bestScore) {
          bestScore = score;
          best = pageNumber;
        }
      }
      return best;
    };

    const renderPage = async (pageNumber: number) => {
      if (signal.aborted || !pdf) return;
      const slot = slots[pageNumber - 1];
      if (!slot) return;
      const renderWidth = targetWidth;
      const page = pageNumber === 1 ? firstPage : await pdf.getPage(pageNumber);
      if (signal.aborted || !pdf) return;
      const base = page.getViewport({ scale: 1 });
      slot.style.aspectRatio = `${base.width} / ${base.height}`;
      const { cssScale, dpr } = boundedScale(base.width, base.height, renderWidth);
      const viewport = page.getViewport({ scale: cssScale * dpr });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) return;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      const task = page.render({ canvasContext: context, viewport });
      activeRender = task;
      try {
        await task.promise;
      } catch (cause) {
        releaseCanvas(canvas);
        if (signal.aborted || (cause instanceof Error && cause.name === "RenderingCancelledException")) return;
        throw cause;
      } finally {
        if (activeRender === task) activeRender = null;
      }
      if (signal.aborted || !slot.isConnected) {
        releaseCanvas(canvas);
        return;
      }
      const previous = slot.querySelector("canvas");
      slot.append(canvas);
      releaseCanvas(previous);
      renderedWidths.set(pageNumber, renderWidth);
      if (pageNumber === 1) {
        body.removeAttribute("aria-busy");
        status.textContent = "";
      }
      evictDistantPages();
    };

    const drainQueue = async () => {
      if (draining || signal.aborted) return;
      draining = true;
      try {
        while (!signal.aborted) {
          const pageNumber = nextQueuedPage();
          if (pageNumber === null) break;
          queued.delete(pageNumber);
          await renderPage(pageNumber);
        }
      } catch (cause) {
        if (!signal.aborted) {
          body.removeAttribute("aria-busy");
          status.textContent = errorContext(cause).message;
        }
      } finally {
        draining = false;
        if (!signal.aborted && queued.size > 0) void drainQueue();
      }
    };

    intersection = new IntersectionObserver(
      (entries) => {
        if (signal.aborted) return;
        for (const entry of entries) {
          const pageNumber = Number((entry.target as HTMLElement).dataset.page);
          if (!Number.isInteger(pageNumber)) continue;
          if (entry.isIntersecting) {
            inWindow.add(pageNumber);
            if (renderedWidths.get(pageNumber) !== targetWidth) queued.add(pageNumber);
          } else {
            inWindow.delete(pageNumber);
          }
        }
        void drainQueue();
      },
      { root: body, rootMargin: "120% 0px" },
    );
    for (const slot of slots) intersection.observe(slot);

    body.addEventListener("scroll", updateCurrentPage, { passive: true, signal });

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (signal.aborted) return;
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          if (signal.aborted) return;
          const nextWidth = pageRenderWidth(body);
          if (Math.abs(nextWidth - targetWidth) < 8) return;
          targetWidth = nextWidth;
          for (const pageNumber of inWindow) queued.add(pageNumber);
          void drainQueue();
        }, 160);
      });
      resizeObserver.observe(body);
    }

    void drainQueue();
  } catch (cause) {
    if (!signal.aborted) {
      body.removeAttribute("aria-busy");
      status.textContent = errorContext(cause).message;
    }
  }
}
