/**
 * Small XSS-safe Markdown renderer tailored for LLM output.
 *
 * Safety model: the input is HTML-escaped FIRST; every transformation after
 * that only emits a fixed set of tags. No raw HTML from the model is ever
 * rendered, and links are restricted to http(s)/mailto.
 *
 * Supports: headings, paragraphs, bold/italic, inline + fenced code,
 * ordered/unordered lists, blockquotes, horizontal rules, simple tables,
 * links, and RAG citations such as [SOURCE_1] or [SOURCE_1, SOURCE_3].
 */

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

const PH = "\u0000";

type Katex = typeof import("katex").default;
let katex: Katex | null = null;

/** KaTeX is large, so it is only loaded once an answer contains math. */
export async function loadKatex() {
  katex ??= (await import("katex")).default;
}
export const needsKatex = (src: string) => !katex && extractMath(src)[1].length > 0;

interface MathPart { tex: string; display: boolean }
interface Context { sourceCount: number | null }

// Code spans/fences are matched first so math-looking text inside code is
// left alone. Then: $$..$$, \[..\], \(..\), and conservative $..$ (no space
// after the opening / before the closing $, not followed by a digit, so
// prices like "$5 and $10" are not treated as math).
const MATH_RE = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$\w])\$(?=[^\s$])([^$\n]*?[^\s$\\])\$(?![\d$\w])/g;

function renderMath(tex: string, display: boolean) {
  if (katex) {
    try {
      // trust:false (default) keeps \href, \htmlClass etc. disabled: output is safe HTML.
      return katex.renderToString(tex, {
        displayMode: display,
        throwOnError: false,
        strict: "ignore",
        trust: false,
        output: "htmlAndMathml",
      });
    } catch {
      /* fall through to plain rendering */
    }
  }
  return `<code class="math-fallback">${escapeHtml(tex)}</code>`;
}

/** Replaces math with placeholders; returns [text, mathList]. */
function extractMath(src: string): [string, MathPart[]] {
  const math: MathPart[] = [];
  const text = src.replace(MATH_RE, (match, code, dbl, brk, paren, single) => {
    if (code !== undefined) return match;
    const display = dbl !== undefined || brk !== undefined;
    const tex = (dbl ?? brk ?? paren ?? single).trim();
    if (!tex) return match;
    math.push({ tex, display });
    const token = `${PH}${display ? "D" : "I"}${math.length - 1}${PH}`;
    // Display math starts its own line; text right after it (typically a
    // citation) stays attached so it can be shown beside the formula.
    return display ? `\n${token}` : token;
  });
  return [text, math];
}

const CITE_HTML = '<button type="button" class="cite[^"]*" data-cite="\\d+" aria-label="Citation \\d+">\\d+</button>';

function restoreMath(html: string, math: MathPart[]) {
  if (!math.length) return html;
  const D = (i: number) => `<span class="math-display">${renderMath(math[i].tex, true)}</span>`;
  return html
    // Citations (and trailing punctuation) right after a formula sit beside it.
    .replace(
      new RegExp(`${PH}D(\\d+)${PH}(?:<br>|</p><p>)?\\s*((?:${CITE_HTML})+[.,;:]?)(?=<br>|</p>|</li>|$)`, "g"),
      (_, i, cites) => `<span class="math-block">${D(Number(i))}<span class="math-after">${cites}</span></span>`
    )
    .replace(new RegExp(`<br>(?=${PH}D|<span class="math-block">)`, "g"), "")
    .replace(new RegExp(`(${PH}D\\d+${PH}|</span></span>)<br>`, "g"), "$1")
    .replace(new RegExp(`${PH}D(\\d+)${PH}`, "g"), (_, i) => D(Number(i)))
    .replace(new RegExp(`${PH}I(\\d+)${PH}`, "g"), (_, i) => renderMath(math[Number(i)].tex, false));
}

function citeButton(n: number, sourceCount: number | null) {
  const missing = sourceCount !== null && (n < 1 || n > sourceCount);
  const cls = missing ? "cite cite--missing" : "cite";
  return `<button type="button" class="${cls}" data-cite="${n}" aria-label="Citation ${n}">${n}</button>`;
}

function inline(text: string, ctx: Context) {
  let out = escapeHtml(text);
  const codes: string[] = [];

  // Inline code first so its content is not transformed further.
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(`<code>${code}</code>`);
    return `${PH}C${codes.length - 1}${PH}`;
  });

  // Citations. Some models (e.g. gpt-oss) wrap them in full-width brackets:
  // "【SOURCE_1】" or "【SOURCE_1†L3-L8】" - render those as plain citations.
  out = out.replace(/【([^】]*)】/g, (match, inner) => {
    const nums = Array.from(inner.matchAll(/SOURCE[_ ]?(\d+)/gi), (m: RegExpMatchArray) => m[1]);
    return nums.length ? nums.map((n) => citeButton(Number(n), ctx.sourceCount)).join("") : match;
  });

  // Citations: grouped "[SOURCE_1, SOURCE_2]" then bare "SOURCE_3" / "[SOURCE_3]".
  out = out.replace(/\[\s*((?:SOURCE[_ ]?\d+\s*(?:,|;|&amp;|and)?\s*)+)\]/gi, (_, group) =>
    Array.from(group.matchAll(/SOURCE[_ ]?(\d+)/gi), (m: RegExpMatchArray) => citeButton(Number(m[1]), ctx.sourceCount)).join("")
  );
  out = out.replace(/\bSOURCE[_ ]?(\d+)\b/g, (_, n) => citeButton(Number(n), ctx.sourceCount));

  // Links [text](url) — http(s) and mailto only.
  out = out.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (_, label, href) =>
    `<a href="${href}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`
  );

  // Emphasis.
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_\n]+?)__/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1<em>$2</em>");

  out = out.replace(new RegExp(`${PH}C(\\d+)${PH}`, "g"), (_, i) => codes[Number(i)]);
  return out;
}

