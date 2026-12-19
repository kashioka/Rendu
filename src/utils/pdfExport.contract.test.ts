import { describe, it, expect, afterEach } from 'vitest';
import html2pdf from 'html2pdf.js';

// renderPdfBlob relies on html2pdf.js internals that its public docs do not
// promise. These run the real library (no mock) so an update that changes any
// of them fails CI instead of silently breaking long PDF exports.
describe('html2pdf.js internals used by renderPdfBlob', () => {
  afterEach(() => {
    document.querySelectorAll('.html2pdf__overlay').forEach((o) => o.remove());
  });

  const opt = {
    margin: 10,
    image: { type: 'jpeg' as const, quality: 0.98 },
    jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' as const },
  };

  it('toContainer puts the clone as the first child of .html2pdf__container inside .html2pdf__overlay', async () => {
    const el = document.createElement('div');
    el.className = 'markdown-body';
    el.textContent = 'hello';
    const worker = html2pdf().set(opt).from(el);
    await worker.toContainer();

    const container = (await worker.get('container')) as HTMLElement;
    expect(container.classList.contains('html2pdf__container')).toBe(true);
    expect(container.parentElement?.classList.contains('html2pdf__overlay')).toBe(true);
    expect((container.firstElementChild as HTMLElement).className).toBe('markdown-body');
  });

  it('exposes the A4 inner page ratio as pageSize.inner.ratio', async () => {
    const worker = html2pdf().set(opt).from(document.createElement('div'));
    await worker.toContainer();
    const pageSize = (await worker.get('pageSize')) as { inner: { ratio: number } };
    expect(pageSize.inner.ratio).toBeCloseTo(277 / 190, 4);
  });

  it('keeps a jsPDF instance passed with set({ pdf }) so toPdf appends to it', async () => {
    const pdf = { addPage() {}, addImage() {} };
    const worker = html2pdf().set({ ...opt, pdf } as never).from(document.createElement('div'));
    expect(await worker.get('pdf')).toBe(pdf);
  });

  it('toPdf reuses an existing pdf instead of creating a new jsPDF', async () => {
    // The source is what this guarantee rests on; check it directly.
    const src = await import('html2pdf.js/src/worker.js?raw');
    expect(src.default).toContain('this.prop.pdf = this.prop.pdf || new jsPDF(opt.jsPDF)');
    expect(src.default).toContain('var pxPageHeight = Math.floor(canvas.width * this.prop.pageSize.inner.ratio)');
    expect(src.default).toContain('var onRendered = this.opt.html2canvas.onrendered');
  });
});
