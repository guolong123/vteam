"use client";

/**
 * FilePreview — 合站富渲染矩阵（docs-artifacts-merge T9，Appendix B）
 * =============================================================
 * 单一导出组件，接缝 props 与合站页内联 `DocContentView` 一致：
 * `FilePreview({ version, type, title })`。合站页只 import，不内联。
 * - `type=text` → DocsMarkdown（显式 urlTransform，仅 http/https/mailto）。
 * - `md/markdown` 文件 → 取 fileUrl 文本后 DocsMarkdown；取失败回退下载卡。
 * - `txt/json` → `<pre>`（256KB 截断 + 下载兜底）。
 * - `csv` → 纯字符串解析（引号/逗号/换行）后渲染表格，长数字/版本号不做类型推断。
 * - 图片（沿用 IMAGE_EXTS，含 webp；svg 只许 `<img>`）→ 内嵌 `<img loading="lazy">`。
 * - `pdf` → `<iframe sandbox="allow-same-origin">`（无 allow-scripts；
 *   onError/超时回退下载卡）。
 * - `docx` → docx-preview 渲染（懒加载，浏览器原生不支持 office ⇒ 前端库解析）。
 * - `xlsx/xls/xlsm` → SheetJS 解析后按表格渲染（多 sheet 切换、行/列封顶）。
 * - 两类失败均回退下载卡（不阻塞阅读）；`doc/xls` 老二进制格式仍走下载卡。
 * - `/uploads` 引用 + `fileSize==null` → 不可访问降级（artifacts 页 P2 判定）。
 * 约束：零预览依赖、不做 HTML 注入渲染、不加 markdown HTML 插件、无 innerHTML/object/embed。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  CODE_HIGHLIGHT_EXTENSIONS,
  languageForPath,
} from "@deepseek-ai/dsh-util-code-language";
import { getEffectiveTheme, useThemeStore } from "@/src/theme/theme-store";
import { PrototypeSandbox } from "./prototype-sandbox";
import { DeviceFrame } from "./device-frame";
import { DeviceSwitcher } from "./device-switcher";
import type { DeviceType } from "./types";
import { DocsMarkdown } from "./docs-markdown";
import {
  neutral,
  surface,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 与合站页 DocContentView 接缝同形的版本载荷（结构化兼容，字段全可选除 contentRef）。 */
export interface FilePreviewVersion {
  contentRef: string;
  fileUrl?: string;
  fileName?: string;
  fileExt?: string;
  fileSize?: number | null;
  filePath?: string | null;
  sha256?: string | null;
}

export type FilePreviewType = "text" | "doc" | "file";

/** 图片内嵌集合（沿用 doc-explorer FileContentCard 的 IMAGE_EXTS）。 */
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);

/** 纯文本预览集合（取文本后 `<pre>` 渲染）。CSV 单独走表格分支，不在此集合。 */
const TEXT_PREVIEW_EXTS = new Set(["txt", "json"]);

/** `<pre>` 字符截断上限（256KB）。 */
const PREVIEW_CHAR_LIMIT = 256 * 1024;

/** PDF iframe 加载超时（到期仍未 onLoad → 回退下载卡）。 */
const PDF_LOAD_TIMEOUT_MS = 15000;

/**
 * Office 预览集合（浏览器**不原生支持** OOXML，必须前端库解析）：
 * - docx → `docx-preview`（Apache-2.0）渲染成 HTML；
 * - xlsx/xls/xlsm → `xlsx`（SheetJS，Apache-2.0）解析后由 React 渲成表格。
 * 老二进制 `.doc`（Word 97）不在支持范围 → 回退下载卡。
 * 两个库都**动态 import**：不打进首屏 bundle，只在真的打开 office 文件时才加载。
 *
 * ⚠️ `docx-preview` 版本下限是 **0.4.0**，不可降级：0.3.x 的 `classNameOfCnfStyle`
 * 直接读 `attr("val")[i]`，遇到真实 Word 产出的 `<w:cnfStyle w:firstRow="1"/>`
 * （只有布尔属性、无 `w:val`）就抛 `TypeError: Cannot read properties of null`，
 * 整篇解析失败 → 静默回退下载卡（表现为「有些 docx 能渲染、有些只给下载」）。
 * 0.4.0 起该函数在 `val` 缺省时改读布尔属性，修复此崩溃。
 */
const DOCX_PREVIEW_EXTS = new Set(["docx"]);
const SHEET_PREVIEW_EXTS = new Set(["xlsx", "xls", "xlsm"]);
/**
 * Word 项目符号字体栈（2026-11-21）
 * ==================================
 * 现象：docx 预览里列表项前的项目符号显示成**方块（tofu）**。
 *
 * 根因：Word 的 bullet 用 **Symbol 字体的私用区（PUA）字符**表示，典型 `U+F0B7`
 * （Symbol 字体的 •）。numbering.xml 形如：
 *
 * ```xml
 * <w:numFmt w:val="bullet"/>
 * <w:lvlText w:val="\uF0B7"/>
 * <w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/>
 * ```
 *
 * docx-preview 把 `lvlText` **原样**写进 CSS `content: "..."`，但不应用 `w:rFonts`
 * ⇒ 浏览器用正文字体渲染 U+F0B7，该码位在常规字体无字形 ⇒ 显示 □。
 *
 * 修复：容器设 Symbol 优先的字体栈。`:before` 的 `content` 文本**继承**容器字体，
 * 故一条 CSS 即可覆盖全部列表项（不需要按类名逐个改 content）。
 * macOS 无 `Symbol` 字体，靠后面几个等效字体兜底；仍无字形时再叠一层
 * `list-style` 语义兜底（见 DOCX_FIX_CSS）。
 */
const DOCX_BULLET_FONT_STACK =
  'Symbol, "Apple Symbols", "Segoe UI Symbol", "Noto Sans Symbols 2", "DejaVu Sans", "Wingdings", sans-serif';

/**
 * docx 预览的显示修正 CSS（随预览注入，不改全局样式）。
 *
 * 1. 列表符号字体（见上）；
 * 2. 表格/段落不再继承我们产品的等宽或关键字号（Word 文件自带字号优先）；
 * 3. 页面容器居中留白，避免 Word 的 A4 页紧贴左边缘。
 */
const DOCX_FIX_CSS = `
.vteam-docx p[class*="-num-"]::before,
.vteam-docx span[class*="-num-"]::before {
  font-family: ${DOCX_BULLET_FONT_STACK};
}
`;


