"use client";

import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowLeft, Eye, File, Folder as FolderIcon, Pencil, Plus, Trash2, Upload, X } from "lucide-react";
import { SubpageNav } from "@/components/subpage-nav";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { isMissingStorageObject } from "@/lib/storage-errors";
import type { Folder, VaultFile } from "@/lib/database.types";
import { ProUpgradeModal } from "@/components/pro-upgrade-modal";

const MAX_FILE_SIZE = 1024 * 1024 * 1024;
const FREE_STORAGE_LIMIT = 104857600;
const PRO_STORAGE_LIMIT = 10737418240;

function validateName(value: string, maxLength = 1024) {
  if (!value.trim()) return "Name cannot be empty.";
  if (value.includes("/")) return "Names cannot contain a forward slash.";
  if (value.length > maxLength) return `Names must be ${maxLength} characters or fewer.`;
  return null;
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  for (const unit of units) {
    if (value < 1024 || unit === "GB") return `${value.toFixed(value < 10 ? 1 : 0)} ${unit}`;
    value /= 1024;
  }
  return `${bytes} B`;
}

export default function VaultPage() {
  const router = useRouter();
  const supabase = getSupabaseBrowserClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastUploadTimestampRef = useRef(0);
  const [userId, setUserId] = useState("");
  const [isPro, setIsPro] = useState(false);
  const [storageUsed, setStorageUsed] = useState(0);
  const [storageLimit, setStorageLimit] = useState(FREE_STORAGE_LIMIT);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [files, setFiles] = useState<VaultFile[]>([]);
  const [folderStack, setFolderStack] = useState<Folder[]>([]);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [renameTarget, setRenameTarget] = useState<{ id: string; kind: "folder" | "file"; name: string } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [preview, setPreview] = useState<{ file: VaultFile; url: string | null } | null>(null);
  const [unavailableFileIds, setUnavailableFileIds] = useState<Set<string>>(new Set());
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const currentFolder = folderStack[folderStack.length - 1] ?? null;

  const loadEntries = useCallback(async (ownerId: string, folderId: string | null) => {
    if (!supabase) return;
    const [folderResult, fileResult] = await Promise.all([
      supabase.from("folders").select("*").eq("owner_id", ownerId).order("name"),
      folderId
        ? supabase.from("files").select("*").eq("owner_id", ownerId).eq("folder_id", folderId).order("name")
        : supabase.from("files").select("*").eq("owner_id", ownerId).is("folder_id", null).order("name"),
    ]);
    if (folderResult.error) throw folderResult.error;
    if (fileResult.error) throw fileResult.error;
    setFolders(folderResult.data ?? []);
    setFiles(fileResult.data ?? []);
  }, [supabase]);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      setError("Configure Supabase to use your vault.");
      return;
    }
    let active = true;
    void supabase.auth.getUser().then(async ({ data, error: authError }) => {
      if (!active) return;
      if (authError) throw authError;
      if (!data.user) {
        router.replace("/");
        return;
      }
      setUserId(data.user.id);
      const [profileResult, usageResult] = await Promise.all([
        supabase.from("profiles").select("is_pro,storage_limit_bytes").eq("id", data.user.id).single(),
        supabase.rpc("get_vault_usage"),
      ]);
      if (profileResult.error) throw profileResult.error;
      if (usageResult.error) throw usageResult.error;
      const profile = profileResult.data;
      setIsPro(Boolean(profile.is_pro));
      setStorageLimit(profile.storage_limit_bytes ?? (profile.is_pro ? PRO_STORAGE_LIMIT : FREE_STORAGE_LIMIT));
      setStorageUsed(Number(usageResult.data ?? 0));
      await loadEntries(data.user.id, null);
      if (active) setLoading(false);
    }).catch((caught: unknown) => {
      if (!active) return;
      setError(errorMessage(caught, "Could not load your vault."));
      setLoading(false);
    });
    return () => { active = false; };
  }, [loadEntries, router, supabase]);

  const visibleFolders = useMemo(() => {
    const parentId = currentFolder?.id ?? null;
    return folders.filter((folder) => folder.parent_id === parentId && folder.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  }, [currentFolder, folders, query]);
  const visibleFiles = useMemo(() => files.filter((file) => file.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())), [files, query]);

  async function refresh() {
    if (!userId) return;
    try {
      await loadEntries(userId, currentFolder?.id ?? null);
      const { data, error: usageError } = await supabase?.rpc("get_vault_usage") ?? { data: null, error: null };
      if (usageError) throw usageError;
      setStorageUsed(Number(data ?? 0));
    } catch (caught) {
      setError(errorMessage(caught, "Could not refresh the vault."));
    }
  }

  async function createFolder() {
    if (!supabase || !userId) return;
    const value = window.prompt("Folder name");
    if (value === null) return;
    const nameError = validateName(value, 255);
    if (nameError) {
      setError(nameError);
      return;
    }
    setBusy(true);
    setError("");
    const { error: insertError } = await supabase.from("folders").insert({
      owner_id: userId,
      parent_id: currentFolder?.id ?? null,
      name: value,
    });
    if (insertError) setError(insertError.message);
    else await refresh();
    setBusy(false);
  }

  async function uploadFiles(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!selected.length || !supabase || !userId) return;
    setBusy(true);
    setError("");
    let projectedUsage = storageUsed;
    for (const file of selected) {
      if (file.size > MAX_FILE_SIZE) {
        setError(`${file.name}: files must be 1 GB or smaller.`);
        continue;
      }
      if (projectedUsage + file.size > storageLimit) {
        setError(isPro
          ? `${file.name}: this upload would exceed your 10 GB vault limit.`
          : `${file.name}: this upload would exceed your 100 MB free vault limit.`);
        if (!isPro) setUpgradeOpen(true);
        break;
      }
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-180) || "file";
      const uploadTimestamp = Math.max(Date.now(), lastUploadTimestampRef.current + 1);
      lastUploadTimestampRef.current = uploadTimestamp;
      const storagePath = `${userId}/${uploadTimestamp}_${safeName}`;
      const { error: uploadError } = await supabase.storage.from("vault").upload(storagePath, file, {
        contentType: file.type || "application/octet-stream",
        upsert: false,
      });
      if (uploadError) {
        setError(`${file.name}: ${uploadError.message}`);
        continue;
      }
      const { error: insertError } = await supabase.from("files").insert({
        owner_id: userId,
        folder_id: currentFolder?.id ?? null,
        name: file.name,
        storage_path: storagePath,
        content_type: file.type || "application/octet-stream",
        file_size: file.size,
      });
      if (insertError) {
        const { error: cleanupError } = await supabase.storage.from("vault").remove([storagePath]);
        setError(cleanupError
          ? `${file.name}: ${insertError.message}; cleanup failed: ${cleanupError.message}`
          : `${file.name}: ${insertError.message}`);
      } else {
        projectedUsage += file.size;
        setStorageUsed(projectedUsage);
      }
    }
    await refresh();
    setBusy(false);
  }

  async function downloadFile(file: VaultFile) {
    if (!supabase) return;
    setError("");
    const { data, error: urlError } = await supabase.storage.from("vault").createSignedUrl(file.storage_path, 60, { download: file.name });
    if (urlError) {
      if (isMissingStorageObject(urlError)) {
        setUnavailableFileIds((current) => new Set(current).add(file.id));
        return;
      }
      setError(urlError.message);
      return;
    }
    const link = document.createElement("a");
    link.href = data.signedUrl;
    link.download = file.name;
    link.rel = "noreferrer";
    link.click();
  }

  async function previewFile(file: VaultFile) {
    if (!supabase) return;
    setError("");
    const { data, error: urlError } = await supabase.storage.from("vault").createSignedUrl(file.storage_path, 15 * 60);
    if (urlError) {
      if (isMissingStorageObject(urlError)) {
        setUnavailableFileIds((current) => new Set(current).add(file.id));
        setPreview({ file, url: null });
        return;
      }
      setError(urlError.message);
      return;
    }
    setPreview({ file, url: data.signedUrl });
  }

  function beginRename(target: { id: string; kind: "folder" | "file"; name: string }) {
    setRenameTarget(target);
    setRenameValue(target.name);
  }

  async function renameEntry() {
    if (!supabase || !userId || !renameTarget) return;
    const nameError = validateName(renameValue, renameTarget.kind === "folder" ? 255 : 1024);
    if (nameError) {
      setError(nameError);
      return;
    }
    setBusy(true);
    setError("");
    const result = renameTarget.kind === "folder"
      ? await supabase.from("folders").update({ name: renameValue }).eq("id", renameTarget.id).eq("owner_id", userId)
      : await supabase.from("files").update({ name: renameValue }).eq("id", renameTarget.id).eq("owner_id", userId);
    if (result.error) setError(result.error.message);
    else {
      setRenameTarget(null);
      await refresh();
    }
    setBusy(false);
  }

  async function deleteFolder(folder: Folder) {
    if (!supabase || !userId) return;
    setBusy(true);
    setError("");
    const { error: deleteError } = await supabase.from("folders").delete().eq("id", folder.id).eq("owner_id", userId);
    if (deleteError) setError(deleteError.message);
    else await refresh();
    setBusy(false);
  }

  async function deleteFile(file: VaultFile) {
    if (!supabase || !userId) return;
    if (!window.confirm(`Delete “${file.name}” from your vault?`)) return;
    setBusy(true);
    setError("");
    const { error: rowError } = await supabase.from("files").delete().eq("id", file.id).eq("owner_id", userId);
    if (rowError) {
      setError(rowError.message);
      setBusy(false);
      return;
    }
    const { error: storageError } = await supabase.storage.from("vault").remove([file.storage_path]);
    if (storageError && !isMissingStorageObject(storageError)) setError(`File record deleted, but its storage object could not be removed: ${storageError.message}`);
    await refresh();
    setBusy(false);
  }

  return (
    <main className="page-shell">
      <SubpageNav />
      <section className="subpage-content vault-content">
        <div className="subpage-title">
          <span className="auth-kicker">PRIVATE MEDIA VAULT</span>
          <h1>Your files</h1>
          <p>Original names are preserved. Files are stored privately and shared only when you choose.</p>
        </div>
        <section className="vault-storage-card" aria-label="Vault storage usage">
          <div className="vault-storage-heading">
            <div><strong>Vault storage</strong><span>{formatBytes(storageUsed)} of {formatBytes(storageLimit)} used</span></div>
            {isPro ? <span className="pro-badge">Ziza Pro</span> : <button className="text-button" type="button" onClick={() => setUpgradeOpen(true)}>Upgrade to Ziza Pro</button>}
          </div>
          <div className="storage-progress-track" role="progressbar" aria-label="Vault storage used" aria-valuenow={Math.min(100, Math.round((storageUsed / storageLimit) * 100))} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${Math.min(100, Math.max(0, (storageUsed / storageLimit) * 100))}%` }} />
          </div>
        </section>
        <div className="vault-toolbar">
          <div className="vault-breadcrumb">
            <button type="button" className="secondary-button" disabled={!folderStack.length} onClick={() => setFolderStack((stack) => stack.slice(0, -1))}>
              <ArrowLeft size={14} /> Back
            </button>
            <span>{currentFolder ? folderStack.map((folder) => folder.name).join(" / ") : "My Vault"}</span>
          </div>
          <div className="vault-actions">
            <button className="secondary-button" type="button" onClick={() => void createFolder()} disabled={busy}><Plus size={14} /> New folder</button>
            <button className="primary-button" type="button" onClick={() => fileInputRef.current?.click()} disabled={busy}><Upload size={14} /> Upload</button>
            <input ref={fileInputRef} hidden type="file" multiple onChange={(event) => void uploadFiles(event)} />
          </div>
        </div>
        <input className="vault-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names in this folder" aria-label="Search files and folders" />
        {error && <div className="inline-error" role="alert">{error}</div>}
        <div className="vault-list">
          {loading ? <div className="vault-skeleton-list" aria-label="Loading vault items">{Array.from({ length: 5 }, (_, index) => <div className="vault-skeleton-row" key={index}><i /><span><b /><small /></span></div>)}</div> : null}
          {!loading && visibleFolders.map((folder) => (
            <div className="vault-row" key={folder.id}>
              <button className="vault-entry" type="button" onClick={() => { setFolderStack((stack) => [...stack, folder]); void loadEntries(userId, folder.id); }}>
                <FolderIcon size={19} /><span>{folder.name}</span>
              </button>
              <div className="vault-row-actions">
                <button className="icon-button" type="button" title={`Rename ${folder.name}`} onClick={() => beginRename({ id: folder.id, kind: "folder", name: folder.name })}><Pencil size={14} /></button>
                <button className="icon-button" type="button" title={`Delete ${folder.name}`} onClick={() => void deleteFolder(folder)}><Trash2 size={14} /></button>
              </div>
            </div>
          ))}
          {!loading && visibleFiles.map((file) => (
            <div className="vault-row" key={file.id}>
              <div className="vault-entry">
                <File size={18} /><span>{file.name}<small>{formatBytes(file.file_size)} · {file.content_type || "File"}{unavailableFileIds.has(file.id) ? <em className="media-unavailable-label"> · Media unavailable</em> : null}</small></span>
              </div>
              <div className="vault-row-actions">
                {(file.content_type.startsWith("image/") || file.content_type.startsWith("video/")) && <button className="icon-button" type="button" title={`Preview ${file.name}`} onClick={() => void previewFile(file)}><Eye size={14} /></button>}
                <button className="icon-button" type="button" title={`Download ${file.name}`} onClick={() => void downloadFile(file)}><ArrowDown size={14} /></button>
                <button className="icon-button" type="button" title={`Rename ${file.name}`} onClick={() => beginRename({ id: file.id, kind: "file", name: file.name })}><Pencil size={14} /></button>
                <button className="icon-button" type="button" title={`Delete ${file.name}`} onClick={() => void deleteFile(file)}><Trash2 size={14} /></button>
              </div>
            </div>
          ))}
          {!loading && !visibleFolders.length && !visibleFiles.length && <div className="settings-empty">This folder is empty.</div>}
        </div>
      </section>
      {renameTarget && (
        <div className="modal-backdrop" role="presentation">
          <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="vault-rename-title">
            <div className="modal-head"><div><h2 id="vault-rename-title">Rename {renameTarget.kind}</h2><p>Unicode, spaces and special characters are supported. “/” is not allowed.</p></div><button className="icon-button" type="button" aria-label="Close" onClick={() => setRenameTarget(null)}><X size={15} /></button></div>
            <form onSubmit={(event) => { event.preventDefault(); void renameEntry(); }}>
              <input className="vault-search" value={renameValue} onChange={(event) => setRenameValue(event.target.value)} autoFocus maxLength={1024} />
              <div className="vault-actions"><button className="secondary-button" type="button" onClick={() => setRenameTarget(null)}>Cancel</button><button className="primary-button" type="submit" disabled={busy}>Save name</button></div>
            </form>
          </section>
        </div>
      )}
      {preview && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreview(null); }}>
          <section className="vault-preview" role="dialog" aria-modal="true" aria-label={`Preview ${preview.file.name}`}>
            <header><strong>{preview.file.name}</strong><div><button className="secondary-button" type="button" onClick={() => void downloadFile(preview.file)}><ArrowDown size={14} /> Download</button><button className="icon-button" type="button" aria-label="Close preview" onClick={() => setPreview(null)}><X size={15} /></button></div></header>
            {preview.url ? preview.file.content_type.startsWith("image/")
              ? <img src={preview.url} alt={preview.file.name} onError={() => { setUnavailableFileIds((current) => new Set(current).add(preview.file.id)); setPreview((current) => current ? { ...current, url: null } : null); }} />
              : <video src={preview.url} controls playsInline autoPlay onError={() => { setUnavailableFileIds((current) => new Set(current).add(preview.file.id)); setPreview((current) => current ? { ...current, url: null } : null); }} />
              : <div className="media-fallback"><File size={24} /><strong>This file is no longer available.</strong><span>The file record is still in your vault.</span></div>}
          </section>
        </div>
      )}
      {upgradeOpen && <ProUpgradeModal
        onClose={() => setUpgradeOpen(false)}
        onVerified={(updatedProfile) => {
          setIsPro(updatedProfile.is_pro);
          setStorageLimit(updatedProfile.storage_limit_bytes);
          void refresh();
        }}
      />}
    </main>
  );
}
