# Architecture

Read this before changing anything. It records why the system is shaped the way it is, what was tried, and the invariants that span files. Add an entry when you learn something the code cannot say; keep entries short and dated.

## Shape

```
web (React + CodeMirror)  ──HTTP /api──▶  server (Hono)  ──▶  core (Textoic engine)
        │                                   │                     ├── sessions + audit
        └────────WebSocket /lsp─────────────┘                     ├── context engine (store, BM25, digests, explorer, assembler)
                                     enlint-lsp (shared server)     ├── lint (artisan → enlint, via enlint-lsp)
                                                                            ├── actions (runner, jobs, traces)
                                                                            ├── templates (tweet, article)
                                                                            ├── research (budget-researcher adapter)
                                                                            └── fact-check
```

`core` has no HTTP and no UI. `server` is a thin translation of core into routes and sockets. `web` only talks to `server`. A hosted product imports `core` and `server` and supplies its own `Storage` and `ProviderFactory`.

## Decisions

### 2026-12-06 — each preset keeps its own rule choices

The owner asked for separate rule settings for Human writing and AI editing,
and a button that resets the current preset to its defaults. The saved config
now has a `presetRules` field next to `rules` (see enlint-lsp's
architecture.md). Switching presets, in Settings or in the status bar, calls
`switchPreset`, which saves the rules of the preset being left and loads the
saved rules of the new one. "Reset … to its defaults" calls `resetToPreset`,
which clears only the current preset's levels and ignored cases. It is greyed
out when there is nothing to reset. The dialect is shared by both presets.

### 2026-12-06 — presets, rule groups and a detected dialect

The style rules panel opens on two pickers. **Preset** chooses between Human writing (the default) and AI editing, which adds the rules aimed at the habits of model-written text; it writes `extends` in the lint config. **Dialect** writes `locale`; "Detect from the text" (`auto`) lets enlint-lsp pick the dialect with the fewest mixed-dialect issues per document, and the panel shows the dialect it picked for the open document, read from `lintStats`. Rules are listed in two groups, Sentence structure and Words and phrases, from enlint's `category`. A rule's "preset" option names the severity the chosen preset gives it, and choosing it removes the rule's own setting.

### 2026-12-03 — the novel planner is out of the app

The owner refocused Textoic on the linter and on rewrites that any model can do. The novel template, the `novel.blueprint` and `novel.testChapter` actions, the Novel panel and the `/sessions/:id/novel` routes are gone, and so is the `@humanizer/flow` link to `../humanizer-lab`. That planner was built for a writer model fine-tuned on the owner's novels, which users cannot run without a GPU or a paid host. `ValidationError` now lives in `actions/context.ts`.

Sessions saved before this change may still carry `template: "novel"` and a `novel` field. Storage keeps them as they are; the UI shows them as plain text sessions and ignores the field. The entries below about blueprints and passage plans are history.

### 2026-11-14 — the editor draws its own issue box and scrollbar marks

`packages/web/src/issue-overlays.ts` replaces @codemirror/lint's hover box. That box opens at the start of the issue and closes as soon as the mouse leaves the underline, so a user moving to its buttons often lost it. Ours opens at the hovered character, waits 700 ms before closing, and a click inside an issue pins it until a click elsewhere or Escape. The built-in box cannot be turned off, so a `tooltipFilter` empties it and a `:has()` rule hides the empty box. The scrollbar marks place each issue by `lineBlockAt`, which is CodeMirror's height estimate for lines outside the viewport, so a mark far from the screen can sit a few pixels off. Marks closer than 3 px share one line in the strongest colour.

### 2026-11-14 — rewriting an issue changes only its flagged words

`lint.rewrite` sends a whole paragraph and every issue in it, and its prompt asks the model to tidy the sentence too, so rewriting one issue rewrote the paragraph. Issue rewrites now go through `lint.rewriteIssues` (`core/src/lint/focused.ts`): each chosen issue is shown in its sentence with the flagged phrase between `⟦ ⟧`, and the model returns JSON with new words for that phrase only (up to 12 issues per call). Textoic splices them in itself, so the rest of the sentence cannot change. When a model answers with the whole sentence anyway, its new words are kept only if every change falls inside the phrase; otherwise the original is kept and the rewrite is marked not recommended. One `Rewrite` covers one sentence, so the existing rewrite-all dialog and apply route serve both one issue and many. "Rewrite ¶" and "Rewrite selection" keep the paragraph prompt.