/**
 * Word 私用区（PUA）项目符号 → Unicode 等价字符（2026-11-21）。
 *
 * 字体栈能在多数环境把 U+F0B7 渲染成 Symbol 字体的圆点，但 macOS 没有 `Symbol`，
 * 实际落到 `Apple Symbols` 时字形是 `◌`（空心），与原稿的实心圆点 `•` 不同。
 * 这一步读取每个列表项 `::before` 的 content，把已知 PUA 码位换成等价 Unicode，
 * 做到跨平台完全一致。只动编号类（`p[class*="-num-"]`），不碰正文。
 */
const PUA_BULLET_MAP: Record<string, string> = {
  "\uf0b7": "•", // Symbol bullet（Word 最常见的实心圆点）
  "\uf0a7": "▪", // Wingdings 方块
  "\uf0d8": "➢", // Wingdings 箭头
  "\uf0fc": "✓", // Wingdings 对勾
  "\uf0a8": "◆",
  "\uf06e": "■",
  "\uf06c": "●",
  "\uf076": "❖",
  "\uf0a1": "○",
  "\uf0be": "—",
};

function rewritePuaBullets(host: HTMLElement): void {
  const items = Array.from(
    host.querySelectorAll<HTMLElement>('p[class*="-num-"]'),
  );
  if (items.length === 0) return;
  const rules: string[] = [];
  const seen = new Set<string>();
  for (const el of items) {
    const cls = Array.from(el.classList).find((c) => c.includes("-num-"));
    if (!cls || seen.has(cls)) continue;
    seen.add(cls);
    const raw = window.getComputedStyle(el, "::before").content;
    if (!raw || raw === "none" || raw === "normal") continue;
    const unquoted = raw.replace(/^"|"$/g, "");
    /**
     * **只换首个标志符字符，其余后缀（如 `\9 ` = Tab 的 CSS 转义）原样保留**。
     *
     * 踩过的坑：最初对整串做 `\` → `\\` 转义再写进 CSS，结果 `\9` 被当成字面
     * 「反斜杠 9」渲染，页面上出现可见的 `\9` 字样。后缀本来已是合法 CSS 转义，
     * 不该再转义；只有双引号需要转义（防止提前闭合字符串）。
     */
    const toUnicode = (ch: string): string | null =>
      PUA_BULLET_MAP[ch.toLowerCase()] ?? null;
    let mapped: string | null = null;
    const first = unquoted.slice(0, 1);
    const mappedFirst = toUnicode(first);
    if (mappedFirst) {
      // 形态 A：真正的 PUA 字符（getComputedStyle 已解析）
      mapped = mappedFirst + unquoted.slice(1);
    } else {
      // 形态 B：CSS 十六进制转义原文，如 `\f0b7 `（docx-preview 原样写入的形态）
      const escMatch = unquoted.match(/^\\([0-9a-fA-F]{2,6})\s?/);
      if (escMatch) {
        const uni = toUnicode(`\\u${escMatch[1].padStart(4, "0")}`);
        if (uni) mapped = uni + unquoted.slice(escMatch[0].length);
      }
    }
    if (mapped === null) continue;
    const escaped = mapped.split('"').join('\\"');
    // !important：docx-preview 把样式写在文档级的 style 里，同优先级会被它后写覆盖
    rules.push(`.${cls}::before { content: "${escaped}" !important; }`);
  }
  if (rules.length === 0) return;
  const styleEl = document.createElement("style");
  styleEl.setAttribute("data-vteam-docx-fix", "pua");
  styleEl.textContent = rules.join("\n");
  host.appendChild(styleEl);
}

/** office 文件预览体积上限（超过直接给下载卡，避免在浏览器里卡死）。 */
const OFFICE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

/** 表格预览封顶：最多 200 行 × 40 列（超出提示"仅预览前 N 行"）。 */
const SHEET_MAX_ROWS = 200;
const SHEET_MAX_COLS = 40;

/**
 * 代码/源码文件预览（原型 .tsx、脚本、配置等）：
 * 这类产出物此前落到下载卡 —— 用户要看的是**源码本身**，下载下来再打开很别扭。
 * 用 shiki 做语法高亮（**动态 import**，不打进首屏），按扩展名选语言。
 */
const CODE_EXT_SET = new Set<string>(CODE_HIGHLIGHT_EXTENSIONS);
/** 代码预览的体积/行数上限（再大就没必要在浏览器里排版了）。 */
const CODE_PREVIEW_MAX_CHARS = 400 * 1024;
const CODE_PREVIEW_MAX_LINES = 4000;
/** shiki 预加载语言集（curated：覆盖常见产出物类型；不在集合内 → 纯文本降级）。 */
const CODE_SHIKI_LANGS = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
  "css",
  "html",
  "markdown",
  "python",
  "go",
  "rust",
  "java",
  "shellscript",
  "yaml",
  "sql",
  "xml",
  "diff",
  "toml",
  "docker",
  "vue",
];
/** tsx/jsx 用 JSX 语法（通用的 languageForPath 把它们归到 typescript/javascript，尖括号会掉色）。 */
const CODE_LANG_OVERRIDE: Record<string, string> = { tsx: "tsx", jsx: "jsx" };
/**
 * 可以「渲染成原型」的源码类型：这类产出物通常是单个自包含的 React 组件，
 * 与原型 tab 用同一条 esbuild + srcdoc 管线渲染（观感一致）。
 */
const PROTOTYPE_RENDERABLE_EXTS = new Set(["tsx", "jsx"]);

type ShikiHighlighter = import("shiki/core").HighlighterCore;
let highlighterPromise: Promise<ShikiHighlighter> | null = null;
/**
 * 单例高亮器（懒加载；第一次打开代码文件才付这份下载成本）。
 * 用 `shiki/core` + JS RegExp 引擎，并逐个显式动态 import 20 个语言语法与 2 个主题：
 * 不能走 `import("shiki")` 全量入口（会拉进 ~9MB / 270 个语法分包），
 * 也不能用模板字符串 `import(`@shikijs/langs/${lang}`)`（webpack 会生成 context module 打包全量语法）。
 */
