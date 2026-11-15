import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sentenceAround, sentenceGroups } from "../src/lint/focused.js";
import type { Rewrite } from "../src/types.js";
import { engineWith, FakeProvider, lastUserMessage, waitForJob } from "./helpers.js";

const TEXT = "Life goes on as usual. My brothers, however, refuse to let me off the hook so easily. The room was very dirty and very big.\n\nNothing else here.\n";

const span = (text: string, phrase: string) => ({ start: text.indexOf(phrase), end: text.indexOf(phrase) + phrase.length });

describe("focused rewrite", () => {
  it("finds the sentence around a flagged phrase", () => {
    const { start, end } = sentenceAround(TEXT, span(TEXT, "refuse to let me"));
    assert.equal(TEXT.slice(start, end), "My brothers, however, refuse to let me off the hook so easily.");
  });

  it("groups issues that share a sentence and drops targets that are no longer flagged", () => {
    const issues = [
      { id: "no-explained-intensifiers", ...span(TEXT, "very dirty"), message: "m", case: "dirty" },
      { id: "no-explained-intensifiers", ...span(TEXT, "very big"), message: "m", case: "big" },
    ];
    const groups = sentenceGroups(TEXT, issues, [...issues, { start: 0, end: 4 }]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].phrases.length, 2);
  });

  it("changes only the chosen phrase, even when the model rewrites the whole sentence", async () => {
    const answers = ["The room was so filthy and huge.", "The room was filthy and very big."];
    const provider = new FakeProvider((request, calls) => {
      const prompt = lastUserMessage(request);
      assert.ok(prompt.includes("⟦very dirty⟧"), "the flagged phrase is marked");
      assert.ok(!prompt.includes("Nothing else here"), "other paragraphs are not sent");
      return JSON.stringify({ replacements: [{ id: 1, text: answers[calls - 1] }] });
    });
    const engine = engineWith(provider);
    const session = await engine.sessions.create({ title: "t", initialContent: TEXT });
    const documentId = session.documentIds[0];
    const issues = await engine.lint.lint(TEXT);
    const flagged = issues.find((issue) => TEXT.slice(issue.start, issue.end) === "very dirty");
    assert.ok(flagged);

    const params = { documentId, issues: [{ start: flagged.start, end: flagged.end, rule: flagged.id }] };
    const estimate = await engine.actions.estimate("lint.rewriteIssues", { sessionId: session.id, params });
    assert.equal(estimate.calls, 1);
    const proposed = async () => {
      const job = await waitForJob(engine, (await engine.actions.start("lint.rewriteIssues", { sessionId: session.id, params })).id);
      assert.equal(job.status, "done", job.error);
      return (job.result as { rewriteAll: { rewrites: Rewrite[] } }).rewriteAll.rewrites[0];
    };

    const strayed = await proposed();
    assert.equal(strayed.replacement, strayed.original, "an answer that also changed \"very big\" is not used");
    assert.equal(strayed.accepted, false);
    assert.match(strayed.reason ?? "", /outside the flagged phrase/u);

    const rewrite = await proposed();
    assert.equal(rewrite.original, "The room was very dirty and very big.");
    assert.equal(rewrite.replacement, "The room was filthy and very big.", "only the chosen phrase changes; \"very big\" stays");
    assert.ok(rewrite.accepted, rewrite.reason);
  });
});
