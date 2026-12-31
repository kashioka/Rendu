import html2pdf from "html2pdf.js";

/**
 * PDF export that renders the document in chunks of whole pages.
 *
 * html2pdf.js draws the entire element into ONE canvas. WebKit leaves a canvas
 * blank once its area passes 2^28 px, so a document longer than ~89 A4 pages
 * produced a PDF whose every page was empty, without any error (#57). Here each
 * chunk is its own html2pdf run: html2canvas only sees a window of the document
 * (the clone is clipped and shifted in `onclone`), and every run appends its
 * pages to the same jsPDF instance (html2pdf's toPdf reuses `prop.pdf`).
 * Chunk heights are whole multiples of html2pdf's own page height, so the page
 * breaks land exactly where a single-pass export would put them.
 */

export interface PdfExportOptions {
  margin: number;
  image: { type: "jpeg" | "png" | "webp"; quality: number };
  html2canvas: { scale: number; backgroundColor: string };
  jsPDF: { unit: string; format: string; orientation: "portrait" | "landscape" };
}

export interface PdfChunk {
  /** Offset of the chunk from the top of the document, in CSS px. */
  offsetCss: number;
  /** Height of the chunk in CSS px; null for the last chunk (natural height). */
  heightCss: number | null;
}

export interface ChunkPlanInput {
  /** Width of html2pdf's container, in CSS px (html2canvas rounds it up). */
  widthCss: number;
  /** Height of the content to export, in CSS px. */
  totalCss: number;
  scale: number;
  /** pageSize.inner.ratio from html2pdf: inner page height / inner page width. */
  innerRatio: number;
  maxPagesPerChunk: number;
}

/** Canvas px height of one PDF page, as html2pdf's toPdf computes it. */
export function pagePx(canvasWidth: number, innerRatio: number): number {
  return Math.floor(canvasWidth * innerRatio);
}

/**
 * Split the document into chunks whose canvas height is a whole number of
 * pages and a whole number of CSS px (canvas px = CSS px * scale).
 */
export function planPdfChunks(input: ChunkPlanInput): PdfChunk[] {
  const { widthCss, totalCss, scale, innerRatio, maxPagesPerChunk } = input;
  const pageCanvasPx = pagePx(Math.ceil(widthCss) * scale, innerRatio);
  let pages = Math.max(1, Math.floor(maxPagesPerChunk));
  while (pages > 1 && (pages * pageCanvasPx) % scale !== 0) pages--;
  // A one-page chunk that is still not a whole CSS px: fall back to the
  // smallest page count that is (at most `scale` pages).
  if ((pages * pageCanvasPx) % scale !== 0) {
    pages = 1;
    while ((pages * pageCanvasPx) % scale !== 0) pages++;
  }
  const chunkCss = (pages * pageCanvasPx) / scale;

  const chunks: PdfChunk[] = [];
  for (let offset = 0; offset + chunkCss < totalCss; offset += chunkCss) {
    chunks.push({ offsetCss: offset, heightCss: chunkCss });
  }
  chunks.push({ offsetCss: chunks.length * chunkCss, heightCss: null });
  return chunks;
}

/** The chunk size keeps a canvas near 1438 x 41000 px (~59M px), far under 2^28. */
const MAX_PAGES_PER_CHUNK = 20;

/** WebKit leaves a canvas blank past this many pixels. */
const MAX_CANVAS_AREA = 2 ** 28;

interface JsPdfLike {
  addPage(): unknown;
  output(type: "blob"): Blob;
}

interface PageSize {
  inner: { ratio: number };
}

function removeOverlays(): void {
  // html2pdf removes its full-window overlay only when rendering succeeds; a
  // leftover one is invisible but swallows every click in the app.
  document.querySelectorAll(".html2pdf__overlay").forEach((o) => o.remove());
}

