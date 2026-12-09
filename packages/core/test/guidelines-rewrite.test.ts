import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Rewrite } from "../src/types.js";
import { engineWith, FakeProvider, lastUserMessage, waitForJob } from "./helpers.js";

const TEXT = "The room was very dirty. That says it all.\n";

const run = async (guidelines: boolean, answer: (prompt: string, calls: number) => string) => {
  const provider = new FakeProvider((request, calls) => answer(lastUserMessage(request), calls));
  const engine = engineWith(provider);
  const session = await engine.sessions.create({ title: "t", initialContent: TEXT });
  const params = { documentId: session.documentIds[0], start: 0, end: 5, guidelines };
  const estimate = await engine.actions.estimate("lint.rewrite", { sessionId: session.id, params });
  const job = await waitForJob(engine, (await engine.actions.start("lint.rewrite", { sessionId: session.id, params })).id);
  assert.equal(job.status, "done", job.error);
  return { estimate, provider, rewrite: (job.result as { rewrite: Rewrite }).rewrite };
};

describe("style guidelines after a rewrite", () => {
  it("sends no style guide and makes one call when the box is not ticked", async () => {
    const { estimate, provider, rewrite } = await run(false, () => "The room was filthy. That says it all.");
    assert.equal(estimate.calls, 1);
    assert.equal(provider.requests.length, 1);
    assert.ok(!provider.requests[0].messages[0].content.includes("# Style guidelines"));
    assert.equal(rewrite.replacement, "The room was filthy. That says it all.");
  });

  it("applies the guidelines to the fixed text when the box is ticked", async () => {
    const { estimate, provider, rewrite } = await run(true, (prompt, calls) =>
      calls === 1 ? "The room was filthy. That says it all." : (assert.match(prompt, /1\. The room was filthy\./u), '[{"from": 2, "text": "", "guideline": "Verdict closers"}]'),
    );
    assert.equal(estimate.calls, 2);
    assert.equal(provider.requests.length, 2);
    assert.equal(rewrite.replacement, "The room was filthy.");
    assert.equal(rewrite.guidelinesFailed, undefined);
  });

  it("keeps the fix and says why when the guidelines answer is unusable", async () => {
    const { rewrite } = await run(true, (_prompt, calls) => (calls === 1 ? "The room was filthy. That says it all." : "no list"));
    assert.equal(rewrite.replacement, "The room was filthy. That says it all.");
    assert.equal(rewrite.guidelinesFailed, "the model did not answer with a list of edits");
  });
});
