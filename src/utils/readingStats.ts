/** Reading speed for space-separated words (words per minute). */
const WORDS_PER_MINUTE = 200;
/** Reading speed for CJK text (characters per minute). */
const CJK_CHARS_PER_MINUTE = 500;

export interface ReadingStats {
  /** Words in non-CJK text (runs of Unicode letters or numbers). */
  words: number;
  /** CJK characters (Han, Hiragana, Katakana), counted one by one. Hangul is space-separated, so it counts as words. */
  cjkChars: number;
  minutes: number;
}

// U+30FC (ー) is the Katakana prolonged sound mark; it is not in the Katakana script.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/gu;
const WORD = /[\p{L}\p{N}]+/gu;
// YAML front matter as remark-frontmatter (default options) detects it, so it is
// hidden in the viewer: `---` on the very first line (after an optional BOM),
// closed by the first `---` line; trailing spaces/tabs are allowed and lines may
// end in LF, CRLF or a lone CR. The lazy `??` tries an empty block first, so
// `---` right after the opening fence closes it instead of becoming content.
const FRONT_MATTER = /^\uFEFF?---[ \t]*(?:\r\n?|\n)(?:[\s\S]*?(?:\r\n?|\n))??---[ \t]*(?:\r\n?|\n|$)/;

/** Drop Markdown syntax that is not reading text: front matter, fenced code, link targets, URLs, HTML tags, list markers. */
function toPlainText(markdown: string): string {
  const lines: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of markdown.replace(FRONT_MATTER, "").split("\n")) {
    const trimmed = line.trim();
    if (fence) {
      const closes = trimmed.length >= fence.length && [...trimmed].every((c) => c === fence!.char);
      if (closes) fence = null;
      continue;
    }
    const open = /^(`{3,}|~{3,})/.exec(trimmed);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    lines.push(line);
  }
  return lines
    .join("\n")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "");
}

/** Count words and CJK characters in Markdown (syntax excluded) and estimate reading time. */
export function computeReadingStats(markdown: string): ReadingStats {
  const text = toPlainText(markdown);
  const cjkChars = text.match(CJK)?.length ?? 0;
  const words = text.replace(CJK, " ").match(WORD)?.length ?? 0;
  const minutes = Math.max(1, Math.ceil(words / WORDS_PER_MINUTE + cjkChars / CJK_CHARS_PER_MINUTE));
  return { words, cjkChars, minutes };
}