function paintWrappedCode(inner: HTMLElement): void {
  // html2canvas paints a single background over the union of all the lines,
  // obscuring adjacent text. Give each fragment a solid, non-repeating layer
  // relative to that same box, without changing line breaks or page height.
  for (const code of inner.querySelectorAll("code")) {
    if (code.closest("pre")) continue;
    const rects = code.getClientRects();
    if (rects.length < 2) continue;
    const bounds = code.getBoundingClientRect();
    const color = code.ownerDocument.defaultView!.getComputedStyle(code).backgroundColor;
    const layers = Array.from(rects, (r) => {
      const position = `${r.left - bounds.left}px ${r.top - bounds.top}px`;
      return `linear-gradient(${color}, ${color}) ${position} / ${r.width}px ${r.height}px no-repeat`;
    });
    code.style.setProperty("background", layers.join(", "), "important");
  }
}

export async function renderPdfBlob(el: HTMLElement, opt: PdfExportOptions): Promise<Blob> {
  try {
    // Measure the container html2pdf builds (fixed A4 inner width).
    const probe = html2pdf().set({ ...opt, enableLinks: false }).from(el);
    await probe.toContainer();
    const container = (await probe.get("container")) as HTMLElement;
    const pageSize = (await probe.get("pageSize")) as PageSize;
    // toContainer does not wait for images; an image still loading has no
    // height yet, which would make the document longer than planned.
    await Promise.all(
      Array.from(container.querySelectorAll("img"), (img) => img.decode().catch(() => {})),
    );
    const rect = container.getBoundingClientRect();
    // Render every chunk from this one copy: the live element can change
    // mid-export (file watcher reload), which would mix two versions.
    const snapshot = container.firstElementChild as HTMLElement | null;
    if (!snapshot) throw new Error("html2pdf container is empty");
    snapshot.remove();
    removeOverlays();

    const scale = opt.html2canvas.scale;
    const chunks = planPdfChunks({
      widthCss: rect.width,
      totalCss: rect.height,
      scale,
      innerRatio: pageSize.inner.ratio,
      maxPagesPerChunk: MAX_PAGES_PER_CHUNK,
    });

    let pdf: JsPdfLike | null = null;
    for (const [i, chunk] of chunks.entries()) {
      if (pdf) pdf.addPage();
      const onclone = (doc: Document) => {
        const box = doc.querySelector<HTMLElement>(".html2pdf__container");
        const inner = box?.firstElementChild as HTMLElement | null | undefined;
        if (!box || !inner) throw new Error("html2pdf container not found in clone");
        const margin = parseFloat(doc.defaultView!.getComputedStyle(inner).marginTop) || 0;
        // A negative top margin moves the content up and, unlike `top`, also
        // shrinks the box, so the last chunk can keep its natural height.
        inner.style.marginTop = `${margin - chunk.offsetCss}px`;
        if (chunk.heightCss !== null) {
          box.style.height = `${chunk.heightCss}px`;
          box.style.overflow = "hidden";
        }
        paintWrappedCode(inner);
      };
      const onrendered = (canvas: HTMLCanvasElement) => {
        // The plan assumes html2pdf's page height for this canvas width; if
        // html2canvas rounded differently, pages would drift across chunks.
        const page = pagePx(canvas.width, pageSize.inner.ratio);
        if (chunk.heightCss !== null && canvas.height % page !== 0) {
          throw new Error(`PDF chunk is not a whole number of pages (${canvas.width}x${canvas.height})`);
        }
        // The last chunk keeps its natural height. If the document came out
        // longer than measured, fail rather than hand back blank pages.
        if (canvas.width * canvas.height > MAX_CANVAS_AREA) {
          throw new Error(`PDF chunk canvas is too large (${canvas.width}x${canvas.height})`);
        }
      };
      const worker = html2pdf().set({
        ...opt,
        html2canvas: { ...opt.html2canvas, onclone, onrendered },
        // html2pdf collects every link of the whole document with its absolute
        // page and adds them all on toPdf. Only the last run has every page,
        // so add links there, once.
        enableLinks: i === chunks.length - 1,
        ...(pdf ? { pdf } : {}),
      });
      pdf = (await worker.from(snapshot).toPdf().get("pdf")) as JsPdfLike;
    }
    return pdf!.output("blob");
  } finally {
    removeOverlays();
  }
}
