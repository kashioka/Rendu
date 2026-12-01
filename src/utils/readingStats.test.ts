import { describe, it, expect } from "vitest";
import { computeReadingStats } from "./readingStats";

describe("computeReadingStats", () => {
  it("counts whitespace-separated words in raw Markdown", () => {
    expect(computeReadingStats("# Title\n\nHello  *world*\n- one two").words).toBe(7);
  });

  it("returns zero words for empty content", () => {
    expect(computeReadingStats("").words).toBe(0);
  });

  it("estimates reading time at 200 words per minute, rounded up", () => {
    const text = Array(401).fill("word").join(" ");
    expect(computeReadingStats(text)).toEqual({ words: 401, minutes: 3 });
  });

  it("reports at least one minute for short content", () => {
    expect(computeReadingStats("hi there").minutes).toBe(1);
  });
});
