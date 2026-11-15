import { casesOf, ruleCatalog } from "@textoic/enlint/catalog";
import type { Scope } from "@textoic/enlint-lsp/fixes";
import { groupedByRule, overlapping } from "@textoic/enlint-lsp/issues";
import type { EditorView } from "@codemirror/view";
import { useMemo, useState } from "react";
import type { LocatedDiagnostic, VisibleRange } from "../editor";

export type IssueMode = "inView" | "byType";

export interface IssueHandlers {
  onJump: (from: number, to: number) => void;
  onIgnoreInstance: (rule: string, from: number, to: number) => void;
  onIgnoreCase: (rule: string, key: string) => void;
  onIgnoreGroup: (rule: string, group: string) => void;
  onDisableRule: (rule: string) => void;
  onApplyAll: (scope: Scope, label: string) => void;
  onRewriteChosen: (issues: { start: number; end: number; rule: string }[]) => void;
}

interface Issue {
  rule: string;
  case?: string;
  message: string;
  quote: string;
  start: number;
  end: number;
}

const ruleNames = new Map(ruleCatalog.map(({ id, name }) => [id as string, name]));

const nameOf = (rule: string) => ruleNames.get(rule) ?? rule;

const groupsByRule = new Map<string, Map<string, string>>();

/** The word group a case belongs to, such as "AI writing" for a bad word. */
export const groupOf = (rule: string, key: string | undefined) => {
  if (key === undefined) {
    return undefined;
  }

  if (!groupsByRule.has(rule)) {
    groupsByRule.set(rule, new Map(casesOf(rule).flatMap(({ key: each, group }) => (group ? [[each, group] as [string, string]] : []))));
  }

  return groupsByRule.get(rule)?.get(key);
};

const issueKey = (issue: Issue) => `${issue.rule}@${issue.start}-${issue.end}`;

type Choice = { chosen: Set<string>; toggle: (keys: string[], on: boolean) => void };

const issueOf = (view: EditorView) => ({ diagnostic, from: start, to: end }: LocatedDiagnostic): Issue => {
  return {
    rule: diagnostic.data?.rule ?? String(diagnostic.code ?? ""),
    ...(diagnostic.data?.case === undefined ? {} : { case: diagnostic.data.case }),
    message: diagnostic.message,
    quote: view.state.sliceDoc(start, end),
    start,
    end,
  };
};

const byPosition = (one: Issue, other: Issue) => one.start - other.start;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

type CaseCounts = Map<string, number>;

const caseKey = (rule: string, key: string) => `${rule}::${key}`;

const countCases = (issues: Issue[]): CaseCounts =>
  issues.reduce((counts, issue) => (issue.case === undefined ? counts : counts.set(caseKey(issue.rule, issue.case), (counts.get(caseKey(issue.rule, issue.case)) ?? 0) + 1)), new Map<string, number>());

const IssueCard = ({ issue, showRule, handlers, cases, choice }: { issue: Issue; showRule: boolean; handlers: IssueHandlers; cases: CaseCounts; choice: Choice }) => {
  const group = groupOf(issue.rule, issue.case);
  const key = issueKey(issue);
  const label = [showRule ? nameOf(issue.rule) : null, group].filter(Boolean).join(" · ");
  return (
    <div className={`card issue${choice.chosen.has(key) ? " chosen" : ""}`}>
      <div className="row issue-head">
        <input type="checkbox" aria-label={`Choose “${issue.quote}” for a rewrite`} checked={choice.chosen.has(key)} onChange={(event) => choice.toggle([key], event.target.checked)} />
        <div className="clickable grow" onClick={() => handlers.onJump(issue.start, issue.end)}>
          <div className="issue-quote">“{issue.quote}”</div>
          {label && <div className="issue-rule">{label}</div>}
          <div className="small-text muted">{issue.message}</div>
        </div>
      </div>
      <div className="issue-actions">
      <button className="link" onClick={() => handlers.onRewriteChosen([{ start: issue.start, end: issue.end, rule: issue.rule }])} title="Rewrite only the flagged words">Rewrite</button>
      <button className="link" onClick={() => handlers.onIgnoreInstance(issue.rule, issue.start, issue.end)}>Ignore this one</button>
      {issue.case !== undefined && (cases.get(caseKey(issue.rule, issue.case)) ?? 0) > 1 && <button className="link" onClick={() => handlers.onApplyAll({ rule: issue.rule, case: issue.case }, `“${issue.case ?? ""}”`)}>Apply all “{issue.case}” ({cases.get(caseKey(issue.rule, issue.case))})</button>}
      {issue.case !== undefined && <button className="link" onClick={() => handlers.onIgnoreCase(issue.rule, issue.case ?? "")}>Ignore “{issue.case}” everywhere</button>}
      {group && <button className="link" onClick={() => handlers.onIgnoreGroup(issue.rule, group)} title={`Stop flagging every word in the “${group}” group. The other groups of ${nameOf(issue.rule)} stay on.`}>Ignore all “{group}”</button>}
      <button className="link" onClick={() => handlers.onDisableRule(issue.rule)} title="Turns off every case of this rule">Turn off all “{nameOf(issue.rule)}”</button>
      </div>
    </div>
  );
};

