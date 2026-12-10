import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import { computeReadingStats } from "./readingStats";

describe("computeReadingStats", () => {
  it("counts words in Markdown, ignoring syntax markers", () => {
    expect(computeReadingStats("# Title\n\nHello  *world*\n- one two").words).toBe(5);
  });

  it("returns zero words for empty content", () => {
    expect(computeReadingStats("")).toEqual({ words: 0, cjkChars: 0, minutes: 1 });
  });

  it("estimates reading time at 200 words per minute, rounded up", () => {
    const text = Array(401).fill("word").join(" ");
    expect(computeReadingStats(text)).toEqual({ words: 401, cjkChars: 0, minutes: 3 });
  });

  it("reports at least one minute for short content", () => {
    expect(computeReadingStats("hi there").minutes).toBe(1);
  });

  it("counts Japanese text one character at a time", () => {
    expect(computeReadingStats("日本語の文章です。")).toEqual({ words: 0, cjkChars: 8, minutes: 1 });
  });

  it("estimates reading time at 500 CJK characters per minute", () => {
    expect(computeReadingStats("字".repeat(1000)).minutes).toBe(2);
    expect(computeReadingStats("字".repeat(1001)).minutes).toBe(3);
  });

  it("counts Chinese text one character at a time", () => {
    expect(computeReadingStats("这是一个简单的 Markdown 阅读器。")).toEqual({ words: 1, cjkChars: 10, minutes: 1 });
  });

  it("counts English words and CJK characters in mixed text", () => {
    expect(computeReadingStats("Rendu はシンプルな reader です")).toEqual({ words: 2, cjkChars: 8, minutes: 1 });
  });

  it("counts Korean text as words, since Hangul is space-separated", () => {
    expect(computeReadingStats("안녕하세요 여러분 반갑습니다")).toEqual({ words: 3, cjkChars: 0, minutes: 1 });
  });

  // Issue #249: front matter is hidden in the viewer, so it must not be counted
  // (otherwise a 4-character Japanese body showed "11語").
  it("does not count YAML front matter", () => {
    const md = "---\ntitle: My Post\ntags: [a, b, c]\ndate: 2026-12-09\n---\n\n本文です。";
    expect(computeReadingStats(md)).toEqual({ words: 0, cjkChars: 4, minutes: 1 });
  });

  it("strips front matter exactly when the viewer hides it", () => {
    // Render with remark-frontmatter as the viewer does and take the visible text;
    // the counts from the source must match the counts of what is shown.
    const visibleText = (md: string) =>
      renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkFrontmatter] }, md))
        .replace(/<[^>]*>/g, " ");
    const cases = [
      "---\ntitle: a\n---\n本文",
      "---\r\ntitle: a\r\n---\r\n本文",
      "---\n---\n本文",
      "--- \ntitle: a\n---\t\n本文",
      "\uFEFF---\ntitle: a\n---\n本文",
      "---\ntitle: a\n---",
      "---\ntitle: a\n本文",
      "\n---\ntitle: a\n---\n本文",
      "----\ntitle: a\n----\n本文",
      "---\ntitle: a\n...\n本文",
      " ---\ntitle: a\n---\n本文",
      // Empty front matter followed by a thematic break later in the body.
      "---\n---\nHello world\n\n---\n本文",
      // Lone CR and mixed line endings.
      "---\rtitle: a\r---\r本文",
      "---\ntitle: a\n---\r本文",
    ];
    for (const md of cases) {
      expect(computeReadingStats(md), JSON.stringify(md)).toEqual(computeReadingStats(visibleText(md)));
    }
  });

  it("does not count fenced code, link URLs, or list markers", () => {
    const md = "```js\nconst x = 1;\n```\n[link text](https://example.com/a/b)\n1. first";
    expect(computeReadingStats(md)).toEqual({ words: 3, cjkChars: 0, minutes: 1 });
  });
});
