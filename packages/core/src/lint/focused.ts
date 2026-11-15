import { styleGuide } from "@textoic/enlint-lsp/rewrite";
import type { ActionContext } from "../actions/context.js";
import { ValidationError } from "../actions/context.js";
import type { PlannedCall } from "../cost.js";
import type { ChatMessage, LintIssue, Rewrite } from "../types.js";
import type { LintService } from "./service.js";

/**
 * Rewrites only the words the linter flagged. The model sees each flagged
 * phrase inside its sentence and returns new words for that phrase alone;
 * Textoic splices them in, so the rest of the sentence cannot change.
 */

export interface IssueTarget {
  start: number;
  end: number;
  rule?: string;
}

type Span = { start: number; end: number };

/** One phrase to replace: overlapping flagged issues merge into one. */
interface Phrase extends Span {
  issues: LintIssue[];
}

/** The phrases that share a sentence; one Rewrite each. */
interface SentenceGroup extends Span {
  phrases: Phrase[];
}

export const ISSUES_PER_CALL = 12;

const OPEN = "⟦";
const CLOSE = "⟧";

const sentenceEnd = /[.!?]+["'”’)\]]*(?=\s|$)|\n/gu;

export const sentenceAround = (text: string, { start, end }: Span): Span => {
  const ends = [...text.matchAll(sentenceEnd)].map(({ index, 0: found }) => ({ from: index, to: index + found.length }));
  const before = ends.filter(({ to }) => to <= start).at(-1)?.to ?? 0;
  const after = ends.find(({ to }) => to >= end && to > start)?.to ?? text.length;
  const lead = /^\s*/u.exec(text.slice(before, start))?.[0].length ?? 0;
  const trimmedEnd = text.slice(0, after).trimEnd().length;
  return { start: before + lead, end: Math.max(end, trimmedEnd) };
};

const sameRule = (target: IssueTarget, issue: LintIssue) => target.rule === undefined || target.rule === issue.id;

const issueFor = (issues: LintIssue[], target: IssueTarget) =>
  issues.find((issue) => issue.start === target.start && issue.end === target.end && sameRule(target, issue)) ??
  issues.find((issue) => issue.start < target.end && issue.end > target.start && sameRule(target, issue));

const mergedPhrases = (issues: LintIssue[]): Phrase[] =>
  [...issues]
    .sort((one, other) => one.start - other.start)
    .reduce<Phrase[]>((phrases, issue) => {
      const last = phrases.at(-1);
      if (last && issue.start < last.end) {
        return [...phrases.slice(0, -1), { start: last.start, end: Math.max(last.end, issue.end), issues: [...last.issues, issue] }];
      }

      return [...phrases, { start: issue.start, end: issue.end, issues: [issue] }];
    }, []);

const groupedBySentence = (text: string, phrases: Phrase[]): SentenceGroup[] =>
  phrases.reduce<SentenceGroup[]>((groups, phrase) => {
    const sentence = sentenceAround(text, phrase);
    const last = groups.at(-1);
    if (last && sentence.start < last.end) {
      return [...groups.slice(0, -1), { start: last.start, end: Math.max(last.end, sentence.end), phrases: [...last.phrases, phrase] }];
    }

    return [...groups, { ...sentence, phrases: [phrase] }];
  }, []);

/** The flagged issues the targets point at, grouped by sentence. Targets no longer flagged are dropped. */
export const sentenceGroups = (text: string, issues: LintIssue[], targets: IssueTarget[]): SentenceGroup[] => {
  const found = targets.map((target) => issueFor(issues, target)).filter((issue): issue is LintIssue => issue !== undefined);
  const unique = [...new Map(found.map((issue) => [`${issue.id}@${issue.start}-${issue.end}`, issue])).values()];
  return groupedBySentence(text, mergedPhrases(unique));
};

type Numbered = { id: number; phrase: Phrase; sentence: Span };

const numbered = (groups: SentenceGroup[]): Numbered[] =>
  groups.flatMap((group) => group.phrases.map((phrase) => ({ phrase, sentence: { start: group.start, end: group.end } }))).map((item, index) => ({ id: index + 1, ...item }));

const batches = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

const squeezed = (text: string) => text.replace(/\s+/gu, " ").trim();

const offered = (issue: LintIssue) =>
  (issue.suggestions ?? []).filter(({ range: [from, to], text }) => from === issue.start && to === issue.end && text !== "").map(({ text }) => text);

const describeItem = (text: string, { id, phrase, sentence }: Numbered) => {
  const marked = `${text.slice(sentence.start, phrase.start)}${OPEN}${text.slice(phrase.start, phrase.end)}${CLOSE}${text.slice(phrase.end, sentence.end)}`;
  const problems = phrase.issues.map((issue) => {
    const swaps = offered(issue);
    return `   Problem: ${issue.message}${swaps.length > 0 ? ` The rule suggests: ${swaps.join(", ")}.` : ""}`;
  });
  return [`${id}. ${squeezed(marked)}`, `   Flagged: "${squeezed(text.slice(phrase.start, phrase.end))}"`, ...problems].join("\n");
};

const systemPrompt = `You are an English style editor. Each numbered item is a sentence with one flagged phrase between ${OPEN} and ${CLOSE}, and the problem a linter found in that phrase. For each item, write the words that replace the flagged phrase so the problem is gone and the sentence still reads naturally.

Rules:
- Replace only the flagged phrase. The words outside ${OPEN} ${CLOSE} stay exactly as they are; do not repeat them.
- Keep the meaning, tense, person and register. Keep the phrase short.
- If the best fix is to delete the phrase, return an empty string.
- Answer in JSON: {"replacements": [{"id": 1, "text": "..."}]}, one entry per item.

The style guide you edit by:

${styleGuide}`;

export const focusedMessages = (text: string, items: Numbered[]): ChatMessage[] => [
  { role: "system", content: systemPrompt },
  { role: "user", content: `Items:\n\n${items.map((item) => describeItem(text, item)).join("\n\n")}\n\nReturn the JSON object and nothing else.` },
];

const outputTokensFor = (items: Numbered[]) => 60 + items.length * 40;

const SCHEMA = {
  type: "object",
  properties: {
    replacements: {
      type: "array",
      items: { type: "object", properties: { id: { type: "integer" }, text: { type: "string" } }, required: ["id", "text"] },
    },
  },
  required: ["replacements"],
};

const validated = (value: unknown): Map<number, string> => {
  const list = (value as { replacements?: unknown } | null)?.replacements;
  if (!Array.isArray(list)) {
    throw new ValidationError("replacements must be an array");
  }

  return new Map(
    list.flatMap((entry) => {
      const { id, text } = (entry ?? {}) as { id?: unknown; text?: unknown };
      return typeof text === "string" && (typeof id === "number" || typeof id === "string") ? [[Number(id), text] as [number, string]] : [];
    }),
  );
};

export const plannedFocusedCalls = (text: string, issues: LintIssue[], targets: IssueTarget[]): PlannedCall[] =>
  batches(numbered(sentenceGroups(text, issues, targets)), ISSUES_PER_CALL).map((items, index, all) => ({
    stage: all.length === 1 ? "rewrite issues" : `rewrite issues ${index + 1} of ${all.length}`,
    messages: focusedMessages(text, items),
    maxOutputTokens: outputTokensFor(items),
  }));

const withoutMarks = (answer: string) => answer.replaceAll(OPEN, "").replaceAll(CLOSE, "").trim().replace(/^["“'](.*)["”']$/su, "$1");

const commonPrefix = (one: string, other: string) => {
  let length = 0;
  while (length < one.length && length < other.length && one[length] === other[length]) {
    length += 1;
  }

  return length;
};

const commonSuffix = (one: string, other: string, limit: number) => {
  let length = 0;
  while (length < limit && one[one.length - 1 - length] === other[other.length - 1 - length]) {
    length += 1;
  }

  return length;
};

const looksLikeTheSentence = (answer: string, before: string, after: string) => {
  const head = before.trim().slice(0, 12);
  const tail = after.trim().slice(-12);
  return (head !== "" && answer.startsWith(head)) || (tail !== "" && answer.endsWith(tail));
};

/**
 * Models sometimes return the whole sentence. Keep its new words only when every
 * change falls inside the flagged phrase; otherwise there is no safe way to
 * tell which words replace the phrase, and `null` keeps the original.
 */
const phraseFrom = (answer: string, before: string, phrase: string, after: string): string | null => {
  if (!looksLikeTheSentence(answer, before, after)) {
    return answer;
  }

  const sentence = `${before}${phrase}${after}`;
  const prefix = commonPrefix(sentence, answer);
  const suffix = commonSuffix(sentence, answer, Math.min(sentence.length, answer.length) - prefix);
  const changedFrom = prefix;
  const changedTo = sentence.length - suffix;
  const inside = changedFrom >= before.length - 1 && changedTo <= before.length + phrase.length + 1;
  return inside ? answer.slice(before.length, answer.length - after.length).trim() : null;
};

const capitalisedLike = (replacement: string, original: string) =>
  /^\p{Lu}/u.test(original) && /^\p{Ll}/u.test(replacement) ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;

const replacementFor = (text: string, item: Numbered, answer: string | undefined): string | null => {
  const original = text.slice(item.phrase.start, item.phrase.end);
  if (answer === undefined) {
    return original;
  }

  const words = phraseFrom(withoutMarks(answer), text.slice(item.sentence.start, item.phrase.start), original, text.slice(item.phrase.end, item.sentence.end));
  return words === null ? null : item.phrase.start === item.sentence.start ? capitalisedLike(words, original) : words;
};

/** Splice the new phrases into the sentence, tidying the spaces a deletion leaves. */
const rewrittenSentence = (text: string, group: SentenceGroup, replacements: Map<Phrase, string | null>) => {
  const pieces = group.phrases.reduceRight((sentence, phrase) => {
    const from = phrase.start - group.start;
    const to = phrase.end - group.start;
    return `${sentence.slice(0, from)}${replacements.get(phrase) ?? text.slice(phrase.start, phrase.end)}${sentence.slice(to)}`;
  }, text.slice(group.start, group.end));
  return pieces.replace(/ {2,}/gu, " ").replace(/ ([,.;:!?])/gu, "$1").trim();
};

const reasonFor = (original: string, replacement: string, after: LintIssue[], strayed: boolean) =>
  strayed && replacement === original
    ? "the model changed words outside the flagged phrase, so its answer was not used"
    : replacement === original
      ? "the model kept the flagged words"
      : after.length > 0
        ? `still flagged: ${after[0].message}`
        : undefined;

const quoted = (text: string) => (issue: LintIssue) => `${issue.id}:${squeezed(text.slice(issue.start, issue.end)).toLowerCase()}`;

/** Issues in the new sentence that were not already there unchosen; the chosen ones count as still flagged. */
const newIssues = (was: LintIssue[], now: LintIssue[], original: string, replacement: string, chosen: LintIssue[]) => {
  const chosenKeys = new Set(chosen.map(quoted(original)));
  const untouched = was.map(quoted(original)).filter((key) => !chosenKeys.has(key));
  return now.filter((issue) => {
    const key = quoted(replacement)(issue);
    const index = untouched.indexOf(key);
    if (index === -1) {
      return true;
    }

    untouched.splice(index, 1);
    return false;
  });
};

const verified = async (lint: LintService, text: string, group: SentenceGroup, replacements: Map<Phrase, string | null>): Promise<Rewrite> => {
  const original = text.slice(group.start, group.end);
  const replacement = rewrittenSentence(text, group, replacements);
  const before = group.phrases.flatMap((phrase) => phrase.issues);
  const after = replacement === "" ? [] : newIssues(await lint.lint(original), await lint.lint(replacement), original, replacement, before.map((issue) => ({ ...issue, start: issue.start - group.start, end: issue.end - group.start })));
  const strayed = group.phrases.some((phrase) => replacements.get(phrase) === null);
  const reason = reasonFor(original, replacement, after, strayed);
  return { start: group.start, end: group.end, original, replacement, before, after, accepted: reason === undefined, ...(reason ? { reason } : {}) };
};

export const rewriteIssues = async (ctx: ActionContext, lint: LintService, text: string, targets: IssueTarget[]): Promise<Rewrite[]> => {
  const groups = sentenceGroups(text, await lint.lint(text), targets);
  const items = numbered(groups);
  const answers = new Map<Phrase, string | null>();
  const parts = batches(items, ISSUES_PER_CALL);
  for (const [index, part] of parts.entries()) {
    ctx.progress({ step: `rewriting ${part.length} issue(s)`, done: index, total: parts.length });
    const replies = await ctx.callJson("rewrite issues", { messages: focusedMessages(text, part), maxOutputTokens: outputTokensFor(part), temperature: 0.3 }, SCHEMA, validated);
    part.forEach((item) => answers.set(item.phrase, replacementFor(text, item, replies.get(item.id))));
  }

  ctx.progress({ step: "rewrites ready", done: parts.length, total: parts.length });
  return Promise.all(groups.map((group) => verified(lint, text, group, answers)));
};
