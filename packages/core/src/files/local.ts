import { readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { DocumentKind, FileEntry, FileRoot, FolderListing, LinkedFile } from "../types.js";
import { sha256, TextoicError } from "../util.js";

const KIND_BY_EXTENSION: Record<string, DocumentKind> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".txt": "text",
};

export const MAX_LOCAL_FILE_BYTES = 5 * 1024 * 1024;
const BOM = "﻿";

export const isEditableFile = (path: string) => extname(path).toLowerCase() in KIND_BY_EXTENSION;
export const kindOfFile = (path: string): DocumentKind => KIND_BY_EXTENSION[extname(path).toLowerCase()] ?? "text";

export interface OpenedFile {
  content: string;
  link: LinkedFile;
}

/**
 * Reads and writes Markdown and text files, but only inside the folders it was
 * given. The server runs on the user's machine, so these folders are the whole
 * of what the browser can reach on disk.
 */
export class LocalFiles {
  private readonly allowed: string[];

  constructor(roots: string[]) {
    this.allowed = roots.map((root) => resolve(root));
  }

  roots(): FileRoot[] {
    return this.allowed.map((path) => ({ path, label: basename(path) || path }));
  }

  async browse(directory?: string): Promise<FolderListing> {
    const roots = this.roots();
    if (roots.length === 0) {
      throw new TextoicError("No folders are open to Textoic. Start the server with --files <folder>.", 400);
    }

    const target = await this.inside(directory ?? roots[0].path);
    const entries: FileEntry[] = [];
    for (const entry of await readdir(target, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(target, entry.name);
      if (entry.isDirectory()) entries.push({ name: entry.name, path, type: "directory" });
      else if (entry.isFile() && isEditableFile(entry.name)) entries.push({ name: entry.name, path, type: "file" });
    }

    entries.sort((one, other) => (one.type === other.type ? one.name.localeCompare(other.name) : one.type === "directory" ? -1 : 1));
    const root = this.rootOf(target);
    return { roots, directory: target, parent: target === root ? null : dirname(target), entries };
  }

  async read(path: string): Promise<OpenedFile> {
    const target = await this.inside(path);
    if (!isEditableFile(target)) {
      throw new TextoicError("Textoic can open .md, .markdown and .txt files.", 400);
    }

    const info = await stat(target);
    if (info.size > MAX_LOCAL_FILE_BYTES) {
      throw new TextoicError("That file is larger than 5 MB.", 413);
    }

    const raw = decodeUtf8(await readFile(target));
    const bom = raw.startsWith(BOM);
    const body = bom ? raw.slice(1) : raw;
    return {
      content: body.replace(/\r\n/g, "\n"),
      link: { path: target, root: this.rootOf(target), hash: sha256(raw), eol: body.includes("\r\n") ? "\r\n" : "\n", bom },
    };
  }

  /**
   * Writes `content` to the linked file and returns the link with the new hash.
   * Refuses with 409 "file-changed" when the file on disk is no longer the one
   * Textoic last read or wrote, unless `force` is set.
   */
  async write(link: LinkedFile, content: string, force = false): Promise<LinkedFile> {
    const target = await this.inside(link.path).catch(async () => join(await this.inside(dirname(link.path)), basename(link.path)));
    if (!force) {
      const current = await readFile(target).then(decodeUtf8, () => null);
      if (current === null) {
        throw new TextoicError(`${basename(target)} is gone from disk. Overwrite to create it again.`, 409, "file-changed");
      }

      if (sha256(current) !== link.hash) {
        throw new TextoicError(`${basename(target)} changed on disk since Textoic read it.`, 409, "file-changed");
      }
    }

    const raw = (link.bom ? BOM : "") + (link.eol === "\r\n" ? content.replace(/\n/g, "\r\n") : content);
    await writeFile(target, raw, "utf8");
    return { ...link, path: target, hash: sha256(raw) };
  }

  private rootOf(path: string): string {
    const root = this.allowed.find((candidate) => contains(candidate, path));
    if (!root) {
      throw new TextoicError("That path is outside the folders open to Textoic.", 403);
    }

    return root;
  }

  /** Resolves `path`, follows links, and refuses anything outside the allowed folders. */
  private async inside(path: string): Promise<string> {
    if (!isAbsolute(path)) {
      throw new TextoicError("Give an absolute path.", 400);
    }

    const resolved = resolve(path);
    this.rootOf(resolved);
    const real = await realpath(resolved).catch(() => {
      throw new TextoicError(`No file or folder at ${resolved}.`, 404);
    });
    this.rootOf(real);
    return real;
  }
}

const contains = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const decodeUtf8 = (bytes: Buffer) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new TextoicError("That file is not UTF-8 text, so Textoic cannot edit it safely.", 415);
  }
};
