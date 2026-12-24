export interface ImportedQuestion { question: string; expected_answer: string | null; expected_doc: string | null }

/** Quoted fields, embedded commas and newlines, CRLF. */
export function parseCSV(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

export function parseQuestions(filename: string, raw: string): ImportedQuestion[] {
  const text = raw.replace(/^\uFEFF/, "");
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  let items: { question: unknown; expected_answer: unknown; expected_doc: unknown }[];
  if (/\.json$/i.test(filename)) {
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : (data.items ?? []);
    items = list.map((x: Record<string, unknown>) => ({ question: x.question, expected_answer: x.expected_answer ?? x.answer, expected_doc: x.expected_doc }));
  } else {
    const [head = [], ...rows] = parseCSV(text);
    const column = (...names: string[]) => head.findIndex((h) => names.includes(h.trim().toLowerCase()));
    const q = column("question");
    if (q < 0) throw new Error("The CSV needs a “question” column.");
    const a = column("expected_answer", "answer");
    const d = column("expected_doc");
    items = rows.map((r) => ({ question: r[q], expected_answer: r[a], expected_doc: r[d] }));
  }
  const out = items.flatMap((x) => {
    const question = str(x.question);
    return question ? [{ question, expected_answer: str(x.expected_answer), expected_doc: str(x.expected_doc) }] : [];
  });
  if (!out.length) throw new Error("No questions found in the file.");
  if (out.length > 500) throw new Error("A test set can hold at most 500 questions.");
  return out;
}
