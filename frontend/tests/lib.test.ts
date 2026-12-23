import { describe, expect, it } from "vitest";
import { safeNext } from "@/lib/auth";
import { citedSources, collectionSlug, documentTitle, formatCost, groupSessions, parseServerDate } from "@/lib/format";
import { parseCSV, parseQuestions } from "@/lib/import-questions";
import { loadKatex, renderMarkdown } from "@/lib/markdown";
import { ndjsonReader } from "@/lib/ndjson";
import { changeRetrieval, DEFAULT_RETRIEVAL, describePipeline, parseRetrieval } from "@/lib/pipeline";
import { parseRoute, routePath } from "@/lib/route";

describe("markdown", () => {
  it("widens thin spaces between words", () => {
    expect(renderMarkdown("A\u202fFarewell", 0)).toContain("A\u00a0Farewell");
  });
  it("never lets HTML from an answer through", () => {
    for (const evil of ['<img src=x onerror="alert(1)">', "[x](javascript:alert(1))", "```\n<script>alert(1)</script>\n```", '| a |\n|---|\n| <svg onload="x"> |', '$<img src=x onerror="1">$']) {
      const html = renderMarkdown(evil);
      expect(html).not.toMatch(/<(img|script|svg)/i);
      expect(html).not.toMatch(/href="javascript/i);
    }
  });
  it("turns source references into numbered buttons", () => {
    const html = renderMarkdown("Attention helps [SOURCE_2].", 3);
    expect(html).toContain('data-cite="2"');
    expect([...citedSources("See [SOURCE_1] and [SOURCE 3]")]).toEqual([1, 3]);
  });
  it("renders math once KaTeX is loaded", async () => {
    await loadKatex();
    expect(renderMarkdown("$x^2$")).toContain("katex");
  });
});

describe("answer stream", () => {
  it("reads events however the text is split", () => {
    const text = '{"type":"delta","text":"é"}\n\n{"type":"done"}\n{"broken';
    for (const size of [1, 3, 7, 100]) {
      const events: unknown[] = [];
      const reader = ndjsonReader((e) => events.push(e));
      for (let i = 0; i < text.length; i += size) reader.push(text.slice(i, i + size));
      reader.end();
      expect(events).toEqual([{ type: "delta", text: "é" }, { type: "done" }]);
    }
  });
});

describe("question import", () => {
  it("parses quotes, commas, newlines and CRLF", () => {
    expect(parseCSV('question,answer\r\n"a, ""b""","x\ny"\r\n')).toEqual([["question", "answer"], ['a, "b"', "x\ny"]]);
  });
  it("accepts CSV and JSON", () => {
    const expected = [{ question: "Why?", expected_answer: "Because", expected_doc: null }];
    expect(parseQuestions("q.csv", "\uFEFFQuestion,Answer\nWhy?,Because\n,skipped")).toEqual(expected);
    expect(parseQuestions("q.json", '{"items":[{"question":"Why?","answer":"Because"}]}')).toEqual(expected);
    expect(() => parseQuestions("q.csv", "text\nWhy?")).toThrow(/question/);
  });
});

describe("routes", () => {
  it("round-trips", () => {
    for (const path of ["/", "/c/papers", "/c/papers/s/12", "/c/papers/eval", "/c/papers/map"]) expect(routePath(parseRoute(path)!)).toBe(path);
    expect(parseRoute("/nope")).toBeNull();
    expect(parseRoute("/c/%E0%A4%A")).toBeNull();
  });
  it("only returns to pages of this app after login", () => {
    expect(safeNext("/c/papers/s/1")).toBe("/c/papers/s/1");
    for (const bad of [null, "//evil.example", "https://evil.example", "/c/../..//evil.example?x"]) expect(safeNext(bad)).toBe("/");
  });
});

describe("retrieval settings", () => {
  it("keeps the pipeline valid", () => {
    expect(changeRetrieval({ ...DEFAULT_RETRIEVAL, use_dense: false }, { use_bm25: false })).toBeNull();
    expect(changeRetrieval(DEFAULT_RETRIEVAL, { rerank_candidates: 3 })!.final_k).toBe(3);
    expect(parseRetrieval({ bm25_k: 9999, final_k: 7, use_bm25: false, use_dense: false })).toMatchObject({ bm25_k: 20, final_k: 7, use_bm25: true });
    expect(describePipeline(DEFAULT_RETRIEVAL)).toBe("BM25 + Dense → RRF → Rerank");
  });
});

describe("formatting", () => {
  it("formats names, money and dates", () => {
    expect(collectionSlug(" My Papers! ")).toBe("my_papers_");
    expect(documentTitle("2005.11401v4.pdf")).toBe("arXiv 2005.11401v4");
    expect([formatCost(null), formatCost(0), formatCost(0.00001), formatCost(0.5, true)]).toEqual(["–", "$0", "<$0.0001", "≥ $0.500"]);
    expect(parseServerDate("2026-01-02T03:04:05")!.toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });
  it("groups chats by local day", () => {
    const now = new Date(2026, 5, 15, 0, 30);
    const at = (d: Date) => ({ id: 1, title: "", collection_name: "a", created_at: "", updated_at: d.toISOString() });
    expect(groupSessions([at(new Date(2026, 5, 15, 0, 1)), at(new Date(2026, 5, 14, 23, 59)), at(new Date(2026, 0, 1))], now).map((g) => g.label)).toEqual(["Today", "Yesterday", "Older"]);
  });
});