function ensureCodeHighlighter(): Promise<ShikiHighlighter> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("@shikijs/themes/github-light"),
      import("@shikijs/themes/github-dark"),
      import("@shikijs/langs/typescript"),
      import("@shikijs/langs/tsx"),
      import("@shikijs/langs/javascript"),
      import("@shikijs/langs/jsx"),
      import("@shikijs/langs/json"),
      import("@shikijs/langs/css"),
      import("@shikijs/langs/html"),
      import("@shikijs/langs/markdown"),
      import("@shikijs/langs/python"),
      import("@shikijs/langs/go"),
      import("@shikijs/langs/rust"),
      import("@shikijs/langs/java"),
      import("@shikijs/langs/shellscript"),
      import("@shikijs/langs/yaml"),
      import("@shikijs/langs/sql"),
      import("@shikijs/langs/xml"),
      import("@shikijs/langs/diff"),
      import("@shikijs/langs/toml"),
      import("@shikijs/langs/docker"),
      import("@shikijs/langs/vue"),
    ]).then(
      ([
        { createHighlighterCore },
        { createJavaScriptRegexEngine },
        githubLight,
        githubDark,
        typescript,
        tsx,
        javascript,
        jsx,
        json,
        css,
        html,
        markdown,
        python,
        go,
        rust,
        java,
        shellscript,
        yaml,
        sql,
        xml,
        diff,
        toml,
        docker,
        vue,
      ]) => {
        const langs = [
          typescript.default,
          tsx.default,
          javascript.default,
          jsx.default,
          json.default,
          css.default,
          html.default,
          markdown.default,
          python.default,
          go.default,
          rust.default,
          java.default,
          shellscript.default,
          yaml.default,
          sql.default,
          xml.default,
          diff.default,
          toml.default,
          docker.default,
          vue.default,
        ];
        // 显式 import 必须与 CODE_SHIKI_LANGS 对齐，避免漏配语言静默退化为纯文本
        if (CODE_SHIKI_LANGS.some((lang) => !langs.some((reg) => reg.some((r) => r.name === lang)))) {
          throw new Error("shiki 语言显式 import 与 CODE_SHIKI_LANGS 不一致");
        }
        return createHighlighterCore({
          engine: createJavaScriptRegexEngine(),
          themes: [githubLight.default, githubDark.default],
          langs,
        });
      },
    );
  }
  return highlighterPromise;
}

/**
 * 显式 urlTransform 白名单：仅 http/https/mailto 放行，其余（含 javascript:、
 * data:、相对路径）一律返回 null（react-markdown 将省略 href，链接惰性不可点）。
 */
export function safeUrlTransform(url: string): string | null {
  if (/^(https?:\/\/|mailto:)/i.test(url)) return url;
  return null;
}

/** 从 URL/路径提取小写扩展名（导出供合站页卡片徽章复用，避免两处语义漂移）。 */
export function extractExtFromUrl(ref: string): string {
  const base = ref.split(/[?#]/, 1)[0].split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/**
 * CSV 文本 → 二维数组。纯字符串处理，**不做类型推断**：
 * SheetJS 会把长数字/版本号（如 `20260910`、`5.3`）猜成 number 进而丢精度或变科学计数法，
 * 而产出物 CSV 里的版本号、CVE 编号必须原样展示。
 * 支持引号包裹字段、`""` 转义引号、字段内逗号/换行、CRLF/LF；丢弃全空行。
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell !== ""));
}

/** 字节数 → 人类可读（与合站页同语义）。 */
function formatBytes(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 引用是否可被浏览器访问（与合站页同语义）。 */
function isAccessibleFileRef(ref: string): boolean {
  return ref.startsWith("/uploads/") || /^https?:\/\//i.test(ref);
}

/* ------------------------------ 下载卡（复用合站页接缝卡片 markup） ------------------------------ */

function DownloadCard({
  version,
  fileUrl,
  ext,
  displayName,
  title,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
}) {
  const sizeLabel = formatBytes(version.fileSize ?? null);
  const canDownload = fileUrl.startsWith("/uploads/");
  return (
    <div data-testid="docs-content-view" data-render="file-card" style={{ display: "flex", flexDirection: "column", gap: space.md, ...baseFont }}>
      <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>{title}</div>
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <a
          data-testid="docs-file-link"
          href={fileUrl}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            color: "var(--color-primary)",
            fontSize: fontSize.sm,
            fontWeight: 500,
            textDecoration: "none",
            fontFamily: fontFamily.body,
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>▤</span>
          {displayName}
        </a>
        {ext && (
          <span
            data-testid="docs-file-badge"
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: `1px ${space.sm}px`,
              borderRadius: radius.sm,
              backgroundColor: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
              border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
              color: "var(--color-primary)",
              fontSize: fontSize.xs,
              fontWeight: 500,
              fontFamily: fontFamily.body,
            }}
          >
            {ext.toUpperCase()}
          </span>
        )}
        {sizeLabel && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: `1px ${space.sm}px`,
              borderRadius: radius.sm,
              backgroundColor: neutral[50],
              border: `1px solid ${neutral[200]}`,
              color: neutral[500],
              fontSize: fontSize.xs,
              fontFamily: fontFamily.mono,
            }}
          >
            {sizeLabel}
          </span>
        )}
        <a
          data-testid="docs-file-download"
          href={fileUrl}
          {...(canDownload ? { download: displayName || true } : {})}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            padding: `3px ${space.md}px`,
            borderRadius: radius.sm,
            border: "none",
            backgroundColor: "var(--color-primary)",
            color: "#FFFFFF",
            fontSize: fontSize.sm,
            fontWeight: 500,
            textDecoration: "none",
            cursor: "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.sm, lineHeight: 1 }}>↓</span>
          下载
        </a>
      </div>
      {version.sha256 && (
        <span style={{ fontSize: fontSize.xs, color: neutral[500], fontFamily: fontFamily.mono }}>
          sha256: {version.sha256.slice(0, 16)}…
        </span>
      )}
    </div>
  );
}

/* ------------------------------ 不可访问降级（P2 判定同合站页） ------------------------------ */

function InaccessibleRef({ version }: { version: FilePreviewVersion }) {
  return (
    <div data-testid="docs-content-view" data-render="inaccessible" style={{ display: "flex", flexDirection: "column", gap: space.sm, ...baseFont }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: space.xs, fontSize: fontSize.sm, color: neutral[500] }}>
        <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>▤</span>
        文件引用：{version.filePath ?? version.contentRef}
      </span>
      {version.sha256 && (
        <span style={{ fontSize: fontSize.xs, color: neutral[500], fontFamily: fontFamily.mono }}>
          sha256: {version.sha256.slice(0, 16)}…
        </span>
      )}
    </div>
  );
}

/* ------------------------------ md 文件：取文本后 DocsMarkdown ------------------------------ */

function MdFilePreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
}) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ok"; text: string } | { status: "error" }>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(fileUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => {
        if (!cancelled) setState({ status: "ok", text });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [fileUrl]);
  if (state.status === "error") {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  if (state.status === "loading") {
    return (
      <div data-testid="docs-content-view" data-render="md-file" style={{ fontSize: fontSize.md, color: neutral[500], ...baseFont }}>
        加载中…
      </div>
    );
  }
  return (
    <div data-testid="docs-content-view" data-render="md-file" style={baseFont}>
      <DocsMarkdown markdown={state.text} urlTransform={safeUrlTransform} />
    </div>
  );
}

/* ------------------------------ txt/csv/json：`<pre>` + 256KB 截断 + 下载兜底 ------------------------------ */

function TextFilePreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
}) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ok"; text: string } | { status: "error" }>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(fileUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => {
        if (!cancelled) setState({ status: "ok", text });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [fileUrl]);
  if (state.status === "error") {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  if (state.status === "loading") {
    return (
      <div data-testid="docs-content-view" data-render="text-preview" style={{ fontSize: fontSize.md, color: neutral[500], ...baseFont }}>
        加载中…
      </div>
    );
  }
  const truncated = state.text.length > PREVIEW_CHAR_LIMIT;
  const shown = truncated ? state.text.slice(0, PREVIEW_CHAR_LIMIT) : state.text;
  return (
    <div data-testid="docs-content-view" data-render="text-preview" style={{ display: "flex", flexDirection: "column", gap: space.sm, ...baseFont }}>
      <pre
        style={{
          margin: 0,
          padding: space.md,
          overflowX: "auto",
          borderRadius: radius.md,
          border: `1px solid ${neutral[200]}`,
          backgroundColor: neutral[50],
          fontSize: fontSize.sm,
          lineHeight: 1.6,
          color: neutral[800],
          fontFamily: fontFamily.mono,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
        }}
      >
        {shown}
      </pre>
      {truncated && (
        <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          内容过长，仅显示前 256KB，全文请下载查看。
        </span>
      )}
      <a
        data-testid="docs-file-download"
        href={fileUrl}
        {...(fileUrl.startsWith("/uploads/") ? { download: displayName || true } : {})}
        target="_blank"
        rel="noopener noreferrer"
        style={{ alignSelf: "flex-start", color: "var(--color-primary)", fontSize: fontSize.sm, fontWeight: 500, textDecoration: "none", fontFamily: fontFamily.body }}
      >
        ↓ 下载{ext ? ` ${ext.toUpperCase()}` : ""}全文
      </a>
    </div>
  );
}

/* ------------------------------ pdf：沙箱 iframe + 失败回退 ------------------------------ */

function PdfPreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    setFailed(false);
    setLoaded(false);
  }, [fileUrl]);
  useEffect(() => {
    if (loaded || failed) return;
    const timer = setTimeout(() => setFailed(true), PDF_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [fileUrl, loaded, failed]);
  if (failed) {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  return (
    <div data-testid="docs-content-view" data-render="pdf" style={{ display: "flex", flexDirection: "column", gap: space.sm, height: "100%", minHeight: 0, ...baseFont }}>
      <iframe
        data-testid="docs-pdf-frame"
        /**
         * ⚠️ 这里**不能加** `sandbox`：Chrome 内置 PDF 阅读器在 sandboxed iframe 里
         * 拒绝渲染（实测：`sandbox="allow-same-origin"` → 空白/无法加载图标）。
         * 安全性由服务端保证：/uploads 只对 PDF 发 `Content-Disposition: inline` +
         * 固定 `application/pdf` + `X-Content-Type-Options: nosniff`
         * （其余类型仍强制 attachment，不会以同源文档身份执行脚本）。
         */
        src={fileUrl}
        title={title}
        onError={() => setFailed(true)}
        onLoad={() => setLoaded(true)}
        style={{
          display: "block",
          width: "100%",
          // 与 office 预览一致：铺满内容区高度（滚动交给 PDF 阅读器自身）
          flex: "1 1 auto",
          minHeight: 320,
          border: `1px solid ${neutral[200]}`,
          borderRadius: radius.md,
          backgroundColor: neutral[50],
        }}
      />
    </div>
  );
}

/* ------------------------------ Office：Word（docx-preview） ------------------------------ */

/** office 预览的公共外壳：标题行 + 状态（加载/失败）+ 内容容器。 */
function OfficeShell({
  title,
  status,
  fileUrl,
  displayName,
  children,
  hideDownloadToolbar = false,
}: {
  title: string;
  status: "loading" | "ready" | "error";
  /** 原文件 URL（工具条下载用；office 预览把下载卡替换掉了，需要显式入口）。 */
  fileUrl: string;
  /** 下载文件名（原始名；老数据由 humanFileName 兜底成标题+扩展名）。 */
  displayName: string;
  children: React.ReactNode;
  /** 隐藏「下载原文件」工具条（由文档站查看器头部统一渲染，省一整行高度）。 */
  hideDownloadToolbar?: boolean;
}) {
  return (
    <div
      data-testid="docs-content-view"
      data-render="office"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        // 撑满内容区（父链：docs 内容区 flex:1 → capture 包裹层 height:100% →
        // 这里的 height:100%）。office 预览是"看整页"的场景，下面留一大片空白
        // 是纯浪费（2026-11-06 用户反馈：下面还有很多空间，要铺满）。
        height: "100%",
        minHeight: 0,
        ...baseFont,
      }}
    >
      {/* 工具条：预览取代了下载卡，必须保留「下载原文件」入口。
          hideDownloadToolbar=true ⇒ 由查看器头部统一渲染（省一整行高度）。 */}
      {!hideDownloadToolbar && (
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <a
          data-testid="docs-office-download"
          href={fileUrl}
          {...(fileUrl.startsWith("/uploads/") ? { download: displayName || true } : {})}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            padding: `2px ${space.md}px`,
            borderRadius: radius.sm,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: surface,
            color: "var(--color-primary)",
            fontSize: fontSize.sm,
            fontWeight: 500,
            textDecoration: "none",
            cursor: "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.sm, lineHeight: 1 }}>↓</span>
          下载原文件
        </a>
        {status === "loading" && (
          <span data-testid="docs-office-loading" style={{ fontSize: fontSize.sm, color: neutral[500] }}>
            正在解析「{title}」…
          </span>
        )}
      </div>
      )}
      {children}
    </div>
  );
}

/**
 * Word 预览：`docx-preview.renderAsync` 把 docx 渲染成 DOM（分页样式近似 Word）。
 * 失败（非 docx / 加密 / 解析异常）→ 回退下载卡，不阻塞阅读。
 * 回退是**兜底**而非期望路径：解析器崩溃（如 0.3.x 的 cnfStyle 缺陷）也走这里，
 * 所以「文档站里 docx 只显示下载按钮」应视为 bug 而非正常降级。
 */
function DocxFilePreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
  hideDownloadToolbar = false,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
  /** 隐藏内部「下载原文件」工具条（文档站查看器头部统一渲染时用）。 */
  hideDownloadToolbar?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    (async () => {
      try {
        if ((version.fileSize ?? 0) > OFFICE_PREVIEW_MAX_BYTES) {
          throw new Error("文件过大，不做预览");
        }
        const res = await fetch(fileUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const { renderAsync } = await import("docx-preview");
        const host = hostRef.current;
        if (!host || cancelled) return;
        host.replaceChildren();
        await renderAsync(buf, host, undefined, {
          className: "vteam-docx",
          inWrapper: true,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
        });
        // 项目符号字体修正（见 DOCX_BULLET_FONT_STACK / DOCX_FIX_CSS 注释）。
        // 渲染后注入，确保晚于 docx-preview 自己写的那段 <style>（后注入同优先级取胜）。
        if (!host.querySelector('style[data-vteam-docx-fix]')) {
          const fixStyle = document.createElement("style");
          fixStyle.setAttribute("data-vteam-docx-fix", "1");
          fixStyle.textContent = DOCX_FIX_CSS;
          host.appendChild(fixStyle);
        }
        rewritePuaBullets(host);
        if (!cancelled) setStatus("ready");
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fileUrl, version.fileSize]);

  if (status === "error") {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  return (
    <OfficeShell
      title={title}
      status={status}
      fileUrl={fileUrl}
      displayName={displayName}
      hideDownloadToolbar={hideDownloadToolbar}
    >
      <div
        ref={hostRef}
        data-testid="docs-docx-body"
        style={{
          border: `1px solid ${neutral[200]}`,
          borderRadius: radius.md,
          padding: space.md,
          backgroundColor: neutral[50],
          // 填满剩余高度，滚动发生在预览内部（头部的标题/页签保持可见）
          flex: "1 1 auto",
          minHeight: 0,
          overflow: "auto",
        }}
      />
    </OfficeShell>
  );
}

/* ------------------------------ Office：Excel（SheetJS） ------------------------------ */

interface SheetTable {
  name: string;
  rows: string[][];
  totalRows: number;
}

/**
 * 表格预览公共渲染（Excel 与 CSV 共用）：单元格始终是文本节点，无 XSS 面；
 * 表头用 neutral[50]、正文用 surface（light/dark 自适配），文字色显式给 neutral[800]。
 */
function TableGrid({ rows }: { rows: string[][] }) {
  return (
    <div data-testid="docs-sheet-body" style={{ overflow: "auto", flex: "1 1 auto", minHeight: 0, border: `1px solid ${neutral[200]}`, borderRadius: radius.md }}>
      <table style={{ borderCollapse: "collapse", fontSize: fontSize.xs, fontFamily: fontFamily.mono, width: "100%" }}>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} style={{ backgroundColor: rowIndex === 0 ? neutral[50] : surface }}>
              {row.map((cell, cellIndex) => (
                <td
                  key={cellIndex}
                  style={{
                    border: `1px solid ${neutral[200]}`,
                    padding: `2px ${space.sm}px`,
                    // 父容器颜色在深色下是浅色，落到浅底上就"看不见"（用户实测缺陷）
                    color: neutral[800],
                    whiteSpace: "pre-wrap",
                    maxWidth: 320,
                    verticalAlign: "top",
                  }}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Excel 预览：SheetJS 解析 → **由 React 渲染表格**（不用 `sheet_to_html` 的
 * innerHTML 注入，单元格内容始终是文本节点，无 XSS 面）。多 sheet 可切换，
 * 行/列封顶（防超大表卡死浏览器）。
 */
function SheetFilePreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
  hideDownloadToolbar = false,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
  /** 隐藏内部「下载原文件」工具条（文档站查看器头部统一渲染时用）。 */
  hideDownloadToolbar?: boolean;
}) {
  const [sheets, setSheets] = useState<SheetTable[] | null>(null);
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSheets(null);
    setFailed(false);
    setActive(0);
    (async () => {
      try {
        if ((version.fileSize ?? 0) > OFFICE_PREVIEW_MAX_BYTES) {
          throw new Error("文件过大，不做预览");
        }
        const res = await fetch(fileUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const XLSX = await import("xlsx");
        const wb = XLSX.read(new Uint8Array(buf), { type: "array" });
        const parsed: SheetTable[] = wb.SheetNames.slice(0, 20).map((name) => {
          const ws = wb.Sheets[name];
          const raw = XLSX.utils.sheet_to_json<unknown[]>(ws, {
            header: 1,
            raw: false,
            defval: "",
            blankrows: false,
          });
          return {
            name,
            rows: raw
              .slice(0, SHEET_MAX_ROWS)
              .map((row) => (row ?? []).slice(0, SHEET_MAX_COLS).map((cell) => String(cell ?? ""))),
            totalRows: raw.length,
          };
        });
        if (!cancelled) setSheets(parsed);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fileUrl, version.fileSize]);

  if (failed) {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  if (sheets === null) {
    return (
      <OfficeShell
        title={title}
        status="loading"
        fileUrl={fileUrl}
        displayName={displayName}
        hideDownloadToolbar={hideDownloadToolbar}
      >
        <span />
      </OfficeShell>
    );
  }
  if (sheets.length === 0) {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }

  const sheet = sheets[Math.min(active, sheets.length - 1)];
  return (
    <OfficeShell
      title={title}
      status="ready"
      fileUrl={fileUrl}
      displayName={displayName}
    >
      {sheets.length > 1 && (
        <div style={{ display: "flex", gap: space.xs, flexWrap: "wrap" }}>
          {sheets.map((item, index) => (
            <button
              key={item.name}
              type="button"
              data-testid="docs-sheet-tab"
              onClick={() => setActive(index)}
              style={{
                padding: `2px ${space.sm}px`,
                borderRadius: radius.sm,
                border: `1px solid ${index === active ? "var(--color-primary)" : neutral[200]}`,
                // 用主题变量而不是 "#FFF"：深色主题下白底会把文字顶掉（用户实测看不清）
                backgroundColor: index === active ? "color-mix(in srgb, var(--color-primary) 10%, transparent)" : surface,
                color: index === active ? "var(--color-primary)" : neutral[600],
                fontSize: fontSize.xs,
                fontFamily: fontFamily.body,
                cursor: "pointer",
              }}
            >
              {item.name}
            </button>
          ))}
        </div>
      )}
      <TableGrid rows={sheet.rows} />
      {sheet.totalRows > sheet.rows.length && (
        <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          仅预览前 {sheet.rows.length} 行（共 {sheet.totalRows} 行），完整内容请下载查看。
        </div>
      )}
    </OfficeShell>
  );
}

/* ------------------------------ CSV：纯文本解析 → 表格（非 SheetJS） ------------------------------ */

/**
 * CSV 预览：取文本 → parseCsv → 表格。
 *
 * 为什么不用现成的 SheetFilePreview + SheetJS：CSV 里的版本号（`2.15.2`、`5.3`）、
 * 编号（`20260910`）会被 SheetJS 猜成 number，导致精度丢失/科学计数法，
 * 用户看到的内容与原始文件不符。这里全程按字符串处理，忠实展示原始单元格文本。
 *
 * 行列封顶沿用表格预览常量（200 行 × 40 列），超出给提示 + 下载入口。
 */
function CsvFilePreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
}) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ok"; rows: string[][]; totalRows: number }
    | { status: "error" }
  >({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(fileUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((raw) => {
        if (cancelled) return;
        // 去掉 UTF-8 BOM，否则表头第一格会带一个不可见字符。
        const allRows = parseCsv(raw.replace(/^\uFEFF/, ""));
        setState({
          status: "ok",
          rows: allRows
            .slice(0, SHEET_MAX_ROWS)
            .map((row) => row.slice(0, SHEET_MAX_COLS)),
          totalRows: allRows.length,
        });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [fileUrl]);

  if (state.status === "error") {
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  if (state.status === "loading") {
    return (
      <div data-testid="docs-content-view" data-render="csv" style={{ fontSize: fontSize.md, color: neutral[500], ...baseFont }}>
        加载中…
      </div>
    );
  }
  if (state.rows.length === 0) {
    // 空 CSV（无有效行）→ 下载卡，至少给出原文件入口。
    return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }
  return (
    <div
      data-testid="docs-content-view"
      data-render="csv"
      style={{ display: "flex", flexDirection: "column", gap: space.sm, height: "100%", minHeight: 0, ...baseFont }}
    >
      <a
        data-testid="docs-file-download"
        href={fileUrl}
        {...(fileUrl.startsWith("/uploads/") ? { download: displayName || true } : {})}
        target="_blank"
        rel="noopener noreferrer"
        style={{ alignSelf: "flex-start", color: "var(--color-primary)", fontSize: fontSize.sm, fontWeight: 500, textDecoration: "none", fontFamily: fontFamily.body }}
      >
        ↓ 下载{ext ? ` ${ext.toUpperCase()}` : ""}全文
      </a>
      <TableGrid rows={state.rows} />
      {state.totalRows > state.rows.length && (
        <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          仅预览前 {state.rows.length} 行（共 {state.totalRows} 行），完整内容请下载查看。
        </span>
      )}
    </div>
  );
}

/* ------------------------------ 代码 / 源码（shiki 高亮） ------------------------------ */

interface CodeToken {
  content: string;
  color?: string;
}

/**
 * 源码预览：`.tsx/.ts/.js/.css/.py/.go/.yml/...` 直接显示带行号的高亮代码。
 *
 * 为什么做：原型类产出物常常就是「TSX 组件源码」，此前只给一张下载卡 ——
 * 用户点开看不到任何内容，还得下载再找编辑器打开。
 * 高亮用 shiki（动态 import + 单例），语言按扩展名选；两种主题各自一套配色。
 */
function CodeFilePreview({
  version,
  fileUrl,
  ext,
  displayName,
  title,
}: {
  version: FilePreviewVersion;
  fileUrl: string;
  ext: string;
  displayName: string;
  title: string;
}) {
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [tokenLines, setTokenLines] = useState<CodeToken[][] | null>(null);
  const themePreference = useThemeStore((state) => state.theme);
  const [systemDark, setSystemDark] = useState(false);
  /** .tsx/.jsx 默认进「预览」模式（用户要的是看原型效果，不是看源码）。 */
  const renderable = PROTOTYPE_RENDERABLE_EXTS.has(ext);
  const [mode, setMode] = useState<"preview" | "source">(renderable ? "preview" : "source");
  const [device, setDevice] = useState<DeviceType>("desktop");
  /**
   * 原型全屏（2026-11-20）：原型页面按设备固定尺寸渲染，文档站里可用宽度有限
   * （左侧文档树 + 内边距），大屏原型容易被挤成需要横向滚动。全屏后铺满视口，
   * 按 Esc 或右上角按钮退出。
   */
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    // 全屏期间禁用背景滚动，避免滚轮把底下的文档树一起滚动
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [fullscreen]);

  const language = useMemo(
    () => CODE_LANG_OVERRIDE[ext] ?? languageForPath(displayName || fileUrl) ?? "text",
    [ext, displayName, fileUrl],
  );
  const shikiTheme =
    getEffectiveTheme(themePreference, systemDark) === "dark"
      ? "github-dark"
      : "github-light";

  // 跟随系统主题（用户选择"跟随系统"时要能实时变色）
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemDark(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);

  // 取源码文本
  useEffect(() => {
    let cancelled = false;
    setText(null);
    setFailed(false);
    setTokenLines(null);
    (async () => {
      try {
        if ((version.fileSize ?? 0) > CODE_PREVIEW_MAX_CHARS) {
          throw new Error("文件过大");
        }
        const res = await fetch(fileUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.text();
        if (!cancelled) setText(body);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fileUrl, version.fileSize]);

  // 高亮（shiki 懒加载；语言不在预加载集合 → 纯文本）
  useEffect(() => {
    if (text === null) return;
    let cancelled = false;
    (async () => {
      const capped = text.split("\n", CODE_PREVIEW_MAX_LINES).join("\n");
      try {
        const highlighter = await ensureCodeHighlighter();
        const loaded = highlighter.getLoadedLanguages();
        if (!loaded.includes(language)) {
          if (!cancelled) setTokenLines(null);
          return;
        }
        const rows = highlighter.codeToTokensBase(capped, {
          // language 来自扩展名映射，运行时已用 getLoadedLanguages 过滤过
          lang: language as Parameters<ShikiHighlighter["codeToTokensBase"]>[1]["lang"],
          theme: shikiTheme,
        });
        const simplified: CodeToken[][] = rows.map((row) =>
          row.map((token) => ({ content: token.content, color: token.color })),
        );
        if (!cancelled) setTokenLines(simplified);
      } catch {
        if (!cancelled) setTokenLines(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [text, language, shikiTheme]);

  if (failed) {
    return (
      <DownloadCard
        version={version}
        fileUrl={fileUrl}
        ext={ext}
        displayName={displayName}
        title={title}
      />
    );
  }

  const plainLines = (text ?? "").split("\n");
  const shownLines = plainLines.slice(0, CODE_PREVIEW_MAX_LINES);
  const truncated = plainLines.length > CODE_PREVIEW_MAX_LINES;

  return (
    <div
      data-testid="docs-content-view"
      data-render="code"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        height: "100%",
        minHeight: 0,
        ...baseFont,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        {renderable && (
          <div
            role="tablist"
            aria-label="源码 / 原型预览"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 2,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: neutral[100],
              padding: 2,
            }}
          >
            {([
              { key: "preview" as const, label: "预览" },
              { key: "source" as const, label: "源码" },
            ]).map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={mode === item.key}
                data-testid={`docs-code-mode-${item.key}`}
                data-active={mode === item.key ? "true" : "false"}
                onClick={() => setMode(item.key)}
                style={{
                  borderRadius: radius.sm,
                  border: "none",
                  padding: "3px 12px",
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  ...(mode === item.key
                    ? { backgroundColor: surface, color: neutral[900], boxShadow: "0 1px 2px rgba(15,23,42,.06)" }
                    : { backgroundColor: "transparent", color: neutral[500] }),
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
        <a
          data-testid="docs-code-download"
          href={fileUrl}
          {...(fileUrl.startsWith("/uploads/") ? { download: displayName || true } : {})}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            padding: `2px ${space.md}px`,
            borderRadius: radius.sm,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: surface,
            color: "var(--color-primary)",
            fontSize: fontSize.sm,
            fontWeight: 500,
            textDecoration: "none",
            fontFamily: fontFamily.body,
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.sm, lineHeight: 1 }}>↓</span>
          下载原文件
        </a>
        <span
          style={{
            padding: `1px ${space.sm}px`,
            borderRadius: radius.sm,
            backgroundColor: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
            border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
            color: "var(--color-primary)",
            fontSize: fontSize.xs,
            fontWeight: 500,
            fontFamily: fontFamily.mono,
          }}
        >
          {(ext || language).toUpperCase()}
        </span>
        {mode === "preview" ? (
          <>
            <DeviceSwitcher device={device} onChange={setDevice} />
            <button
              type="button"
              data-testid="docs-code-fullscreen"
              onClick={() => setFullscreen(true)}
              title="全屏预览原型（Esc 退出）"
              aria-label="全屏预览原型"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: space.xs,
                padding: `2px ${space.md}px`,
                borderRadius: radius.sm,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: surface,
                color: "var(--color-primary)",
                fontSize: fontSize.sm,
                fontWeight: 500,
                cursor: "pointer",
                fontFamily: fontFamily.body,
                whiteSpace: "nowrap",
              }}
            >
              <svg
                viewBox="0 0 24 24"
                style={{ width: 13, height: 13 }}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3" />
              </svg>
              全屏
            </button>
          </>
        ) : (
          <span style={{ fontSize: fontSize.xs, color: neutral[500], fontFamily: fontFamily.mono }}>
            {shownLines.length} 行
            {text !== null && ` · ${formatBytes(new Blob([text]).size)}`}
          </span>
        )}
      </div>

      {renderable && mode === "preview" ? (
        <div
          data-testid="docs-code-preview"
          style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto" }}
        >
          {text === null ? (
            <div
              style={{
                display: "flex",
                minHeight: 240,
                alignItems: "center",
                justifyContent: "center",
                fontSize: fontSize.sm,
                color: neutral[500],
                ...baseFont,
              }}
            >
              正在编译原型「{displayName || title}」…
            </div>
          ) : (
            <DeviceFrame device={device} label={displayName || fileUrl}>
              <PrototypeSandbox
                source={text}
                name={displayName || title}
                device={device}
              />
            </DeviceFrame>
          )}
        </div>
      ) : (
      <div
        data-testid="docs-code-body"
        style={{
          flex: "1 1 auto",
          minHeight: 0,
          overflow: "auto",
          border: `1px solid ${neutral[200]}`,
          borderRadius: radius.md,
          backgroundColor: neutral[50],
          padding: `${space.sm}px 0`,
        }}
      >
        <pre
          style={{
            margin: 0,
            fontFamily: fontFamily.mono,
            fontSize: fontSize.xs,
            lineHeight: "18px",
            color: neutral[800],
          }}
        >
          {shownLines.map((line, index) => (
            <div
              key={index}
              data-line={index + 1}
              style={{ display: "flex", gap: space.sm, paddingRight: space.md }}
            >
              <span
                aria-hidden
                style={{
                  flexShrink: 0,
                  width: 40,
                  textAlign: "right",
                  color: neutral[300],
                  userSelect: "none",
                }}
              >
                {index + 1}
              </span>
              <span style={{ whiteSpace: "pre", flex: 1, minWidth: 0 }}>
                {(tokenLines?.[index] ?? [{ content: line }]).map((token, tokenIndex) => (
                  <span key={tokenIndex} style={token.color ? { color: token.color } : undefined}>
                    {token.content}
                  </span>
                ))}
              </span>
            </div>
          ))}
        </pre>
      </div>
      )}
      {truncated && (
        <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          仅预览前 {CODE_PREVIEW_MAX_LINES} 行，完整内容请下载查看。
        </div>
      )}

      {/**
       * 原型全屏覆盖层（2026-11-20）。
       *
       * 用 position:fixed 铺满视口，而不是浏览器 Fullscreen API：
       * 后者需要用户手势授权、且 iframe 内部（原型沙箱）常有跨域限制，
       * 兼容性差；覆盖层方式在所有浏览器一致，Esc 也能正常退出。
       * 设备尺寸保持不变（DeviceFrame 内部按 spec 固定宽高），只是给足可用空间。
       */}
      {fullscreen && mode === "preview" && (
        <div
          data-testid="docs-code-fullscreen-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`全屏预览 ${displayName || title}`}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 2000,
            display: "flex",
            flexDirection: "column",
            backgroundColor: "var(--color-bg, #0B1220)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: space.md,
              padding: `10px ${space.xl}px`,
              borderBottom: `1px solid ${neutral[200]}`,
              backgroundColor: surface,
              flexShrink: 0,
            }}
          >
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: fontSize.sm,
                fontWeight: 600,
                color: neutral[800],
                fontFamily: fontFamily.body,
              }}
            >
              {displayName || title}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
              <DeviceSwitcher device={device} onChange={setDevice} />
              <button
                type="button"
                data-testid="docs-code-fullscreen-exit"
                onClick={() => setFullscreen(false)}
                title="退出全屏（Esc）"
                aria-label="退出全屏"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: space.xs,
                  padding: `4px ${space.md}px`,
                  borderRadius: radius.sm,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: surface,
                  color: neutral[700],
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  whiteSpace: "nowrap",
                }}
              >
                <span aria-hidden style={{ lineHeight: 1 }}>✕</span>
                退出全屏
              </button>
            </div>
          </div>
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflow: "auto",
              padding: `${space.lg}px`,
              display: "flex",
              justifyContent: "center",
              alignItems: "flex-start",
            }}
          >
            {text === null ? (
              <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>正在编译原型…</span>
            ) : (
              /* bare：全屏只显示原型本身，不要窗口装饰（圆点/地址栏/灵动岛/状态栏） */
              <DeviceFrame device={device} label={displayName || fileUrl} bare>
                <PrototypeSandbox
                  source={text}
                  name={displayName || title}
                  device={device}
                />
              </DeviceFrame>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ 主组件：渲染矩阵 ------------------------------ */

/**
 * 下载/展示文件名：优先原始名，**老数据**回退到「标题 + 扩展名」。
 *
 * 背景（2026-11-06 缺陷）：产出物落盘时用的是 `<uuid>.<ext>`，原始名没持久化，
 * 于是下载下来是一串编号。新数据已把原始名嵌进磁盘名（`<uuid>__<原名>`），
 * 服务端 describeFileRef 会还原；但**历史文件**磁盘名仍是裸 UUID，事后无法还原，
 * 这里用产出物标题（就是用户看到的那个名字）+ 扩展名兜底。
 */
const BARE_UUID_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]+)?$/i;

function humanFileName(
  fileName: string | undefined,
  title: string,
  fileUrl: string,
  ext: string,
): string {
  const raw = (fileName || fileUrl.split(/[\\/]/).pop() || "").split(
    /[?#]/,
    1,
  )[0];
  if (BARE_UUID_NAME.test(raw)) {
    const e = ext || raw.split(".").pop() || "";
    const base = (title || "").trim();
    if (base) return e ? `${base}.${e}` : base;
  }
  return raw || title || "";
}

export function FilePreview({
  version,
  type,
  title,
  hideDownloadToolbar = false,
}: {
  version: FilePreviewVersion;
  type: FilePreviewType;
  title: string;
  /**
   * 隐藏内部「下载原文件」工具条（2026-11-20）。
   *
   * 该工具条在 office/docx 预览里**独占一整行**；文档站查看器头部已经有动作排
   * （导出 PDF / 下载 MD / 下载原文件）。置 true 后由头部统一渲染，省掉一整行
   * 高度给正文（用户实测：上方占位太多，正文被挤）。
   *
   * 默认 false：本组件被独立使用时仍自带下载入口。
   */
  hideDownloadToolbar?: boolean;
}) {
  // text：contentRef 即正文 → DocsMarkdown（显式白名单 urlTransform）。
  if (type === "text") {
    return (
      <div data-testid="docs-content-view" data-render="text-md" style={baseFont}>
        <DocsMarkdown markdown={version.contentRef} urlTransform={safeUrlTransform} />
      </div>
    );
  }

    const fileUrl = version.fileUrl ?? version.contentRef;
  const ext = (
    version.fileExt?.split(/[?#]/, 1)[0] || extractExtFromUrl(fileUrl)
  ).toLowerCase();
  const displayName = humanFileName(version.fileName, title, fileUrl, ext);
  // P2 判定（与合站页/孪生 artifacts 页同语义）：/uploads/ 前缀 + fileSize==null → 不可访问降级。
  const fileMissing = fileUrl.startsWith("/uploads/") && version.fileSize == null;
  const accessible = isAccessibleFileRef(fileUrl) && !fileMissing;

  if (!accessible) {
    return <InaccessibleRef version={version} />;
  }

  // 图片（含 webp；svg 只许 <img> 上下文，不做 innerHTML/object/embed）。
  if (IMAGE_EXTS.has(ext)) {
    return (
      <div data-testid="docs-content-view" data-render="image" style={{ display: "flex", flexDirection: "column", gap: space.sm, ...baseFont }}>
        {/* eslint-disable-next-line @next/next/no-img-element -- 任意 uploads 图片 URL，无法走 next/image 优化 */}
        <img src={fileUrl} alt={displayName} loading="lazy" style={{ maxWidth: "100%", borderRadius: radius.md, border: `1px solid ${neutral[200]}` }} />
      </div>
    );
  }

  if (ext === "pdf") {
    return <PdfPreview version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }

  if (ext === "md" || ext === "markdown") {
    return <MdFilePreview version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }

  // CSV 走表格（在纯文本分支之前）：不丢引号内的逗号，也不做数字类型推断。
  if (ext === "csv") {
    return (
      <CsvFilePreview
        version={version}
        fileUrl={fileUrl}
        ext={ext}
        displayName={displayName}
        title={title}
      />
    );
  }

  if (TEXT_PREVIEW_EXTS.has(ext)) {
    return <TextFilePreview version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
  }

  if (DOCX_PREVIEW_EXTS.has(ext)) {
    return (
      <DocxFilePreview
        version={version}
        fileUrl={fileUrl}
        ext={ext}
        displayName={displayName}
        title={title}
        hideDownloadToolbar={hideDownloadToolbar}
      />
    );
  }

  if (SHEET_PREVIEW_EXTS.has(ext)) {
    return (
      <SheetFilePreview
        version={version}
        fileUrl={fileUrl}
        ext={ext}
        displayName={displayName}
        title={title}
        hideDownloadToolbar={hideDownloadToolbar}
      />
    );
  }

  // 源码/配置类（tsx/ts/js/css/py/go/yml/...）→ 语法高亮预览
  if (CODE_EXT_SET.has(ext)) {
    return (
      <CodeFilePreview
        version={version}
        fileUrl={fileUrl}
        ext={ext}
        displayName={displayName}
        title={title}
      />
    );
  }

  // 未知 / 老二进制格式（doc、xls 以外的 .doc）/ 无预览分支 → 下载卡。
  return <DownloadCard version={version} fileUrl={fileUrl} ext={ext} displayName={displayName} title={title} />;
}
