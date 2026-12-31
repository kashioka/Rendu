import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { widenListGutters } from "./pdfListGutter";

// jsdom has no layout: place each <li> at the sum of its ancestor lists'
// padding, which is what the browser does for these unstyled blocks.
const ROOT_LEFT = 100;
function stubLayout(root: HTMLElement) {
  root.getBoundingClientRect = () => ({ left: ROOT_LEFT }) as DOMRect;
  for (const li of root.querySelectorAll("li")) {
    li.getBoundingClientRect = () => {
      let left = ROOT_LEFT;
      for (let n: Element | null = li.parentElement; n && n !== root; n = n.parentElement) {
        if (n.tagName === "OL" || n.tagName === "UL") left += parseFloat(getComputedStyle(n).paddingLeft);
      }
      return { left } as DOMRect;
    };
  }
}

// Every character 8px wide: "9. " = 24px fits in the 32px padding, "100. " = 40px does not.
const measure = vi.fn((text: string) => text.length * 8);

let root: HTMLElement;
beforeEach(() => {
  document.head.innerHTML = "<style>ol, ul { padding-left: 32px } li { list-style-type: decimal; font: 16px sans-serif } ul > li { list-style-type: disc }</style>";
  root = document.createElement("div");
  document.body.appendChild(root);
  measure.mockClear();
});
afterEach(() => {
  root.remove();
  document.head.innerHTML = "";
});

function render(html: string) {
  root.innerHTML = html;
  stubLayout(root);
  return Array.from(root.querySelectorAll("ol"));
}

describe("widenListGutters", () => {
  it("leaves lists whose markers fit untouched", () => {
    const [ol] = render("<ol><li>a</li><li>b</li></ol>");
    widenListGutters(root, measure);
    expect(ol.style.paddingLeft).toBe("");
  });

  it("widens a list by exactly the widest marker's overflow", () => {
    // "1073. " = 48px, 16px more than the 32px padding.
    const [ol] = render('<ol start="1073"><li>a</li><li>b</li></ol>');
    widenListGutters(root, measure);
    expect(ol.style.paddingLeft).toBe("48px");
    expect(measure).toHaveBeenCalledWith("1074. ", "normal normal 400 16px sans-serif");
  });

  it("counts like html2canvas: start, li value and reversed", () => {
    const [a, b, c] = render(
      '<ol start="98"><li>x</li><li>x</li><li>x</li></ol>' + // 98, 99, 100
        '<ol><li>x</li><li value="12345">x</li></ol>' + // 1, 12345
        '<ol reversed start="3"><li>x</li><li>x</li></ol>', // 3, 2
    );
    widenListGutters(root, measure);
    expect(a.style.paddingLeft).toBe("40px"); // "100. "
    expect(b.style.paddingLeft).toBe("56px"); // "12345. "
    expect(c.style.paddingLeft).toBe("");
  });

  it("measures nested lists after their parent is widened", () => {
    const [outer, inner] = render('<ol start="1000"><li>a<ol start="1000"><li>b</li></ol></li></ol>');
    widenListGutters(root, measure);
    expect(outer.style.paddingLeft).toBe("48px");
    // The inner marker starts at 100 + 48 + 32 - 48 = 132, inside the root.
    expect(inner.style.paddingLeft).toBe("");
  });

  it("skips items without a decimal marker", () => {
    const [ol] = render('<ol start="1000"><li style="list-style-type: none">task</li></ol><ul><li>x</li></ul>');
    widenListGutters(root, measure);
    expect(ol.style.paddingLeft).toBe("");
    expect(measure).not.toHaveBeenCalled();
  });

  it("restores the original inline padding", () => {
    const [ol] = render('<ol start="1073" style="padding-left: 30px"><li>a</li></ol>');
    const restore = widenListGutters(root, measure);
    expect(ol.style.paddingLeft).toBe("48px"); // 30 + (100 - (130 - 48))
    restore();
    expect(ol.style.paddingLeft).toBe("30px");
  });
});
