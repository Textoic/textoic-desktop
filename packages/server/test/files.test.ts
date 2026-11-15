import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MemoryStorage, Textoic } from "@textoic/core";
import { createApp } from "../src/app.js";

const send = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("local files over http", () => {
  it("opens a file, writes edits to it and reports a change made outside Textoic", async () => {
    const root = await mkdtemp(join(tmpdir(), "textoic-http-files-"));
    try {
      const path = join(root, "draft.md");
      await writeFile(path, "# Draft\n");
      const app = createApp({ engine: new Textoic({ storage: new MemoryStorage(), fileRoots: [root] }) });

      const listing = await (await app.request("/api/files")).json();
      assert.deepEqual(listing.entries.map((entry: { name: string }) => entry.name), ["draft.md"]);

      const opened = await app.request("/api/files/open", send({ path }));
      assert.equal(opened.status, 201);
      const { session, document } = await opened.json();
      const documentUrl = `/api/sessions/${session.id}/documents/${document.id}`;

      assert.equal((await app.request(documentUrl, send({ content: "# Draft\n\nMore.\n" }, "PUT"))).status, 200);
      assert.equal(await readFile(path, "utf8"), "# Draft\n\nMore.\n");

      await writeFile(path, "# Changed elsewhere\n");
      const refused = await app.request(documentUrl, send({ content: "# Mine\n" }, "PUT"));
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).code, "file-changed");

      const reloaded = await (await app.request(`${documentUrl}/reload`, { method: "POST" })).json();
      assert.equal(reloaded.document.content, "# Changed elsewhere\n");

      await writeFile(path, "# Changed again\n");
      assert.equal((await app.request(documentUrl, send({ content: "# Mine\n", overwriteFile: true }, "PUT"))).status, 200);
      assert.equal(await readFile(path, "utf8"), "# Mine\n");

      assert.equal((await app.request("/api/files/open", send({ path: join(tmpdir(), "elsewhere.md") }))).status, 403);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