This prompt lives in desktop core, against the rule that rewrite prompts live in `enlint-lsp`: the host install takes `enlint-lsp` 0.2.1 from npm, and a new export there would break `pnpm start` until a release. Move it to `enlint-lsp/src/rewrite` with the next release so the VS Code extension gets it too.

### 2026-11-14 — the LSP socket queues messages until the server listens

`attachSockets` awaits the settings before `connection.listen()`. A client that reconnects after a restart sends `initialize` at once, and on a cold settings cache it arrived before the reader listened and was dropped; the client then waited forever, so edits, ignores and rule changes stopped refreshing the issues until a page reload. The WebSocket reader now queues messages from the moment it is created, and the browser closes and reopens a socket whose `initialize` gets no answer in 10 s. The supervisor restarts the server on every rebuild, so this was common in Docker.

The UI keeps the linter's issues as offsets in the editor text and moves them with each edit; an edit that touches an issue removes it at once instead of after the idle delay (`lintIdleMs`). Diagnostics for an older document version than the client last sent are ignored. Text the server changes (applied rewrites, reload from disk, generated drafts) goes into the open editor as one edit rather than a new editor, which keeps the scroll position and lets Ctrl+Z undo it.

### 2026-11-14 — documents can mirror a local file; the server writes it

A document may carry `file: LinkedFile`. `SessionService.updateDocument` is the one place content changes (the editor's save, rewrite and rewrite-all applies, and every action write through `ActionRunner`), so it writes the file there, before storing the document: a refused write leaves the document as it was. The server, not the browser, does the writing so it works in every browser; the cost is that it reaches only `LocalFiles` roots (`--files`/`TEXTOIC_FILES`, default the home folder), and in Docker only the mounted Documents folder. Paths are resolved with `realpath` and must stay inside a root, because the API would otherwise write anywhere the server can.

`LinkedFile.hash` is the sha256 of the file text Textoic last read or wrote. Before each write the file is read again; a different hash means another program changed it, and the save fails with 409 `code: "file-changed"`. The UI then offers "Overwrite the file" (`overwriteFile: true`) or "Reload from disk" (`reloadFile`, audited as `document.reload`). Opening a file that is already open returns that document, reloaded if the disk copy changed; Textoic's copy always equals the last successful write, so nothing is lost. Document content always uses `\n` (CodeMirror normalises line breaks); the file's `eol` and BOM are put back on write so a CRLF file does not show every line changed in git. Only UTF-8 `.md`, `.markdown` and `.txt` files up to 5 MB open, because writing back a `.docx` or a Latin-1 file would damage it. Renaming or removing the document never renames or deletes the file. Textoic does not watch files: an outside change shows up on the next save, on reopen, or with "Reload from disk".

### 2026-11-14 — the Docker setup runs the sibling checkouts, not the npm releases

`compose.yaml` mounts this repo and `../artisan`, `../enlint`, `../enlint-lsp` and `../deepresearch`, and `docker/supervisor.mjs` replaces the registry copies of the three `@textoic` packages in the container's `node_modules` with links to those checkouts, so the container runs the library code on disk. The lockfile is not changed; the host install still uses npm 0.2.1. Linux `node_modules` live in named volumes so the Windows ones are never touched, but `dist` folders are shared with the host, so a host build and a container build at the same moment can race. Docker Desktop on Windows passes no file events into containers, so the supervisor polls `mtime` and size of the watched source folders. The container uses the same `data` folder as `pnpm start`; do not run both against it at once. Inside the container `127.0.0.1:11434` and `:8080` forward to the host so saved Ollama and SearXNG URLs keep working. See `docs/docker.md`.

### 2026-11-01, generated novel blueprints get bounded review and edit rounds

Blueprint generation now reviews the assembled result against the author's
settings and existing sections. A reviewer returns defects with exact field
paths, current values, suggested replacements and references. Code applies
only those replacements and reviews the result again. The default permits
two edit rounds and a final check. Unresolved findings, invalid patches and
cycles stop the loop without marking the blueprint approved.

Reviews can edit strings only in the sections generated by the current job.
They cannot change IDs, numbers or array structure. This protects existing
sections when the user regenerates part of a blueprint. The session stores
the review history, the Novel panel displays it, and human edits clear stale
reports. The cost estimate includes up to three review calls; the action
trace records the calls actually made. A clean model report still requires
the writer's approval.

The same loop powers the lab's novel extraction audits. That adapter uses
original source paragraphs and adds reference, length and copying checks.
Prompt generation checks consistency and the supplied requirements; it has
no existing novel against which to establish source fidelity.

### 2026-09-30 — "Apply all" fixes in the editor, rewrites through the costed job

The exact fixes come from the language server (`enlint/fixAll` over the `/lsp` socket), which already holds the text the editor shows, and go into CodeMirror as one transaction. They save like typing and appear in the audit log as a human edit, because nothing about them is AI. The AI half reuses `lint.rewriteAll` with a `scope` param (`{ rule?, case? }`), so it gets the cost estimate, the job bar's progress ("rewriting part 2 of 5") and the audit trace for free. That action now plans parts of about 500 words with `chunksWithProblems` from enlint-lsp instead of one call per paragraph.

### 2026-09-29 — the issues panel reads LSP diagnostics; ignored instances live in settings

The Issues tab lists style issues from the raw LSP diagnostics (rule, case and fixes ride in `data`), not from the CodeMirror diagnostics, which carry only a message. "In view" means the lines on screen: the editor reports them from `documentTop` and `lineBlockAtHeight` on scroll, resize and view updates, once per animation frame, because `visibleRanges` includes CodeMirror's render margin. "By type" groups with enlint-lsp's `groupedByRule`, largest group first; groups collapse in component state.

"Ignore this one" stores `{ rule, quote, context }` under the document's LSP URI in `settings.ignoredInstances`, in the data folder's settings file. `clientSettingsFrom` passes them to every LSP socket, and `onSettingsChange` re-lints, so the problem disappears everywhere the document is open. `mergeSettings` drops malformed entries and empty lists. Entries for deleted documents stay until someone restores them; they cost a few bytes each. The panel's open state and mode are per-browser conveniences in localStorage.

### 2026-09-29 — "Rewrite all issues" is one audited action with one call per paragraph

`lint.rewriteAll` lints the document once, takes the paragraphs with issues from enlint-lsp's `passagesWithProblems`, and runs the same audited rewrite as `lint.rewrite` on each, one after another, so the cost dialog lists one planned call per paragraph and the audit entry holds every call. The job result keeps every rewrite with its verdict; the dialog ticks the ones that passed, and `POST /documents/:id/rewrite-all` applies the ticked indexes with `withRewrites` in one document update, refusing with 409 if the document changed since the job ran. A server test drives the whole path with a fake provider.

### 2026-11-20 — novel conventions and the passage plan contract

The humanized-style work (`humanizer-lab`) found that prompted models develop each point and scene in ways LLM judges catch, and that a model trained on the owner's novels writes in his style when it is given a plan of what happens. So a novel will be written in two steps below the scene: a planner splits each scene outline into passage plans of about 150 words, and a passage writer turns each plan into text.

The novel planner's `passage-plan.ts` (now in humanizer-lab, see the 2026-11-22 entry) holds that contract: `PassagePlanSchema` (present, place, beats, established, new: events and reported dialogue only, no description, no quotation, letters reported point by point, a first-person narrator called "the narrator"), `scenePassagesPrompt` (top-down planning from a scene outline) and `writerInput`, the exact text the writer receives. humanizer-lab builds the same plans bottom-up from the owner's novels to train the writer, and the same input in Python (`trainer/make_plan_pairs.py`). `test/fixtures/writer-input.json` is made by that Python code and `test/passage-plan.test.ts` checks the TypeScript against it, so the two cannot drift silently: change both and regenerate the fixture.

`NovelSettings.conventions` (point of view, tense, naming, dialogue, register) feeds every blueprint prompt and the writer input. When `naming` is set, the protagonist and character steps ask for the handle the story uses ("the woman", "my friend from school") in place of a real-world name; both of the owner's novels name no character, and models given no rule invent names.

Not wired yet: no action calls `scenePassagesPrompt`, and chapters are still written one scene per call. The writer is a local model with no provider in the app yet; wiring waits for it to pass the lab's tests.

### 2026-09-27 — linting moved to enlint-lsp; the app keeps the audited rewrite

The Textoic family now has three editors (this app, the VS Code extension and textoic.com), and all three need the same linting, config and rewrite prompt. `packages/lsp`, `lint/incremental.ts`, `lint/parser.ts` and the Markdown masking moved to `@textoic/enlint-lsp`; `english-lint` and `nlp` became `@textoic/enlint` and `@textoic/artisan`. `LintService` is now a thin wrapper that resolves `settings.lint` and calls `lintText`.

The rewrite keeps its own action because it must go through `ActionContext` for the cost estimate and the audit trace. It takes the prompt, passage bounds, answer cleaning and the accept/reject verdict from `@textoic/enlint-lsp/rewrite`, so the three editors judge a rewrite the same way.

`settings.lintRules` (rule → boolean) became `settings.lint`, an eslint-style `TextoicConfig` with severities and ignored cases. `mergeSettings` converts a stored `lintRules` on load, so old data directories keep their choices. The LSP socket takes its config from settings rather than from the browser, and `Textoic.onSettingsChange` pushes each change into every open LSP session, which re-lints. The default idle delay dropped from 4,000 to 750 ms to match the other editors.

### 2026-09-08 — every AI action is an `ActionDefinition` with `estimate` and `run`

R4 asks for a cost estimate before any AI action and R2 for an audit of every AI-led change. Both are only reliable if there is one path. `ActionRunner.start` builds the provider, calls `estimate`, creates a `Job`, then runs the action through a `TraceContext` whose `call`/`callJson` record every model call (messages, params, usage, cost, duration, output) into an `AiTrace`. Document writes returned by the action go through `SessionService` with the AI actor and the trace attached, so the audit entry carries the diff and the trace together. Actions that persist their own results (research, fact-check, blueprint) still get an audit entry with the trace.

Consequence: prompts are built by pure functions that both `estimate` and `run` call, so an estimate is the real prompt sized, not a guess. Where a later call depends on an earlier output (part outlines, scenes, judge batches) the estimate uses a fixed placeholder size and says so in `note`.

### 2026-09-08 — the novel pipeline is a port of novelbot, not an import

`novelbot` is a CommonJS-style tsx project with extension-less imports, hardcoded Gemini model names per stage, free-text blueprint sections and its own OpenRouter/Ollama client. Importing it would have bypassed provider choice (R3), cost estimates (R4) and the audit trace (R2), and free-text sections cannot be edited as characters and plot points (R1.2.3). `templates/novel` keeps novelbot's step order (core elements → protagonist → secondary characters → world → framework → parts → part outlines → chapter outline → scenes), its prompt text and its guardrails (name advice, archetypes, scene continuity rules, the 350-word scene retry), but asks for JSON matching zod schemas that mirror novelbot's `schemas.ts`, and renders the current blueprint as Markdown into every later prompt so human edits are what the model builds on.

Chapter outlines (scene level) are not part of the blueprint. novelbot generates them for every chapter up front; here they are produced per chapter when a chapter is written, which keeps the blueprint cost proportional to the plot rather than the length.

`saveNovelProgress` persists after each step without an audit entry so a failed run keeps its progress; the action records one audit entry at the end with the pre-generation snapshot passed explicitly as the diff baseline. Without that baseline the final `setNovel` saw no change, because the last progress save had already stored the final blueprint.

### 2026-09-08 — context is content-addressed and shared across sessions

Consideration 2 (never redo work) drives the storage shape. A `ContextItem` id is the SHA-256 of its text. Ingesting the same file twice, importing a session's documents into another session, or re-indexing a folder all resolve to existing items. Chunks, outlines and per-model digests live on the item, not the session; a session is a list of item ids. Briefs from the explorer are cached under a key derived from the task, the session's item manifest and the model.

### 2026-09-08 — token efficiency is a ladder, cheapest rung first

Consideration 1 (behave like a harness on large corpora) is met by `assembleContext`:

1. If everything fits the budget, send everything in full.
2. Otherwise send small items in full and a card (name, size, outline headings, digest if one exists for this model) for the rest.
3. Fill the remaining budget with BM25 hits for the task query, as excerpts with chunk ids.
4. Optionally prepend a brief produced by the explorer.

BM25 was chosen over embeddings because it needs no model, works offline, is deterministic and is good enough for keyword-shaped retrieval over a writer's reference material; embeddings can be added as a second index without changing the assembler.

The explorer (`context/explorer.ts`) is the harness-like part: a bounded loop (12 steps) where the model chooses `list`, `search`, `read` or `finish` and only reads chunks it asked for. It is an explicit action with its own estimate because on a local model 12 steps is minutes, and its output is cached.

### 2026-09-08 — incremental linting reparses blocks, relints everything

Parsing with `nlp` is the expensive part; `english-lint` over parsed sentences is cheap. `DocumentLinter` splits the text into Markdown-aware blocks (a port of enlint-lab's `blocks`/`mask`, which keep offsets exact), caches the parse per block text, and shifts cached parses to their new offsets. Rules then run over all sentences because `no-negated-contrasts` reads the following sentence and `lint`'s overlap resolution is global. The LSP reports `parsedBlocks`/`reusedBlocks` so the UI can show that only the edited paragraph was re-parsed.

The 4-second idle re-lint lives in the language server, not the client, so any LSP client gets the same behaviour; `textoic/relint` bypasses it.

### 2026-09-08 — research uses budget-researcher through a provider adapter

`ResearchClient` accepts any `InferenceProvider`. Instead of its own Ollama/OpenRouter classes, the research action passes an adapter over the action's `TraceContext`, so every research call is priced with Textoic's pricing (including overrides), counted in the job's spend, and stored in the audit trace. `BudgetGuard` inside the engine still enforces the hard cap. The report is ingested as a `research` context item, which is what fact-checking looks for.

### 2026-09-08 — fact-checking judges only against attached evidence

Claims are extracted per 6,000-character window with the exact quote, located back in the document (exact match, then a whitespace-tolerant prefix match), then judged in batches of six with BM25 evidence per claim. The judge prompt forbids using model memory as evidence; a claim with no retrievable support is `unverifiable`, not `supported`. Findings keep document offsets so the editor can mark them; if the document changes the run is stale and the UI shows it as history.

### 2026-09-08 — human edits coalesce, AI edits never do

The editor saves 1.5 seconds after typing stops. Recording each save would flood the log, so consecutive human `document.edit` entries on the same document within `auditCoalesceMs` (two minutes) are merged into one entry whose diff runs from the first snapshot to the latest. AI entries are never merged; each is one action.

### 2026-09-08 — settings, keys and storage

`Settings` is one JSON document. The OpenRouter and Serper keys are stored in plain text in the self-hosted data directory and redacted in every API response; the UI sends the redacted placeholder back and the engine ignores it. `FileStorage` writes JSON atomically (temp file + rename) and keeps the audit log as JSONL. `MemoryStorage` exists for tests and as the reference for a hosted `Storage` implementation.

## Invariants

- Every offset in a `LintIssue`, `FactFinding` or `Rewrite` indexes the exact document string it was computed from; the server refuses to apply a rewrite whose `documentHash` no longer matches.
- `ContextItem.id === sha256(text)`; a blob with that hash always exists when the item exists.
- Prompts for a template step are built from the persisted blueprint, never from a cached earlier model output.
- `types.ts` has no runtime imports so the browser can import `@textoic/core/types`.

## Things not done yet

- Real tokenizers per model (counts are `chars/4`).
- Running the parser in a worker thread.
- An embeddings index next to BM25.
- Streaming model output into the editor.
- Full-novel generation after the test chapter (novelbot's chapter loop, plot-problem pass and final edit).

### 2026-11-22 — the novel planner moved to humanizer-lab

The whole of `templates/novel` (blueprint steps, chapter and scene outlines, the blueprint review loop, passage plans and `writerInput`) moved to `humanizer-lab/packages/flow/src/novel`, so the lab tests the planner the app ships and the app gets the lab's improvements without a copy. Core imports it as `@humanizer/flow/novel` (a `link:` dependency to the built `dist/novel`), and `types.ts` re-exports the novel types from there as types only, so the browser bundle still has no runtime import. `ValidationError` is defined in the planner and re-exported by `actions/context.ts`, so `callJson` still retries when a planner schema check fails. The planner takes any object with `call`, `callJson`, `progress` and an optional `signal` (`PlanningContext`); `ActionContext` fits it unchanged. `BLUEPRINT_STEPS` stays defined in `types.ts` as well, because that file may hold no runtime import.

### 2026-12-06 — the issue ruler draws its own scrollbar

The issue marks sat on a strip over the browser's scrollbar, but the native thumb moves only between its arrow buttons and has a minimum length, so after a click on a mark the thumb stopped elsewhere, and the marks hid it. The editor's scroller now hides the native scrollbar; `IssueRuler` draws its own thumb and handles drag, track clicks and the wheel. Each mark sits where the thumb's middle will be once its issue is scrolled to the centre, so a click on a mark leaves the thumb on it. Lines CodeMirror has not drawn use its height estimate, so marks can shift a few pixels as they get measured. textoic.com has the same ruler in `src/lib/editor.ts`.
