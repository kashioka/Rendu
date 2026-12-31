import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('html2pdf.js', () => ({ default: vi.fn() }));

import html2pdf from 'html2pdf.js';
import { pagePx, planPdfChunks, renderPdfBlob, type PdfExportOptions } from './pdfExport';

// A4 portrait, 10mm margins: inner 190mm x 277mm. html2pdf's container is
// 190mm = 718.11 CSS px wide, which html2canvas rounds up to 719.
const RATIO = 277 / 190;
const WIDTH = 718.11;
const PAGE = pagePx(719 * 2, RATIO); // canvas px per page at scale 2

const plan = (totalCss: number, maxPagesPerChunk = 20, scale = 2) =>
  planPdfChunks({ widthCss: WIDTH, totalCss, scale, innerRatio: RATIO, maxPagesPerChunk });

describe('planPdfChunks', () => {
  it('keeps a short document in one chunk with its natural height', () => {
    expect(plan(5000)).toEqual([{ offsetCss: 0, heightCss: null }]);
  });

  it('makes every chunk but the last a whole number of pages in canvas px', () => {
    const chunks = plan(200_000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.slice(0, -1)) {
      expect(c.heightCss).not.toBeNull();
      expect((c.heightCss! * 2) % PAGE).toBe(0);
      expect(Number.isInteger(c.heightCss)).toBe(true);
    }
    expect(chunks.at(-1)!.heightCss).toBeNull();
  });

  it('covers the document without gaps or overlaps', () => {
    const chunks = plan(200_000);
    chunks.slice(1).forEach((c, i) => {
      expect(c.offsetCss).toBe(chunks[i].offsetCss + chunks[i].heightCss!);
    });
    expect(chunks.at(-1)!.offsetCss).toBeLessThan(200_000);
  });

  it('does not add an empty chunk when the height is an exact multiple of a chunk', () => {
    const chunkCss = plan(200_000)[0].heightCss!;
    const chunks = plan(chunkCss * 3);
    expect(chunks).toHaveLength(3);
    expect(chunks.at(-1)).toEqual({ offsetCss: chunkCss * 2, heightCss: null });
  });

  it('returns one chunk for an empty document', () => {
    expect(plan(0)).toEqual([{ offsetCss: 0, heightCss: null }]);
  });

  it('keeps a chunk canvas far below the 2^28 px area WebKit can draw', () => {
    const [first] = plan(1_000_000);
    expect(719 * 2 * first.heightCss! * 2).toBeLessThan(2 ** 28 / 2);
  });

  it('lowers the page count until the chunk is a whole CSS px at an odd page height', () => {
    // scale 3 with this width gives a page height not divisible by 3.
    const page3 = pagePx(719 * 3, RATIO);
    const chunks = plan(1_000_000, 20, 3);
    expect((chunks[0].heightCss! * 3) % page3).toBe(0);
    expect(Number.isInteger(chunks[0].heightCss)).toBe(true);
  });
});

const OPT: PdfExportOptions = {
  margin: 10,
  image: { type: 'jpeg', quality: 0.98 },
  html2canvas: { scale: 2, backgroundColor: '#ffffff' },
  jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
};

interface FakeRun {
  opt: Record<string, unknown>;
  src?: unknown;
}

/**
 * A fake html2pdf: the first worker is the probe (toContainer + get), every
 * later one renders a chunk. Each chunk run calls onclone on a fresh clone and
 * onrendered on a canvas of the chunk's size, as html2pdf + html2canvas do.
 */
