import { describe, it, expect, vi, afterEach, type Mock } from 'vitest';
import { createRef } from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithLocale } from '../test/helpers';
import { LocaleProvider } from '../LocaleContext';

vi.mock('@tauri-apps/plugin-fs', () => import('../test/mocks/tauri-fs'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../test/mocks/tauri-dialog'));
vi.mock('../utils/pdfExport', () => ({
  renderPdfBlob: vi.fn().mockResolvedValue(new Blob()),
}));
vi.mock('../utils/pdfListGutter', () => ({
  widenListGutters: vi.fn(() => () => {}),
}));
vi.mock('mermaid', () => import('../test/mocks/mermaid'));
vi.mock('../utils/svgToPng', () => ({
  svgToPng: vi.fn().mockResolvedValue({ dataUrl: '', width: 0, height: 0 }),
}));

import { readTextFile } from '@tauri-apps/plugin-fs';
import { MarkdownViewer, type MarkdownViewerHandle } from './MarkdownViewer';
import { hasMathSyntax } from '../utils/markdown';
import { darkPreset } from '../useSettings';
import { applyCodeTheme } from '../codeTheme';
import { renderPdfBlob } from '../utils/pdfExport';
import { widenListGutters } from '../utils/pdfListGutter';

describe('hasMathSyntax', () => {
  it('detects $$ inline and display math', () => {
    expect(hasMathSyntax('Euler: $$e^{i\\pi} + 1 = 0$$ inline.')).toBe(true);
    expect(hasMathSyntax('$$\n\\frac{a}{b}\n$$')).toBe(true);
  });

  it('detects math code fences (``` and ~~~, with indent)', () => {
    expect(hasMathSyntax('```math\nx^2\n```')).toBe(true);
    expect(hasMathSyntax('~~~math\nx^2\n~~~')).toBe(true);
    expect(hasMathSyntax('   ```math\nx^2\n```')).toBe(true);
  });

  it('returns false for plain documents (KaTeX must not load)', () => {
    expect(hasMathSyntax('# Title\n\nJust prose with a [link](./a.md).')).toBe(false);
    expect(hasMathSyntax('It costs $5 and $10 in total.')).toBe(false);
    expect(hasMathSyntax('見出しと日本語本文だけの文書。価格は $5 です。')).toBe(false);
    expect(hasMathSyntax('```mathematica\nx\n```')).toBe(false);
    expect(hasMathSyntax('code fence ```js\nconst math = 1;\n```')).toBe(false);
  });

  it('detects math in CJK documents', () => {
    expect(hasMathSyntax('日本語の数式: $$x^2$$ を含む。')).toBe(true);
  });
});

describe('MarkdownViewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    document.getElementById('hljs-theme')?.remove();
  });

  it('shows loading state initially', () => {
    (readTextFile as Mock).mockReturnValue(new Promise(() => {})); // never resolves
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  // Issue #227: the PDF is rendered on a light background, so the code block
  // must use the light highlight palette while html2pdf runs, then the app's.
  it('renders PDF export with the light code palette and restores the app palette', async () => {
    applyCodeTheme(true);
    let paletteWhileRendering: string | undefined;
    (renderPdfBlob as Mock).mockImplementationOnce(async () => {
      paletteWhileRendering = document.getElementById('hljs-theme')?.dataset.theme;
      return new Blob();
    });
    (readTextFile as Mock).mockResolvedValue('# Title\n\n```js\nconst a = 1;\n```\n');
    renderWithLocale(<MarkdownViewer filePath="/test.md" settings={darkPreset} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Export PDF' }));
    await waitFor(() => expect(paletteWhileRendering).toBeDefined());
    expect(paletteWhileRendering).toBe('light');
    expect(document.getElementById('hljs-theme')?.dataset.theme).toBe('dark');
  });

  // Wide list markers ("1073.") are cut off at the PDF's left edge unless the
  // list gets more room; the room must be there while html2pdf measures and
  // renders, and gone afterwards, also when rendering fails.
  it.each([
    ['succeeds', () => Promise.resolve(new Blob())],
    ['fails', () => Promise.reject(new Error('boom'))],
  ])('widens list gutters only while the PDF renders (render %s)', async (_, outcome) => {
    let widenedWhileRendering: boolean | undefined;
    const restore = vi.fn();
    (widenListGutters as Mock).mockImplementationOnce((el: HTMLElement) => {
      expect(el.classList.contains('pdf-export')).toBe(true);
      return restore;
    });
    (renderPdfBlob as Mock).mockImplementationOnce(() => {
      widenedWhileRendering = restore.mock.calls.length === 0;
      return outcome();
    });
    (readTextFile as Mock).mockResolvedValue('1073. a\n1074. b\n');
    renderWithLocale(<MarkdownViewer filePath="/test.md" settings={darkPreset} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Export PDF' }));
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(widenListGutters).toHaveBeenCalledTimes(1);
    expect(widenedWhileRendering).toBe(true);
  });

  it('shows error state when file read fails', async () => {
    (readTextFile as Mock).mockRejectedValue(new Error('File not found'));
    renderWithLocale(
      <MarkdownViewer filePath="/missing.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Failed to load file')).toBeInTheDocument();
    });
  });

  // Issue #221: the raw plugin-fs message doesn't explain itself, so a
  // forbidden-path failure gets a hint on how to grant access.
  it('explains how to regain access when the path is outside the fs scope', async () => {
    (readTextFile as Mock).mockRejectedValue('forbidden path: R:\\TEMP\\README.md');
    renderWithLocale(
      <MarkdownViewer filePath="R:\\TEMP\\README.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText(/Open this one again with Open File \/ Open Folder/)).toBeInTheDocument();
    });
  });

  it('does not show the access hint for other read failures', async () => {
    (readTextFile as Mock).mockRejectedValue(new Error('File not found'));
    renderWithLocale(
      <MarkdownViewer filePath="/missing.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Failed to load file')).toBeInTheDocument();
    });
    expect(screen.queryByText(/Open this one again/)).toBeNull();
  });

  it('renders markdown content', async () => {
    (readTextFile as Mock).mockResolvedValue('# Hello World\n\nSome text here.');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });
    expect(screen.getByText('Some text here.')).toBeInTheDocument();
  });

  it('shows zoom controls in toolbar', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    expect(screen.getByText('+')).toBeInTheDocument();
    // The minus sign is '−' (U+2212)
    expect(screen.getByText('−')).toBeInTheDocument();
  });

  it('zoom in increases percentage', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    await userEvent.click(screen.getByText('+'));
    expect(screen.getByText('110%')).toBeInTheDocument();
  });

  it('zoom out decreases percentage', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    await userEvent.click(screen.getByText('−'));
    expect(screen.getByText('90%')).toBeInTheDocument();
  });

  it('zoom reset returns to 100%', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    await userEvent.click(screen.getByText('+'));
    await userEvent.click(screen.getByText('+'));
    expect(screen.getByText('120%')).toBeInTheDocument();
    await userEvent.click(screen.getByText('120%')); // Click label to reset
    expect(screen.getByText('100%')).toBeInTheDocument();
  });

  it('calls onHeadingsChange with extracted headings', async () => {
    (readTextFile as Mock).mockResolvedValue('# Title\n## Subtitle');
    const onHeadingsChange = vi.fn();
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
    );
    // The first call is the reset to [] when loading starts; wait for the
    // call made after the document rendered.
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0);
    });
    const headings = onHeadingsChange.mock.calls[onHeadingsChange.mock.calls.length - 1][0];
    expect(headings).toHaveLength(2);
    expect(headings[0].text).toBe('Title');
    expect(headings[0].level).toBe(1);
    expect(headings[1].text).toBe('Subtitle');
    expect(headings[1].level).toBe(2);
  });

  it('assigns non-empty, jumpable ids to Japanese (CJK) headings', async () => {
    (readTextFile as Mock).mockResolvedValue('## 日本語版\n\n## English version');
    const onHeadingsChange = vi.fn();
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/jp.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
    );
    // The first call is the reset to [] when loading starts; wait for the
    // call made after the document rendered.
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0);
    });
    const headings = onHeadingsChange.mock.calls.at(-1)![0];
    const jp = headings.find((h: { text: string }) => h.text === '日本語版');
    // 旧実装では \w が CJK を落として id が空になり getElementById で飛べなかった
    expect(jp.id).toBeTruthy();
    expect(jp.id).toContain('日本語版');
    // DOM 上の見出し要素にも同じ id が付いていて getElementById で取得できる
    expect(container.ownerDocument.getElementById(jp.id)).not.toBeNull();
    // 英語側は従来どおりスラグ化される
    const en = headings.find((h: { text: string }) => h.text === 'English version');
    expect(en.id).toBe('english-version');
  });

  it('scrollToHeading scrolls the content container, never via scrollIntoView', async () => {
    // Regression: jumping must scroll only the inner container. scrollIntoView
    // walks up and scrolls ancestors (incl. #root), collapsing the toolbar.
    (readTextFile as Mock).mockResolvedValue('# Title\n\n## Section A\n\nbody');
    const handle = createRef<MarkdownViewerHandle>();
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const scrollToSpy = vi
      .spyOn(Element.prototype, 'scrollTo')
      .mockImplementation(() => {});
    renderWithLocale(
      <MarkdownViewer ref={handle} filePath="/t.md" settings={darkPreset} />
    );
    // Wait for the id, not just the text: the heading ids are assigned in an
    // effect that runs after the markdown paints, and scrollToHeading is a
    // no-op until then. Waiting on the text alone let a slow CI runner call it
    // too early, so this test failed intermittently.
    await waitFor(() => {
      expect(document.getElementById('section-a')).not.toBeNull();
    });
    act(() => handle.current?.scrollToHeading('section-a'));
    expect(scrollToSpy).toHaveBeenCalled();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    scrollToSpy.mockRestore();
  });

  it('keeps underscores in heading ids (slug stability)', async () => {
    (readTextFile as Mock).mockResolvedValue('## API_Version');
    const onHeadingsChange = vi.fn();
    renderWithLocale(
      <MarkdownViewer filePath="/u.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
    );
    // The first call is the reset to [] when loading starts; wait for the
    // call made after the document rendered.
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0);
    });
    const headings = onHeadingsChange.mock.calls.at(-1)![0];
    expect(headings[0].id).toBe('api_version');
  });

  it('has a search input', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Search...')).toBeInTheDocument();
    });
  });

  it('zoom does not exceed 200%', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    // Click zoom in 11 times (100 + 110 = 200 max)
    for (let i = 0; i < 11; i++) {
      await userEvent.click(screen.getByText('+'));
    }
    expect(screen.getByText('200%')).toBeInTheDocument();
  });

  it('zoom does not go below 50%', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    // Click zoom out 6 times (100 - 60 = 50 min)
    for (let i = 0; i < 6; i++) {
      await userEvent.click(screen.getByText('−'));
    }
    expect(screen.getByText('50%')).toBeInTheDocument();
  });

  it('search clear button resets search', async () => {
    (readTextFile as Mock).mockResolvedValue('# Hello World\n\nSome text here.');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Search...')).toBeInTheDocument();
    });
    const input = screen.getByPlaceholderText('Search...');
    await userEvent.type(input, 'Hello');
    // Clear button should appear
    const clearBtn = screen.getByLabelText('Clear search');
    expect(clearBtn).toBeInTheDocument();
    await userEvent.click(clearBtn);
    expect(input).toHaveValue('');
  });

  it('matches half-width content with a full-width search query (NFKC)', async () => {
    (readTextFile as Mock).mockResolvedValue('# Doc\n\nPrice is 5 dollars here.');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Search...')).toBeInTheDocument();
    });
    const input = screen.getByPlaceholderText('Search...');
    // full-width "５" should find half-width "5" after NFKC normalization
    await userEvent.type(input, '５');
    expect(await screen.findByText(/Price is 5 dollars here\./)).toBeInTheDocument();
  });

  it('search area has role=search', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByRole('search')).toBeInTheDocument();
    });
  });

  it('zoom buttons have aria-labels', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByLabelText('Zoom in')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('Zoom out')).toBeInTheDocument();
  });

  it('renders <br> as a line break', async () => {
    (readTextFile as Mock).mockResolvedValue('Line one<br>Line two');
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(container.querySelector('.markdown-body br')).toBeInTheDocument();
    });
  });

  it('renders <details><summary> as collapsible', async () => {
    (readTextFile as Mock).mockResolvedValue(
      '<details><summary>Click me</summary>\n\nHidden content\n\n</details>'
    );
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Click me')).toBeInTheDocument();
    });
    expect(screen.getByText('Hidden content')).toBeInTheDocument();
  });

  it('renders <kbd> element', async () => {
    (readTextFile as Mock).mockResolvedValue('Press <kbd>Ctrl</kbd>+<kbd>C</kbd>');
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(container.querySelectorAll('.markdown-body kbd')).toHaveLength(2);
    });
  });

  it('sanitizes <script> tags (XSS prevention)', async () => {
    (readTextFile as Mock).mockResolvedValue(
      'Hello <script>alert("xss")</script> World'
    );
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText(/Hello/)).toBeInTheDocument();
    });
    expect(container.querySelector('script')).toBeNull();
  });

  it('preserves Mermaid code block detection with rehype-raw', async () => {
    (readTextFile as Mock).mockResolvedValue(
      '```mermaid\ngraph TD;\n  A-->B;\n```'
    );
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(container.querySelector('.mermaid-container')).toBeInTheDocument();
    });
  });

  it('does not render a toolbar refresh button', async () => {
    (readTextFile as Mock).mockResolvedValue('# Test');
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('100%')).toBeInTheDocument();
    });
    expect(screen.queryByTitle('Reload file')).toBeNull();
    expect(screen.queryByLabelText('Reload file')).toBeNull();
  });

  it('preserves last content when reload() read fails (deleted file)', async () => {
    (readTextFile as Mock).mockResolvedValueOnce('# Original heading');
    const handle = createRef<MarkdownViewerHandle>();
    renderWithLocale(
      <MarkdownViewer ref={handle} filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Original heading')).toBeInTheDocument();
    });

    // Simulate the next read failing (e.g. file deleted by user)
    (readTextFile as Mock).mockRejectedValueOnce(new Error('No such file'));
    await act(async () => {
      await handle.current?.reload();
    });

    // Content stays, no error UI is shown
    expect(screen.getByText('Original heading')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load file')).toBeNull();
  });

  it('reload() recovers from an initial error state on successful re-read', async () => {
    // Initial load fails (e.g. file did not exist yet when MarkdownViewer mounted).
    (readTextFile as Mock).mockRejectedValueOnce(new Error('File not found'));
    const handle = createRef<MarkdownViewerHandle>();
    renderWithLocale(
      <MarkdownViewer ref={handle} filePath="/late.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Failed to load file')).toBeInTheDocument();
    });

    // File now exists; the fs watcher (in real usage) calls reload().
    (readTextFile as Mock).mockResolvedValueOnce('# Recovered');
    await act(async () => {
      await handle.current?.reload();
    });

    await waitFor(() => {
      expect(screen.getByText('Recovered')).toBeInTheDocument();
    });
    expect(screen.queryByText('Failed to load file')).toBeNull();
  });

  it('discards a reload() of the previous file that finishes after switching files', async () => {
    // fs-changed fires for a.md, the read is slow, and the user switches to
    // b.md before it completes. The late result must not replace b.md.
    let resolveStaleRead!: (text: string) => void;
    let aReads = 0;
    (readTextFile as Mock).mockImplementation((p: string) => {
      if (p === '/a.md') {
        aReads += 1;
        return aReads === 1
          ? Promise.resolve('# A body')
          : new Promise<string>((res) => { resolveStaleRead = res; });
      }
      return Promise.resolve('# B body');
    });
    const handle = createRef<MarkdownViewerHandle>();
    const { rerender } = renderWithLocale(
      <MarkdownViewer ref={handle} filePath="/a.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('A body')).toBeInTheDocument();
    });

    let reloadDone: Promise<void> | undefined;
    act(() => { reloadDone = handle.current?.reload(); });
    rerender(
      <LocaleProvider locale="en">
        <MarkdownViewer ref={handle} filePath="/b.md" settings={darkPreset} />
      </LocaleProvider>
    );
    await waitFor(() => {
      expect(screen.getByText('B body')).toBeInTheDocument();
    });

    await act(async () => {
      resolveStaleRead('# A stale');
      await reloadDone;
    });
    // Same viewer instance: a.md read twice (initial + reload), b.md once.
    expect((readTextFile as Mock).mock.calls.map((c) => c[0])).toEqual(['/a.md', '/a.md', '/b.md']);
    expect(screen.queryByText('A stale')).toBeNull();
    expect(screen.getByText('B body')).toBeInTheDocument();
  });

  it('clears the outline when switching to a file that fails to load', async () => {
    (readTextFile as Mock).mockImplementation((p: string) =>
      p === '/a.md' ? Promise.resolve('# A heading') : Promise.reject(new Error('forbidden path'))
    );
    const onHeadingsChange = vi.fn();
    const { rerender } = renderWithLocale(
      <MarkdownViewer filePath="/a.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
    );
    // The first call is the reset to [] when loading starts; wait for the
    // call made after the document rendered.
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0);
    });
    expect(onHeadingsChange.mock.calls.at(-1)![0].map((h: { text: string }) => h.text)).toEqual(['A heading']);

    onHeadingsChange.mockClear();
    rerender(
      <LocaleProvider locale="en">
        <MarkdownViewer filePath="/b.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
      </LocaleProvider>
    );
    await waitFor(() => {
      expect(screen.getByText(/forbidden path/)).toBeInTheDocument();
    });
    expect(onHeadingsChange).toHaveBeenLastCalledWith([]);
  });

  it('clears the outline while the newly selected file is still loading', async () => {
    let resolveB: (text: string) => void = () => {};
    (readTextFile as Mock).mockImplementation((p: string) =>
      p === '/a.md'
        ? Promise.resolve('# A heading')
        : new Promise<string>((res) => { resolveB = res; })
    );
    const onHeadingsChange = vi.fn();
    const { rerender } = renderWithLocale(
      <MarkdownViewer filePath="/a.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
    );
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)?.[0].map((h: { text: string }) => h.text)).toEqual(['A heading']);
    });

    onHeadingsChange.mockClear();
    rerender(
      <LocaleProvider locale="en">
        <MarkdownViewer filePath="/b.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
      </LocaleProvider>
    );
    // /b.md has not resolved yet: the outline must not keep A's headings,
    // otherwise clicking one would try to jump inside a different file.
    await waitFor(() => {
      expect(onHeadingsChange).toHaveBeenLastCalledWith([]);
    });

    await act(async () => { resolveB('# B heading'); });
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)![0].map((h: { text: string }) => h.text)).toEqual(['B heading']);
    });
  });

  it('never reports the previous file\'s headings when its reload lands in the same render as a switch', async () => {
    let resolveReload: (text: string) => void = () => {};
    let aReads = 0;
    (readTextFile as Mock).mockImplementation((p: string) => {
      if (p === '/a.md') {
        aReads += 1;
        return aReads === 1
          ? Promise.resolve('# A heading')
          : new Promise<string>((res) => { resolveReload = res; });
      }
      return new Promise<string>(() => {}); // /b.md stays loading
    });
    const onHeadingsChange = vi.fn();
    const handle = createRef<MarkdownViewerHandle>();
    const { rerender } = renderWithLocale(
      <MarkdownViewer ref={handle} filePath="/a.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
    );
    await waitFor(() => {
      expect(onHeadingsChange.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0);
    });
    act(() => { void handle.current?.reload(); });

    // The reload of /a.md resolves and the switch to /b.md happen in one
    // batch, so both updates are rendered together.
    await act(async () => {
      resolveReload('# A updated');
      rerender(
        <LocaleProvider locale="en">
          <MarkdownViewer ref={handle} filePath="/b.md" settings={darkPreset} onHeadingsChange={onHeadingsChange} />
        </LocaleProvider>
      );
    });

    expect(onHeadingsChange).toHaveBeenLastCalledWith([]);
    expect(screen.queryByText('A updated')).toBeNull();
    expect(screen.queryByText('A heading')).toBeNull();
  });

  it('reload() updates content on successful re-read', async () => {
    (readTextFile as Mock).mockResolvedValueOnce('# First');
    const handle = createRef<MarkdownViewerHandle>();
    renderWithLocale(
      <MarkdownViewer ref={handle} filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('First')).toBeInTheDocument();
    });

    (readTextFile as Mock).mockResolvedValueOnce('# Second');
    await act(async () => {
      await handle.current?.reload();
    });
    await waitFor(() => {
      expect(screen.getByText('Second')).toBeInTheDocument();
    });
  });

  it('hides YAML frontmatter from rendered output', async () => {
    (readTextFile as Mock).mockResolvedValue(
      '---\nmarp: true\ntheme: default\n---\n\n# Slide Title\n\nContent here.'
    );
    renderWithLocale(
      <MarkdownViewer filePath="/test.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(screen.getByText('Slide Title')).toBeInTheDocument();
    });
    expect(screen.getByText('Content here.')).toBeInTheDocument();
    expect(screen.queryByText('marp: true')).not.toBeInTheDocument();
    expect(screen.queryByText('theme: default')).not.toBeInTheDocument();
  });

  describe('KaTeX math rendering', () => {
    it('renders inline math with $$...$$', async () => {
      (readTextFile as Mock).mockResolvedValue('Euler: $$e^{i\\pi} + 1 = 0$$ inline.');
      const { container } = renderWithLocale(
        <MarkdownViewer filePath="/math.md" settings={darkPreset} />
      );
      await waitFor(() => {
        expect(container.querySelector('.katex')).not.toBeNull();
      });
    });

    it('does not treat single-dollar $...$ as math (singleDollarTextMath: false)', async () => {
      (readTextFile as Mock).mockResolvedValue('Plain $x^2$ stays text.');
      const { container } = renderWithLocale(
        <MarkdownViewer filePath="/math.md" settings={darkPreset} />
      );
      await waitFor(() => {
        expect(container.textContent).toContain('Plain $x^2$ stays text.');
      });
      expect(container.querySelector('.katex')).toBeNull();
    });

    it('renders display math with $$...$$', async () => {
      (readTextFile as Mock).mockResolvedValue('$$\n\\frac{a}{b}\n$$');
      const { container } = renderWithLocale(
        <MarkdownViewer filePath="/math.md" settings={darkPreset} />
      );
      await waitFor(() => {
        expect(container.querySelector('.katex-display')).not.toBeNull();
      });
    });

    it('renders display math with ```math fence (GitHub style)', async () => {
      (readTextFile as Mock).mockResolvedValue('```math\nx^2 + y^2 = z^2\n```');
      const { container } = renderWithLocale(
        <MarkdownViewer filePath="/math.md" settings={darkPreset} />
      );
      await waitFor(() => {
        expect(container.querySelector('.katex')).not.toBeNull();
      });
    });

    it('does not crash on invalid math and keeps surrounding content', async () => {
      (readTextFile as Mock).mockResolvedValue(
        'Before\n\n$$\\unknowncommand{x}$$\n\nAfter'
      );
      renderWithLocale(
        <MarkdownViewer filePath="/math.md" settings={darkPreset} />
      );
      await waitFor(() => {
        expect(screen.getByText('Before')).toBeInTheDocument();
      });
      expect(screen.getByText('After')).toBeInTheDocument();
    });

    it('does not treat dollar amounts as math', async () => {
      (readTextFile as Mock).mockResolvedValue('It costs $5 and $10 in total.');
      const { container } = renderWithLocale(
        <MarkdownViewer filePath="/price.md" settings={darkPreset} />
      );
      await waitFor(() => {
        expect(container.textContent).toContain('It costs $5 and $10 in total.');
      });
      expect(container.querySelector('.katex')).toBeNull();
    });
  });

  it('renders GFM footnotes through the sanitize pipeline', async () => {
    (readTextFile as Mock).mockResolvedValue(
      'Body text with a footnote.[^1]\n\n[^1]: The footnote definition text.'
    );
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/fn.md" settings={darkPreset} />
    );
    await waitFor(() => {
      expect(container.textContent).toContain('The footnote definition text.');
    });
    // 参照リンク (sup > a) が sanitize に剥がされていないこと
    expect(container.querySelector('sup a')).not.toBeNull();
  });
});

