import { z } from "zod";
import type { ChatMessage, NovelBlueprint, NovelConventions, NovelSettings, SceneOutline } from "../../types.js";
import { CONVENTION_LABELS } from "./render.js";
import { personality } from "./prompts.js";
import { renderBlueprint } from "./render.js";

/**
 * The passage plan contract (v2). A plan says what happens in one passage of about
 * 150 words and nothing about how it reads: no description, no quotation, no
 * wording. A passage writer, in the end a model trained on the owner's novels,
 * turns writerInput() into the passage.
 *
 * humanizer-lab builds the same plans bottom-up from the owner's novels to train
 * that writer (trainer/make_blueprints.py, PLAN) and the same writer input
 * (trainer/make_plan_pairs.py, writer_input). test/passage-plan.test.ts checks
 * this file against a fixture made by the Python code; change both together.
 */
export const PassagePlanSchema = z
  .object({
    present: z.array(z.string()).describe("handles of everyone in the passage"),
    place: z.string().describe("a handle or a short plain phrase"),
    beats: z.array(z.string()).min(1).describe("one plain sentence each, under 20 words, in order"),
    established: z.array(z.string()).describe("details the passage uses that the blueprint or earlier text already set"),
    new: z.array(z.string()).describe("details first introduced in this passage that later text may depend on"),
  })
  .strict();

export type PassagePlan = z.infer<typeof PassagePlanSchema>;

export const ScenePassagesSchema = z.object({
  passages: z
    .array(z.object({ words: z.number().describe("target words, 120 to 350"), plan: PassagePlanSchema }))
    .min(1),
});

export interface WriterEntry {
  handle: string;
  line: string;
}

export const MAX_ENTRIES = 8;
export const MAX_FACTS = 4;

const PRONOUNS = new Set(["i", "me", "my", "mine", "we", "us", "our", "you", "your", "he", "him", "his", "she", "her", "hers", "it", "its", "they", "them", "their"]);

const clean = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const mentions = (text: string, name: string) => new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, "u").test(text);

const PLAN_RULES = `Keep:
- Every event, in order: who does what, to whom, where.
- What each line of dialogue says, as a plain report (for example: "The detective asks whether the narrator asked for a lawyer. The narrator shakes her head.").
- What any letter, note, sign, song or other written text says, as a plain report of its content, point by point. Never quote it.
- Every fact the story depends on.

Leave out:
- How things look, sound, smell or feel. If a detail of that kind tells the reader something the story needs (for example, that a room has been empty for years), keep only what it tells, not the detail.
- Images, comparisons, mood words and every turn of phrase.

Refer to characters, places and groups only by the names or handles the blueprint uses. In a first-person story, call the narrator "the narrator", never "I". Never invent a name.`;

/** Top-down: split one scene outline into passage plans. */
export const scenePassagesPrompt = (options: {
  settings: NovelSettings;
  blueprint: NovelBlueprint;
  scene: SceneOutline;
  previousPassage: string;
}): ChatMessage[] => {
  const { settings, blueprint, scene, previousPassage } = options;
  return [
    personality(settings.nsfw),
    {
      role: "user",
      content: `${renderBlueprint({ ...blueprint, partOutlines: undefined }, settings)}

Scene outline (about ${scene.wordCount} words):
${scene.synopsis}

The passage before this scene:
${previousPassage.trim() || "(The scene opens the chapter.)"}

Split this scene into passages of 120 to 350 words each, most of them about 150, and write the plan of each passage for a writer who will write it from the plan alone. Together the passages cover the whole scene outline, in order, and add no event the outline and blueprint do not support. Pick one specific way each event plays out; do not hedge.

${PLAN_RULES}

Reply with JSON: passages, an array where each item has words (the target word count) and plan, an object with present (handles of everyone in the passage), place (a handle or short plain phrase), beats (one plain sentence each, under 20 words, in order), established (details the passage uses that the blueprint or earlier text already set) and new (details first introduced in this passage that later text may depend on).`,
    },
  ];
};

