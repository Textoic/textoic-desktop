import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { lintGutter, setDiagnostics, type Action, type Diagnostic } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type ChangeSet, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { issueHover, issueRuler } from "./issue-overlays";
import type { LspDiagnostic } from "./lsp-client";

export interface EditorDiagnostic {
  from: number;
  to: number;
  message: string;
  severity: "error" | "warning" | "info" | "hint";
  source: string;
  actions?: Action[];
}

export interface EditorHandle {
  view: EditorView;
}

interface EditorProps {
  docKey: string;
  initialText: string;
  onChange: (text: string, changes: ChangeSet) => void;
  onSelection?: (from: number, to: number) => void;
  diagnostics: EditorDiagnostic[];
  onReady?: (view: EditorView) => void;
  onVisible?: (visible: VisibleRange) => void;
  readOnly?: boolean;
}

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "16.5px", backgroundColor: "var(--paper)" },
  ".cm-scroller": { fontFamily: "var(--font-serif)", lineHeight: "1.75", padding: "0 0 40vh 0" },
  ".cm-content": { padding: "40px 48px", maxWidth: "76ch", caretColor: "var(--primary)" },
  ".cm-line": { padding: "0" },
  ".cm-gutters": { backgroundColor: "var(--paper)", border: "none", color: "var(--muted)" },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-lintRange-warning": { backgroundImage: "none", textDecoration: "underline wavy var(--warn) 1.5px", textUnderlineOffset: "4px" },
  ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--bad) 1.5px", textUnderlineOffset: "4px" },
  ".cm-lintRange-info": { backgroundImage: "none", textDecoration: "underline dotted var(--primary) 2px", textUnderlineOffset: "4px" },
  ".cm-tooltip": { backgroundColor: "var(--raised)", color: "var(--ink)", border: "1px solid var(--line)", borderRadius: "10px", boxShadow: "var(--shadow)", fontFamily: "var(--font-sans)", fontSize: "13px" },
  ".cm-tooltip-lint": { maxWidth: "420px" },
  ".cm-diagnosticAction": { backgroundColor: "var(--accent)", color: "var(--accent-ink)", border: "1px solid var(--line)", borderRadius: "6px", padding: "2px 10px", margin: "4px 6px 0 0", cursor: "pointer" },
  ".cm-diagnosticAction:hover": { backgroundColor: "var(--line)" },
});

export interface DiagnosticHandlers {
  onIgnoreCase?: (rule: string, key: string) => void;
  onDisableRule?: (rule: string) => void;
  onIgnoreInstance?: (rule: string, from: number, to: number) => void;
}

export interface VisibleRange {
  from: number;
  to: number;
}

const onScreen = (view: EditorView): VisibleRange => {
  const frame = view.scrollDOM.getBoundingClientRect();
  const top = Math.max(frame.top, 0) - view.documentTop;
  const bottom = Math.min(frame.bottom, window.innerHeight) - view.documentTop;
  if (bottom <= 0 || top >= view.contentHeight) {
    return { from: 0, to: 0 };
  }

  return {
    from: view.lineBlockAtHeight(Math.max(0, top)).from,
    to: view.lineBlockAtHeight(Math.min(bottom, view.contentHeight - 1)).to,
  };
};

const screenWatcher = (report: (visible: VisibleRange) => void) =>
  ViewPlugin.define((view) => {
    let frame = 0;
    const notify = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => report(onScreen(view)));
    };
    view.scrollDOM.addEventListener("scroll", notify, { passive: true });
    window.addEventListener("resize", notify);
    notify();
    return {
      update: (update: ViewUpdate) => {
        if (update.viewportChanged || update.geometryChanged || update.docChanged) {
          notify();
        }
      },
      destroy: () => {
        cancelAnimationFrame(frame);
        view.scrollDOM.removeEventListener("scroll", notify);
        window.removeEventListener("resize", notify);
      },
    };
  });

const severities: Record<number, EditorDiagnostic["severity"]> = { 1: "error", 2: "warning", 3: "info", 4: "hint" };

const settingActions = (diagnostic: LspDiagnostic, handlers: DiagnosticHandlers): Action[] => {
  const data = diagnostic.data;
  if (!data) {
    return [];
  }

  const ignore: Action[] =
    data.case !== undefined && handlers.onIgnoreCase
      ? [{ name: `Ignore "${data.case}"`, apply: () => handlers.onIgnoreCase?.(data.rule, data.case ?? "") }]
      : [];
  const disable: Action[] = handlers.onDisableRule ? [{ name: "Turn off rule", apply: () => handlers.onDisableRule?.(data.rule) }] : [];
  const once: Action[] = handlers.onIgnoreInstance ? [{ name: "Ignore this one", apply: (_view, from, to) => handlers.onIgnoreInstance?.(data.rule, from, to) }] : [];
  return [...once, ...ignore, ...disable];
};

