"use client";

import { useEffect, useMemo, useState } from "react";
import { File, LoaderCircle, Search, X } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type { VaultFile } from "@/lib/database.types";

export function VaultShareDialog({ onClose, onShare }: { onClose: () => void; onShare: (file: VaultFile) => void }) {
  const supabase = getSupabaseBrowserClient();
  const [files, setFiles] = useState<VaultFile[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      setError("Supabase is not configured.");
      return;
    }
    let active = true;
    void supabase.auth.getUser().then(async ({ data, error: authError }) => {
      if (authError) throw authError;
      if (!data.user) throw new Error("Sign in to share files from your vault.");
      const { data: rows, error: filesError } = await supabase.from("files").select("*").eq("owner_id", data.user.id).order("name");
      if (filesError) throw filesError;
      if (active) setFiles(rows ?? []);
    }).catch((caught: unknown) => {
      if (active) setError(caught instanceof Error ? caught.message : "Could not load vault files.");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [supabase]);

  const filtered = useMemo(() => files.filter((file) => file.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())), [files, query]);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="modal-card vault-share-dialog" role="dialog" aria-modal="true" aria-labelledby="vault-share-title">
        <div className="modal-head">
          <div><h2 id="vault-share-title">Share from your vault</h2><p>The file stays in your vault. Chat members receive permission to view this shared item.</p></div>
          <button className="icon-button" type="button" aria-label="Close" onClick={onClose}><X size={15} /></button>
        </div>
        <label className="vault-share-search"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search your files" /></label>
        {error && <div className="modal-error" role="alert">{error}</div>}
        <div className="vault-share-list">
          {loading && <div className="settings-empty"><LoaderCircle size={15} className="spin-icon" /> Loading files…</div>}
          {!loading && filtered.map((file) => (
            <button type="button" className="vault-share-row" key={file.id} onClick={() => onShare(file)}>
              <File size={17} /><span>{file.name}<small>{file.content_type} · {Math.ceil(file.file_size / 1024)} KB</small></span>
            </button>
          ))}
          {!loading && !error && !filtered.length && <div className="settings-empty">No files in your vault match that search.</div>}
        </div>
      </section>
    </div>
  );
}
