import { forwardRef, useEffect, useImperativeHandle, useRef, useState, useCallback, useMemo } from "react";
import { readTextFile, stat } from "@tauri-apps/plugin-fs";
import { ask } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeSourceLine, { findElementForLine } from "../utils/rehypeSourceLine";
import type { Components } from "react-markdown";
import { MermaidBlock } from "./MermaidBlock";
import { ImageWithOverlay } from "./ImageWithOverlay";
import { LocalImage } from "./LocalImage";
import { CodeBlockWrapper } from "./CodeBlockWrapper";
import type { ThemeSettings } from "../useSettings";
import type { HeadingItem } from "./OutlinePanel";
import { useTranslation } from "../LocaleContext";
import { svgToPng } from "../utils/svgToPng";
import { renderPdfBlob } from "../utils/pdfExport";
import { widenListGutters } from "../utils/pdfListGutter";
import { applyCodeTheme } from "../codeTheme";
import { normalizeForSearch, truncateChars } from "../utils/text";
import { hasMathSyntax } from "../utils/markdown";
import { computeReadingStats } from "../utils/readingStats";
import { classifyLink, isPassiveOpenTarget } from "../dropUtils";
import { isForbiddenPathError } from "../fsErrors";

// macOS (default) and Windows have case-insensitive filesystems; Linux is
// case-sensitive. Decides whether a differently-cased internal link points at
// the file currently open (in-page anchor) or a distinct file (navigation).
const CASE_INSENSITIVE_FS = /Macintosh|Windows/i.test(
  typeof navigator !== "undefined" ? navigator.userAgent : "",
);

type RehypeKatex = typeof import("rehype-katex").default;

/** Base64-encode bytes in chunks (btoa on a huge spread would blow the stack). */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

interface MarkdownViewerProps {
  filePath: string;
  settings: ThemeSettings;
  onHeadingsChange?: (headings: HeadingItem[]) => void;
  /** Navigate to another Markdown file (resolved absolute path) when an
   *  internal link is clicked. The app routes this through its history. */
  onNavigateFile?: (path: string) => void;
}

export interface MarkdownViewerHandle {
  reload: () => Promise<void>;
  scrollToHeading: (id: string) => void;
}

interface SearchResult {
  lineNum: number;
  text: string;
}

interface GutterEntry {
  lineNum: number;
  top: number;
}

