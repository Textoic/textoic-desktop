import type { CostEstimate, Document, FactCheckRun, FactFinding, Job, Rewrite, Session, TemplateKind, TemplateSettings } from "@textoic/core/types";
import { EditorView } from "@codemirror/view";
import { withIgnoredCase, withSeverity, type TextoicConfig } from "@textoic/enlint-lsp/config";
import { casesOf } from "@textoic/enlint/catalog";
import { instanceOf, withInstance } from "@textoic/enlint-lsp/issues";
import { StyleIssues, type IssueMode } from "./components/StyleIssues";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, formatUsd, subscribeJobs, type RedactedSettings } from "./api";
import { OpenFileDialog } from "./components/OpenFileDialog";
import type { ApplyAllMode, Scope } from "@textoic/enlint-lsp/fixes";
import { ApplyAllDialog, ConfirmDialog, CostDialog, NewSessionDialog, RewriteAllDialog, RewriteDialog, SettingsDialog, type ApplyAllRequest } from "./components/Dialogs";
import { JobsBar } from "./components/JobsBar";
import { AuditPanel, ContextPanel, FactCheckHistory, IssuesPanel, ResearchPanel } from "./components/Panels";
import { Sidebar } from "./components/Sidebar";
import type { ChangeSet } from "@codemirror/state";
import { Editor, locate, mapThrough, toEditorDiagnostics, type LocatedDiagnostic, type VisibleRange } from "./editor";
import { LspClient, type LintStats, type LspDiagnostic } from "./lsp-client";

type Tab = "issues" | "context" | "research" | "audit" | "session";

type PendingApplyAll = ApplyAllRequest & { scope: Scope };

const REWRITE_ACTIONS = new Set(["lint.rewrite", "lint.rewriteAll"]);

const matchesScope = (scope: Scope) => (diagnostic: LspDiagnostic) =>
  (scope.rule === undefined || (diagnostic.data?.rule ?? String(diagnostic.code ?? "")) === scope.rule) && (scope.case === undefined || diagnostic.data?.case === scope.case);

const countsIn = (diagnostics: LspDiagnostic[], scope: Scope) => {
  const matching = diagnostics.filter(matchesScope(scope));
  return { total: matching.length, fixable: matching.filter(({ data }) => (data?.fixes ?? []).length > 0).length };
};