function fakeHtml2pdf(
  totalCss: number,
  opts: {
    failOnChunk?: number;
    canvasHeight?: number;
    lateImageCss?: number;
    prepareClone?: (inner: HTMLElement) => void;
  } = {},
) {
  const runs: FakeRun[] = [];
  const clones: HTMLElement[] = [];
  const pdf = { addPage: vi.fn(), output: vi.fn(() => new Blob(['pdf'])) };
  let chunkIndex = 0;

  (html2pdf as unknown as Mock).mockImplementation(() => {
    const run: FakeRun = { opt: {} };
    let overlay: HTMLElement | null = null;
    const worker = {
      set(o: Record<string, unknown>) { run.opt = o; return worker; },
      from(src: unknown) { run.src = src; return worker; },
      async toContainer() {
        overlay = document.createElement('div');
        overlay.className = 'html2pdf__overlay';
        const box = document.createElement('div');
        box.className = 'html2pdf__container';
        // An image that is still loading adds its height only once decoded.
        let imageCss = 0;
        box.getBoundingClientRect = () => ({ width: WIDTH, height: totalCss + imageCss } as DOMRect);
        const copy = document.createElement('div');
        copy.className = 'snapshot';
        if (opts.lateImageCss) {
          const img = document.createElement('img');
          img.decode = () => new Promise<void>((resolve) => setTimeout(() => {
            imageCss = opts.lateImageCss!;
            resolve();
          }, 0));
          copy.appendChild(img);
        }
        box.appendChild(copy);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
      },
      toPdf() {
        runs.push(run);
        return worker;
      },
      async get(key: string) {
        if (key === 'container') return overlay!.firstChild;
        if (key === 'pageSize') return { inner: { ratio: RATIO } };
        if (key === 'pdf') {
          const i = chunkIndex++;
          // html2pdf adds its overlay, then removes it only after rendering.
          const live = document.createElement('div');
          live.className = 'html2pdf__overlay';
          document.body.appendChild(live);
          // html2canvas clones into an iframe, so the clone has a defaultView.
          const frame = document.createElement('iframe');
          document.body.appendChild(frame);
          const doc = frame.contentDocument!;
          const box = doc.createElement('div');
          box.className = 'html2pdf__container';
          const inner = doc.createElement('div');
          inner.style.marginTop = '12px';
          box.appendChild(inner);
          doc.body.appendChild(box);
          opts.prepareClone?.(inner);
          const h2c = run.opt.html2canvas as {
            onclone: (d: Document) => void;
            onrendered: (c: HTMLCanvasElement) => void;
          };
          h2c.onclone(doc);
          clones.push(box);
          frame.remove();
          if (i === opts.failOnChunk) throw new Error('render failed');
          const height = box.style.height ? parseFloat(box.style.height) * 2 : 100;
          const canvas = { width: 719 * 2, height: opts.canvasHeight ?? height } as HTMLCanvasElement;
          h2c.onrendered(canvas);
          live.remove();
          return pdf;
        }
        return undefined;
      },
    };
    return worker;
  });
  return { runs, clones, pdf };
}

