import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  PassagePlanSchema,
  ScenePassagesSchema,
  blueprintEntries,
  entriesFor,
  sceneEvents,
  scenePassagesPrompt,
  writerInput,
} from "../src/templates/novel/passage-plan.js";
import { nameRule } from "../src/templates/novel/prompts.js";
import { renderSettings } from "../src/templates/novel/render.js";
import type { NovelSettings } from "../src/types.js";

interface FixtureCase {
  bibleRows: { names: string[]; who: string; facts: string[] }[];
  input: Parameters<typeof writerInput>[0];
  expected: string;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/writer-input.json", import.meta.url), "utf8")) as { cases: FixtureCase[] };

const settings: NovelSettings = {
  prompt: "A lighthouse keeper discovers the sea is a machine.",
  wordCount: 30000,
  genre: "science fiction",
  nsfw: false,
  conventions: { pov: "first person, the keeper", tense: "present", naming: "No character has a personal name; use roles." },
};

describe("passage plan contract", () => {
  it("builds the same writer input as the training script", () => {
    for (const one of fixture.cases) {
      assert.equal(writerInput(one.input), one.expected);
    }
  });

  it("picks the same bible entries as the training script", () => {
    for (const one of fixture.cases) {
      assert.deepEqual(entriesFor(one.bibleRows, one.input.plan), one.input.entries);
    }
  });

  it("rejects plans that break the contract", () => {
    const plan = { present: ["the keeper"], place: "the lamp room", beats: ["The keeper climbs."], established: [], new: [] };
    assert.ok(PassagePlanSchema.safeParse(plan).success);
    assert.ok(!PassagePlanSchema.safeParse({ ...plan, beats: [] }).success);
    assert.ok(!PassagePlanSchema.safeParse({ ...plan, "": "stray" }).success);
    assert.ok(ScenePassagesSchema.safeParse({ passages: [{ words: 150, plan }] }).success);
  });

  it("matches blueprint characters by name, pronouns only when present", () => {
    const rows = blueprintEntries({
      protagonist: { name: "the keeper", age: "50", physicalDescription: "", traits: [], flaw: "trusts machines", desires: ["quiet"], fears: [], background: "lost a brother", arc: "" },
      characters: [{ id: "c1", name: "the pilot", role: "Ally", relationship: "brings supplies", physicalDescription: "", motivation: "money", conflict: "wants to leave", arc: "" }],
      world: { primaryLocations: ["the lamp room: top of the tower"], timeframe: "", atmosphere: "", naturalLaws: [], supernaturalElements: [], consequences: [], powerStructures: "", conflicts: "", symbols: [] },
    });
    const entries = entriesFor(rows, { present: ["the keeper"], place: "the lamp room", beats: ["The keeper waits for the pilot."], established: [], new: [] });
    assert.deepEqual(
      entries.map((entry) => entry.handle),
      ["the keeper", "the pilot", "the lamp room"],
    );
  });

  it("splits a scene synopsis into events", () => {
    assert.deepEqual(sceneEvents("The wave stops. The keeper climbs!  He calls?"), ["The wave stops.", "The keeper climbs!", "He calls?"]);
  });

  it("asks the top-down planner for reported dialogue and no names", () => {
    const [, user] = scenePassagesPrompt({ settings, blueprint: {}, scene: { number: 1, wordCount: 600, synopsis: "The keeper climbs.", nsfw: false }, previousPassage: "" });
    assert.match(user.content, /call the narrator "the narrator"/);
    assert.match(user.content, /Never quote it/);
    assert.match(user.content, /Naming: No character has a personal name/);
  });
});

describe("naming convention", () => {
  it("asks for handles instead of real names when the convention says so", () => {
    assert.match(nameRule(settings, "protagonist"), /naming convention: No character has a personal name/);
    assert.match(nameRule({ ...settings, conventions: undefined }, "protagonist"), /real names from the real world/);
  });

  it("shows the conventions in the rendered settings", () => {
    assert.match(renderSettings(settings), /Point of view: first person, the keeper\nTense: present/);
  });
});
