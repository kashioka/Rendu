/// <reference types="node" />
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { render } from '@testing-library/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Vitest stubs CSS imports (css: false), so inject the markdown list rules from
// the stylesheet into jsdom, after a stand-in for Tailwind Preflight's reset.
const css = readFileSync('src/index.css', 'utf8');
const listRules = css
  .split('\n')
  .filter((line) => line.startsWith('.markdown-body') && line.includes('list-style-type'))
  .join('\n');

let style: HTMLStyleElement;
beforeAll(() => {
  style = document.createElement('style');
  style.textContent = `ol, ul { list-style: none; }\n${listRules}`;
  document.head.appendChild(style);
});
afterAll(() => style.remove());

/** Render markdown like the viewer and return each item's text with its marker. */
const markers = (markdown: string): [string, string][] => {
  const { container } = render(
    <div className="markdown-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
    </div>,
  );
  // Label = the item's own text, without the text of lists nested in it.
  const label = (li: HTMLLIElement) =>
    Array.from(li.childNodes)
      .filter((node) => node.nodeName !== 'UL' && node.nodeName !== 'OL')
      .map((node) => node.textContent)
      .join('')
      .trim();
  return Array.from(container.querySelectorAll('li')).map((li) => [
    label(li),
    getComputedStyle(li).listStyleType,
  ]);
};

describe('markdown list markers', () => {
  it('found the list rules in the stylesheet', () => {
    expect(listRules).not.toBe('');
  });

  it('uses per-level bullets for nested unordered lists', () => {
    expect(markers('- a\n  - b\n    - c\n      - d')).toEqual([
      ['a', 'disc'], ['b', 'circle'], ['c', 'square'], ['d', 'square'],
    ]);
  });

  it('numbers ordered lists and nests bullets inside them by level', () => {
    expect(markers('1. one\n   - inner\n     - deeper')).toEqual([
      ['one', 'decimal'], ['inner', 'circle'], ['deeper', 'square'],
    ]);
  });

  it('hides bullets only on task items, keeping them on plain items in the same list', () => {
    expect(markers('- [ ] todo\n- plain\n  - [x] done')).toEqual([
      ['todo', 'none'], ['plain', 'disc'], ['done', 'none'],
    ]);
  });
});
