import { dialectNames, dialects, type RuleCategory } from "@textoic/enlint";
import { casesOf, ruleCatalog, type RuleInfo } from "@textoic/enlint/catalog";
import {
  autoLocale,
  ignoredCasesIn,
  presetOf,
  severityIn,
  severityInPreset,
  withIgnoredCase,
  withLocale,
  withoutIgnoredCase,
  hasOwnRules,
  resetToPreset,
  switchPreset,
  withSeverity,
  type Preset,
  type Severity,
  type TextoicConfig,
} from "@textoic/enlint-lsp/config";
import { useMemo, useState } from "react";

const severities: Severity[] = ["off", "hint", "info", "warn", "error"];

const CaseSearch = ({ rule, ignored, onIgnore }: { rule: string; ignored: string[]; onIgnore: (key: string) => void }) => {
  const [query, setQuery] = useState("");
  const cases = useMemo(() => casesOf(rule), [rule]);
  const matches = query.trim() === ""
    ? []
    : cases
        .filter(({ key, label }) => !ignored.includes(key) && `${key} ${label}`.toLowerCase().includes(query.trim().toLowerCase()))
        .slice(0, 12);
  return (
    <div className="case-search">
      <input type="search" placeholder={`Search ${cases.length} cases to ignore`} value={query} onChange={(event) => setQuery(event.target.value)} />
      {matches.map((match) => (
        <div key={match.key} className="row case-row">
          <span className="grow">
            {match.label} <span className="muted">→ {match.suggestions.join(", ")}</span>
          </span>
          <button className="small ghost" onClick={() => onIgnore(match.key)}>Ignore</button>
        </div>
      ))}
    </div>
  );
};

/** Word groups such as "AI writing", so a whole group can be ignored without turning off the rule. */
const GroupToggles = ({ rule, config, onChange }: { rule: string; config: TextoicConfig; onChange: (config: TextoicConfig) => void }) => {
  const groups = useMemo(() => {
    const byGroup = new Map<string, string[]>();
    casesOf(rule).forEach(({ key, group }) => group && byGroup.set(group, [...(byGroup.get(group) ?? []), key]));
    return [...byGroup];
  }, [rule]);
  if (groups.length === 0) {
    return null;
  }

  const ignored = new Set(ignoredCasesIn(config, rule));
  return (
    <div className="rule-groups">
      <div className="small-text muted">Word groups. Ignoring a group stops it being flagged; the other groups stay on.</div>
      {groups.map(([group, keys]) => {
        const off = keys.filter((key) => ignored.has(key)).length;
        return (
          <div key={group} className="row case-row">
            <span className="grow">{group} <span className="muted">· {keys.length} cases{off > 0 ? `, ${off} ignored` : ""}</span></span>
            {off < keys.length && <button className="small ghost" onClick={() => onChange(keys.reduce((next, key) => withIgnoredCase(next, rule, key), config))}>Ignore all</button>}
            {off > 0 && <button className="small ghost" onClick={() => onChange(keys.reduce((next, key) => withoutIgnoredCase(next, rule, key), config))}>Flag all again</button>}
          </div>
        );
      })}
    </div>
  );
};

const RuleRow = ({ rule, config, onChange }: { rule: RuleInfo; config: TextoicConfig; onChange: (config: TextoicConfig) => void }) => {
  const [open, setOpen] = useState(false);
  const configured = severityIn(config, rule.id);
  const ignored = ignoredCasesIn(config, rule.id);
  const fromPreset = severityInPreset(presetOf([config]), rule.id);
  return (
    <div className="rule">
      <div className="row">
        <button className="link grow" onClick={() => setOpen(!open)}>
          <strong>{rule.name}</strong> <span className="muted">{rule.summary}</span>
        </button>
        <select value={configured ?? "default"} onChange={(event) => onChange(event.target.value === "default" ? withoutRule(config, rule.id) : withSeverity(config, rule.id, event.target.value as Severity))}>
          <option value="default">preset ({fromPreset})</option>
          {severities.map((severity) => (
            <option key={severity} value={severity}>{severity}</option>
          ))}
        </select>
      </div>
      {open && (
        <div className="rule-details">
          <p>{rule.description}</p>
          <ul>
            {rule.examples.map((example) => (
              <li key={example.text}>
                “{example.text}”{example.suggestion ? <span className="muted"> → {example.suggestion}</span> : null}
              </li>
            ))}
          </ul>
          {rule.hasCases && (
            <>
              <GroupToggles rule={rule.id} config={config} onChange={onChange} />
              <div className="small-text muted">Ignored cases</div>
              <div className="row wrap ignored-chips">
                {ignored.length === 0 && <span className="small-text muted">None.</span>}
                {ignored.map((key) => (
                  <span key={key} className="chip">
                    {key} <button className="link" aria-label={`Stop ignoring ${key}`} onClick={() => onChange(withoutIgnoredCase(config, rule.id, key))}>×</button>
                  </span>
                ))}
              </div>
              <CaseSearch rule={rule.id} ignored={ignored} onIgnore={(key) => onChange(withIgnoredCase(config, rule.id, key))} />
            </>
          )}
        </div>
      )}
    </div>
  );
};