describe('renderPdfBlob', () => {
  beforeEach(() => {
    (html2pdf as unknown as Mock).mockReset();
    document.body.innerHTML = '';
  });

  it('renders each chunk into the same PDF, adding a page between chunks', async () => {
    const total = 200_000;
    const chunks = plan(total);
    const { runs, pdf } = fakeHtml2pdf(total);

    const blob = await renderPdfBlob(document.createElement('div'), OPT);

    expect(await blob.text()).toBe('pdf');
    expect(runs).toHaveLength(chunks.length);
    expect(runs[0].opt.pdf).toBeUndefined();
    for (const r of runs.slice(1)) expect(r.opt.pdf).toBe(pdf);
    expect(pdf.addPage).toHaveBeenCalledTimes(chunks.length - 1);
    expect(document.querySelectorAll('.html2pdf__overlay')).toHaveLength(0);
  });

  it('clips and shifts each clone to its chunk, leaving the last at natural height', async () => {
    const total = 200_000;
    const chunks = plan(total);
    const { clones } = fakeHtml2pdf(total);

    await renderPdfBlob(document.createElement('div'), OPT);

    clones.forEach((box, i) => {
      const inner = box.firstElementChild as HTMLElement;
      expect(inner.style.marginTop).toBe(`${12 - chunks[i].offsetCss}px`);
      if (i < clones.length - 1) {
        expect(box.style.height).toBe(`${chunks[i].heightCss}px`);
        expect(box.style.overflow).toBe('hidden');
      } else {
        expect(box.style.height).toBe('');
      }
    });
  });

  it('paints only the line fragments of wrapped inline code in each chunk', async () => {
    const { clones } = fakeHtml2pdf(50000, {
      prepareClone(inner) {
        inner.innerHTML = '<p>Before <strong><code>engine-test.bat</code></strong> after <code>short</code></p><pre><code>block</code></pre>';
        const [wrapped, single, block] = inner.querySelectorAll('code');
        const lines = [new DOMRect(220, 37, 60, 20), new DOMRect(20, 64, 70, 20)];
        for (const code of [wrapped, single, block]) {
          code.style.setProperty('background', 'rgb(243, 244, 246)', 'important');
          vi.spyOn(code, 'getClientRects').mockReturnValue(
            (code === single ? lines.slice(0, 1) : lines) as unknown as DOMRectList,
          );
          vi.spyOn(code, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 37, 260, 47));
        }
      },
    });

    await renderPdfBlob(document.createElement('div'), OPT);

    expect(clones.length).toBeGreaterThan(1);
    for (const clone of clones) {
      const [wrapped, single, block] = clone.querySelectorAll('code');
      expect(wrapped.style.backgroundPosition).toBe('200px 0px, 0px 27px');
      expect(wrapped.style.backgroundSize).toBe('60px 20px, 70px 20px');
      expect(wrapped.style.backgroundRepeat).toBe('no-repeat, no-repeat');
      expect(wrapped.style.backgroundImage).toContain('rgb(243, 244, 246)');
      expect(single.style.backgroundColor).toBe('rgb(243, 244, 246)');
      expect(block.style.backgroundColor).toBe('rgb(243, 244, 246)');
    }
  });

  it('renders every chunk from one snapshot, not the live element', async () => {
    const { runs } = fakeHtml2pdf(200_000);
    const live = document.createElement('div');

    await renderPdfBlob(live, OPT);

    const sources = new Set(runs.map((r) => r.src));
    expect(sources.size).toBe(1);
    const [snapshot] = sources as Set<HTMLElement>;
    expect(snapshot).not.toBe(live);
    expect(snapshot.className).toBe('snapshot');
  });

  it('adds PDF links only on the last chunk, when every page exists', async () => {
    const { runs } = fakeHtml2pdf(200_000);

    await renderPdfBlob(document.createElement('div'), OPT);

    expect(runs.map((r) => r.opt.enableLinks)).toEqual([
      ...Array(runs.length - 1).fill(false),
      true,
    ]);
  });

  it('measures the document after its images are decoded', async () => {
    // 5000 px of text plus a 300000 px image that decodes after toContainer.
    const { runs } = fakeHtml2pdf(5000, { lateImageCss: 300_000 });

    await renderPdfBlob(document.createElement('div'), OPT);

    expect(runs.length).toBe(plan(305_000).length);
    expect(runs.length).toBeGreaterThan(1);
  });

  it('fails instead of returning blank pages when the last chunk is too large to draw', async () => {
    fakeHtml2pdf(5000, { canvasHeight: 2 ** 28 / (719 * 2) + 1 });

    await expect(renderPdfBlob(document.createElement('div'), OPT)).rejects.toThrow(/too large/);
    expect(document.querySelectorAll('.html2pdf__overlay')).toHaveLength(0);
  });

  it('removes the overlay html2pdf leaves behind when a chunk fails', async () => {
    fakeHtml2pdf(200_000, { failOnChunk: 1 });

    await expect(renderPdfBlob(document.createElement('div'), OPT)).rejects.toThrow('render failed');
    expect(document.querySelectorAll('.html2pdf__overlay')).toHaveLength(0);
  });

  it('fails instead of drifting page breaks when a chunk canvas is not whole pages', async () => {
    fakeHtml2pdf(200_000, { canvasHeight: PAGE * 3 + 1 });

    await expect(renderPdfBlob(document.createElement('div'), OPT)).rejects.toThrow(/whole number of pages/);
    expect(document.querySelectorAll('.html2pdf__overlay')).toHaveLength(0);
  });
});