/** A diagnostic placed in the editor text. `shift` is how far edits before it have moved it since the linter saw it. */
export interface LocatedDiagnostic {
  diagnostic: LspDiagnostic;
  from: number;
  to: number;
  shift: number;
}

export const locate = (view: EditorView | null, diagnostics: LspDiagnostic[]): LocatedDiagnostic[] => {
  if (!view) {
    return [];
  }

  const doc = view.state.doc;
  const offset = (position: { line: number; character: number }) => {
    const line = doc.line(Math.min(doc.lines, position.line + 1));
    return Math.min(line.to, line.from + position.character);
  };
  return diagnostics.map((diagnostic) => ({ diagnostic, from: offset(diagnostic.range.start), to: offset(diagnostic.range.end), shift: 0 }));
};

/** Move diagnostics through an edit; one the edit touched is dropped until the linter looks again. */
export const mapThrough = (located: LocatedDiagnostic[], changes: ChangeSet): LocatedDiagnostic[] =>
  located.flatMap((each) => {
    if (changes.touchesRange(each.from, each.to)) {
      return [];
    }

    const from = changes.mapPos(each.from, 1);
    return [{ ...each, from, to: changes.mapPos(each.to, -1), shift: each.shift + from - each.from }];
  });

export const toEditorDiagnostics = (located: LocatedDiagnostic[], handlers: DiagnosticHandlers = {}): EditorDiagnostic[] =>
  located.map(({ diagnostic, from, to, shift }) => ({
    from,
    to,
    message: `${diagnostic.message}${diagnostic.code ? `  [${diagnostic.code}]` : ""}`,
    severity: severities[diagnostic.severity ?? 2] ?? "warning",
    source: "style",
    actions: [
      ...(diagnostic.data?.fixes ?? []).slice(0, 4).map((fix) => ({
        name: fix.text === "" ? "Delete" : `Use "${fix.text}"`,
        apply: (editor: EditorView, _from: number, _to: number) => {
          editor.dispatch({ changes: { from: fix.range[0] + shift, to: fix.range[1] + shift, insert: fix.text } });
        },
      })),
      ...settingActions(diagnostic, handlers),
    ],
  }));

export const Editor = ({ docKey, initialText, onChange, onSelection, diagnostics, onReady, onVisible, readOnly }: EditorProps) => {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompartment = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSelectionRef = useRef(onSelection);
  const onVisibleRef = useRef(onVisible);
  onChangeRef.current = onChange;
  onSelectionRef.current = onSelection;
  onVisibleRef.current = onVisible;

  useEffect(() => {
    if (!host.current) {
      return;
    }

    const extensions: Extension[] = [
      lineNumbers(),
      history(),
      markdown(),
      syntaxHighlighting(defaultHighlightStyle),
      highlightSelectionMatches(),
      lintGutter(),
      issueHover,
      issueRuler,
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      placeholder("Paste or write your text here. Style issues appear a few seconds after you stop typing."),
      EditorView.lineWrapping,
      theme,
      readOnlyCompartment.current.of(EditorState.readOnly.of(readOnly ?? false)),
      screenWatcher((visible) => onVisibleRef.current?.(visible)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current(update.state.doc.toString(), update.changes);
        }

        if (update.selectionSet || update.docChanged) {
          const range = update.state.selection.main;
          onSelectionRef.current?.(range.from, range.to);
        }
      }),
    ];
    const view = new EditorView({ state: EditorState.create({ doc: initialText, extensions }), parent: host.current });
    viewRef.current = view;
    onReady?.(view);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }

    const length = view.state.doc.length;
    const mapped: Diagnostic[] = diagnostics
      .filter((diagnostic) => diagnostic.from <= length)
      .map((diagnostic) => ({ ...diagnostic, to: Math.min(diagnostic.to, length) }));
    view.dispatch(setDiagnostics(view.state, mapped));
  }, [diagnostics]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: readOnlyCompartment.current.reconfigure(EditorState.readOnly.of(readOnly ?? false)) });
  }, [readOnly]);

  return <div className="editor" ref={host} />;
};