describe('MarkdownViewer search jump (#128)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const TABLE_DOC = [
    '# Doc',              // L1
    '',                   // L2
    '| name | type |',    // L3
    '| --- | --- |',      // L4
    '| total_order_amount | Number |',   // L5
    '| discount_amount | Number |',      // L6
    '| final_payment_amount | Number |', // L7
  ].join('\n');

  async function search(query: string) {
    const input = await screen.findByPlaceholderText('Search...');
    await userEvent.type(input, query);
    return screen.findAllByRole('option');
  }

  it('jumps to the clicked row, not the first match, on adjacent table rows', async () => {
    (readTextFile as Mock).mockResolvedValue(TABLE_DOC);
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/t.md" settings={darkPreset} />
    );
    const options = await search('Number');
    expect(options).toHaveLength(3);

    // Second result = L6 (discount_amount). The old ordinal matching sent this
    // to the first DOM match instead.
    await userEvent.click(options[1]);
    const flashed = container.querySelector('.search-hit-flash');
    expect(flashed).not.toBeNull();
    expect(flashed?.tagName).toBe('TR');
    expect(flashed?.getAttribute('data-source-line')).toBe('6');
    expect(flashed?.textContent).toContain('discount_amount');
  });

  it('flashes the first body row alone, not the whole tbody', async () => {
    // tbody starts on the same line as its first row, so picking the outermost
    // element on a tie lit up every row of the table.
    (readTextFile as Mock).mockResolvedValue(TABLE_DOC);
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/t.md" settings={darkPreset} />
    );
    const options = await search('Number');
    await userEvent.click(options[0]);
    const flashed = container.querySelector('.search-hit-flash');
    expect(flashed?.tagName).toBe('TR');
    expect(flashed?.getAttribute('data-source-line')).toBe('5');
    expect(flashed?.textContent).not.toContain('discount_amount');
  });

  it('flashes only one hit when results are clicked in succession', async () => {
    (readTextFile as Mock).mockResolvedValue(TABLE_DOC);
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/t.md" settings={darkPreset} />
    );
    const options = await search('Number');
    await userEvent.click(options[0]);
    // Selecting a result closes the list; refocusing reopens it.
    await userEvent.click(screen.getByPlaceholderText('Search...'));
    const reopened = await screen.findAllByRole('option');
    await userEvent.click(reopened[2]);
    const flashed = container.querySelectorAll('.search-hit-flash');
    expect(flashed).toHaveLength(1);
    expect(flashed[0].getAttribute('data-source-line')).toBe('7');
  });

  it('falls back to the enclosing block for a line inside a paragraph', async () => {
    (readTextFile as Mock).mockResolvedValue(
      '# Doc\n\nfirst prose line\nsecond prose line with needle here\n'
    );
    const { container } = renderWithLocale(
      <MarkdownViewer filePath="/t.md" settings={darkPreset} />
    );
    const options = await search('needle');
    expect(options).toHaveLength(1);
    await userEvent.click(options[0]);
    // The paragraph starts on L3 but the hit is on L4: the whole <p> is the
    // closest rendered block.
    const flashed = container.querySelector('.search-hit-flash');
    expect(flashed?.tagName).toBe('P');
    expect(flashed?.getAttribute('data-source-line')).toBe('3');
  });
});
