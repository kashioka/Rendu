/** Reading speed used for the estimate (words per minute). */
const WORDS_PER_MINUTE = 200;

export interface ReadingStats {
  words: number;
  minutes: number;
}

/** Count whitespace-separated words in raw Markdown and estimate reading time. */
export function computeReadingStats(markdown: string): ReadingStats {
  const words = markdown.split(/\s+/).filter((w) => w.length > 0).length;
  return { words, minutes: Math.max(1, Math.ceil(words / WORDS_PER_MINUTE)) };
}
