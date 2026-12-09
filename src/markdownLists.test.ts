/// <reference types="node" />
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Vitest stubs CSS imports (css: false), so read the stylesheet from disk.
// Tailwind Preflight removes list markers, so the markdown styles must restore them.
const css = readFileSync('src/index.css', 'utf8');

const listStyleTypeOf = (selector: string): string | undefined => {
  const block = css.match(new RegExp(`(?:^|\\})\\s*${selector}\\s*\\{([^}]*)\\}`, 'm'))?.[1] ?? '';
  return block.match(/list-style-type:\s*([^;]+)/)?.[1]?.trim();
};

describe('markdown list markers', () => {
  it('restores bullet and numeric markers for lists', () => {
    expect(listStyleTypeOf('\\.markdown-body ul')).toBe('disc');
    expect(listStyleTypeOf('\\.markdown-body ol')).toBe('decimal');
  });

  it('uses per-level bullets for nested unordered lists', () => {
    expect(listStyleTypeOf('\\.markdown-body ul ul')).toBe('circle');
    expect(listStyleTypeOf('\\.markdown-body ul ul ul')).toBe('square');
  });

  it('hides bullets on task lists', () => {
    expect(listStyleTypeOf('\\.markdown-body \\.contains-task-list')).toBe('none');
  });
});