const Groups = ({ issues, handlers, cases, choice }: { issues: Issue[]; handlers: IssueHandlers; cases: CaseCounts; choice: Choice }) => {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const toggle = (rule: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(rule)) {
        next.add(rule);
      }

      return next;
    });
  return (
    <div className="list">
      {groupedByRule([...issues].sort(byPosition), nameOf).map(({ rule, issues: members }) => (
        <div key={rule} className="issue-group">
          <div className="row issue-group-head">
            <input type="checkbox" aria-label={`Choose every ${nameOf(rule)} issue`} checked={members.every((issue) => choice.chosen.has(issueKey(issue)))} onChange={(event) => choice.toggle(members.map(issueKey), event.target.checked)} />
            <button className="link grow group-toggle" aria-expanded={!collapsed.has(rule)} onClick={() => toggle(rule)}>
              {collapsed.has(rule) ? "▸" : "▾"} {nameOf(rule)} <span className="badge">{members.length}</span>
            </button>
            <button className="link" onClick={() => handlers.onApplyAll({ rule }, nameOf(rule))}>Apply all</button>
            <button className="link" onClick={() => handlers.onDisableRule(rule)}>Turn off</button>
          </div>
          {!collapsed.has(rule) && members.map((issue) => <IssueCard key={`${issue.start}-${issue.end}`} issue={issue} showRule={false} handlers={handlers} cases={cases} choice={choice} />)}
        </div>
      ))}
    </div>
  );
};

const emptyNote = (mode: IssueMode, total: number) =>
  total === 0 ? "No style issues found. Issues appear a few seconds after you stop typing." : mode === "inView" ? `Nothing in view. ${plural(total, "issue")} elsewhere; scroll or switch to By type.` : null;

export const StyleIssues = ({ diagnostics, view, visible, mode, onMode, handlers, ignoredCount, onRestore }: { diagnostics: LocatedDiagnostic[]; view: EditorView | null; visible: VisibleRange | null; mode: IssueMode; onMode: (mode: IssueMode) => void; handlers: IssueHandlers; ignoredCount: number; onRestore: () => void }) => {
  const issues = view ? diagnostics.map(issueOf(view)) : [];
  const shown = mode === "inView" ? (visible ? overlapping(issues, { start: visible.from, end: visible.to }).sort(byPosition) : []) : issues;
  const note = shown.length === 0 ? emptyNote(mode, issues.length) : null;
  const cases = countCases(issues);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const present = useMemo(() => new Map(issues.map((issue) => [issueKey(issue), issue])), [issues]);
  const chosen = new Set([...picked].filter((key) => present.has(key)));
  const choice: Choice = {
    chosen,
    toggle: (keys, on) => {
      const next = new Set(chosen);
      keys.forEach((key) => (on ? next.add(key) : next.delete(key)));
      setPicked(next);
    },
  };
  const rewriteChosen = () => {
    handlers.onRewriteChosen([...chosen].flatMap((key) => {
      const issue = present.get(key);
      return issue ? [{ start: issue.start, end: issue.end, rule: issue.rule }] : [];
    }));
    setPicked(new Set());
  };
  return (
    <div>
      <div className="segmented" role="radiogroup" aria-label="Show issues">
        <button role="radio" aria-checked={mode === "inView"} className={mode === "inView" ? "active" : ""} onClick={() => onMode("inView")}>In view</button>
        <button role="radio" aria-checked={mode === "byType"} className={mode === "byType" ? "active" : ""} onClick={() => onMode("byType")}>By type</button>
      </div>
      <div className="row chosen-bar">
        {chosen.size === 0 ? (
          <span className="small-text muted grow">Tick issues to rewrite several at once.</span>
        ) : (
          <>
            <span className="small-text grow">{plural(chosen.size, "issue")} chosen</span>
            <button className="small primary" onClick={rewriteChosen} title="Rewrite only the flagged words of each chosen issue">Rewrite chosen</button>
            <button className="small ghost" onClick={() => setPicked(new Set())}>Clear</button>
          </>
        )}
        {shown.length > 0 && <button className="link" onClick={() => choice.toggle(shown.map(issueKey), true)}>Choose all shown</button>}
      </div>
      {note && <div className="empty">{note}</div>}
      {shown.length > 0 && (mode === "inView" ? <div className="list">{shown.map((issue) => <IssueCard key={`${issue.rule}-${issue.start}`} issue={issue} showRule handlers={handlers} cases={cases} choice={choice} />)}</div> : <Groups issues={shown} handlers={handlers} cases={cases} choice={choice} />)}
      {ignoredCount > 0 && (
        <div className="small-text muted" style={{ marginTop: 8 }}>
          {plural(ignoredCount, "ignored instance")} in this document. <button className="link" onClick={onRestore}>Show them again</button>
        </div>
      )}
    </div>
  );
};
