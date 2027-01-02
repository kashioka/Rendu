/**
 * html2canvas paints an ordered-list marker ("1073. ") right-aligned so that
 * it ends at the <li>'s left edge, and the PDF canvas starts at the exported
 * element's left edge. The list's 2em padding holds 1–2 digit markers, but a
 * wider one ("1073. ") starts left of the element and is cut off in the PDF.
 *
 * Widen the padding of each such <ol> by exactly the overflow, before
 * html2pdf measures the document (the chunk plan depends on that layout).
 * Returns a function that puts the original inline padding back.
 */
export type MeasureText = (text: string, font: string) => number;

let ctx: CanvasRenderingContext2D | null | undefined;
const canvasMeasure: MeasureText = (text, font) => {
  ctx ??= document.createElement("canvas").getContext("2d");
  // jsdom has no canvas; nothing to paint there either.
  if (!ctx) return 0;
  ctx.font = font;
  return ctx.measureText(text).width;
};

/** The numbers html2canvas gives the items of `ol` (its processListItems). */
function markerValues(ol: HTMLOListElement, items: HTMLLIElement[]): number[] {
  let n = ol.start;
  return items.map((li) => {
    if (li.value !== 0) n = li.value;
    const v = n;
    n += ol.reversed ? -1 : 1;
    return v;
  });
}

export function widenListGutters(root: HTMLElement, measure: MeasureText = canvasMeasure): () => void {
  const view = root.ownerDocument.defaultView!;
  const rootLeft = root.getBoundingClientRect().left;
  const undo: (() => void)[] = [];
  // Document order: an outer list is widened before its nested lists are
  // measured, so they see their final position.
  for (const ol of root.querySelectorAll("ol")) {
    const items = Array.from(ol.children).filter((c): c is HTMLLIElement => c instanceof HTMLLIElement);
    const values = markerValues(ol, items);
    let overflow = 0;
    items.forEach((li, i) => {
      const style = view.getComputedStyle(li);
      if (style.listStyleType !== "decimal") return;
      const font = [style.fontStyle, style.fontVariant, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
      const markerLeft = li.getBoundingClientRect().left - measure(`${values[i]}. `, font);
      overflow = Math.max(overflow, rootLeft - markerLeft);
    });
    if (overflow <= 0) continue;
    const inline = ol.style.paddingLeft;
    const padding = parseFloat(view.getComputedStyle(ol).paddingLeft) || 0;
    ol.style.paddingLeft = `${padding + Math.ceil(overflow)}px`;
    undo.push(() => {
      ol.style.paddingLeft = inline;
    });
  }
  return () => undo.reverse().forEach((f) => f());
}