const withoutRule = (config: TextoicConfig, rule: string): TextoicConfig => {
  const { [rule]: _dropped, ...rules } = config.rules ?? {};
  return { ...config, rules };
};

const presets: { value: Preset; label: string; hint: string }[] = [
  { value: "human", label: "Human writing", hint: "For your own writing. Leaves out the rules aimed at AI mannerisms." },
  { value: "ai", label: "AI editing", hint: "Adds the rules that catch the habits of model-written text." },
];

const groups: { category: RuleCategory; label: string }[] = [
  { category: "structure", label: "Sentence structure" },
  { category: "words", label: "Words and phrases" },
];

const PresetPicker = ({ config, onChange }: { config: TextoicConfig; onChange: (config: TextoicConfig) => void }) => {
  const current = presetOf([config]);
  const shown = current === "recommended" ? "human" : current;
  const chosen = presets.find(({ value }) => value === shown);
  return (
    <div className="field grow">
      <label>Preset</label>
      <select value={shown} onChange={(event) => onChange(switchPreset(config, event.target.value as Preset))}>
        {presets.map(({ value, label }) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
      {chosen && <div className="small-text muted">{chosen.hint} Each preset keeps its own rule choices.</div>}
      <div className="row">
        <button
          className="small ghost"
          disabled={!hasOwnRules(config)}
          onClick={() => onChange(resetToPreset(config))}
          title="Drop every rule level and ignored case you set under this preset"
        >
          Reset {chosen?.label ?? "this preset"} to its defaults
        </button>
      </div>
    </div>
  );
};

const dialectName = (locale: string) => dialectNames[locale as keyof typeof dialectNames] ?? locale;

const DialectPicker = ({ config, detected, onChange }: { config: TextoicConfig; detected?: string; onChange: (config: TextoicConfig) => void }) => {
  const current = config.locale ?? autoLocale;
  return (
    <div className="field grow">
      <label>Dialect for “Mixed dialects”</label>
      <select value={current} onChange={(event) => onChange(withLocale(config, event.target.value))}>
        <option value={autoLocale}>Detect from the text</option>
        {dialects.map((locale) => (
          <option key={locale} value={locale}>{dialectName(locale)}</option>
        ))}
      </select>
      {current === autoLocale && (
        <div className="small-text muted">
          {detected ? <span className="tag">Detected: {dialectName(detected)}</span> : "Picks the dialect that gives the fewest mixed-dialect issues."}
        </div>
      )}
    </div>
  );
};

export const RulesEditor = ({ config, detectedLocale, onChange }: { config: TextoicConfig; detectedLocale?: string; onChange: (config: TextoicConfig) => void }) => (
  <div className="rules-settings">
    <div className="row">
      <PresetPicker config={config} onChange={onChange} />
      <DialectPicker config={config} detected={detectedLocale} onChange={onChange} />
    </div>
    <div className="rules-editor">
      {groups.map(({ category, label }) => (
        <section key={category} className="rule-group">
          <h4>{label}</h4>
          {ruleCatalog
            .filter((rule) => rule.category === category)
            .map((rule) => (
              <RuleRow key={rule.id} rule={rule} config={config} onChange={onChange} />
            ))}
        </section>
      ))}
    </div>
  </div>
);
