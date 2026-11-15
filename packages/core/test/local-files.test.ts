import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Textoic } from "../src/engine.js";
import { MemoryStorage } from "../src/storage/memory.js";
import { TextoicError } from "../src/util.js";

const AI = { kind: "ai", provider: "openrouter", model: "fake/model" } as const;
const HUMAN = { kind: "human" } as const;

const rejectsWith = (promise: Promise<unknown>, status: number, code?: string) =>
  assert.rejects(promise, (cause: unknown) => {
    assert.ok(cause instanceof TextoicError, String(cause));
    assert.equal(cause.status, status);
    if (code) assert.equal(cause.code, code);
    return true;
  });

describe("local files", () => {
  let root: string;
  let outside: string;
  let engine: Textoic;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "textoic-files-"));
    outside = await mkdtemp(join(tmpdir(), "textoic-outside-"));
    await mkdir(join(root, "notes"));
    engine = new Textoic({ storage: new MemoryStorage(), dataDir: "data-test", fileRoots: [root] });
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("lists folders and editable files only", async () => {
    await writeFile(join(root, "notes", "a.md"), "# A\n");
    await writeFile(join(root, "notes", "b.txt"), "B\n");
    await writeFile(join(root, "notes", "c.docx"), "not text");
    const top = await engine.files.browse();
    assert.equal(top.parent, null);
    assert.deepEqual(top.entries.map((entry) => entry.name), ["notes"]);
    const notes = await engine.files.browse(join(root, "notes"));
    assert.deepEqual(notes.entries.map((entry) => entry.name), ["a.md", "b.txt"]);
    assert.equal(notes.parent, root);
  });

  it("writes human and AI edits to the file, keeping CRLF and the BOM", async () => {
    const path = join(root, "notes", "windows.md");
    await writeFile(path, "﻿# Title\r\n\r\nFirst line.\r\n");
    const { session, document } = await engine.sessions.openFile(path);
    assert.equal(session.title, "windows.md");
    assert.equal(document.content, "# Title\n\nFirst line.\n", "the editor sees plain \\n text");
    assert.equal(document.kind, "markdown");

    await engine.sessions.updateDocument(session.id, document.id, { content: "# Title\n\nEdited by hand.\n" }, { actor: HUMAN });
    assert.equal(await readFile(path, "utf8"), "﻿# Title\r\n\r\nEdited by hand.\r\n");

    await engine.sessions.updateDocument(session.id, document.id, { content: "# Title\n\nRewritten by AI.\n" }, { actor: AI });
    assert.equal(await readFile(path, "utf8"), "﻿# Title\r\n\r\nRewritten by AI.\r\n");

    const renamed = await engine.sessions.updateDocument(session.id, document.id, { title: "Renamed" }, { actor: HUMAN });
    assert.equal(renamed.file?.path, path, "a rename does not touch the file");
  });

  it("refuses to overwrite a file changed outside Textoic until told to", async () => {
    const path = join(root, "notes", "shared.txt");
    await writeFile(path, "original\n");
    const { session, document } = await engine.sessions.openFile(path);
    await writeFile(path, "changed in another editor\n");

    await rejectsWith(engine.sessions.updateDocument(session.id, document.id, { content: "mine\n" }, { actor: HUMAN }), 409, "file-changed");
    assert.equal(await readFile(path, "utf8"), "changed in another editor\n", "the outside change survives");
    assert.equal((await engine.sessions.getDocument(session.id, document.id)).content, "original\n", "a refused write leaves the document as it was");

    await engine.sessions.updateDocument(session.id, document.id, { content: "mine\n", overwriteFile: true }, { actor: HUMAN });
    assert.equal(await readFile(path, "utf8"), "mine\n");

    await writeFile(path, "changed again\n");
    const reloaded = await engine.sessions.reloadFile(session.id, document.id);
    assert.equal(reloaded.content, "changed again\n");
    await engine.sessions.updateDocument(session.id, document.id, { content: "after reload\n" }, { actor: HUMAN });
    assert.equal(await readFile(path, "utf8"), "after reload\n");
    const audit = await engine.audit.list(session.id);
    assert.ok(audit.some((entry) => entry.action === "document.reload"));
  });

  it("returns the open document when a file is opened twice, reloading it if it changed", async () => {
    const path = join(root, "notes", "twice.md");
    await writeFile(path, "one\n");
    const first = await engine.sessions.openFile(path);
    const again = await engine.sessions.openFile(path);
    assert.equal(again.document.id, first.document.id);
    await writeFile(path, "two\n");
    const third = await engine.sessions.openFile(path);
    assert.equal(third.document.id, first.document.id);
    assert.equal(third.document.content, "two\n");

    const other = await engine.sessions.create({ title: "Other" });
    const joined = await engine.sessions.openFile(path, other.id);
    assert.equal(joined.session.id, other.id, "opening into a named session adds the file there");
    assert.equal(joined.document.file?.path, path);
  });

  it("refuses paths outside the allowed folders, other file types and non-UTF-8 text", async () => {
    const away = join(outside, "secret.md");
    await writeFile(away, "secret\n");
    await rejectsWith(engine.sessions.openFile(away), 403);
    await rejectsWith(engine.files.browse(outside), 403);
    await rejectsWith(engine.sessions.openFile(join(root, "notes", "..", "..", "secret.md")), 403);
    await rejectsWith(engine.sessions.openFile(join(root, "notes", "c.docx")), 400);
    await rejectsWith(engine.sessions.openFile("notes/a.md"), 400);
    const latin1 = join(root, "notes", "latin1.txt");
    await writeFile(latin1, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    await rejectsWith(engine.sessions.openFile(latin1), 415);
  });
});
