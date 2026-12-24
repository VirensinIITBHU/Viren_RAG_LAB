import { describe, expect, it } from "vitest";
import { matchScore, searchCommands, type Command } from "@/lib/command";
import { sceneTargets } from "@/lib/scene-state";

const command = (group: string, label: string, keywords?: string): Command => ({ id: label, group, label, keywords, run: () => {} });

describe("command search", () => {
  it("ranks starts over word starts over the middle of words", () => {
    const scores = ["map view", "open map", "bitmap"].map((t) => matchScore("map", t));
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(new Set(scores).size).toBe(3);
  });
  it("finds initials and words in any order, and rejects the rest", () => {
    expect(matchScore("tp", "Transformer papers")).toBeGreaterThan(0);
    expect(matchScore("freeze lora", "What does LoRA freeze?")).toBeGreaterThan(0);
    expect(matchScore("zebra", "Transformer papers")).toBe(0);
  });
  it("orders groups by their best match and searches keywords", () => {
    const found = searchCommands([command("Actions", "Usage and cost", "tokens"), command("Chats", "Tokens in BERT")], "tokens");
    expect(found.map((g) => g.label)).toEqual(["Chats", "Actions"]);
    expect(searchCommands([command("Chats", "One")], "zzz")).toEqual([]);
  });
});

describe("scene targets", () => {
  const input = { mode: "reading", searching: false, evidence: 0, focused: 0 } as const;
  it("stirs only while searching", () => {
    expect(sceneTargets(input).stir).toBe(0);
    expect(sceneTargets({ ...input, searching: true })).toMatchObject({ stir: 1 });
  });
  it("comes forward on the map and closer to a document", () => {
    const map = sceneTargets({ ...input, mode: "map" });
    expect(map.opacity).toBeGreaterThan(sceneTargets(input).opacity);
    expect(sceneTargets({ ...input, mode: "map", focused: 0.4 }).distance).toBeLessThan(map.distance);
  });
});
