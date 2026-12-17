import useHasPermission from '../../hooks/useHasPermission';
import { useEffect, useMemo, useState, useCallback } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import FieldInput, { PanelsPreview } from "../../components/FieldInput";
import EntryComments from "./EntryComments";
import LoadingPanel from "../../components/LoadingPanel";
import RichTextContent, { isRichTextDocument } from "../../components/RichTextContent";
import { useSettings } from "../../context/SettingsContext";
import { useAuth } from "../../context/AuthContext";
import { uploadToSupabase, resolveBucketName, getSignedUrl } from "../../lib/storage";

// Simple slug helper
function slugify(value) {
  return (value || "")
    .toString()
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeConfig(cfg) {
  if (!cfg) return {};
  if (typeof cfg === "object") return cfg;
  if (typeof cfg === "string") {
    try {
      return JSON.parse(cfg);
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Build a layout from the editor view config + content type fields.
 * If no config exists, falls back to a single section with all fields.
 *
 * Updated: gracefully handle legacy editor view configs that store field references
 * under `field` or `field_key` instead of `key`. Prefer `field_key` from API.
 */
function buildLayoutFromView(contentType, viewConfig) {
  if (!contentType) return [];

  // Build a lookup of custom fields by key. Do NOT include built-in fields
  const rawFields = Array.isArray(contentType.fields) ? contentType.fields : [];
  const fields = rawFields
    .map((f) => {
      if (!f) return null;
      const key = f.field_key || f.key;
      return key ? { ...f, key } : null;
    })
    .filter(Boolean);

  const fieldsByKey = {};
  fields.forEach((f) => {
    if (f && f.key) fieldsByKey[f.key] = f;
  });

  const sections = [];

  // IMPORTANT: distinguish between "no config provided" vs "config exists but empty"
  const cfgSections =
    viewConfig && Array.isArray(viewConfig.sections) ? viewConfig.sections : null;

  const hasAnyViewSectionsConfig = Array.isArray(cfgSections);

  if (cfgSections && cfgSections.length) {
    for (const sec of cfgSections) {
      const rows = [];

      let columns = 1;
      if (typeof sec.layout === "string") {
        if (sec.layout.includes("two")) columns = 2;
        if (sec.layout.includes("three")) columns = 3;
      }
      if (sec.columns && Number.isInteger(sec.columns)) {
        columns = sec.columns;
      }

      for (const fCfgRaw of sec.fields || []) {
        let key;
        let width = 1;
        let visible = true;

        if (typeof fCfgRaw === "string") key = fCfgRaw;
        else if (typeof fCfgRaw === "object" && fCfgRaw) {
          key = fCfgRaw.key || fCfgRaw.field_key || fCfgRaw.field || fCfgRaw.id;
          width = fCfgRaw.width || fCfgRaw.colSpan || width;
          if (typeof fCfgRaw.visible === "boolean") visible = fCfgRaw.visible;
        }

        if (!key || !visible) continue;

        // built-ins come through as strings too, so allow them through
        const def = fieldsByKey[key] || { key, type: "builtin" };

        rows.push({ def, width });
      }

      if (rows.length) {
        sections.push({
          id: sec.id || "section",
          title: sec.title || "Section",
          columns,
          rows,
        });
      }
      if (String(sec.type || sec.kind || "").toLowerCase() === "related_records") {
        sections.push({
          id: sec.id || `related-${sections.length + 1}`,
          title: sec.title || "Related records",
          type: "related_records",
          related: sec.related || sec.config || {},
          columns,
          rows: [],
        });
      }
    }
  }

  // Fallback ONLY when there is NO view config at all.
  // If a view exists but contains only built-ins (or invalid keys),
  // we should NOT fall back to "all fields" because that looks like the wrong view loaded.
  if (!sections.length && fields.length && !hasAnyViewSectionsConfig) {
    sections.push({
      id: "main",
      title: "Fields",
      columns: 1,
      rows: fields.map((def) => ({ def, width: 1 })),
    });
  }

  return sections;
}


// ✅ helper: normalize field config across legacy config/options shapes
function getFieldConfig(def) {
  return (
    (def?.config && typeof def.config === "object" ? def.config : null) ||
    (def?.options && typeof def.options === "object" ? def.options : null) ||
    {}
  );
}

// ✅ helper: read relationship target slug across common shapes
function getRelationshipTargetSlug(field) {
  const cfg =
    (field?.config && typeof field.config === "object" ? field.config : null) ||
    (field?.options && typeof field.options === "object" ? field.options : null) ||
    {};

  const v =
    cfg?.relation?.contentType ||
    cfg?.relation?.content_type ||
    cfg?.relation?.content_type_slug ||
    cfg?.relation?.slug ||
    cfg?.relatedType ||
    cfg?.content_type ||
    cfg?.contentType ||
    cfg?.targetType ||
    cfg?.target ||
    field?.relatedType ||
    field?.contentType ||
    null;

  if (v && typeof v === "object") {
    return v.slug || v.contentType || v.relatedType || null;
  }

  return v ? String(v) : null;
}

// ✅ helper: detect dynamic choice source slug
function getDynamicChoiceSourceSlug(def) {
  const cfg = getFieldConfig(def);
  const sourceType = cfg?.sourceType || cfg?.source_type || null;
  const optionsSource = cfg?.optionsSource || cfg?.options_source || null;

  if (sourceType) return String(sourceType);
  if (optionsSource === "dynamic" && cfg?.source) return String(cfg.source);
  return null;
}

function documentPreviewKind(file) {
  const mime = String(file?.mime || file?.mime_type || "").toLowerCase();
  const name = String(file?.name || file?.original_name || file?.path || "").toLowerCase();
  if (mime.includes("pdf") || name.endsWith(".pdf")) return "pdf";
  if (mime.includes("officedocument.wordprocessingml") || name.endsWith(".docx")) return "word";
  if (mime.includes("msword") || name.endsWith(".doc")) return "word";
  return "";
}

function RelatedDocumentPreview({ state, onClose }) {
  const [fullScreen, setFullScreen] = useState(false);
  useEffect(() => {
    if (!state?.open) return undefined;
    const close = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [state?.open, onClose]);
  useEffect(() => {
    if (!state?.open) setFullScreen(false);
  }, [state?.open]);
  if (!state?.open) return null;
  return (
    <div role="dialog" aria-modal="true" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,.58)", padding: 16, display: "grid", placeItems: "center" }}>
      <div style={{ width: fullScreen ? "100vw" : "min(1320px,97vw)", height: fullScreen ? "100vh" : "min(90vh,960px)", background: "var(--su-surface,#fff)", borderRadius: fullScreen ? 0 : 14, overflow: "hidden", display: "grid", gridTemplateRows: "auto 1fr" }}>
        <div style={{ padding: 12, borderBottom: "1px solid var(--su-border)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <strong>{state.title || "Document preview"}</strong>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="su-btn" onClick={() => setFullScreen((value) => !value)}>{fullScreen ? "Exit full screen" : "Full screen"}</button>
            <button type="button" className="su-btn" onClick={onClose}>Close</button>
          </div>
        </div>
        <div style={{ position: "relative" }}>
          {state.loading ? <div style={{ padding: 18 }}>Loading preview…</div>
            : state.error ? <div style={{ padding: 18, color: "#b91c1c" }}>{state.error}</div>
              : <iframe title="Document preview" src={state.url} style={{ width: "100%", height: "100%", border: 0 }} />}
        </div>
      </div>
    </div>
  );
}

function RelatedDocumentPixelPicker({ open, onClose, onSelect }) {
  const [items, setItems] = useState([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    setLoading(true);
    setError("");
    api.get("/api/pixels")
      .then((result) => {
        if (!active) return;
        const list = Array.isArray(result) ? result : result?.data || [];
        setItems(list.filter((pixel) => documentPreviewKind({
          mime: pixel.mime_type,
          name: pixel.original_name,
          path: pixel.storage_path,
        })));
      })
      .catch((err) => active && setError(err?.message || "Could not load Pixels."))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [open]);

  if (!open) return null;
  const needle = query.trim().toLocaleLowerCase();
  const visible = items.filter((pixel) => !needle || `${pixel.title || ""} ${pixel.original_name || ""}`.toLocaleLowerCase().includes(needle));
  return (
    <div role="dialog" aria-modal="true" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,.58)", display: "grid", placeItems: "center", padding: 16 }}>
      <div style={{ width: "min(900px,96vw)", maxHeight: "88vh", overflow: "auto", background: "var(--su-surface,#fff)", borderRadius: 14, padding: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <strong>Choose from Pixels / Media Library</strong>
          <button type="button" className="su-btn" onClick={onClose}>Close</button>
        </div>
        <input className="su-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search documents…" style={{ marginTop: 12 }} />
        {loading && <p className="su-text-muted">Loading documents…</p>}
        {error && <p style={{ color: "#991b1b" }}>{error}</p>}
        {!loading && !error && !visible.length && <p className="su-text-muted">No PDF or Word documents found in Pixels.</p>}
        <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
          {visible.map((pixel) => (
            <button key={pixel.id} type="button" className="su-btn" onClick={() => onSelect(pixel)}
              style={{ display: "flex", justifyContent: "space-between", textAlign: "left", gap: 12, padding: 12 }}>
              <span><strong>{pixel.title || pixel.original_name}</strong><br /><small>{pixel.original_name || pixel.storage_path}</small></span>
              <span>{pixel.bucket === "uploads-private" ? "Private" : "Public"}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function RelatedRecordsPanel({ title, config, typeSlug, entryId, navigate, onAddNew }) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [documentPreview, setDocumentPreview] = useState({ open: false, loading: false, url: "", error: "", title: "" });
  const [pixelPickerOpen, setPixelPickerOpen] = useState(false);
  const sourceType = config?.source_type || config?.sourceType;
  const relationshipField = config?.relationship_field || config?.relationshipField;
  const fields = Array.isArray(config?.display_fields) ? config.display_fields : ["title", "status"];

  useEffect(() => {
    let cancelled = false;
    if (!entryId || entryId === "new" || !sourceType || !relationshipField) {
      setLoading(false);
      setRecords([]);
      return undefined;
    }
    (async () => {
      setLoading(true);
      setError("");
      try {
        const qs = new URLSearchParams({ source_type: sourceType, relationship_field: relationshipField });
        if (config?.status_field) qs.set("status_field", config.status_field);
        if (Array.isArray(config?.statuses) && config.statuses.length) qs.set("status", config.statuses.join(","));
        const result = await api.get(`/api/related-records/${encodeURIComponent(typeSlug)}/${encodeURIComponent(entryId)}?${qs}`);
        if (!cancelled) setRecords(Array.isArray(result) ? result : result?.data || []);
      } catch (err) {
        if (!cancelled) setError(err?.message || "Could not load related records.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [entryId, typeSlug, sourceType, relationshipField, config?.status_field, JSON.stringify(config?.statuses || []), refreshKey]);

  const quickUploadEnabled = sourceType === "documents" && config?.quick_upload !== false;
  const acceptedDocuments = config?.accept || ".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const maxDocumentMB = Number(config?.max_size_mb || 25);

  const acceptsFile = (file) => String(acceptedDocuments).split(",").map((part) => part.trim()).filter(Boolean).some((part) => {
    if (part.startsWith(".")) return file.name.toLowerCase().endsWith(part.toLowerCase());
    if (part.endsWith("/*")) return file.type.startsWith(part.slice(0, -1));
    return file.type === part;
  });

  async function uploadDocuments(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || uploading || !quickUploadEnabled) return;
    if (!entryId || entryId === "new") {
      setError(`Save this ${typeSlug.replaceAll("-", " ")} before attaching documents.`);
      return;
    }
    const invalid = files.find((file) => !acceptsFile(file) || (maxDocumentMB && file.size > maxDocumentMB * 1024 * 1024));
    if (invalid) {
      setError(`${invalid.name} must be a PDF, DOC, or DOCX no larger than ${maxDocumentMB} MB.`);
      return;
    }

    setUploading(true);
    setError("");
    try {
      const parent = await api.get(`/api/content/${encodeURIComponent(typeSlug)}/${encodeURIComponent(entryId)}`);
      const canonicalParentId = parent?.id || entryId;
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        setUploadProgress(`Uploading ${index + 1} of ${files.length}: ${file.name}`);
        const stored = await uploadToSupabase(file, {
          bucket: resolveBucketName("private"),
          pathPrefix: `nbsg-documents/${typeSlug}/${canonicalParentId}`,
          makePublic: false,
        });
        const pixel = await api.post("/api/pixels", {
          title: file.name.replace(/\.[^.]+$/, "") || file.name,
          original_name: file.name,
          bucket: stored.bucket,
          storage_path: stored.path,
          mime_type: file.type,
          size_bytes: file.size,
        });
        const documentName = file.name.replace(/\.[^.]+$/, "") || file.name;
        const data = {
          document_name: documentName,
          document_type: config?.default_document_type || "Other",
          document_status: config?.default_document_status || "Received",
          date_received: new Date().toISOString().slice(0, 10),
          file: { ...stored, pixelId: pixel.id, name: file.name, mime: file.type, size: file.size },
          [relationshipField]: canonicalParentId,
        };
        await api.post(`/api/content/${encodeURIComponent(sourceType)}`, {
          title: documentName,
          slug: `${slugify(documentName)}-${Date.now()}-${index + 1}`,
          status: "published",
          data,
        });
      }
      setUploadProgress(`${files.length} document${files.length === 1 ? "" : "s"} attached.`);
      setRefreshKey((value) => value + 1);
    } catch (err) {
      setError(err?.message || "Document upload failed.");
      setUploadProgress("");
    } finally {
      setUploading(false);
    }
  }

  async function attachPixel(pixel) {
    if (!pixel?.bucket || !pixel?.storage_path || uploading) return;
    setUploading(true);
    setError("");
    try {
      const parent = await api.get(`/api/content/${encodeURIComponent(typeSlug)}/${encodeURIComponent(entryId)}`);
      const canonicalParentId = parent?.id || entryId;
      const filename = pixel.original_name || pixel.title || "Document";
      const documentName = filename.replace(/\.[^.]+$/, "") || filename;
      await api.post(`/api/content/${encodeURIComponent(sourceType)}`, {
        title: documentName,
        slug: `${slugify(documentName)}-${Date.now()}`,
        status: "published",
        data: {
          document_name: documentName,
          document_type: config?.default_document_type || "Other",
          document_status: config?.default_document_status || "Received",
          date_received: new Date().toISOString().slice(0, 10),
          file: {
            pixelId: pixel.id,
            bucket: pixel.bucket,
            path: pixel.storage_path,
            publicUrl: pixel.public_url || "",
            name: filename,
            title: pixel.title || documentName,
            caption: pixel.caption || "",
            mime: pixel.mime_type || "",
            size: pixel.size_bytes || 0,
          },
          [relationshipField]: canonicalParentId,
        },
      });
      setPixelPickerOpen(false);
      setUploadProgress("Document attached from Pixels.");
      setRefreshKey((value) => value + 1);
    } catch (err) {
      setError(err?.message || "Could not attach the Pixel document.");
    } finally {
      setUploading(false);
    }
  }

  async function previewDocument(record) {
    const file = record?.data?.file;
    const kind = documentPreviewKind(file);
    if (!file?.bucket || !file?.path || !kind) return;
    setDocumentPreview({ open: true, loading: true, url: "", error: "", title: file.name || record.title || "Document preview" });
    try {
      const signedUrl = file.publicUrl || await getSignedUrl(file.bucket, file.path, 60 * 60);
      const url = kind === "word"
        ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(signedUrl)}`
        : signedUrl;
      setDocumentPreview((current) => ({ ...current, loading: false, url }));
    } catch (err) {
      setDocumentPreview((current) => ({ ...current, loading: false, error: err?.message || "Could not create a preview." }));
    }
  }

  async function removeDocument(record) {
    if (sourceType !== "documents") return;
    const name = record?.data?.document_name || record?.title || "this document";
    if (!window.confirm(`Remove “${name}” from this record?`)) return;
    setError("");
    try {
      await api.del(`/api/content/${encodeURIComponent(sourceType)}/${encodeURIComponent(record.id)}`);
      setRecords((current) => current.filter((item) => item.id !== record.id));
      setUploadProgress("Document removed from this record. Its file remains available in Pixels.");
    } catch (err) {
      setError(err?.message || "Could not remove the document.");
    }
  }

  const valueFor = (record, key) => {
    if (key === "title") return record.title || record.slug;
    const value = record[key] ?? record.data?.[key];
    const labels = record._relationship_labels?.[key] || {};
    if (Array.isArray(value)) return value.map((item) => labels[item] || item).join(", ");
    return labels[value] || value;
  };

  return (
    <div style={{ border: "1px solid var(--su-border)", borderRadius: 10, padding: 12, marginBottom: 12, background: "var(--su-surface)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginBottom: 8 }}>
        <strong style={{ fontSize: 13 }}>{title || "Related records"}</strong>
        {config?.allow_create !== false && sourceType && (
          <button type="button" className="su-btn" onClick={() => onAddNew ? onAddNew(sourceType) : navigate(`/admin/content/${sourceType}/new`)}>Add new</button>
        )}
      </div>
      {quickUploadEnabled && (
        entryId && entryId !== "new" ? (
          <div>
          <div
            onDragEnter={(event) => { event.preventDefault(); if (!uploading) setDragOver(true); }}
            onDragOver={(event) => { event.preventDefault(); if (!uploading) setDragOver(true); }}
            onDragLeave={(event) => { event.preventDefault(); setDragOver(false); }}
            onDrop={(event) => { event.preventDefault(); setDragOver(false); uploadDocuments(event.dataTransfer?.files); }}
            style={{ border: "2px dashed var(--su-border)", borderRadius: 10, padding: 16, marginBottom: 10, textAlign: "center", background: dragOver ? "rgba(59,130,246,0.10)" : "transparent", opacity: uploading ? 0.65 : 1 }}
          >
            <input id={`related-documents-${relationshipField}`} type="file" multiple accept={acceptedDocuments} disabled={uploading}
              style={{ display: "none" }} onChange={(event) => { uploadDocuments(event.target.files); event.target.value = ""; }} />
            <label htmlFor={`related-documents-${relationshipField}`} style={{ cursor: uploading ? "wait" : "pointer", fontWeight: 600 }}>
              {uploading ? uploadProgress : "Drop documents here"}
            </label>
            <div className="su-text-muted" style={{ fontSize: 11, marginTop: 4 }}>PDF, DOC or DOCX · up to {maxDocumentMB} MB each · private storage</div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            <label htmlFor={`related-documents-${relationshipField}`} className="su-btn primary" style={{ cursor: uploading ? "wait" : "pointer" }}>Upload from computer</label>
            <button type="button" className="su-btn" disabled={uploading} onClick={() => setPixelPickerOpen(true)}>Choose from Pixels / Media Library</button>
          </div>
          </div>
        ) : (
          <div className="su-text-muted" style={{ marginBottom: 10 }}>Save this record before attaching documents.</div>
        )
      )}
      {!uploading && uploadProgress && <div style={{ color: "#166534", fontSize: 12, marginBottom: 8 }}>{uploadProgress}</div>}
      {loading && <div className="su-text-muted">Loading…</div>}
      {error && <div style={{ color: "#991b1b" }}>{error}</div>}
      {!loading && !error && !records.length && <div className="su-text-muted">No related records yet.</div>}
      {!loading && records.map((record) => {
        const file = record?.data?.file;
        const canPreview = sourceType === "documents" && !!documentPreviewKind(file) && !!file?.bucket && !!file?.path;
        return (
          <div key={record.id} style={{ display: "flex", alignItems: "stretch", gap: 8, marginTop: 8 }}>
            <button type="button" className="su-btn" onClick={() => navigate(`/admin/content/${sourceType}/${record.slug || record.id}`)}
              style={{ display: "grid", flex: 1, gridTemplateColumns: `repeat(${Math.min(fields.length, 4)}, minmax(0, 1fr))`, textAlign: "left", gap: 10 }}>
              {fields.map((field) => <span key={field}>{String(valueFor(record, field) ?? "")}</span>)}
            </button>
            {canPreview && <button type="button" className="su-btn primary" onClick={() => previewDocument(record)}>Preview</button>}
            {sourceType === "documents" && <button type="button" className="su-btn danger" onClick={() => removeDocument(record)}>Remove</button>}
          </div>
        );
      })}
      <RelatedDocumentPreview state={documentPreview} onClose={() => setDocumentPreview({ open: false, loading: false, url: "", error: "", title: "" })} />
      <RelatedDocumentPixelPicker open={pixelPickerOpen} onClose={() => setPixelPickerOpen(false)} onSelect={attachPixel} />
    </div>
  );
}

// ----------------------------
// ✅ Derived title helpers
// ----------------------------
function getByPath(obj, path) {
  if (!path) return undefined;
  const parts = String(path)
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean);

  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function asPrettyInline(value) {
  if (value == null) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return String(value);

  // name field object common shape
  if (typeof value === "object" && !Array.isArray(value)) {
    const first = value.first || "";
    const last = value.last || "";
    const middle = value.middle || "";
    const title = value.title || "";
    const suffix = value.suffix || "";

    const looksLikeName =
      "first" in value ||
      "last" in value ||
      "middle" in value ||
      "title" in value ||
      "suffix" in value;

    if (looksLikeName) {
      const bits = [];
      if (title) bits.push(String(title));
      if (first) bits.push(String(first));
      if (middle) bits.push(String(middle));
      if (last) bits.push(String(last));
      let out = bits.join(" ").trim();
      if (suffix) out = `${out} ${suffix}`.trim();
      return out;
    }

    // fallback
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  if (Array.isArray(value)) {
    return value.map(asPrettyInline).filter(Boolean).join(", ");
  }

  return String(value);
}

function deriveTitleFromTemplate(template, data) {
  const tpl = String(template || "");
  if (!tpl.trim()) return "";

  // replace {path.to.field} tokens
  const out = tpl.replace(/\{([^}]+)\}/g, (_, tokenRaw) => {
    const token = String(tokenRaw || "").trim();
    if (!token) return "";
    const val = getByPath(data, token);
    return asPrettyInline(val);
  });

  return out.replace(/\s+/g, " ").trim();
}

export default function Editor() {
  const { settings } = useSettings();
  const { user } = useAuth();
  const { typeSlug, entryId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // ✅ only depend on the string value, not the searchParams object
  const viewParam = searchParams.get("view") || "";
  const setViewParamInUrl = useCallback(
    (nextView) => {
      const next = new URLSearchParams(searchParams);
      if (nextView) next.set("view", nextView);
      else next.delete("view");
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );



  const roleUpper = String(user?.role || "VIEWER").toUpperCase();

  const isNew = !entryId || entryId === "new";
  const canRead = useHasPermission('entries.read:'+typeSlug);
  const canCreate = useHasPermission('entries.create:'+typeSlug);
  const canUpdate = useHasPermission('entries.update:'+typeSlug);
  const canPublish = useHasPermission('entries.publish:'+typeSlug);
  const canDelete = useHasPermission('entries.delete:'+typeSlug);
  const [originalStatus,setOriginalStatus] = useState('draft');
  const canEdit = canRead && (isNew ? canCreate : canUpdate && (originalStatus==='draft'||canPublish));

  const [loadingEntry, setLoadingEntry] = useState(!isNew);
  const [loadingType, setLoadingType] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saveMessage, setSaveMessage] = useState("");
  const [pendingNavigation, setPendingNavigation] = useState("");

  // Core entry fields
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [status, setStatus] = useState("draft");

  // Structured custom data from entries.data
  const [data, setData] = useState({});

  // Caches used by FieldInput for relation fields and dynamic choice sources
  const [relatedCache, setRelatedCache] = useState({});
  const [choicesCache, setChoicesCache] = useState({});

  // ✅ resolved payload from API (Option B)
  const [resolved, setResolved] = useState(null);

  // Content type + editor view
  const [contentType, setContentType] = useState(null);
  const [editorViewConfig, setEditorViewConfig] = useState(null);
  const [editorViews, setEditorViews] = useState([]);
  const [activeViewSlug, setActiveViewSlug] = useState("");
  const [activeViewLabel, setActiveViewLabel] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);

  const overallLoading = loadingEntry || loadingType;

  // ✅ core config (from EntryViews builder)
  const coreCfg = useMemo(() => {
    const c =
      editorViewConfig?.core && typeof editorViewConfig.core === "object"
        ? editorViewConfig.core
        : {};
    return {
      titleLabel: c.titleLabel || "Title",
      slugLabel: c.slugLabel || "Slug",
      statusLabel: c.statusLabel || "Status",
      titleMode: c.titleMode || "manual",
      titleTemplate: c.titleTemplate || "",
      hideTitle: !!c.hideTitle,
      hideSlug: !!c.hideSlug,
      hideStatus: !!c.hideStatus,
      formMode: c.formMode === true,
      commentsEnabled: c.commentsEnabled === true,
      hidePreview: c.formMode === true || !!c.hidePreview,
      layout: c.formMode === true ? "stacked" : ["stacked", "toggle"].includes(c.layout) ? c.layout : "split",
      richTextLarge: !!c.richTextLarge,
      defaultStatus: ["draft", "published", "archived"].includes(String(c.defaultStatus || "").toLowerCase())
        ? String(c.defaultStatus).toLowerCase()
        : "draft",
      autoSlugFromTitleIfEmpty: c.autoSlugFromTitleIfEmpty !== false,
    };
  }, [editorViewConfig]);

  useEffect(() => { setPreviewOpen(false); }, [activeViewSlug]);

  // ---------------------------------------------------------------------------
  // Load content type (with fields) + editor views for the current role
  // ---------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;

    async function loadTypeAndView() {
      setLoadingType(true);
      setContentType(null);
      setEditorViewConfig(null);
      setEditorViews([]);
      setError("");

      try {
        const res = await api.get("/api/content-types");
        const list = Array.isArray(res) ? res : res?.data || [];

        const basicCt =
          list.find(
            (t) =>
              t.slug === typeSlug ||
              t.slug?.toLowerCase() === typeSlug?.toLowerCase()
          ) || null;

        if (!basicCt) {
          if (!cancelled) setError(`Content type "${typeSlug}" not found.`);
          return;
        }
        if (cancelled) return;

        let fullCt;
        try {
          const fullRes = await api.get(
            `/api/content-types/${basicCt.id}?all=true`
          );
          fullCt = fullRes?.data || fullRes || basicCt;
        } catch (e) {
          console.warn(
            "Failed to load full content type, falling back to basic",
            e
          );
          fullCt = basicCt;
        }

        if (cancelled) return;
        setContentType(fullCt);

        // editor views
        let views = [];
        if (fullCt && fullCt.id) {
          try {
            const vRes = await api.get(
              `/api/content-types/${
                fullCt.id
              }/editor-views?role=${encodeURIComponent(roleUpper)}&_=${Date.now()}`
            );
            const rawViews = vRes?.data ?? vRes;
            if (Array.isArray(rawViews)) views = rawViews;
            else if (rawViews && Array.isArray(rawViews.views))
              views = rawViews.views;
          } catch (err) {
            console.warn(
              "[Editor] Failed to load editor views for type; falling back to auto layout",
              err?.response?.data || err
            );
          }
        }

        if (!cancelled) setEditorViews(views || []);

        // choose view
        let chosenView = null;
        if (views && views.length) {
          const defaultView =
            views.find((v) => {
              const cfg = normalizeConfig(v.config || {});
              const dRoles = Array.isArray(cfg.default_roles)
                ? cfg.default_roles.map((r) => String(r || "").toUpperCase())
                : [];
              if (dRoles.length) return dRoles.includes(roleUpper);
              return !!v.is_default;
            }) || views[0];

          if (viewParam) {
            const fromUrl = views.find((v) => v.slug === viewParam);
            chosenView = fromUrl || defaultView;
          } else {
            chosenView = defaultView;
          }
        }

        if (chosenView) {
          if (!cancelled) {
            setActiveViewSlug(chosenView.slug);
            setActiveViewLabel(
              chosenView.label ||
                chosenView.name ||
                chosenView.title ||
                chosenView.slug
            );
            setEditorViewConfig(normalizeConfig(chosenView.config));
          }

          // ✅ keep URL in sync, but only when needed
          if (viewParam !== chosenView.slug) {
           setViewParamInUrl(chosenView.slug);
         }
        } else {
          if (!cancelled) {
            setActiveViewSlug("");
            setActiveViewLabel("");
            setEditorViewConfig({});
          }
          if (viewParam) {
            setViewParamInUrl("");
          }
        }
      } catch (err) {
        console.error("Failed to load content types", err);
        if (!cancelled)
          setError(err.message || "Failed to load content type");
      } finally {
        if (!cancelled) setLoadingType(false);
      }
    }

    loadTypeAndView();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeSlug, roleUpper, viewParam]);

  const sections = useMemo(
    () => buildLayoutFromView(contentType, editorViewConfig),
    [contentType, editorViewConfig]
  );

  // ---------------------------------------------------------------------------
  // ✅ Build caches for relationship fields + dynamic choice sources
  // ---------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;

    async function loadCaches() {
      const fields = Array.isArray(contentType?.fields) ? contentType.fields : [];
      if (!fields.length) {
        setRelatedCache({});
        setChoicesCache({});
        return;
      }

      const relSlugs = new Set();
      const choiceSlugs = new Set();

      for (const f of fields) {
        const type = String(f?.type || "").toLowerCase();

        if (type === "relation" || type === "relationship") {
          const slug = getRelationshipTargetSlug(f);
          if (slug) relSlugs.add(slug);
        }

        const isChoice = ["radio", "dropdown", "checkbox", "select", "multiselect"].includes(type);
        if (isChoice) {
          const cfg = getFieldConfig(f);
          const sourceType = cfg?.sourceType || cfg?.source_type;
          const optionsSource = cfg?.optionsSource || cfg?.options_source;

          if (sourceType || optionsSource === "dynamic") {
            const sourceSlug = getDynamicChoiceSourceSlug(f);
            if (sourceSlug) choiceSlugs.add(String(sourceSlug));
          }
        }
      }

      async function fetchList(slug) {
        const res = await api.get(`/api/content/${encodeURIComponent(slug)}?limit=200`);
        const data = res?.data ?? res;

        const list =
          data?.entries ||
          data?.items ||
          (Array.isArray(data) ? data : null) ||
          [];

        return Array.isArray(list) ? list : [];
      }

      const nextRelated = {};
      for (const slug of relSlugs) {
        try {
          if (cancelled) return;
          nextRelated[slug] = await fetchList(slug);
        } catch {
          nextRelated[slug] = [];
        }
      }

      const nextChoices = {};
      for (const slug of choiceSlugs) {
        try {
          if (cancelled) return;
          nextChoices[slug] = await fetchList(slug);
        } catch {
          nextChoices[slug] = [];
        }
      }

      if (!cancelled) {
        setRelatedCache(nextRelated);
        setChoicesCache(nextChoices);
      }
    }

    loadCaches();

    return () => {
      cancelled = true;
    };
    // ✅ avoid refetch loops from array identity churn
  }, [contentType?.id]);

  // ---------------------------------------------------------------------------
  // Load existing entry (edit mode only)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (isNew) {
      setTitle("");
      setSlug("");
      setStatus(canPublish ? (coreCfg.defaultStatus || "draft") : "draft");
      setOriginalStatus("draft");
      setData({});
      setResolved(null);
      setLoadingEntry(false);
      return;
    }

    let cancelled = false;

    async function load() {
      setLoadingEntry(true);
      setError("");
      setSaveMessage("");
      try {
        const res = await api.get(`/api/content/${typeSlug}/${entryId}`);
        if (res && res.ok === false) {
          throw new Error(res.error || res.detail || "Failed to load entry");
        }
        // A raw API entry has top-level title/slug/status and a nested `data`.
        // Never mistake that data payload for the entire entry (Pages do not
        // repeat their title and slug inside `data`, unlike some other types).
        const entry = res?.entry ||
          (res && (res.id || res.slug || res.content_type_id) ? res : null) ||
          res?.data || res;
        if (cancelled) return;

        setResolved(entry?._resolved || null);

        const rawData =
          entry && typeof entry.data === "object" && entry.data !== null ? entry.data : {};
        let entryData = rawData && typeof rawData === "object" ? { ...rawData } : {};

        const SYSTEM_KEYS = new Set([
          "id",
          "content_type_id",
          "data",
          "created_at",
          "updated_at",
          "title",
          "slug",
          "status",
          "_title",
          "_slug",
          "_status",
          "version",
          "version_of",
          "published_at",
          "_resolved",
          "tenant_id",
        ]);

        Object.entries(entry || {}).forEach(([k, v]) => {
          if (SYSTEM_KEYS.has(k)) return;
          if (entryData[k] === undefined) entryData[k] = v;
        });

        while (
          entryData &&
          typeof entryData === "object" &&
          entryData.undefined &&
          typeof entryData.undefined === "object"
        ) {
          entryData = { ...entryData, ...entryData.undefined };
          delete entryData.undefined;
        }

        const loadedTitle = entry.title ?? entryData.title ?? entryData._title ?? "";
        const loadedSlug = entry.slug ?? entryData.slug ?? entryData._slug ?? "";
        const loadedStatus = entry.status ?? entryData.status ?? entryData._status ?? "draft";

        setTitle(loadedTitle);
        setSlug(loadedSlug);
        setStatus(loadedStatus);
        setOriginalStatus(loadedStatus);
        setData(entryData || {});
      } catch (err) {
        console.error("Failed to load entry", err);
        if (!cancelled) setError(err.message || "Failed to load entry");
      } finally {
        if (!cancelled) setLoadingEntry(false);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [isNew, typeSlug, entryId, coreCfg.defaultStatus, canPublish]);

  function saveBeforeNavigate(destination, message = "Save this entry before continuing?") {
    const shouldSave = window.confirm(
      `${message}\n\nChoose OK to save and continue, or Cancel to stay on this entry.`
    );
    if (!shouldSave) return;
    setPendingNavigation(destination);
    window.setTimeout(() => document.getElementById("serviceup-entry-form")?.requestSubmit(), 0);
  }

  function handleAddRelated(sourceType) {
    saveBeforeNavigate(
      `/admin/content/${sourceType}/new`,
      "Save this entry before opening a new related record?"
    );
  }

  // ---------------------------------------------------------------------------
  // ✅ Derive Title live from template (if enabled in view)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!coreCfg) return;
    if ((coreCfg.titleMode || "manual") !== "template") return;

    const derived = deriveTitleFromTemplate(coreCfg.titleTemplate || "", data || {});
    if (!derived) return;

    setTitle(derived);

    if (coreCfg.autoSlugFromTitleIfEmpty && !String(slug || "").trim()) {
      setSlug(slugify(derived));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coreCfg.titleMode, coreCfg.titleTemplate, data]);

  // ---------------------------------------------------------------------------
  // Save / Delete
  // ---------------------------------------------------------------------------
  async function handleSave(e) {
    if (!canEdit || (!canPublish && status !== "draft")) { e?.preventDefault?.(); return; }
    e.preventDefault();
    setError("");
    setSaveMessage("");

    const computedTitle =
      (coreCfg.titleMode === "template"
        ? deriveTitleFromTemplate(coreCfg.titleTemplate || "", data || {}) || title
        : title) || "";

    if (!computedTitle.trim()) {
      setError("Title is required.");
      return;
    }

    // ✅ always slugify user-provided slug, or derive from title
    const finalSlug = slugify((slug || "").trim() || computedTitle);

    try {
      setSaving(true);

      const sanitized = {};
      if (data && typeof data === "object") {
        Object.entries(data).forEach(([k, v]) => {
          if (!k || k === "undefined") return;
          sanitized[k] = v;
        });
      }

      const mergedData = {
        ...sanitized,
        title: computedTitle.trim(),
        slug: finalSlug,
        status,
        _title: computedTitle.trim(),
        _slug: finalSlug,
        _status: status,
      };

      const payload = {
        title: computedTitle.trim(),
        slug: finalSlug,
        status,
        data: mergedData,
      };

      if (isNew) {
        const res = await api.post(`/api/content/${typeSlug}`, payload);
        if (res && res.ok === false) {
          throw new Error(res.error || res.detail || "Failed to create entry");
        }

        const created = res.entry || res.data || res;
        setResolved(created?._resolved || null);

        const newId = created?.id ?? created?.entry?.id ?? created?.data?.id ?? null;
        const newSlug =
          created?.slug ?? created?.entry?.slug ?? created?.data?.slug ?? finalSlug;

        if (newId) {
          navigate(pendingNavigation || `/admin/content/${typeSlug}/${newSlug || newId}`, { replace: true });
          setPendingNavigation("");
          setSaveMessage("Entry created.");
        } else {
          setSaveMessage("Entry created (reload list to see it).");
        }
      } else {
        const res = await api.put(`/api/content/${typeSlug}/${entryId}`, payload);
        if (res && res.ok === false) {
          throw new Error(res.error || res.detail || "Failed to save entry");
        }

        const updated = res?.entry ||
          (res && (res.id || res.slug || res.content_type_id) ? res : null) ||
          res?.data || res;
        setResolved(updated?._resolved || null);

        if (updated) {
          const entryData = updated.data || mergedData;

          const loadedTitle =
            updated.title ?? entryData.title ?? entryData._title ?? computedTitle;
          const loadedSlug = updated.slug ?? entryData.slug ?? entryData._slug ?? finalSlug;
          const loadedStatus =
            updated.status ?? entryData.status ?? entryData._status ?? status;

          setTitle(loadedTitle);
          setSlug(loadedSlug);
          setStatus(loadedStatus);
        setOriginalStatus(loadedStatus);
          setData(entryData);

          if (!pendingNavigation && loadedSlug && loadedSlug !== entryId) {
            navigate(`/admin/content/${typeSlug}/${loadedSlug}`, { replace: true });
          }
        }

        setSaveMessage("Entry saved.");
        if (pendingNavigation) {
          const destination = pendingNavigation;
          setPendingNavigation("");
          navigate(destination);
        }
      }
    } catch (err) {
      console.error("Failed to save entry", err);
      setError(err.message || "Failed to save entry");
      setPendingNavigation("");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!isNew && (!canDelete || (originalStatus!=="draft"&&!canPublish))) return;
    if (isNew) {
      navigate(`/admin/content/${typeSlug}`);
      return;
    }

    if (!window.confirm("Delete this entry? This cannot be undone.")) return;

    try {
      setSaving(true);
      setSaveMessage("");
      // NOTE: api wrappers typically use `.delete`, not `.del`
      const res = await api.delete(`/api/content/${typeSlug}/${entryId}`);
      if (res && res.ok === false) {
        throw new Error(res.error || res.detail || "Failed to delete entry");
      }
      navigate(`/admin/content/${typeSlug}`);
    } catch (err) {
      console.error("Failed to delete entry", err);
      setError(err.message || "Failed to delete entry");
    } finally {
      setSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Preview helpers
  // ---------------------------------------------------------------------------
  const previewData = useMemo(
    () => ({ ...data, title, slug, status }),
    [data, title, slug, status]
  );

  const fieldDefByKey = useMemo(() => {
    const map = {};
    const f = Array.isArray(contentType?.fields) ? contentType.fields : [];
    for (const def of f) {
      const key = def?.field_key || def?.key;
      if (key) map[key] = { ...def, key };
    }
    return map;
  }, [contentType]);

  // ✅ hide system-ish keys from the preview list
  const customFieldEntries = useMemo(() => {
    const SYSTEM = new Set(["title", "slug", "status", "_title", "_slug", "_status"]);
    return Object.entries(data || {}).filter(([k]) => !SYSTEM.has(k));
  }, [data]);

  function userLabelFromResolved(user, display) {
    if (!user) return "";
    const name = user.name || "";
    const email = user.email || "";
    if (display === "email") return email || name || "";
    if (display === "name") return name || email || "";
    return name && email ? `${name} — ${email}` : name || email || "";
  }

  function prettyValue(v) {
    if (v === null || v === undefined) return "";
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      return String(v);
    if (Array.isArray(v)) {
      if (!v.length) return "";
      if (v.every((x) => typeof x === "string" || typeof x === "number"))
        return v.join(", ");
      return JSON.stringify(v);
    }
    if (typeof v === "object") {
      if (v.label && (typeof v.value === "string" || typeof v.value === "number")) {
        return `${v.label} (${v.value})`;
      }
      if (v.label && !v.value) return String(v.label);
      return JSON.stringify(v);
    }
    return String(v);
  }

  function prettyValueForField(key, v) {
    const def = fieldDefByKey[key];
    const type = String(def?.type || "").toLowerCase();

    if (type === "relation_user") {
      const userFields = resolved?.userFields || {};
      const usersById = resolved?.usersById || {};
      const cfg = userFields[key] || def?.config || {};
      const display = cfg?.display || "name_email";

      if (Array.isArray(v)) {
        return v
          .map((id) => userLabelFromResolved(usersById[id], display) || String(id))
          .filter(Boolean)
          .join(", ");
      }

      if (typeof v === "string") {
        return userLabelFromResolved(usersById[v], display) || v;
      }
      return "";
    }

    return prettyValue(v);
  }

  const hideJson = roleUpper !== "ADMIN" || !!settings?.hideJsonByRole?.[roleUpper];

  if (overallLoading) {
    return <LoadingPanel label="Loading editor…" />;
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  if (!canRead || (isNew && !canCreate)) return <div className="su-card">You do not have access to this entry.</div>;
  return (
    <div className={`su-grid ${coreCfg.layout === "split" ? "cols-2" : "su-entry-layout-stacked"}`}>
      {!coreCfg.hidePreview && coreCfg.layout === "toggle" && (
        <div className="su-entry-mode-bar">
          <button type="button" className="su-btn primary su-preview-toggle" onClick={() => setPreviewOpen((open) => !open)} aria-pressed={previewOpen}>
            <span aria-hidden="true">{previewOpen ? "✎" : "◫"}</span>
            {previewOpen ? "Back to editor" : "Preview entry"}
          </button>
        </div>
      )}
      {/* LEFT: Editor card */}
      {!(coreCfg.layout === "toggle" && previewOpen) && <div className="su-card">
        <div className="su-entry-heading">
          <h2 style={{ margin: 0 }}>{coreCfg.formMode && editorViews.find((view) => view.slug === activeViewSlug)?.label || (isNew ? `New ${typeSlug} entry` : `Edit ${typeSlug}`)}</h2>
        </div>

        {settings?.showEntryViewSwitcher !== false && editorViews.length > 1 && (
          <div className="su-card su-mb-md">
            <div className="su-card-body su-flex su-flex-wrap su-gap-sm su-items-center">
              <span className="su-text-sm su-text-muted">Views:</span>
              {editorViews.map((v) => {
                const cfg = normalizeConfig(v.config || {});
                const dRoles = Array.isArray(cfg.default_roles)
                  ? cfg.default_roles.map((r) => String(r || "").toUpperCase())
                  : [];
                const isDefaultForRole = dRoles.length ? dRoles.includes(roleUpper) : !!v.is_default;

                return (
                  <button
                    key={v.slug}
                    type="button"
                    className={"su-btn su-view-btn" + (v.slug === activeViewSlug ? " primary" : "")}
                    onClick={() => {
                      if (v.slug === activeViewSlug) return;
                      // ✅ drive selection via URL param; loader effect will apply config
                      setViewParamInUrl(v.slug);
                    }}
                  >
                    {v.label || v.name || v.title || v.slug}
                    {isDefaultForRole && <span className="su-chip-badge">default</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {error && (
          <div
            style={{
              marginBottom: 12,
              padding: "8px 10px",
              borderRadius: 10,
              border: "1px solid #fecaca",
              background: "#fef2f2",
              color: "#991b1b",
              fontSize: 13,
            }}
          >
            {error}
          </div>
        )}

        {saveMessage && !error && (
          <div
            style={{
              marginBottom: 12,
              padding: "8px 10px",
              borderRadius: 10,
              border: "1px solid #bbf7d0",
              background: "#ecfdf3",
              color: "#166534",
              fontSize: 13,
            }}
          >
            {saveMessage}
          </div>
        )}

        <form id="serviceup-entry-form" onSubmit={handleSave}>
          {!canEdit && <p role="status">Read-only entry</p>}
          <fieldset disabled={!canEdit} style={{border:0,padding:0,margin:0,minWidth:0}}>
          {/* Core fields */}
          <div className={coreCfg.layout === "stacked" ? "su-entry-core-row" : ""} style={{ display: "grid", gap: 12, marginBottom: 20 }}>
            {!coreCfg.hideTitle && (
              <label style={{ fontSize: 13 }}>
                {coreCfg.titleLabel || "Title"}
                <input
                  className="su-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={coreCfg.titleMode === "template" ? "Enter a name, or complete the name fields below" : "My great entry"}
                />
                {coreCfg.titleMode === "template" && (
                  <span style={{ display: "block", marginTop: 4, fontSize: 11, opacity: 0.7 }}>
                    This title will update automatically when the configured name fields are completed.
                  </span>
                )}
              </label>
            )}

            {!coreCfg.hideSlug && (
              <label style={{ fontSize: 13 }}>
                {coreCfg.slugLabel || "Slug"}
                <input
                  className="su-input"
                  value={slug}
                  // ✅ keep slugs clean as the user types
                  onChange={(e) => setSlug(slugify(e.target.value))}
                  placeholder={slugify(title || "my-entry")}
                />
              </label>
            )}

            {!coreCfg.hideStatus && (
              <label style={{ fontSize: 13 }}>
                {coreCfg.statusLabel || "Status"}
                <select
                  className="su-select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                >
                  <option value="draft">Draft</option>
                  <option value="published" disabled={!canPublish}>Published</option>
                  <option value="archived" disabled={!canPublish}>Archived</option>
                </select>
              </label>
            )}
          </div>

          {/* Structured fields */}
          <div style={{ marginBottom: 16 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 8,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 14 }}>Fields</h3>
            </div>

            {!sections.length && (
              <p style={{ fontSize: 12, opacity: 0.7 }}>
                No fields are configured for this content type yet.
              </p>
            )}

            {sections.map((section) => section.type === "related_records" ? (
              <RelatedRecordsPanel
                key={section.id}
                title={section.title}
                config={section.related}
                typeSlug={typeSlug}
                entryId={entryId}
                navigate={navigate}
                onAddNew={handleAddRelated}
              />
            ) : (
              <div
                key={section.id}
                style={{
                  border: "1px solid var(--su-border)",
                  borderRadius: 10,
                  padding: 12,
                  marginBottom: 12,
                  background: "var(--su-surface)",
                }}
              >
                {section.title && (
                  <div style={{ marginBottom: 8, fontSize: 13, fontWeight: 600 }}>
                    {section.title}
                  </div>
                )}

                <div
                  style={{
                    display: "grid",
                    gap: 12,
                    gridTemplateColumns: `repeat(${section.columns || 1}, minmax(0, 1fr))`,
                  }}
                >
                  {section.rows.map(({ def, width }) => {
                    const key = def && def.key;
                    if (!key) return null;
                    const value = data ? data[key] : undefined;

                    return (
                      <div key={key} style={{ gridColumn: `span ${width || 1}` }}>
                        <div style={{ display: "grid", gap: 6 }}>
                          <label style={{ fontSize: 13, fontWeight: 600 }}>
                            {def.label || def.name || def.key}
                          </label>

                          <FieldInput
                            field={{ ...def, editor_large: coreCfg.richTextLarge }}
                            value={value}
                            onChange={(val) => {
                              if (!key) return;
                              setData((prev) => ({ ...(prev || {}), [key]: val }));
                            }}
                            relatedCache={relatedCache}
                            choicesCache={choicesCache}
                            resolved={resolved}
                            entryContext={{
                              typeSlug,
                              entryId,
                              saveBeforeNavigate: (destination) => saveBeforeNavigate(
                                destination,
                                "Save this entry before opening the related record?"
                              ),
                            }}
                          />

                          {(def.help || def.description) && (
                            <div style={{ fontSize: 12, opacity: 0.7 }}>
                              {def.help || def.description}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          </fieldset>
          {/* Actions */}
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            {canEdit && <button className="su-btn primary" type="submit" disabled={saving}>
              {saving ? "Saving…" : coreCfg.formMode ? "Submit" : isNew ? "Create entry" : "Save entry"}
            </button>}
            <button className="su-btn" type="button" onClick={() => navigate(-1)} disabled={saving}>
              Back
            </button>
            {(isNew || (canDelete && (originalStatus === "draft" || canPublish))) && <button
              className="su-btn"
              type="button"
              onClick={handleDelete}
              disabled={saving}
              style={{
                borderColor: "#fecaca",
                background: "#fef2f2",
                color: "#b91c1c",
              }}
            >
              {isNew ? "Cancel" : "Delete"}
            </button>}
          </div>
        </form>
      </div>}

      {/* RIGHT: Preview card (can be hidden by view config) */}
      {!coreCfg.hidePreview && (coreCfg.layout !== "toggle" || previewOpen) && (
        <div className="su-card su-preview-panel">
          <h2 style={{ marginTop: 0, marginBottom: 12 }}>Preview</h2>

          <div
            style={{
              borderRadius: 10,
              border: "1px solid var(--su-border)",
              padding: 12,
              marginBottom: 16,
            }}
          >
            <div style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 16, fontWeight: 600 }}>
                {title || "(untitled entry)"}
              </div>
              <div style={{ fontSize: 12, opacity: 0.7 }}>
                /{slug || slugify(title || "my-entry")} ·{" "}
                <span style={{ textTransform: "uppercase" }}>{status}</span>
              </div>
            </div>

            <div style={{ borderTop: "1px solid var(--su-border)", paddingTop: 8 }}>
              {customFieldEntries.length === 0 && (
                <p style={{ fontSize: 12, opacity: 0.7 }}>No fields yet.</p>
              )}

              {customFieldEntries.map(([k, v]) => (
                <div
                  key={k}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "120px minmax(0,1fr)",
                    gap: 8,
                    padding: "4px 0",
                    fontSize: 13,
                  }}
                >
                  <div style={{ opacity: 0.7 }}>{k}</div>
                  <div className="su-preview-value">
                    {String(fieldDefByKey[k]?.type || "").toLowerCase() === "panels"
                      ? <PanelsPreview field={fieldDefByKey[k]} value={v} />
                      : isRichTextDocument(v) ? <RichTextContent value={v} /> : prettyValueForField(k, v)}
                  </div>
                </div>
              ))}
            </div>
          </div>

        </div>
      )}
      {!isNew && roleUpper === "ADMIN" && coreCfg.commentsEnabled && (
        <EntryComments key={`${typeSlug}/${entryId}`} typeSlug={typeSlug} entryId={entryId} />
      )}
      {!hideJson && !coreCfg.formMode && (
        <div className="su-card su-entry-json">
          <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: 16 }}>Entry JSON</h2>
          <pre className="su-code-block">{JSON.stringify(previewData, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}
