import katex from "katex";
import "katex/dist/katex.min.css";
import { Marked, type Tokens } from "marked";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeLink(href: string): string | null {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function renderMath(source: string, displayMode: boolean): string {
  return katex.renderToString(source.trim(), {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    trust: false,
    output: "htmlAndMathml",
  });
}

const markdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const safeHref = safeLink(href);
      const label = this.parser.parseInline(tokens);
      if (!safeHref) return label;
      const safeTitle = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(safeHref)}"${safeTitle} target="_blank" rel="noreferrer noopener">${label}</a>`;
    },
    image({ text }: Tokens.Image) {
      return `<span class="qdb-markdown-image-alt">${escapeHtml(text)}</span>`;
    },
  },
  extensions: [
    {
      name: "qdbBlockMath",
      level: "block",
      start(source) {
        const dollar = source.indexOf("$$");
        const bracket = source.indexOf("\\[");
        if (dollar < 0) return bracket < 0 ? undefined : bracket;
        return bracket < 0 ? dollar : Math.min(dollar, bracket);
      },
      tokenizer(source) {
        const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])(?:\n|$)/.exec(source);
        if (!match) return undefined;
        return { type: "qdbBlockMath", raw: match[0], text: match[1] ?? match[2] ?? "" };
      },
      renderer(token) {
        return `<div class="qdb-math qdb-math--block">${renderMath(String(token.text ?? ""), true)}</div>`;
      },
    },
    {
      name: "qdbInlineMath",
      level: "inline",
      start(source) {
        const dollar = source.indexOf("$");
        const paren = source.indexOf("\\(");
        if (dollar < 0) return paren < 0 ? undefined : paren;
        return paren < 0 ? dollar : Math.min(dollar, paren);
      },
      tokenizer(source) {
        if (source.startsWith("$$")) return undefined;
        const match = /^(?:\$([^$\n]+?)\$|\\\(([^\n]+?)\\\))/.exec(source);
        if (!match) return undefined;
        const text = match[1] ?? match[2] ?? "";
        if (!text.trim()) return undefined;
        return { type: "qdbInlineMath", raw: match[0], text };
      },
      renderer(token) {
        return `<span class="qdb-math qdb-math--inline">${renderMath(String(token.text ?? ""), false)}</span>`;
      },
    },
  ],
});

export function MarkdownText({ text }: { text: string }) {
  const html = markdown.parse(text, { async: false });
  return <div className="qdb-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