export const MarkdownViewer = forwardRef<MarkdownViewerHandle, MarkdownViewerProps>(function MarkdownViewer(
  { filePath, settings, onHeadingsChange, onNavigateFile },
  ref,
) {
  // The text on screen, tagged with the file it was read from. A read for the
  // previous file can land in the same render as a file switch (before the
  // load effect below has run), so `content` alone cannot tell whether it
  // belongs to the selected file.
  const [doc, setDoc] = useState<{ path: string | null; text: string }>({ path: null, text: "" });
  const content = doc.text;
  const [reading, setReading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Treat content from any file other than the selected one as "not loaded":
  // every render branch and effect gated on `loading` then never shows the
  // previous file's body or error, or reports its headings to the outline.
  // A failed read also records its path (with empty text) so the error view
  // for the selected file is still reachable.
  const loading = reading || doc.path !== filePath;
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [showResults, setShowResults] = useState(false);
  const [gutterVisible, setGutterVisible] = useState(false);
  const [gutterData, setGutterData] = useState<GutterEntry[]>([]);
  const [zoomLevel, setZoomLevel] = useState(100);
  const markdownBodyRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastMtimeRef = useRef<number | null>(null);
  // The file this viewer currently owns. handleRefresh compares against it
  // after its await so a reload of the previous file that finishes late
  // cannot overwrite the newly selected file's content.
  const activeFileRef = useRef(filePath);
  // Element currently flashed as the search hit, so a rapid second click
  // clears the previous highlight instead of leaving two lit up.
  const flashRef = useRef<{ el: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null);
  // Anchor to scroll to after the NEXT file load completes, set when an
  // internal link like "./other.md#section" is clicked (cross-file jump).
  const pendingAnchorRef = useRef<string | null>(null);
  // Loaded on demand (see the hasMathSyntax effect); null until then.
  const [rehypeKatex, setRehypeKatex] = useState<RehypeKatex | null>(null);
  const { t } = useTranslation();

  // KaTeX (~80 KB gz + fonts) loads only when the document actually contains
  // math, mirroring the Mermaid lazy-load approach (#84). remarkMath is gated
  // on the same state so math markers stay as authored text until the
  // renderer is ready. Once loaded it stays for the session.
  useEffect(() => {
    if (rehypeKatex || !hasMathSyntax(content)) return;
    let cancelled = false;
    (async () => {
      try {
        const [mod] = await Promise.all([
          import("rehype-katex"),
          import("katex/dist/katex.min.css"),
        ]);
        if (!cancelled) setRehypeKatex(() => mod.default);
      } catch {
        // Math stays as authored $$ text; the rest of the document is fine.
      }
    })();
    return () => { cancelled = true; };
  }, [content, rehypeKatex]);

  const zoomIn = useCallback(() => setZoomLevel((z) => Math.min(200, z + 10)), []);
  const zoomOut = useCallback(() => setZoomLevel((z) => Math.max(50, z - 10)), []);
  const zoomReset = useCallback(() => setZoomLevel(100), []);

  // Extract mtime (as a millisecond timestamp) from a stat result.
  // Defensive because the value can come across IPC as Date, string, or number.
  const extractMtime = (info: { mtime: unknown }): number | null => {
    const m = info.mtime;
    if (m == null) return null;
    if (m instanceof Date) return m.getTime();
    if (typeof m === "string" || typeof m === "number") {
      const ts = new Date(m).getTime();
      return Number.isNaN(ts) ? null : ts;
    }
    return null;
  };

  // Initial load (shows loading state, resets scroll).
  useEffect(() => {
    let cancelled = false;
    activeFileRef.current = filePath;
    setError(null);
    setReading(true);
    setSearchQuery("");
    setSearchResults([]);
    setShowResults(false);
    scrollContainerRef.current?.scrollTo({ top: 0 });
    lastMtimeRef.current = null;
    // The parent's outline still holds the previous file's headings, and the
    // DOM-scan effect below only reports once the new file has rendered (it
    // never does if the read fails). Clear it now so the outline never shows
    // or jumps to headings from a file other than the one selected.
    onHeadingsChange?.([]);

    (async () => {
      try {
        const text = await readTextFile(filePath);
        if (cancelled) return;
        setDoc({ path: filePath, text });
        setReading(false);
        try {
          const info = await stat(filePath);
          if (!cancelled) lastMtimeRef.current = extractMtime(info);
        } catch {
          // Stat may not be permitted for some paths; skip baseline.
        }
      } catch (e) {
        if (cancelled) return;
        setDoc({ path: filePath, text: "" });
        setError(String(e));
        setReading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [filePath, onHeadingsChange]);

  // Poll for external file changes (auto-reload, preserves scroll).
  useEffect(() => {
    if (loading || error) return;
    let cancelled = false;
    const intervalId = window.setInterval(async () => {
      try {
        const info = await stat(filePath);
        if (cancelled) return;
        const currentMtime = extractMtime(info);
        if (
          currentMtime !== null &&
          lastMtimeRef.current !== null &&
          currentMtime > lastMtimeRef.current
        ) {
          lastMtimeRef.current = currentMtime;
          const text = await readTextFile(filePath);
          if (!cancelled) setDoc({ path: filePath, text });
        }
      } catch {
        // Ignore transient stat errors (file temporarily missing during save, etc.)
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [filePath, loading, error]);

  // Re-read the file without flashing the loading state and without
  // resetting scroll position. Invoked via the imperative ref (fs-changed
  // event) and webview right-click reload. On read failure we keep the last
  // successfully loaded content — e.g. if the file is briefly missing during
  // an editor save, or deleted by the user.
  const handleRefresh = useCallback(async () => {
    try {
      const text = await readTextFile(filePath);
      // The user may have switched files while the read was in flight; the
      // initial-load effect for the new file owns the content now.
      if (activeFileRef.current !== filePath) return;
      setDoc({ path: filePath, text });
      // Clear any prior error (e.g. initial load failed because the file did
      // not exist yet, then it was created and the watcher fired).
      setError(null);
      try {
        const info = await stat(filePath);
        if (activeFileRef.current === filePath) lastMtimeRef.current = extractMtime(info);
      } catch {
        // ignore
      }
    } catch {
      // Preserve current content on read failure (file briefly missing
      // during an editor save, or deleted by the user).
    }
  }, [filePath]);

  // Scroll a heading into view by scrolling ONLY the inner content container.
  // Using el.scrollIntoView() here is a bug: it walks up and scrolls every
  // scrollable ancestor — including #root (overflow:hidden is still
  // programmatically scrollable in WebKit) — which pushes the titlebar/
  // toolbar off the top of the window. Mirroring the search-jump approach
  // (container.scrollTo) keeps the outer layout fixed.
  const scrollToHeading = useCallback((id: string) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const target = document.getElementById(id);
    if (!target) return;
    const targetRect = target.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const offsetTop = targetRect.top - containerRect.top + container.scrollTop;
    container.scrollTo({ top: Math.max(0, offsetTop - 8), behavior: "smooth" });
  }, []);

  useImperativeHandle(ref, () => ({ reload: handleRefresh, scrollToHeading }), [handleRefresh, scrollToHeading]);

  // After markdown renders, scan the DOM for headings and assign IDs
  useEffect(() => {
    if (loading || !markdownBodyRef.current) return;
    const els = markdownBodyRef.current.querySelectorAll("h1, h2, h3, h4, h5, h6");
    const seen = new Map<string, number>();
    const items: HeadingItem[] = [];
    els.forEach((el) => {
      const text = (el.textContent || "").trim();
      // \p{L}/\p{N} (with the u flag) keep letters/digits from ANY language.
      // The old \w-based regex stripped CJK entirely, yielding empty ids so
      // Japanese-only headings could not be jumped to. `_` is kept explicitly
      // because \w used to preserve it (slug stability for e.g. API_Version).
      // Fall back to "section" for headings made solely of symbols/emoji.
      const base =
        text
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_\s-]/gu, "")
          .replace(/\s+/g, "-")
          .replace(/^-+|-+$/g, "") || "section";
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const id = count === 0 ? base : `${base}-${count}`;
      el.id = id;
      items.push({ id, text, level: parseInt(el.tagName[1]) });
    });
    onHeadingsChange?.(items);
  }, [content, loading, onHeadingsChange]);

  // After a cross-file link navigation ("./other.md#section"), the heading IDs
  // for the freshly loaded document are assigned by the effect above; scroll to
  // the pending anchor once on the next paint, then clear it.
  useEffect(() => {
    if (loading) return;
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    requestAnimationFrame(() => scrollToHeading(anchor));
  }, [content, loading, scrollToHeading]);

  // After markdown renders, compute gutter data (every line number + positions)
  useEffect(() => {
    if (loading || !markdownBodyRef.current || !gutterVisible) {
      setGutterData([]);
      return;
    }

    let cancelled = false;
    // Double RAF to ensure layout is complete after marginLeft change
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled) return;
        const container = markdownBodyRef.current;
        if (!container) return;

        const rawLines = content.split("\n");
        const totalLines = rawLines.length;

        // --- Parse source into blocks ---
        const sourceBlocks: { start: number; end: number }[] = [];
        let i = 0;
        while (i < totalLines) {
          if (!rawLines[i].trim()) { i++; continue; }
          const start = i;

          // Code fence
          if (rawLines[i].trim().startsWith("```")) {
            i++;
            while (i < totalLines && !rawLines[i].trim().startsWith("```")) i++;
            if (i < totalLines) i++;
            sourceBlocks.push({ start, end: i - 1 });
            continue;
          }
          // Heading
          if (/^#{1,6}\s/.test(rawLines[i])) {
            sourceBlocks.push({ start: i, end: i });
            i++;
            continue;
          }
          // HR
          if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(rawLines[i].trim())) {
            sourceBlocks.push({ start: i, end: i });
            i++;
            continue;
          }
          // Table
          if (rawLines[i].trim().startsWith("|")) {
            while (i < totalLines && rawLines[i].trim().startsWith("|")) i++;
            sourceBlocks.push({ start, end: i - 1 });
            continue;
          }
          // Blockquote
          if (rawLines[i].trim().startsWith(">")) {
            while (i < totalLines && rawLines[i].trim().startsWith(">")) i++;
            sourceBlocks.push({ start, end: i - 1 });
            continue;
          }
          // List
          if (/^[-*+]\s/.test(rawLines[i].trim()) || /^\d+[.)]\s/.test(rawLines[i].trim())) {
            i++;
            while (i < totalLines) {
              const t = rawLines[i].trim();
              if (!t) {
                let j = i + 1;
                while (j < totalLines && !rawLines[j].trim()) j++;
                if (j < totalLines && (/^[-*+]\s/.test(rawLines[j].trim()) || /^\d+[.)]\s/.test(rawLines[j].trim()) || rawLines[j].startsWith("  ") || rawLines[j].startsWith("\t"))) {
                  i++;
                  continue;
                }
                break;
              }
              if (/^[-*+]\s/.test(t) || /^\d+[.)]\s/.test(t) || rawLines[i].startsWith("  ") || rawLines[i].startsWith("\t")) {
                i++;
              } else {
                break;
              }
            }
            sourceBlocks.push({ start, end: i - 1 });
            continue;
          }
          // Paragraph (default)
          i++;
          while (i < totalLines && rawLines[i].trim() &&
                 !/^#{1,6}\s/.test(rawLines[i]) &&
                 !rawLines[i].trim().startsWith("```") &&
                 !rawLines[i].trim().startsWith("|") &&
                 !rawLines[i].trim().startsWith(">") &&
                 !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(rawLines[i].trim()) &&
                 !/^[-*+]\s/.test(rawLines[i].trim()) &&
                 !/^\d+[.)]\s/.test(rawLines[i].trim())) {
            i++;
          }
          sourceBlocks.push({ start, end: i - 1 });
        }

        // --- Match source blocks to rendered DOM blocks ---
        const blockSelector = ":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > p, :scope > ul, :scope > ol, :scope > pre, :scope > blockquote, :scope > table, :scope > hr";
        const renderedBlocks = Array.from(container.querySelectorAll(blockSelector));
        const matchCount = Math.min(sourceBlocks.length, renderedBlocks.length);

        // --- Compute position for every line ---
        const linePositions: (number | null)[] = new Array(totalLines).fill(null);

        for (let bi = 0; bi < matchCount; bi++) {
          const sb = sourceBlocks[bi];
          const el = renderedBlocks[bi] as HTMLElement;
          const top = el.offsetTop;
          const height = el.offsetHeight;
          const lineCount = sb.end - sb.start + 1;

          for (let li = sb.start; li <= sb.end; li++) {
            const fraction = lineCount > 1 ? (li - sb.start) / lineCount : 0;
            linePositions[li] = top + fraction * height;
          }
        }

        // Interpolate positions for empty/unmatched lines
        for (let li = 0; li < totalLines; li++) {
          if (linePositions[li] !== null) continue;
          let prevLine = li - 1;
          while (prevLine >= 0 && linePositions[prevLine] === null) prevLine--;
          let nextLine = li + 1;
          while (nextLine < totalLines && linePositions[nextLine] === null) nextLine++;

          if (prevLine >= 0 && nextLine < totalLines) {
            const t = (li - prevLine) / (nextLine - prevLine);
            linePositions[li] = linePositions[prevLine]! + (linePositions[nextLine]! - linePositions[prevLine]!) * t;
          } else if (prevLine >= 0) {
            linePositions[li] = linePositions[prevLine]! + (li - prevLine) * 20;
          } else if (nextLine < totalLines) {
            linePositions[li] = Math.max(0, linePositions[nextLine]! - (nextLine - li) * 20);
          } else {
            linePositions[li] = li * 20;
          }
        }

        const entries: GutterEntry[] = [];
        for (let li = 0; li < totalLines; li++) {
          entries.push({ lineNum: li + 1, top: linePositions[li] ?? 0 });
        }
        setGutterData(entries);
      });
    });

    return () => { cancelled = true; };
  }, [content, loading, gutterVisible]);

  // Cmd+F to focus search, Cmd+=/- for zoom
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        zoomIn();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "-") {
        e.preventDefault();
        zoomOut();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "0") {
        e.preventDefault();
        zoomReset();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [zoomIn, zoomOut, zoomReset]);

  // Auto-clear export error
  useEffect(() => {
    if (!exportError) return;
    const t = setTimeout(() => setExportError(null), 5000);
    return () => clearTimeout(t);
  }, [exportError]);

  // Search in raw markdown content (debounced)
  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults([]);
      return;
    }
    const timer = setTimeout(() => {
      const query = normalizeForSearch(searchQuery);
      const lines = content.split("\n");
      const results: SearchResult[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (normalizeForSearch(lines[i]).includes(query)) {
          results.push({ lineNum: i + 1, text: lines[i] });
        }
      }
      setSearchResults(results);
    }, 200);
    return () => clearTimeout(timer);
  }, [searchQuery, content]);

  // Jump to the element rendering the clicked result's source line. Keyed by
  // line number via data-source-line, never by result ordinal: matching the Nth
  // source line against the Nth DOM text node drifted apart on adjacent table
  // rows and sent the top results to the wrong place (#128).
  const handleSelectResult = (result: SearchResult) => {
    setShowResults(false);
    const body = markdownBodyRef.current;
    const container = scrollContainerRef.current;
    if (!body || !container) return;

    const target = findElementForLine(body, result.lineNum);
    if (!target) return;

    // Scroll only as far as needed. Centering every hit moved barely at all
    // between neighbouring rows, and the Math.max(0, ...) clamp pinned hits
    // near the top of the document to the very top (#128).
    const targetRect = target.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const top = targetRect.top - containerRect.top + container.scrollTop;
    const bottom = top + targetRect.height;
    const margin = 24;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    if (top < viewTop + margin) {
      container.scrollTo({ top: Math.max(0, top - margin), behavior: "smooth" });
    } else if (bottom > viewBottom - margin) {
      // min(): for an element taller than the viewport, align its top instead
      // of scrolling past it.
      const next = Math.min(top - margin, bottom - container.clientHeight + margin);
      container.scrollTo({ top: Math.max(0, next), behavior: "smooth" });
    }

    // Flash the hit even when no scrolling was needed — that is the only cue
    // for a result already on screen.
    if (flashRef.current) {
      clearTimeout(flashRef.current.timer);
      flashRef.current.el.classList.remove("search-hit-flash");
    }
    target.classList.add("search-hit-flash");
    flashRef.current = {
      el: target,
      timer: setTimeout(() => {
        target.classList.remove("search-hit-flash");
        flashRef.current = null;
      }, 2000),
    };
  };

  const sanitizeSchema = useMemo(() => {
    const { src: _, ...otherProtocols } = defaultSchema.protocols ?? {};
    return {
      ...defaultSchema,
      attributes: {
        ...defaultSchema.attributes,
        // math-inline / math-display は remark-math が付与し rehype-katex が
        // 変換対象を見つけるために必要 (sanitize はその後の katex 出力には触れない)
        code: [...(defaultSchema.attributes?.code || []), ["className", /^language-/, "math-inline", "math-display"]],
      },
      protocols: otherProtocols,
    };
  }, []);

  const baseDir = filePath.replace(/[\\/][^\\/]*$/, "");

  const components = useMemo<Components>(() => ({
    code({ className, children, ...props }) {
      const match = /language-(\w+)/.exec(className || "");
      const lang = match?.[1];
      const codeString = String(children).replace(/\n$/, "");
      if (lang === "mermaid") {
        return <MermaidBlock code={codeString} settings={settings} />;
      }
      return <code className={className} {...props}>{children}</code>;
    },
    img({ src, alt, ...props }) {
      if (src && !src.startsWith("http://") && !src.startsWith("https://") && !src.startsWith("data:") && !src.startsWith("blob:")) {
        return <LocalImage baseDir={baseDir} src={src} alt={alt} {...props} />;
      }
      return <ImageWithOverlay src={src} alt={alt} {...props} />;
    },
    a({ href, children, ...props }) {
      const activate = (e: React.MouseEvent) => {
        const target = href ? classifyLink(baseDir, href, filePath, CASE_INSENSITIVE_FS) : null;
        if (!target) return; // no actionable href → leave default behavior
        // Prevent the webview from following the href itself: relative links
        // resolve against the app's base URL, not the file on disk.
        e.preventDefault();
        switch (target.kind) {
          case "external":
            invoke("open_external_url", { url: target.url });
            break;
          case "open": {
            // Non-Markdown local file (.pdf, image, …) → OS default app.
            // Passive types open directly; anything else needs explicit
            // confirmation so a malicious document can't open an unexpected
            // (potentially executable) file on a single click.
            const p = target.path;
            if (isPassiveOpenTarget(p)) {
              invoke("open_path", { path: p });
            } else {
              const name = p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
              ask(t("viewer.openConfirm.message", { name }), {
                title: t("viewer.openConfirm.title"),
                kind: "warning",
              }).then((ok) => { if (ok) invoke("open_path", { path: p }); });
            }
            break;
          }
          case "anchor":
            scrollToHeading(target.id);
            break;
          case "file":
            pendingAnchorRef.current = target.anchor;
            onNavigateFile?.(target.path);
            break;
        }
      };
      return (
        <a
          href={href}
          onClick={activate}
          // Middle-click otherwise triggers native webview navigation to the
          // resolved href (e.g. http://localhost/other.md), tearing down the
          // whole app. Route it through the same handler instead.
          onAuxClick={(e) => { if (e.button === 1) activate(e); }}
          {...props}
        >
          {children}
        </a>
      );
    },
    pre: CodeBlockWrapper as Components["pre"],
  }), [settings, baseDir, filePath, scrollToHeading, onNavigateFile, t]);

  // react-markdown v10 re-runs the whole remark/rehype pipeline on every render.
  // Memoize the rendered tree so typing in search, zooming, or toggling the
  // gutter doesn't re-parse the entire document. Recomputes only when the
  // content, component map, sanitize schema, or lazy-loaded KaTeX changes —
  // exactly the inputs that actually affect the output.
  // singleDollarTextMath: false — $...$ を数式にすると "$5 and $10" のような
  // 通常文書のドル金額が数式に化けるため、インライン数式は $$...$$ のみ。
  const readingStats = useMemo(() => computeReadingStats(content), [content]);

  const renderedMarkdown = useMemo(() => (
    <ReactMarkdown
      remarkPlugins={rehypeKatex
        ? [remarkGfm, remarkFrontmatter, [remarkMath, { singleDollarTextMath: false }]]
        : [remarkGfm, remarkFrontmatter]}
      rehypePlugins={rehypeKatex
        ? [rehypeRaw, [rehypeSanitize, sanitizeSchema], rehypeKatex, rehypeHighlight, rehypeSourceLine]
        : [rehypeRaw, [rehypeSanitize, sanitizeSchema], rehypeHighlight, rehypeSourceLine]}
      components={components}
    >
      {content}
    </ReactMarkdown>
  ), [content, components, rehypeKatex, sanitizeSchema]);

  const handleExportPdf = async () => {
    if (!markdownBodyRef.current) return;
    setExporting(true);

    // Wait for the overlay to render before modifying the DOM
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

    const el = markdownBodyRef.current;
    const replaced: { parent: Node; img: HTMLImageElement; svg: SVGSVGElement }[] = [];
    let restoreCodeTheme: (() => void) | undefined;
    let restoreListGutters: (() => void) | undefined;
    try {
      // 1) Convert SVGs to PNGs (inline styles temporarily, then restore)
      const liveSvgs = Array.from(el.querySelectorAll("svg"));
      for (const svg of liveSvgs) {
        try {
          const png = await svgToPng(svg);
          const img = document.createElement("img");
          img.src = png.dataUrl;
          img.style.width = png.width + "px";
          img.style.height = png.height + "px";
          const parent = svg.parentNode!;
          parent.replaceChild(img, svg);
          replaced.push({ parent, img, svg });
        } catch {
          // skip this SVG
        }
      }

      // 2) Apply print-friendly styles (hidden behind overlay). The code
      // palette follows the app theme, so a dark theme would put pale tokens on
      // the light print background; use the light palette until rendering ends.
      const wasDarkCode = document.getElementById("hljs-theme")?.dataset.theme === "dark";
      applyCodeTheme(false);
      restoreCodeTheme = () => applyCodeTheme(wasDarkCode);
      el.classList.add("pdf-export");
      // Make room for wide list markers (e.g. "1073.") that would be cut off at
      // the left edge of the PDF. Measured with the print styles applied.
      restoreListGutters = widenListGutters(el);

      const pdfBlob = await renderPdfBlob(el, {
        margin: 10,
        image: { type: "jpeg", quality: 0.98 },
        html2canvas: { scale: 2, backgroundColor: "#ffffff" },
        jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
      });

      // 3) Restore DOM before showing the save dialog
      restoreCodeTheme();
      restoreCodeTheme = undefined;
      restoreListGutters();
      restoreListGutters = undefined;
      el.classList.remove("pdf-export");
      for (const { parent, img, svg } of replaced) {
        parent.replaceChild(svg, img);
      }
      replaced.length = 0;

      // 4) Hide overlay, then hand the bytes to Rust, which shows the save
      // dialog and writes the file. The destination is chosen by the user in a
      // native dialog — the webview never gets a filesystem write primitive.
      setExporting(false);

      const arrayBuffer = await pdfBlob.arrayBuffer();
      const defaultName =
        (filePath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "output")
          .replace(/\.md$/i, "") + ".pdf";
      await invoke("export_pdf", {
        defaultName,
        contentsBase64: bytesToBase64(new Uint8Array(arrayBuffer)),
      });
    } catch (e) {
      console.error("PDF export failed:", e);
      restoreCodeTheme?.();
      restoreListGutters?.();
      el.classList.remove("pdf-export");
      for (const { parent, img, svg } of replaced) {
        if (img.parentNode === parent) parent.replaceChild(svg, img);
      }
      setExporting(false);
      setExportError(t("viewer.exportPdf.error"));
    }
  };

  if (loading) {
    const fileName = filePath.split("/").pop() || filePath;
    return (
      <div className="p-8 text-muted">
        <div>{t("viewer.loading")}</div>
        <div className="text-xs mt-1 font-mono opacity-60">{fileName}</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-8">
        <div style={{ color: "#f87171", fontWeight: 600, marginBottom: 8 }}>{t("viewer.error.title")}</div>
        <div style={{ color: "#fca5a5", fontSize: 14 }}>{error}</div>
        {isForbiddenPathError(error) && (
          <div style={{ fontSize: 14, marginTop: 8 }}>{t("error.forbiddenPath.hint")}</div>
        )}
        <div className="text-muted" style={{ fontSize: 14, marginTop: 8 }}>{t("viewer.error.path", { path: filePath })}</div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* Export overlay */}
      {exporting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="rounded-lg px-6 py-4 text-sm font-medium shadow-lg"
               style={{ backgroundColor: "var(--sidebar-bg, #18181b)", color: "var(--text-color, #e4e4e7)" }}>
            {t("viewer.exportPdf.overlay")}
          </div>
        </div>
      )}
      {/* Export error toast */}
      {exportError && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 rounded-lg px-4 py-2 text-sm font-medium shadow-lg flex items-center gap-2"
             style={{ backgroundColor: "#991b1b", color: "#fecaca" }}>
          {exportError}
          <button onClick={() => setExportError(null)} className="ml-1 opacity-70 hover:opacity-100" aria-label="Dismiss">✕</button>
        </div>
      )}
      {/* Fixed toolbar */}
      <div className="viewer-toolbar flex-shrink-0 flex items-center px-4 py-2" data-tauri-drag-region>
        <div className="flex-1 min-w-0 flex items-center gap-2" data-tauri-drag-region>
          <button
            onClick={() => setGutterVisible((v) => !v)}
            className="line-gutter-toggle"
            title={gutterVisible ? t("viewer.lineToggle.hide") : t("viewer.lineToggle.show")}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
              <text x="1" y="5" fontSize="4.5" fill="currentColor" fontFamily="monospace">1</text>
              <text x="1" y="10" fontSize="4.5" fill="currentColor" fontFamily="monospace">2</text>
              <text x="1" y="15" fontSize="4.5" fill="currentColor" fontFamily="monospace">3</text>
              <line x1="7" y1="0" x2="7" y2="16" stroke="currentColor" strokeWidth="0.5" opacity="0.5" />
              <line x1="9" y1="3" x2="15" y2="3" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
              <line x1="9" y1="8" x2="14" y2="8" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
              <line x1="9" y1="13" x2="15" y2="13" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
            </svg>
          </button>
          {/* Zoom controls */}
          <div className="flex items-center" data-tauri-drag-region>
            <button className="zoom-btn" onClick={zoomOut} title={t("viewer.zoom.out")} aria-label={t("viewer.zoom.out")}>−</button>
            <button
              className="zoom-label"
              onClick={zoomReset}
              title={t("viewer.zoom.reset")}
              aria-label={`${t("viewer.zoom.reset")} ${zoomLevel}%`}
              style={zoomLevel !== 100 ? { backgroundColor: "var(--selected-bg, #1e3a5f)", color: "var(--selected-text, #93c5fd)" } : undefined}
            >{zoomLevel}%</button>
            <button className="zoom-btn" onClick={zoomIn} title={t("viewer.zoom.in")} aria-label={t("viewer.zoom.in")}>+</button>
          </div>
          {readingStats.words + readingStats.cjkChars > 0 && (
            <span className="reading-stats text-xs text-muted truncate min-w-0" data-tauri-drag-region>
              {readingStats.cjkChars > readingStats.words
                ? t("viewer.readingStats.chars", {
                  count: readingStats.cjkChars.toLocaleString(),
                  minutes: readingStats.minutes,
                })
                : t("viewer.readingStats", {
                  count: readingStats.words.toLocaleString(),
                  minutes: readingStats.minutes,
                })}
            </span>
          )}
        </div>
        {/* Search field */}
        <div className="relative flex-1 max-w-sm" role="search" data-tauri-drag-region>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setShowResults(true); }}
            onFocus={() => { if (searchQuery) setShowResults(true); }}
            ref={searchInputRef}
            placeholder={t("viewer.search.placeholder")}
            className="settings-input w-full px-3 py-1 text-sm rounded"
          />
          {searchQuery && (
            <span className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
              {searchResults.length > 0 && !showResults && (
                <span className="text-xs px-1.5 py-0.5 rounded" style={{ backgroundColor: "var(--selected-bg, #1e3a5f)", color: "var(--selected-text, #93c5fd)" }}>
                  {searchResults.length}
                </span>
              )}
              <button
                onClick={() => { setSearchQuery(""); setSearchResults([]); setShowResults(false); }}
                className="text-xs opacity-50 hover:opacity-100"
                aria-label="Clear search"
              >
                ✕
              </button>
            </span>
          )}
          {showResults && searchQuery && (
            <div
              role="listbox"
              className="absolute top-full left-0 right-0 mt-1 rounded shadow-lg overflow-y-auto z-40"
              style={{
                backgroundColor: "var(--sidebar-bg, #18181b)",
                border: "1px solid var(--border-color, #3f3f46)",
                maxHeight: "300px",
              }}
            >
              {searchResults.length === 0 ? (
                <div className="px-3 py-2 text-sm text-muted">{t("viewer.search.noResults")}</div>
              ) : (
                <>
                  <div className="px-3 py-1.5 text-xs text-muted" style={{ borderBottom: "1px solid var(--border-color, #3f3f46)" }}>
                    {t("viewer.matchCount", { count: searchResults.length })}
                  </div>
                  {searchResults.map((r, i) => (
                    <div
                      key={i}
                      role="option"
                      tabIndex={0}
                      aria-selected={false}
                      onClick={() => handleSelectResult(r)}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); handleSelectResult(r); } }}
                      className="px-3 py-1.5 text-sm cursor-pointer truncate hover:opacity-80"
                      style={{ borderBottom: "1px solid var(--border-color, #3f3f46)" }}
                      onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "var(--hover-bg, #3f3f4680)")}
                      onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "transparent")}
                    >
                      <span className="text-muted mr-2" style={{ fontSize: 11 }}>L{r.lineNum}</span>
                      <span>{truncateChars(r.text, 80)}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
        <div className="flex-1 flex justify-end" data-tauri-drag-region>
          <button
            onClick={handleExportPdf}
            disabled={exporting}
            className="px-3 py-1.5 text-sm rounded border border-current opacity-70 hover:opacity-100 disabled:opacity-40 transition-opacity"
          >
            {exporting ? t("viewer.exportPdf.exporting") : t("viewer.exportPdf")}
          </button>
        </div>
      </div>
      {/* Click outside to close search results */}
      {showResults && <div className="fixed inset-0 z-30" onClick={() => setShowResults(false)} />}
      {/* Scrollable content */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
        <div className="p-8 max-w-4xl mx-auto" style={{ position: "relative" }}>
          {gutterVisible && gutterData.length > 0 && (
            <div className="line-gutter">
              {gutterData.map((entry, i) => (
                <div
                  key={i}
                  className="line-gutter-num"
                  style={{ position: "absolute", top: entry.top }}
                >
                  {entry.lineNum}
                </div>
              ))}
            </div>
          )}
          <div
            className="markdown-body"
            ref={markdownBodyRef}
            style={{
              ...(gutterVisible ? { marginLeft: 48 } : {}),
              ...(zoomLevel !== 100 ? {
                transform: `scale(${zoomLevel / 100})`,
                transformOrigin: "top left",
                width: `${10000 / zoomLevel}%`,
              } : {}),
            }}
          >
            {renderedMarkdown}
          </div>
        </div>
      </div>
    </div>
  );
});
