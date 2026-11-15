import type { FolderListing } from "@textoic/core/types";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Modal } from "./Dialogs";

/**
 * Browses the folders the server may open and picks a .md or .txt file. The
 * file is read and written by the server, so this lists the server's disk.
 */
export const OpenFileDialog = ({ title, onClose, onOpen }: { title: string; onClose: () => void; onOpen: (path: string) => Promise<void> }) => {
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const browse = async (directory?: string) => {
    try {
      setListing(await api.browseFiles(directory));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    void browse();
  }, []);

  const open = async (path: string) => {
    setBusy(true);
    try {
      await onOpen(path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={title} onClose={onClose}>
      <div className="small-text muted" style={{ marginBottom: 8 }}>
        Textoic edits the file in place: every change you or the AI make is written to it. Markdown (.md) and text (.txt) files only.
      </div>
      {listing && listing.roots.length > 1 && (
        <div className="row wrap" style={{ marginBottom: 8 }}>
          {listing.roots.map((root) => (
            <button key={root.path} className="small ghost" onClick={() => void browse(root.path)}>{root.label}</button>
          ))}
        </div>
      )}
      {listing && (
        <>
          <div className="row" style={{ marginBottom: 6 }}>
            <button className="small ghost" disabled={!listing.parent} onClick={() => listing.parent && void browse(listing.parent)}>↑ Up</button>
            <span className="small-text grow" style={{ wordBreak: "break-all" }}>{listing.directory}</span>
          </div>
          <div className="file-list">
            {listing.entries.length === 0 && <div className="empty small-text">No folders or .md / .txt files here.</div>}
            {listing.entries.map((entry) => (
              <div
                key={entry.path}
                className="file-entry"
                onClick={() => (entry.type === "directory" ? void browse(entry.path) : void open(entry.path))}
              >
                <span aria-hidden="true">{entry.type === "directory" ? "📁" : "📄"}</span> {entry.name}
              </div>
            ))}
          </div>
        </>
      )}
      <label style={{ marginTop: 12 }}>Or paste the full path</label>
      <div className="row">
        <input className="grow" type="text" value={typed} placeholder={listing ? `${listing.directory}/notes.md` : ""} onChange={(event) => setTyped(event.target.value)} onKeyDown={(event) => event.key === "Enter" && typed.trim() && void open(typed.trim())} />
        <button className="small primary" disabled={busy || typed.trim() === ""} onClick={() => void open(typed.trim())}>Open</button>
      </div>
      {error && <div className="small-text" style={{ color: "var(--bad)", marginTop: 8 }}>{error}</div>}
      <div className="actions">
        <button className="ghost" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
};
