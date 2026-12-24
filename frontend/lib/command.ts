/**
 * How well a query matches a text; 0 is no match. Whole-word starts beat
 * matches inside words, which beat scattered letters ("tp" finds "Transformer papers").
 */
export function matchScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 1;
  const at = t.indexOf(q);
  if (at === 0) return 100;
  if (at > 0) return /[\p{L}\p{N}]/u.test(t[at - 1]) ? 50 : 80;
  if (q.includes(" ")) {
    // Several words, in any order
    const parts = q.split(/\s+/).map((w) => matchScore(w, text));
    return parts.every((s) => s >= 50) ? Math.min(...parts) - 10 : 0;
  }
  const initials = t.split(/[^\p{L}\p{N}]+/u).map((w) => w[0]).join("");
  if (q.length > 1 && initials.startsWith(q)) return 40;
  let i = 0;
  let spread = 0;
  for (const c of q) {
    const next = t.indexOf(c, i);
    if (next < 0) return 0;
    spread += i ? next - i : 0;
    i = next + 1;
  }
  return q.length > 2 && spread <= q.length ? 20 : 0;
}

export interface Command { id: string; group: string; label: string; hint?: string; keywords?: string; run: () => void }

/** Best matches first within each group; groups are ordered by their best match. */
export function searchCommands(commands: Command[], query: string, perGroup = 6) {
  const groups = new Map<string, { command: Command; score: number }[]>();
  for (const command of commands) {
    const score = Math.max(matchScore(query, command.label), query.trim() && command.keywords ? matchScore(query, command.keywords) - 15 : 0);
    if (score > 0) groups.set(command.group, [...(groups.get(command.group) ?? []), { command, score }]);
  }
  return [...groups]
    .map(([label, found]) => ({ label, best: Math.max(...found.map((f) => f.score)), items: found.sort((a, b) => b.score - a.score).slice(0, perGroup).map((f) => f.command) }))
    .sort((a, b) => b.best - a.best);
}