const plural = (count: number, word: string, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

type PendingAction = { action: string; params: Record<string, unknown>; title: string; estimate: CostEstimate | null; error: string | null };

const uriFor = (sessionId: string, documentId: string) => `textoic://${sessionId}/${documentId}.md`;

/** "Documents/notes/draft.md" for a file under the Documents folder. */
const shortPath = (file: NonNullable<Document["file"]>) => {
  const label = file.root.split(/[\\/]/).filter(Boolean).pop() ?? file.root;
  return `${label}/${file.path.slice(file.root.length).replace(/^[\\/]+/, "").replace(/\\/g, "/")}`;
};

/** A save the server refused because the linked file changed on disk. */
type FileConflict = { documentId: string; content: string; message: string };

export const App = () => {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [activeDocumentId, setActiveDocumentId] = useState<string | null>(null);
  const [settings, setSettings] = useState<RedactedSettings | null>(null);
  const [rules, setRules] = useState<{ rules: string[]; ruleDefaults: Record<string, boolean>; promptMaxChars: number }>({ rules: [], ruleDefaults: {}, promptMaxChars: 2000 });
  const [tab, setTab] = useState<Tab>("issues");
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [lspState, setLspState] = useState("connecting");
  const [lspDiagnostics, setLspDiagnostics] = useState<Record<string, LspDiagnostic[]>>({});
  const [stats, setStats] = useState<LintStats | null>(null);
  const [findings, setFindings] = useState<FactFinding[]>([]);
  const [selection, setSelection] = useState<[number, number]>([0, 0]);
  const [dialog, setDialog] = useState<"new" | "settings" | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [rewrite, setRewrite] = useState<(Rewrite & { jobId: string; documentId: string }) | null>(null);
  const [rewriteAll, setRewriteAll] = useState<{ rewrites: Rewrite[]; jobId: string; documentId: string; title: string } | null>(null);
  const [mountCount, setMountCount] = useState(0);
  const [confirmResearch, setConfirmResearch] = useState(false);
  const [auditVersion, setAuditVersion] = useState(0);
  const [editorKey, setEditorKey] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [openFileTarget, setOpenFileTarget] = useState<"new-session" | "this-session" | null>(null);
  const [conflict, setConflict] = useState<FileConflict | null>(null);
  const [applyAll, setApplyAll] = useState<PendingApplyAll | null>(null);
  /** The linter's issues placed in the editor text, moved along as you type. */
  const [located, setLocated] = useState<LocatedDiagnostic[]>([]);
  const viewRef = useRef<EditorView | null>(null);
  const lspRef = useRef<LspClient | null>(null);
  const dirty = useRef<{ documentId: string; content: string } | null>(null);
  const saveTimer = useRef<number | null>(null);
  /** True while Textoic itself puts server text into the editor, so the change is not saved back as a human edit. */
  const applyingServerText = useRef(false);

  /** Read by callbacks that outlive a render, such as the job subscription. */
  const activeIdRef = useRef(activeDocumentId);
  activeIdRef.current = activeDocumentId;
  const activeDocument = useMemo(() => documents.find((document) => document.id === activeDocumentId) ?? null, [documents, activeDocumentId]);
  const uri = session && activeDocument ? uriFor(session.id, activeDocument.id) : null;

  const loadSessions = useCallback(async () => {
    const result = await api.sessions();
    setSessions(result.sessions);
    return result.sessions;
  }, []);

  const loadSettings = useCallback(async () => {
    const result = await api.settings();
    setSettings(result.settings);
    setRules({ rules: result.rules, ruleDefaults: result.ruleDefaults, promptMaxChars: result.promptMaxChars });
  }, []);

  const openSession = useCallback(async (sessionId: string, preferDocumentId?: string) => {
    const result = await api.session(sessionId);
    setSession(result.session);
    setDocuments(result.documents);
    const wanted = preferDocumentId ?? result.session.activeDocumentId ?? result.documents[0]?.id ?? null;
    setActiveDocumentId(wanted);
    setMountCount((count) => count + 1);
    setFindings([]);
  }, []);

  const refreshDocuments = useCallback(async (sessionId: string) => {
    const result = await api.session(sessionId);
    setSession(result.session);
    setDocuments(result.documents);
    return result;
  }, []);

  useEffect(() => {
    void loadSettings();
    void loadSessions().then((all) => {
      const first = all.find((one) => !one.archived);
      if (first) {
        void openSession(first.id);
      }
    });
  }, [loadSessions, loadSettings, openSession]);

  useEffect(() => {
    const client = new LspClient({
      onDiagnostics: (docUri, _version, diagnostics) => setLspDiagnostics((current) => ({ ...current, [docUri]: diagnostics })),
      onStats: (received) => setStats(received),
      onState: setLspState,
      onError: (message) => setNotice(`Linter error: ${message}`),
    });
    lspRef.current = client;
    return () => client.dispose();
  }, []);

  useEffect(() => {
    if (!uri || !activeDocument) {
      setLocated([]);
      return;
    }

    void lspRef.current?.openDocument(uri, activeDocument.content);
    setEditorKey(`${activeDocument.id}:${mountCount}`);
    return () => {
      lspRef.current?.closeDocument(uri);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, activeDocument?.id, mountCount]);

  const updateLint = useCallback(
    async (edit: (config: TextoicConfig) => TextoicConfig) => {
      if (!settings) {
        return;
      }

      const result = await api.updateSettings({ lint: edit(settings.lint) });
      setSettings(result.settings);
    },
    [settings],
  );

  const ignoreInstance = useCallback(
    async (rule: string, from: number, to: number) => {
      const text = viewRef.current?.state.doc.toString();
      if (!settings || !uri || text === undefined) {
        return;
      }

      const instance = instanceOf(text, { id: rule, start: from, end: to });
      const current = settings.ignoredInstances[uri] ?? [];
      const result = await api.updateSettings({ ignoredInstances: { ...settings.ignoredInstances, [uri]: withInstance(current, instance) } });
      setSettings(result.settings);
    },
    [settings, uri],
  );

  const restoreInstances = async () => {
    if (!settings || !uri) {
      return;
    }

    const result = await api.updateSettings({ ignoredInstances: { ...settings.ignoredInstances, [uri]: [] } });
    setSettings(result.settings);
  };

  const [issueMode, setIssueMode] = useState<IssueMode>(() => (localStorage.getItem("textoic.issueMode") === "byType" ? "byType" : "inView"));
  const [panelOpen, setPanelOpen] = useState(() => localStorage.getItem("textoic.panelOpen") !== "false");
  const [visible, setVisible] = useState<VisibleRange | null>(null);
  const chooseIssueMode = (mode: IssueMode) => {
    localStorage.setItem("textoic.issueMode", mode);
    setIssueMode(mode);
  };
  const togglePanel = () => {
    localStorage.setItem("textoic.panelOpen", String(!panelOpen));
    setPanelOpen(!panelOpen);
  };

  const diagnosticHandlers = useMemo(
    () => ({
      onIgnoreCase: (rule: string, key: string) => void updateLint((config) => withIgnoredCase(config, rule, key)),
      onIgnoreGroup: (rule: string, group: string) =>
        void updateLint((config) => casesOf(rule).filter((each) => each.group === group).reduce((next, each) => withIgnoredCase(next, rule, each.key), config)),
      onDisableRule: (rule: string) => void updateLint((config) => withSeverity(config, rule, "off")),
      onIgnoreInstance: (rule: string, from: number, to: number) => void ignoreInstance(rule, from, to),
    }),
    [updateLint, ignoreInstance],
  );

  useEffect(() => {
    if (!uri) {
      return;
    }

    setLocated(locate(viewRef.current, lspDiagnostics[uri] ?? []));
  }, [lspDiagnostics, uri, editorKey]);

  const editorDiagnostics = useMemo(() => toEditorDiagnostics(located, diagnosticHandlers), [located, diagnosticHandlers]);

  /** Put the server's copy of a document into the open editor as one edit, keeping the scroll position and undo history. */
  const showServerText = (updated: Document) => {
    setDocuments((current) => current.map((document) => (document.id === updated.id ? updated : document)));
    const view = viewRef.current;
    if (!view || updated.id !== activeIdRef.current) {
      return;
    }

    const shown = view.state.doc.toString();
    const next = updated.content;
    if (shown === next) {
      return;
    }

    let prefix = 0;
    while (prefix < shown.length && prefix < next.length && shown[prefix] === next[prefix]) {
      prefix += 1;
    }

    let suffix = 0;
    while (suffix < shown.length - prefix && suffix < next.length - prefix && shown[shown.length - 1 - suffix] === next[next.length - 1 - suffix]) {
      suffix += 1;
    }

    applyingServerText.current = true;
    try {
      view.dispatch({ changes: { from: prefix, to: shown.length - suffix, insert: next.slice(prefix, next.length - suffix) }, userEvent: "input.server" });
    } finally {
      applyingServerText.current = false;
    }
  };

  const flushSave = useCallback(async () => {
    const change = dirty.current;
    if (!change || !session) {
      return;
    }

    dirty.current = null;
    try {
      const result = await api.saveDocument(session.id, change.documentId, { content: change.content });
      setDocuments((current) => current.map((document) => (document.id === result.document.id ? { ...result.document, content: dirty.current?.documentId === document.id ? document.content : result.document.content } : document)));
      setAuditVersion((version) => version + 1);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "file-changed") {
        setConflict({ documentId: change.documentId, content: change.content, message: cause.message });
      } else {
        setNotice(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }, [session]);

  const dropPendingSave = (documentId: string) => {
    if (dirty.current?.documentId === documentId) {
      dirty.current = null;
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
      }
    }
  };

  const overwriteFile = async (pending: FileConflict) => {
    if (!session) {
      return;
    }

    const content = dirty.current?.documentId === pending.documentId ? dirty.current.content : pending.content;
    dropPendingSave(pending.documentId);
    try {
      const result = await api.saveDocument(session.id, pending.documentId, { content, overwriteFile: true });
      setDocuments((current) => current.map((document) => (document.id === result.document.id ? result.document : document)));
      setConflict(null);
      setAuditVersion((version) => version + 1);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const reloadFromDisk = async (documentId: string) => {
    if (!session) {
      return;
    }

    dropPendingSave(documentId);
    try {
      const result = await api.reloadDocument(session.id, documentId);
      showServerText(result.document);
      setConflict((current) => (current?.documentId === documentId ? null : current));
      setAuditVersion((version) => version + 1);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const openLocalFile = async (path: string) => {
    await flushSave();
    const result = await api.openFile(path, openFileTarget === "this-session" ? session?.id : undefined);
    setOpenFileTarget(null);
    await loadSessions();
    await openSession(result.session.id, result.document.id);
  };

  const onEditorChange = useCallback(
    (text: string, changes: ChangeSet) => {
      if (!uri || !activeDocument) {
        return;
      }

      setLocated((current) => mapThrough(current, changes));
      lspRef.current?.changeDocument(uri, text);
      if (applyingServerText.current) {
        return;
      }

      dirty.current = { documentId: activeDocument.id, content: text };
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
      }

      saveTimer.current = window.setTimeout(() => void flushSave(), 1500);
    },
    [uri, activeDocument, flushSave],
  );

  useEffect(() => {
    if (!session) {
      return;
    }

    return subscribeJobs(session.id, (job) => {
      setJobs((current) => {
        const previous = current[job.id];
        const finishedNow = job.status === "done" && previous?.status !== "done";
        if (finishedNow) {
          void onJobDone(job);
        }

        return { ...current, [job.id]: job };
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id]);

  const onJobDone = async (job: Job) => {
    if (!session) {
      return;
    }

    const result = (job.result ?? {}) as Record<string, unknown>;
    setAuditVersion((version) => version + 1);
    if (job.action === "lint.rewrite" && result.rewrite) {
      const proposed = result.rewrite as Rewrite & { documentId: string };
      setRewrite({ ...proposed, jobId: job.id });
    } else if ((job.action === "lint.rewriteAll" || job.action === "lint.rewriteIssues") && result.rewriteAll) {
      const proposed = result.rewriteAll as { rewrites: Rewrite[]; documentId: string };
      setRewriteAll({ rewrites: proposed.rewrites, documentId: proposed.documentId, jobId: job.id, title: job.action === "lint.rewriteIssues" ? "Rewrite chosen issues" : "Rewrite all issues" });
    } else if (job.action === "factcheck.run" && Array.isArray(result.findings)) {
      setFindings(result.findings as FactFinding[]);
      setTab("issues");
    } else if (job.action === "context.explore" && typeof result.brief === "string") {
      setNotice(`Brief ready (${result.cached ? "cached" : `${result.steps} steps`}): ${(result.brief as string).slice(0, 300)}…`);
    }

    const changed = Array.isArray(result.documentIds) ? (result.documentIds as string[]) : [];
    if (changed.length > 0) {
      await flushSave();
    }

    const refreshed = await refreshDocuments(session.id);
    if (changed.length > 0) {
      const shown = refreshed.documents.find((document) => document.id === activeIdRef.current && changed.includes(document.id));
      if (shown) {
        showServerText(shown);
      } else {
        setActiveDocumentId(changed[changed.length - 1]);
      }
    }

    void refreshed;
    void loadSessions();
  };

  const startAction = async (action: string, params: Record<string, unknown>, title: string) => {
    if (!session) {
      return;
    }

    await flushSave();
    setPending({ action, params, title, estimate: null, error: null });
    try {
      const result = await api.estimate(session.id, action, params);
      setPending((current) => (current && current.action === action ? { ...current, estimate: result.estimate } : current));
    } catch (cause) {
      setPending((current) => (current && current.action === action ? { ...current, error: cause instanceof Error ? cause.message : String(cause) } : current));
    }
  };

  const toggleGuidelines = async (on: boolean) => {
    if (!session || !pending) {
      return;
    }

    const { action } = pending;
    const params = { ...pending.params, guidelines: on };
    setPending({ ...pending, params, estimate: null, error: null });
    try {
      const result = await api.estimate(session.id, action, params);
      setPending((current) => (current && current.action === action ? { ...current, estimate: result.estimate } : current));
    } catch (cause) {
      setPending((current) => (current && current.action === action ? { ...current, error: cause instanceof Error ? cause.message : String(cause) } : current));
    }
  };

  const confirmAction = async () => {
    if (!session || !pending) {
      return;
    }

    try {
      const result = await api.run(session.id, pending.action, pending.params);
      setJobs((current) => ({ ...current, [result.job.id]: result.job }));
      setPending(null);
    } catch (cause) {
      setPending({ ...pending, error: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const createSession = async (input: { title?: string; template: TemplateKind; templateSettings?: TemplateSettings; initialContent?: string }) => {
    const created = await api.createSession(input);
    setDialog(null);
    await loadSessions();
    await openSession(created.session.id);
    if (input.template === "tweet" || input.template === "article") {
      const settingsOf = input.templateSettings as { prompt: string; minWords?: number; maxWords?: number };
      void startAction(
        input.template === "tweet" ? "generate.tweet" : "generate.article",
        { prompt: settingsOf.prompt, minWords: settingsOf.minWords, maxWords: settingsOf.maxWords, documentId: created.documents[0]?.id },
        input.template === "tweet" ? "Generate tweet" : "Generate article",
      );
    }
  };

  const regenerate = () => {
    if (!session || !activeDocument) {
      return;
    }

    const settingsOf = session.templateSettings as { prompt?: string; minWords?: number; maxWords?: number } | undefined;
    const prompt = window.prompt("Prompt for the model (max 2000 characters):", settingsOf?.prompt ?? "");
    if (!prompt) {
      return;
    }

    if (session.template === "article") {
      void startAction("generate.article", { prompt, minWords: settingsOf?.minWords, maxWords: settingsOf?.maxWords, documentId: activeDocument.id }, "Generate article");
    } else {
      void startAction("generate.tweet", { prompt, documentId: activeDocument.id }, "Generate tweet");
    }
  };

  const factCheck = async () => {
    if (!session || !activeDocument) {
      return;
    }

    const research = await api.research(session.id);
    if (!research.hasResearch) {
      setConfirmResearch(true);
      return;
    }

    void startAction("factcheck.run", { documentId: activeDocument.id }, "Fact-check document");
  };

  const jumpTo = (from: number, to: number) => {
    const view = viewRef.current;
    if (!view) {
      return;
    }

    const length = view.state.doc.length;
    view.dispatch({ selection: { anchor: Math.min(from, length), head: Math.min(to, length) }, effects: EditorView.scrollIntoView(Math.min(from, length), { y: "center" }) });
    view.focus();
  };

  const exportDocument = (format: "markdown" | "text") => {
    if (session && activeDocument) {
      window.open(api.exportUrl(session.id, activeDocument.id, format), "_blank");
    }
  };

  const copyDocument = async () => {
    const text = viewRef.current?.state.doc.toString() ?? activeDocument?.content ?? "";
    await navigator.clipboard.writeText(text);
    setNotice("Copied to clipboard.");
  };

  const addDocument = async () => {
    if (!session) {
      return;
    }

    const created = await api.createDocument(session.id, { title: `Document ${documents.length + 1}`, content: "" });
    await refreshDocuments(session.id);
    setActiveDocumentId(created.document.id);
  };

  const uploadDocuments = async (files: FileList | null) => {
    if (!session || !files || files.length === 0) {
      return;
    }

    try {
      const result = await api.uploadDocuments(session.id, [...files]);
      await refreshDocuments(session.id);
      setActiveDocumentId(result.documents[result.documents.length - 1]?.id ?? null);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const renameDocument = async (title: string) => {
    if (!session || !activeDocument || title.trim() === "" || title === activeDocument.title) {
      return;
    }

    await api.saveDocument(session.id, activeDocument.id, { title });
    await refreshDocuments(session.id);
  };

  const deleteDocument = async () => {
    const question = activeDocument?.file
      ? `Remove "${activeDocument.title}" from Textoic? The file stays on disk.`
      : `Delete "${activeDocument?.title}"?`;
    if (!session || !activeDocument || !window.confirm(question)) {
      return;
    }

    await api.deleteDocument(session.id, activeDocument.id);
    const refreshed = await refreshDocuments(session.id);
    setActiveDocumentId(refreshed.documents[0]?.id ?? null);
  };

  const applyRewrite = async () => {
    if (!session || !rewrite) {
      return;
    }

    await flushSave();
    const result = await api.applyRewrite(session.id, rewrite.documentId, rewrite.jobId);
    setRewrite(null);
    showServerText(result.document);
    setAuditVersion((version) => version + 1);
  };

  const applyRewriteAll = async (indexes: number[]) => {
    if (!session || !rewriteAll) {
      return;
    }

    await flushSave();
    const result = await api.applyRewriteAll(session.id, rewriteAll.documentId, rewriteAll.jobId, indexes);
    setRewriteAll(null);
    showServerText(result.document);
    setAuditVersion((version) => version + 1);
  };

  const askApplyAll = (scope: Scope, label: string) => setApplyAll({ scope, label, ...countsIn((uri && lspDiagnostics[uri]) || [], scope) });

  const applyFixes = async (scope: Scope) => {
    const view = viewRef.current;
    const client = lspRef.current;
    if (!view || !client || !uri) {
      return 0;
    }

    const { edits } = await client.fixAll(uri, scope);
    const offsetOf = ({ line, character }: { line: number; character: number }) => Math.min(view.state.doc.line(line + 1).to, view.state.doc.line(line + 1).from + character);
    view.dispatch({ changes: edits.map(({ range, newText }) => ({ from: offsetOf(range.start), to: offsetOf(range.end), insert: newText })), userEvent: "input.applyAll" });
    return edits.length;
  };

  const runApplyAll = async ({ scope, label, total, fixable }: PendingApplyAll, mode: ApplyAllMode) => {
    setApplyAll(null);
    try {
      const fixed = await applyFixes(scope);
      setNotice(`Applied ${plural(fixed, "fix", "fixes")} for ${label}.`);
      if (mode === "fixesAndRewrites" && total > fixable && activeDocument) {
        await startAction("lint.rewriteAll", { documentId: activeDocument.id, scope }, `Rewrite the rest of ${label} with AI`);
      }
    } catch (cause) {
      setNotice(`Apply all failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  const startRewriteAll = () => askApplyAll({}, "this document");

  const activeJobs = Object.values(jobs).filter((job) => job.sessionId === session?.id);
  const lastCost = activeJobs.filter((job) => job.status === "done").sort((one, other) => (other.finishedAt ?? "").localeCompare(one.finishedAt ?? ""))[0];
  const hasSelection = selection[0] !== selection[1];

  return (
    <div className={panelOpen ? "app" : "app panel-closed"}>
      <Sidebar sessions={sessions} activeId={session?.id ?? null} onSelect={(id) => void flushSave().then(() => openSession(id))} onNew={() => setDialog("new")} onOpenFile={() => setOpenFileTarget("new-session")} onSettings={() => setDialog("settings")} lspState={lspState} provider={settings ? `${settings.provider} · ${settings.model || "no model"}` : ""} />

      <main className="main">
        {session ? (
          <>
            <div className="toolbar">
              <div className="doc-tabs">
                {documents.map((document) => (
                  <span key={document.id} className={`doc-tab${document.id === activeDocumentId ? " active" : ""}`} onClick={() => void flushSave().then(() => setActiveDocumentId(document.id))}>{document.title}</span>
                ))}
              </div>
              <button className="small ghost" onClick={() => void addDocument()} title="New document in this session" aria-label="New document">+</button>
              <label className="button small ghost" title="Upload .txt, .md, .docx or .html as a new document">Upload<input type="file" multiple hidden onChange={(event) => void uploadDocuments(event.target.files)} /></label>
              <button className="small ghost" onClick={() => setOpenFileTarget("this-session")} title="Open a .md or .txt file from disk in this session and edit it in place">Open file</button>
              <span className="grow" />
              {(session.template === "tweet" || session.template === "article") && activeDocument && <button className="small" onClick={regenerate}>Generate…</button>}
              {activeDocument && <button className="small" onClick={() => void startAction("lint.rewrite", { documentId: activeDocument.id, start: selection[0], end: selection[1] }, hasSelection ? "Rewrite selection with AI" : "Rewrite paragraph with AI")}>{hasSelection ? "Rewrite selection" : "Rewrite ¶"}</button>}
              {activeDocument && <button className="small" onClick={startRewriteAll} title="Apply every exact fix, and optionally rewrite the rest with AI">Apply all…</button>}
              {activeDocument && <button className="small" onClick={() => void factCheck()}>Fact-check</button>}
              {activeDocument && <button className="small" onClick={() => void lspRef.current?.relint(uri ?? "")}>Re-lint</button>}
              {!panelOpen && <button className="small" aria-expanded={false} aria-controls="side-panel" onClick={togglePanel} title="Show the issues panel">Issues ({editorDiagnostics.length}) ▸</button>}
            </div>
            {activeDocument && (
              <div className="toolbar doc-bar">
                <input className="title-input grow" type="text" defaultValue={activeDocument.title} key={activeDocument.id} onBlur={(event) => void renameDocument(event.target.value)} />
                {activeDocument.file && (
                  <>
                    <span className="small-text muted file-path" title={`Every change is written to ${activeDocument.file.path}`}>↔ {shortPath(activeDocument.file)}</span>
                    <button className="small ghost" onClick={() => void reloadFromDisk(activeDocument.id)} title="Replace the text with the file as it is on disk now">Reload from disk</button>
                  </>
                )}
                <span className="small-text muted">{activeDocument.wordCount} words</span>
                <button className="small ghost" onClick={() => exportDocument("markdown")} title="Download as Markdown">.md</button>
                <button className="small ghost" onClick={() => exportDocument("text")} title="Download as plain text">.txt</button>
                <button className="small ghost" onClick={() => void copyDocument()}>Copy</button>
                <button className="small ghost" onClick={() => void deleteDocument()}>{activeDocument.file ? "Remove" : "Delete"}</button>
              </div>
            )}
            {conflict && conflict.documentId === activeDocument?.id && (
              <div className="file-conflict" role="alert">
                <span className="grow">{conflict.message} Your edits since then are not saved yet.</span>
                <button className="small primary" onClick={() => void overwriteFile(conflict)}>Overwrite the file</button>
                <button className="small ghost" onClick={() => void reloadFromDisk(conflict.documentId)}>Reload from disk (drop my edits)</button>
              </div>
            )}
            <div className="editor-wrap">
              {activeDocument ? (
                <Editor key={editorKey} docKey={editorKey} initialText={activeDocument.content} onChange={onEditorChange} onSelection={(from, to) => setSelection([from, to])} diagnostics={editorDiagnostics} onVisible={setVisible} onReady={(view) => { viewRef.current = view; setLocated(locate(view, (uri && lspDiagnostics[uri]) || [])); }} />
              ) : (
                <div className="empty" style={{ paddingTop: 80 }}>
                  No document. Add one with +.
                </div>
              )}
            </div>
            <div className="statusbar">
              <span>{editorDiagnostics.length} style issue{editorDiagnostics.length === 1 ? "" : "s"}</span>
              {stats && stats.uri === uri && <span>re-parsed {stats.parsedBlocks}/{stats.parsedBlocks + stats.reusedBlocks} blocks in {stats.durationMs} ms</span>}
              <span>linter: {lspState}</span>
              {settings && <span>{settings.provider} · {settings.model || "no model set"}</span>}
              {lastCost && <span>last action: {formatUsd(lastCost.spentUsd)}</span>}
              {notice && <span className="grow" style={{ textAlign: "right", cursor: "pointer" }} onClick={() => setNotice(null)}>{notice}</span>}
            </div>
          </>
        ) : (
          <div className="empty" style={{ paddingTop: 120 }}>Paste a draft or open a file to start. Textoic lints it as you type.</div>
        )}
      </main>

      <aside id="side-panel" className="panel" hidden={!panelOpen}>
        <div className="panel-head">
          <div className="tabs">
            {(["issues", "context", "research", "audit", "session"] as Tab[]).map((one) => (
              <span key={one} className={`tab${tab === one ? " active" : ""}`} onClick={() => setTab(one)}>{one === "issues" ? `Issues${editorDiagnostics.length ? ` (${editorDiagnostics.length})` : ""}` : one[0].toUpperCase() + one.slice(1)}</span>
            ))}
          </div>
          <button className="icon-button" aria-expanded={true} aria-controls="side-panel" onClick={togglePanel} title="Hide the panel" aria-label="Hide the panel">−</button>
        </div>
        <div className="panel-body">
          {session && tab === "issues" && (
            <>
              <IssuesPanel
                diagnostics={editorDiagnostics}
                findings={findings}
                styleIssues={
                  <StyleIssues
                    diagnostics={located}
                    view={viewRef.current}
                    visible={visible}
                    mode={issueMode}
                    onMode={chooseIssueMode}
                    handlers={{
                      onJump: jumpTo,
                      onRewriteChosen: (issues) => activeDocument && issues.length > 0 && void startAction("lint.rewriteIssues", { documentId: activeDocument.id, issues }, issues.length === 1 ? "Rewrite the flagged words with AI" : `Rewrite ${issues.length} chosen issues with AI`),
                      onIgnoreInstance: (rule, from, to) => void ignoreInstance(rule, from, to),
                      onIgnoreCase: diagnosticHandlers.onIgnoreCase,
                      onIgnoreGroup: diagnosticHandlers.onIgnoreGroup,
                      onDisableRule: diagnosticHandlers.onDisableRule,
                      onApplyAll: askApplyAll,
                    }}
                    ignoredCount={(uri && settings?.ignoredInstances[uri]?.length) || 0}
                    onRestore={() => void restoreInstances()}
                  />
                }
                onJump={jumpTo}
                hasSelection={hasSelection} onRewrite={() => activeDocument && void startAction("lint.rewrite", { documentId: activeDocument.id, start: selection[0], end: selection[1] }, "Rewrite with AI")} onApplyAll={startRewriteAll} onFactCheck={() => void factCheck()} />
              <FactCheckHistory session={session} version={auditVersion} onSelect={(run: FactCheckRun) => setFindings(run.findings)} />
            </>
          )}
          {session && tab === "context" && (
            <ContextPanel session={session} sessions={sessions} onChanged={() => void refreshDocuments(session.id).then(() => setAuditVersion((version) => version + 1))} onDigest={() => void startAction("context.digest", {}, "Digest context items")} onExplore={() => { const task = window.prompt("What is the brief for? Describe the writing task:"); if (task) void startAction("context.explore", { task }, "Explore context"); }} />
          )}
          {session && tab === "research" && settings && (
            <ResearchPanel session={session} document={activeDocument} defaults={settings.research} onRun={(params) => void startAction("research.run", params, "Deep research")} />
          )}
          {session && tab === "audit" && <AuditPanel session={session} version={auditVersion} />}
          {session && tab === "session" && (
            <div>
              <div className="panel-section">
                <h3>Session</h3>
                <div className="field"><label>Title</label><input type="text" defaultValue={session.title} key={session.id} onBlur={(event) => void api.updateSession(session.id, { title: event.target.value }).then(() => loadSessions()).then(() => refreshDocuments(session.id))} /></div>
                <div className="small-text muted">Template: {session.template}. Created {new Date(session.createdAt).toLocaleString()}.</div>
                {session.templateSettings && "prompt" in session.templateSettings && <p className="small-text">Prompt: {session.templateSettings.prompt}</p>}
                <div className="row" style={{ marginTop: 8 }}>
                  <button className="small ghost" onClick={() => void api.updateSession(session.id, { archived: !session.archived }).then(() => loadSessions()).then(() => refreshDocuments(session.id))}>{session.archived ? "Restore" : "Archive"}</button>
                  <button className="small danger" onClick={() => { if (window.confirm("Delete this session and all its documents? Context items stay in the shared store.")) void api.deleteSession(session.id).then(() => { setSession(null); setDocuments([]); return loadSessions(); }); }}>Delete</button>
                </div>
              </div>
              <div className="panel-section">
                <h3>Documents · {documents.length}</h3>
                <div className="list">
                  {documents.map((document) => (
                    <div key={document.id} className="card clickable" onClick={() => setActiveDocumentId(document.id)}>
                      <div className="head"><span className="name">{document.title}</span><span className="small-text muted">{document.wordCount} words</span></div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </aside>

      <JobsBar jobs={activeJobs.filter((job) => job.status !== "done" || Date.now() - Date.parse(job.finishedAt ?? job.createdAt) < 60_000)} onDismiss={(jobId) => setJobs((current) => { const next = { ...current }; delete next[jobId]; return next; })} />

      {openFileTarget && (
        <OpenFileDialog
          title={openFileTarget === "this-session" ? "Open a file in this session" : "Open a file"}
          onClose={() => setOpenFileTarget(null)}
          onOpen={openLocalFile}
        />
      )}
      {dialog === "new" && <NewSessionDialog promptMax={rules.promptMaxChars} onClose={() => setDialog(null)} onCreate={createSession} />}
      {dialog === "settings" && settings && <SettingsDialog settings={settings} detectedLocale={stats?.localeDetected ? stats.locale : undefined} onClose={() => setDialog(null)} onSaved={(saved) => { setSettings(saved); setDialog(null); }} />}
      {pending && (
        <CostDialog title={pending.title} estimate={pending.estimate} error={pending.error} onClose={() => setPending(null)} onConfirm={() => void confirmAction()}>
          {REWRITE_ACTIONS.has(pending.action) && (
            <label className="row small-text" style={{ marginBottom: 12 }}>
              <input type="checkbox" checked={pending.params.guidelines === true} onChange={(event) => void toggleGuidelines(event.target.checked)} />
              <span>Also apply the style guidelines. A second call per part rewrites only the sentences that show a habit from the style guide.</span>
            </label>
          )}
        </CostDialog>
      )}
      {applyAll && <ApplyAllDialog request={applyAll} onChoose={(mode) => void runApplyAll(applyAll, mode)} onClose={() => setApplyAll(null)} />}
      {rewriteAll && <RewriteAllDialog title={rewriteAll.title} rewrites={rewriteAll.rewrites} onClose={() => setRewriteAll(null)} onApply={applyRewriteAll} />}
      {rewrite && <RewriteDialog rewrite={rewrite} onClose={() => setRewrite(null)} onApply={applyRewrite} />}
      {confirmResearch && session && (
        <ConfirmDialog
          title="No research in this session"
          message={<p>Fact-checking compares claims against a deep-research report attached to the session, and there is none yet. Generate one now? You can set the topic and budget in the Research panel first.</p>}
          confirmLabel="Open research"
          onClose={() => setConfirmResearch(false)}
          onConfirm={() => { setConfirmResearch(false); setTab("research"); }}
        />
      )}
    </div>
  );
};
