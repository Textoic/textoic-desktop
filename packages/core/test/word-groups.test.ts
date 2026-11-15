import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { casesOf } from "@textoic/enlint/catalog";
import { withIgnoredCase, type TextoicConfig } from "@textoic/enlint-lsp/config";
import { LintService } from "../src/lint/service.js";
import { defaultSettings, mergeSettings } from "../src/settings.js";

const lintWith = (lint: TextoicConfig) => new LintService(() => Promise.resolve(mergeSettings(defaultSettings(), { lint })));

describe("bad word groups", () => {
  it("ignoring the AI writing group keeps the other bad words", async () => {
    const aiWords = casesOf("no-bad-words").filter((each) => each.group === "AI writing");
    assert.ok(aiWords.length > 100, `expected the AI writing group, got ${aiWords.length}`);
    const text = "These plans align with our goals. At the end of the day it was fine.";
    const all = await lintWith({ rules: { "no-bad-words": "warn" } }).lint(text);
    const groupOff = await lintWith(aiWords.reduce((config, each) => withIgnoredCase(config, "no-bad-words", each.key), { rules: { "no-bad-words": "warn" } } as TextoicConfig)).lint(text);
    const cases = (issues: { case?: string }[]) => issues.map((issue) => issue.case);
    assert.ok(cases(all).includes("align with"), JSON.stringify(cases(all)));
    assert.ok(!cases(groupOff).includes("align with"));
    assert.ok(cases(groupOff).includes("at the end of the day"));
  });
});