const RE = {
  fence: /^\s*```/,
  heading: /^(#{1,6})\s+(.*)$/,
  hr: /^\s*([-*_])(\s*\1){2,}\s*$/,
  quote: /^\s*>\s?(.*)$/,
  ul: /^\s*[-*+•]\s+(.*)$/,
  ol: /^\s*(\d+)[.)]\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
};

function splitRow(line: string) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

/** Returns safe HTML. */
export function renderMarkdown(src: string, sourceCount: number | null = null) {
  // Models put thin spaces between words, which look like none at all. Keep them unbreakable, but visible.
  src = src.replace(/[\u2009\u200a\u202f]/g, "\u00a0");
  const [text, math] = extractMath(src.replace(/\r\n?/g, "\n"));
  return restoreMath(renderBlocks(text, { sourceCount }), math);
}

function renderBlocks(src: string, ctx: Context): string {
  const lines = src.split("\n");
  const html: string[] = [];
  let i = 0;

  const isBlockStart = (l: string) =>
    RE.fence.test(l) || RE.heading.test(l) || RE.hr.test(l) || RE.quote.test(l) || RE.ul.test(l) || RE.ol.test(l);

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (RE.fence.test(line)) {
      const lang = line.trim().slice(3).trim().replace(/[^\w+-]/g, "");
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !RE.fence.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence
      const cls = lang ? ` class="language-${lang}"` : "";
      html.push(`<pre><code${cls}>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = line.match(RE.heading);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 4); // h1 is reserved for the page
      html.push(`<h${level}>${inline(heading[2].replace(/#+\s*$/, ""), ctx)}</h${level}>`);
      i += 1;
      continue;
    }

    if (RE.hr.test(line)) {
      html.push("<hr>");
      i += 1;
      continue;
    }

    // Table: header row followed by a separator row
    if (line.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      const th = head.map((c) => `<th>${inline(c, ctx)}</th>`).join("");
      const tb = rows.map((r) => `<tr>${head.map((_, j) => `<td>${inline(r[j] ?? "", ctx)}</td>`).join("")}</tr>`).join("");
      html.push(`<table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table>`);
      continue;
    }

    if (RE.quote.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && RE.quote.test(lines[i])) {
        buf.push(lines[i].match(RE.quote)![1]);
        i += 1;
      }
      html.push(`<blockquote>${renderBlocks(buf.join("\n"), ctx)}</blockquote>`);
      continue;
    }

    if (RE.ul.test(line) || RE.ol.test(line)) {
      const ordered = RE.ol.test(line) && !RE.ul.test(line);
      const re = ordered ? RE.ol : RE.ul;
      const start = ordered ? Number(line.match(RE.ol)![1]) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const l = lines[i];
        const m = l.match(re);
        if (m) {
          items.push(ordered ? m[2] : m[1]);
          i += 1;
        } else if (l.trim() && /^\s{2,}\S/.test(l) && items.length) {
          // continuation / nested line — fold into the previous item
          items[items.length - 1] += `\n${l.trim().replace(/^([-*+•]|\d+[.)])\s+/, "• ")}`;
          i += 1;
        } else if (!l.trim() && i + 1 < lines.length && re.test(lines[i + 1])) {
          i += 1; // loose list: blank line between items
        } else {
          break;
        }
      }
      const tag = ordered ? "ol" : "ul";
      const startAttr = ordered && start !== 1 ? ` start="${start}"` : "";
      html.push(
        `<${tag}${startAttr}>${items.map((it) => `<li>${inline(it, ctx).replace(/\n/g, "<br>")}</li>`).join("")}</${tag}>`
      );
      continue;
    }

    // Paragraph: consume until blank line or another block starts
    const buf = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]))) {
      buf.push(lines[i]);
      i += 1;
    }
    html.push(`<p>${buf.map((l) => inline(l, ctx)).join("<br>")}</p>`);
  }

  return html.join("");
}

/** Plain-text version (citations normalised) for clipboard copy. */
export function toPlainText(src: string) {
  return src
    .replace(/【([^】]*)】/g, (m, inner) => {
      const nums = Array.from(inner.matchAll(/SOURCE[_ ]?(\d+)/gi), (x: RegExpMatchArray) => x[1]);
      return nums.length ? `[${nums.join(", ")}]` : m;
    })
    .replace(/\[\s*((?:SOURCE[_ ]?\d+\s*[,;]?\s*)+)\]/gi, (_, g) => `[${g.replace(/SOURCE[_ ]?/gi, "")}]`)
    .replace(/\bSOURCE[_ ]?(\d+)\b/gi, "[$1]")
    .trim();
}