/** The blueprint's characters and places as writer entries, before matching. */
export const blueprintEntries = (blueprint: NovelBlueprint) => {
  const rows: { names: string[]; who: string; facts: string[] }[] = [];
  const hero = blueprint.protagonist;
  if (hero?.name) {
    rows.push({ names: [hero.name], who: clean(`The protagonist, ${hero.age}.`), facts: [hero.background, hero.flaw, ...hero.desires].map(clean).filter(Boolean) });
  }

  for (const one of blueprint.characters ?? []) {
    rows.push({ names: [one.name], who: clean(`${one.role}; ${one.relationship}.`), facts: [one.motivation, one.conflict].map(clean).filter(Boolean) });
  }

  for (const place of blueprint.world?.primaryLocations ?? []) {
    const [name, ...rest] = place.split(":");
    rows.push({ names: [clean(name)], who: clean(rest.join(":")), facts: [] });
  }

  return rows;
};

/**
 * The entries a plan names. Everyone in plan.present (and the place) matches on any
 * name, pronouns included; elsewhere only non-pronoun names count, as whole words.
 * Mirrors entries_for in make_plan_pairs.py.
 */
export const entriesFor = (rows: { names: string[]; who: string; facts: string[] }[], plan: PassagePlan): WriterEntry[] => {
  const present = new Set([...plan.present.map((item) => clean(item).toLowerCase()), clean(plan.place).toLowerCase()]);
  const text = [plan.place, ...plan.beats, ...plan.established, ...plan.new].join(" ").toLowerCase();
  const found: WriterEntry[] = [];
  for (const row of rows) {
    const names = row.names.map((name) => clean(name).toLowerCase()).filter(Boolean);
    if (names.some((name) => present.has(name)) || names.some((name) => !PRONOUNS.has(name) && mentions(text, name))) {
      const facts = row.facts.slice(0, MAX_FACTS).map(clean).join("; ");
      found.push({ handle: clean(row.names[0]), line: (clean(row.who) + (facts ? ` Facts: ${facts}` : "")).trim() });
    }
  }

  return found.slice(0, MAX_ENTRIES);
};

/** A scene synopsis as the "section events" list: one sentence per line. */
export const sceneEvents = (synopsis: string) =>
  synopsis
    .split(/(?<=[.!?])\s+/u)
    .map(clean)
    .filter(Boolean);

/** The passage writer's input. Must stay byte-identical to writer_input in make_plan_pairs.py. */
export const writerInput = (input: {
  kind: string;
  conventions: NovelConventions;
  entries: WriterEntry[];
  sectionTitle: string;
  sectionEvents: string[];
  previous: string;
  plan: PassagePlan;
  words: number;
}) => {
  const { kind, conventions, entries, sectionTitle, sectionEvents, previous, plan, words } = input;
  const lines = [`Kind: ${kind}`, "", "Conventions:"];
  for (const [key, label] of CONVENTION_LABELS) {
    if (conventions[key]) {
      lines.push(`${label}: ${clean(conventions[key])}`);
    }
  }

  lines.push("", "Characters and places:");
  lines.push(...(entries.length > 0 ? entries.map((entry) => `- ${entry.handle}: ${entry.line}`) : ["(none)"]));
  lines.push("", `Section: ${sectionTitle}`, "Section events:");
  lines.push(...(sectionEvents.length > 0 ? sectionEvents.map((event) => `- ${clean(event)}`) : ["(none)"]));
  lines.push("", "Previous passage:", previous.trim() || "(This passage opens the section.)");
  lines.push(
    "",
    `Plan (about ${words} words):`,
    `Present: ${plan.present.map(clean).join(", ")}`,
    `Place: ${clean(plan.place)}`,
    "Beats:",
    ...plan.beats.map((beat) => `- ${clean(beat)}`),
  );
  lines.push("Established:", ...(plan.established.length > 0 ? plan.established.map((item) => `- ${clean(item)}`) : ["(none)"]));
  lines.push("New:", ...(plan.new.length > 0 ? plan.new.map((item) => `- ${clean(item)}`) : ["(none)"]));
  return lines.join("\n");
};
