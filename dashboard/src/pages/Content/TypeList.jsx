import useHasPermission from '../../hooks/useHasPermission';
import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { useSettings } from '../../context/SettingsContext';
import LoadingPanel from '../../components/LoadingPanel';
import { useAuth } from '../../context/AuthContext';

// ✅ NEW: list/widget display helper (handles repeaters, nested repeaters, etc.)
import { formatFieldValueForList } from '../../components/FieldInput';
import { isRichTextDocument, richTextToPlainText } from '../../components/RichTextContent';
import { sortRows } from '../../utils/listSort';
import { previewAssetUrl } from '../../utils/previewAssets';


// ---------------------------------------------------------------------------
// Title template helpers (mirrors Entry Editor view logic)
// ---------------------------------------------------------------------------
function getByPath(obj, path) {
  if (!path) return undefined;
  const parts = String(path)
    .split('.')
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
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map(asPrettyInline).filter(Boolean).join(', ');
  }
  if (typeof value === 'object') {
    // common name-field shape
    const first = value.first || '';
    const last = value.last || '';
    if (first || last) return `${first} ${last}`.trim();
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function deriveTitleFromTemplate(template, data) {
  const tpl = String(template || '');
  if (!tpl.trim()) return '';
  const out = tpl.replace(/\{([^}]+)\}/g, (_, tokenRaw) => {
    const token = String(tokenRaw || '').trim();
    if (!token) return '';
    const val = getByPath(data, token);
    return asPrettyInline(val);
  });
  return out.replace(/\s+/g, ' ').trim();
}

// Built-in columns that exist on every entry coming from the API
const BUILTIN_KEYS = ['title', 'slug', 'status', 'created_at', 'updated_at'];

// Local-storage helpers so each content type "remembers" the last columns used
function loadListColumns(typeSlug) {
  try {
    const raw = window.localStorage.getItem(`su:list-columns:${typeSlug}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch (e) {
    console.warn('[TypeList] Failed to read list columns from localStorage', e);
  }
  return [];
}

function saveListColumns(typeSlug, cols) {
  try {
    window.localStorage.setItem(
      `su:list-columns:${typeSlug}`,
      JSON.stringify(cols || []),
    );
  } catch (e) {
    console.warn('[TypeList] Failed to save list columns', e);
  }
}

// Inspect the rows to discover all keys that can be shown as columns
function collectKeysFromRows(rows) {
  const set = new Set(BUILTIN_KEYS);
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;

    // top-level keys
    for (const key of Object.keys(row)) {
      if (key === 'id' || key === '_id' || key === 'data') continue;
      set.add(key);
    }

    // nested data object for custom fields
    if (row.data && typeof row.data === 'object') {
      for (const key of Object.keys(row.data)) {
        set.add(key);
      }
    }
  }
  return Array.from(set);
}

// For now we just use "title" as the label/identifier
function getIdentifierKeyForType() {
  return 'title';
}

// Heuristic helpers for rendering values nicely
function looksLikeDateKey(key) {
  return /date|_at$/i.test(key);
}

function looksLikeImageKey(key) {
  return /image|thumbnail|thumb|cover|photo|featured/i.test(key);
}

function looksLikeDescriptionKey(key) {
  return /description|desc|excerpt|summary|bio|content/i.test(key);
}

function formatDate(value) {
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return value;
    return d.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return value;
  }
}

function getImageUrlFromValue(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length) {
    return getImageUrlFromValue(value[0]);
  }
  if (typeof value === 'object') {
    if (value.url) return value.url;
    if (value.src) return value.src;
    if (value.publicUrl) return value.publicUrl;
  }
  return null;
}

function summarizeArray(arr) {
  const len = arr.length;
  if (!len) return '';
  if (len === 1) {
    const v = arr[0];
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      return v.title || v.name || v.slug || JSON.stringify(v);
    }
    return String(v);
  }
  return `${len} items`;
}

function relationshipTarget(field) {
  const cfg = field?.config || field?.options || {};
  const rel = cfg?.relation || {};
  const raw = rel.content_type_slug || rel.contentType || rel.content_type || rel.slug ||
    cfg.relatedType || cfg.content_type || cfg.contentType || cfg.targetType || cfg.target;
  return typeof raw === 'object' ? raw.slug || raw.content_type || raw.relatedType : raw;
}

export default function TypeList() {
  const navigate = useNavigate();
  const { type: typeSlugParam, typeSlug: typeSlugAlt } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();

  // ✅ stable dependency for the effect (reruns when query string changes)
  const viewParam = searchParams.toString();

  // Depending on how the route is declared it might be :type or :typeSlug
  const typeSlug = typeSlugParam || typeSlugAlt;

  const { user } = useAuth();
  const role = user?.role || 'VIEWER';
  const roleUpper = role.toUpperCase();

  // 🔔 listen for global “list views changed” bumps
  const { listViewsVersion, settings } = useSettings();
  const hideJson = !!settings?.hideJsonByRole?.[roleUpper];

  const [rows, setRows] = useState([]);
  const [deletingId, setDeletingId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [availableKeys, setAvailableKeys] = useState([]);
  const [titleKey, setTitleKey] = useState('title');

  const [contentType, setContentType] = useState(null);
  const [relationshipLabels, setRelationshipLabels] = useState({});
  const [relatedColumnValues, setRelatedColumnValues] = useState({});

  // List-view state coming from the backend
  const [listViews, setListViews] = useState([]);
  const [activeViewSlug, setActiveViewSlug] = useState('');
  const [activeViewLabel, setActiveViewLabel] = useState('');

  const [columns, setColumns] = useState([]);
  const [searchText, setSearchText] = useState('');
  const [interactiveFilterValues, setInteractiveFilterValues] = useState({});
  const [taxonomyFilterOptions, setTaxonomyFilterOptions] = useState({});

  // ---------------------------------------------------------------------------
  // Load entries, content-type metadata, and list views
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!typeSlug) return;
    let cancelled = false;

    (async () => {
      setLoading(true);
      setRows([]);
      setColumns([]);
      setListViews([]);
      setActiveViewSlug('');
      setActiveViewLabel('');
      setError('');
      try {
        // 1) Load entries for this content type (by slug)
        const entriesRes = await api.get(`/api/content/${typeSlug}`);
        const list = Array.isArray(entriesRes)
          ? entriesRes
          : entriesRes?.data || [];
        if (cancelled) return;
        setRows(list);

        const keys = collectKeysFromRows(list);
        if (cancelled) return;
        setAvailableKeys(keys);

        const idKey = getIdentifierKeyForType();
        setTitleKey(idKey);

        // 2) Try to resolve the content type
        let ct = null;

        try {
          const typesRes = await api.get('/api/content-types');
          const types = Array.isArray(typesRes)
            ? typesRes
            : typesRes?.data || [];
          if (Array.isArray(types)) {
            ct = types.find(
              (t) =>
                t &&
                (t.slug === typeSlug ||
                  t.id === typeSlug ||
                  t.key === typeSlug),
            );
          }
        } catch (err) {
          console.warn(
            '[TypeList] Failed to load content types (will still show entries)',
            err?.response?.data || err,
          );
        }

        if (ct?.id) {
          try {
            const full = await api.get(`/api/content-types/${ct.id}?all=true`);
            ct = full?.data || full || ct;
          } catch (err) {
            console.warn('[TypeList] Failed to load field definitions', err);
          }
        }
        if (!cancelled) setContentType(ct || null);

        const nextRelationshipLabels = {};
        const relationFields = (ct?.fields || []).filter((field) => ['relation', 'relationship'].includes(String(field?.type || '').toLowerCase()));
        for (const field of relationFields) {
          const target = relationshipTarget(field);
          if (!target || nextRelationshipLabels[target]) continue;
          try {
            const related = await api.get(`/api/content/${encodeURIComponent(target)}?limit=500`);
            const items = Array.isArray(related) ? related : related?.data || [];
            nextRelationshipLabels[target] = Object.fromEntries(items.map((item) => [item.id, item.title || item.data?.title || item.slug || item.id]));
          } catch {
            nextRelationshipLabels[target] = {};
          }
        }
        if (!cancelled) setRelationshipLabels(nextRelationshipLabels);

        // 3) Load list views for this content type + role
        let views = [];
        if (ct && ct.id) {
          try {
            const viewsRes = await api.get(
              `/api/content-types/${ct.id}/list-views?role=${encodeURIComponent(
                roleUpper,
              )}`,
            );

            const rawViews =
              (viewsRes && viewsRes.data) != null ? viewsRes.data : viewsRes;
            if (Array.isArray(rawViews)) {
              views = rawViews;
            } else if (rawViews && Array.isArray(rawViews.views)) {
              views = rawViews.views;
            } else {
              views = [];
            }
          } catch (err) {
            console.warn(
              '[TypeList] Failed to load list views for type; falling back to local layout',
              err?.response?.data || err,
            );
          }
        }

        if (cancelled) return;

        setListViews(views || []);

        const viewFromUrl = searchParams.get('view') || '';
        const keysFromRows = keys;

        let effectiveCols = [];
        let chosenView = null;

        if (views && views.length) {
          // Prefer view whose config.default_roles includes this role.
          const defaultView =
            views.find((v) => {
              const cfg = v.config || {};
              const dRoles = Array.isArray(cfg.default_roles)
                ? cfg.default_roles.map((r) => String(r || '').toUpperCase())
                : [];
              if (dRoles.length) return dRoles.includes(roleUpper);
              return !!v.is_default;
            }) || views[0];

          // If URL asks for a specific view and it exists, honour it
          if (viewFromUrl) {
            const fromUrl = views.find((v) => v.slug === viewFromUrl);
            chosenView = fromUrl || defaultView;
          } else {
            chosenView = defaultView;
          }

          if (chosenView) {
            setActiveViewSlug(chosenView.slug);
            setActiveViewLabel(
              chosenView.label ||
                chosenView.name ||
                chosenView.title ||
                chosenView.slug,
            );

            const cfgCols = (chosenView.config && chosenView.config.columns) || [];
            // 🔑 Do NOT filter by keysFromRows — always show configured columns
            const cfgKeys = cfgCols.map((c) => c.key).filter(Boolean);

            if (cfgKeys.length) effectiveCols = cfgKeys;
          }
        }

        // If no view-based configuration, fall back to localStorage or generic defaults
        if (!effectiveCols.length) {
          const storedCols = loadListColumns(typeSlug);
          const base = storedCols.length ? storedCols : keysFromRows;
          effectiveCols = base.filter((k) => k && k !== 'id' && k !== '_id');

          if (!views || !views.length) {
            setActiveViewSlug('');
            setActiveViewLabel('');
            if (searchParams.get('view')) {
              const next = new URLSearchParams(searchParams);
              next.delete('view');
              setSearchParams(next);
            }
          }
        } else {
          // Ensure URL matches chosenView when we do have list views
          if (chosenView) {
            const currentViewParam = searchParams.get('view');
            if (currentViewParam !== chosenView.slug) {
              const next = new URLSearchParams(searchParams);
              next.set('view', chosenView.slug);
              setSearchParams(next);
            }
          }
        }

        if (cancelled) return;

        setColumns(effectiveCols);
        saveListColumns(typeSlug, effectiveCols);
      } catch (e) {
        console.error('[TypeList] Error loading entries', e);
        if (!cancelled) setError('Failed to load entries for this content type.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [typeSlug, roleUpper, listViewsVersion, viewParam]); // ✅ correct deps

  // ---------------------------------------------------------------------------
  // Derived state
  // ---------------------------------------------------------------------------
  const activeView = useMemo(() => {
    if (!listViews?.length || !activeViewSlug) return null;
    return listViews.find((v) => v.slug === activeViewSlug) || null;
  }, [listViews, activeViewSlug]);

  const activeViewIsDefaultForRole = useMemo(() => {
    if (!activeView) return false;
    const cfg = activeView.config || {};
    const dRoles = Array.isArray(cfg.default_roles)
      ? cfg.default_roles.map((r) => String(r || '').toUpperCase())
      : [];
    if (dRoles.length) return dRoles.includes(roleUpper);
    return !!activeView.is_default;
  }, [activeView, roleUpper]);

  const displayColumns = useMemo(() => {
    if (columns && columns.length) return columns;
    return BUILTIN_KEYS;
  }, [columns]);

  const tableDisplay = activeView?.config?.table || {};
  const horizontalScroll = tableDisplay.horizontal_scroll === true;
  const tableMinWidth = Math.max(600, Number(tableDisplay.min_width || 1200));
  const canDeleteEntries = useHasPermission('entries.delete:'+typeSlug);
  const canCreateEntries = useHasPermission('entries.create:'+typeSlug);
  const canPublishEntries = useHasPermission('entries.publish:'+typeSlug);
  const showDebug = !hideJson && searchParams.get('debug') === '1';
  const columnConfig = useMemo(() => Object.fromEntries(
    (activeView?.config?.columns || []).map((column) => [column.key, column]),
  ), [activeView]);
  const pageTitle = String(
    activeView?.config?.page_title ||
    activeViewLabel ||
    contentType?.plural ||
    contentType?.name ||
    contentType?.label ||
    'Entries',
  );
  const searchConfig = activeView?.config?.search || {};
  const interactiveFilters = Array.isArray(activeView?.config?.interactive_filters)
    ? activeView.config.interactive_filters.filter((filter) => filter?.field)
    : [];

  const valueAt = (row, field) => {
    const path = String(field || '').split('.').filter(Boolean);
    const from = (source) => path.reduce((current, key) => current?.[key], source);
    return from(row?.data || {}) ?? from(row);
  };

  const scalarValues = (value) => {
    if (value == null || value === '') return [];
    if (Array.isArray(value)) return value.flatMap(scalarValues);
    if (typeof value === 'object') {
      if (value.slug || value.id || value.value) return [value.slug || value.id || value.value];
      return Object.values(value).flatMap(scalarValues);
    }
    return [value];
  };

  useEffect(() => {
    setSearchText('');
    setInteractiveFilterValues({});
  }, [activeViewSlug, typeSlug]);

  useEffect(() => {
    let cancelled = false;
    const needed = [...new Set(interactiveFilters.map((filter) => String(filter.taxonomy_slug || '').trim()).filter(Boolean))];
    if (!needed.length) {
      setTaxonomyFilterOptions({});
      return undefined;
    }
    (async () => {
      try {
        const response = await api.get('/api/taxonomies');
        const taxonomies = response?.taxonomies || response?.data?.taxonomies || [];
        const next = {};
        await Promise.all(needed.map(async (slug) => {
          const taxonomy = taxonomies.find((item) => item.slug === slug);
          if (!taxonomy) return;
          const termsResponse = await api.get(`/api/taxonomies/${encodeURIComponent(taxonomy.id)}/terms`);
          next[slug] = (termsResponse?.terms || termsResponse?.data?.terms || []).map((term) => ({
            value: term.slug || term.id,
            label: term.name || term.slug || term.id,
          }));
        }));
        if (!cancelled) setTaxonomyFilterOptions(next);
      } catch (taxonomyError) {
        console.warn('[TypeList] Could not load taxonomy filter options', taxonomyError);
        if (!cancelled) setTaxonomyFilterOptions({});
      }
    })();
    return () => { cancelled = true; };
  }, [activeViewSlug]);

  const optionsForFilter = (filter) => {
    const taxonomyOptions = taxonomyFilterOptions[filter.taxonomy_slug];
    if (Array.isArray(taxonomyOptions) && taxonomyOptions.length) return taxonomyOptions;
    const values = new Map();
    rows.forEach((row) => scalarValues(valueAt(row, filter.field)).forEach((value) => {
      const key = String(value);
      if (!values.has(key)) values.set(key, { value: key, label: key });
    }));
    return [...values.values()].sort((a, b) => a.label.localeCompare(b.label));
  };

  const columnStyle = (key) => {
    const width = Number(columnConfig[key]?.width || 0);
    return width >= 80 ? { minWidth: `${width}px`, width: `${width}px` } : undefined;
  };

  // Optional per-view filters. Filters are configured in a list view, so a
  // bookmarked `?view=...` URL and a tenant sidebar link return the same rows.
  // Whitelisted operators only; no client-provided JavaScript or SQL.
  const displayRows = useMemo(() => {
    const specs = Array.isArray(activeView?.config?.filters)
      ? activeView.config.filters : [];
    let eligible = rows.filter((row) => specs.every((filter) => {
      if (!filter || typeof filter.field !== 'string') return true;
      const field = filter.field.trim();
      if (!/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)*$/.test(field)) return false;
      const op = String(filter.op || 'eq').toLowerCase();
      const path = field.split('.');
      const from = (obj) => path.reduce((cur, key) => cur?.[key], obj);
      const actual = from(row.data || {}) ?? from(row);
      const expected = filter.value;
      if (op === 'empty') return actual == null || actual === '';
      if (op === 'not_empty') return actual != null && actual !== '';
      const norm = (v) => String(v ?? '').trim().toLocaleLowerCase();
      if (op === 'eq') return norm(actual) === norm(expected);
      if (op === 'neq') return norm(actual) !== norm(expected);
      if (op === 'contains') return norm(actual).includes(norm(expected));
      if (op === 'in' && Array.isArray(expected))
        return expected.some((v) => norm(actual) === norm(v));
      return false;
    }));

    eligible = eligible.filter((row) => interactiveFilters.every((filter) => {
      const selected = Array.isArray(interactiveFilterValues[filter.id])
        ? interactiveFilterValues[filter.id]
        : [];
      if (!selected.length) return true;
      const actual = scalarValues(valueAt(row, filter.field)).map((value) => String(value).toLocaleLowerCase());
      return selected.some((value) => actual.includes(String(value).toLocaleLowerCase()));
    }));

    const query = String(searchText || '').trim().toLocaleLowerCase();
    if (searchConfig.enabled === true && query) {
      const fields = Array.isArray(searchConfig.fields) && searchConfig.fields.length
        ? searchConfig.fields : displayColumns;
      eligible = eligible.filter((row) => fields.some((field) =>
        scalarValues(valueAt(row, field)).some((value) => String(value).toLocaleLowerCase().includes(query))
      ));
    }
    return sortRows(eligible, activeView?.config?.sort);
  }, [rows, activeView, interactiveFilterValues, searchText, displayColumns]);

  useEffect(() => {
    let cancelled = false;
    const relatedColumns = (activeView?.config?.columns || []).filter((column) => column?.related?.source_type && column?.related?.relationship_field);
    if (!relatedColumns.length || !rows.length) {
      setRelatedColumnValues({});
      return undefined;
    }
    (async () => {
      const next = {};
      for (const column of relatedColumns) {
        next[column.key] = {};
        const cfg = column.related;
        await Promise.all(rows.map(async (row) => {
          try {
            const target = row.id || row.slug;
            const qs = new URLSearchParams({ source_type: cfg.source_type, relationship_field: cfg.relationship_field });
            if (cfg.status_field) qs.set('status_field', cfg.status_field);
            if (Array.isArray(cfg.statuses) && cfg.statuses.length) qs.set('status', cfg.statuses.join(','));
            const result = await api.get(`/api/related-records/${encodeURIComponent(typeSlug)}/${encodeURIComponent(target)}?${qs}`);
            const records = Array.isArray(result) ? result : result?.data || [];
            const values = records.map((record) => {
              const field = cfg.display_field || 'title';
              const raw = record[field] ?? record.data?.[field];
              const labels = record._relationship_labels?.[field] || {};
              if (Array.isArray(raw)) return raw.map((value) => labels[value] || value).join(', ');
              return labels[raw] || raw;
            }).filter(Boolean);
            next[column.key][row.id] = values.join(', ');
          } catch {
            next[column.key][row.id] = '';
          }
        }));
      }
      if (!cancelled) setRelatedColumnValues(next);
    })();
    return () => { cancelled = true; };
  }, [activeView, rows, typeSlug]);

  // ---------------------------------------------------------------------------
  // Navigation + view switching
  // ---------------------------------------------------------------------------
  function handleClickNew() {
    if (!typeSlug) return;
    navigate(`/admin/content/${typeSlug}/new`);
  }

  function handleClickRow(row) {
    if (!typeSlug) return;
    const slugOrId =
      row.slug ||
      (row.data && (row.data.slug || row.data._slug)) ||
      row.id ||
      row._id;
    if (!slugOrId) return;
    navigate(`/admin/content/${typeSlug}/${slugOrId}`);
  }

  async function handleDeleteRow(event, row) {
    event.preventDefault();
    event.stopPropagation();
    const id = row.id || row._id || row.slug;
    if (!id || deletingId) return;
    const label = row.title || row.name || row.slug || 'this entry';
    if (!window.confirm(`Delete “${label}”? This cannot be undone.`)) return;
    setDeletingId(String(id));
    setError('');
    try {
      await api.del(`/api/content/${encodeURIComponent(typeSlug)}/${encodeURIComponent(String(id))}`);
      setRows((current) => current.filter((entry) => String(entry.id || entry._id || entry.slug) !== String(id)));
    } catch (deleteError) {
      setError(deleteError?.message || 'Failed to delete entry.');
    } finally {
      setDeletingId('');
    }
  }

  function handleChooseView(slug) {
    if (!slug) return;
    const v = listViews.find((x) => x.slug === slug);
    if (!v) return;

    setActiveViewSlug(slug);
    setActiveViewLabel(v.label || slug);

    const cfgCols = (v.config && v.config.columns) || [];
    const cfgKeys = cfgCols.map((c) => c.key).filter(Boolean);

    const keysFromRows = collectKeysFromRows(rows);
    const nextCols = cfgKeys.length ? cfgKeys : keysFromRows;

    setColumns(nextCols);
    saveListColumns(typeSlug, nextCols);

    const next = new URLSearchParams(searchParams);
    next.set('view', slug);
    setSearchParams(next);
  }

  // ---------------------------------------------------------------------------
  // Render one cell with heuristics for images, text, dates, etc.
  // ---------------------------------------------------------------------------
  function renderCell(row, key) {
    if (relatedColumnValues[key]) return relatedColumnValues[key][row.id] || '';
    let value;
    if (key === 'title') {
      const tCfg = activeView?.config?.title && typeof activeView.config.title === 'object' ? activeView.config.title : {};
      const mode = String(tCfg.mode || 'manual');

      if (mode === 'template' && tCfg.template) {
        value = deriveTitleFromTemplate(tCfg.template, row.data || row) || '(untitled)';
      } else if (mode === 'field' && tCfg.fieldKey) {
        const fk = String(tCfg.fieldKey);
        const raw = (row.data && fk in row.data) ? row.data[fk] : row[fk];
        value = asPrettyInline(raw) || '(untitled)';
      } else {
        value =
          row.title ||
          row.name ||
          row.slug ||
          (row.data && (row.data.title || row.data.name || row.data.slug)) ||
          '(untitled)';
      }
    } else if (key in row) {
      value = row[key];
    } else if (row.data && key in row.data) {
      value = row.data[key];
    } else {
      value = undefined;
    }

    if (value === null || typeof value === 'undefined') return '';

    if (isRichTextDocument(value)) {
      return <span className="su-rich-list-excerpt">{richTextToPlainText(value, 180)}</span>;
    }

    // ✅ NEW: If this key maps to an actual field definition, use the canonical
    // formatter (repeaters, nested repeaters, relations, etc.) for list/widget display.
    if (Array.isArray(contentType?.fields)) {
      const fieldDef =
        contentType.fields.find((f) => (f?.field_key || f?.key) === key) || null;

      if (fieldDef) {
        if (['relation', 'relationship'].includes(String(fieldDef.type || '').toLowerCase())) {
          const labels = relationshipLabels[relationshipTarget(fieldDef)] || {};
          const values = Array.isArray(value) ? value : [value];
          return values.map((item) => labels[typeof item === 'object' ? item.id || item.value : item] || String(typeof item === 'object' ? item.label || item.id || '' : item)).filter(Boolean).join(', ');
        }
        const display = (fieldDef.type === 'image' && looksLikeImageKey(key)) ? '' : formatFieldValueForList(fieldDef, value);
        if (display !== '') return display;
      }
    }

    if (typeof value === 'boolean') return value ? 'Yes' : 'No';

    if (Array.isArray(value)) {
      if (looksLikeImageKey(key)) {
        const url = previewAssetUrl(getImageUrlFromValue(value), settings?.publicSiteOrigin);
        if (url) {
          return (
            <img
              src={url}
              alt=""
              className="su-table-img-thumb"
              loading="lazy"
            />
          );
        }
      }
      return summarizeArray(value);
    }

    if (value && typeof value === 'object') {
      if (looksLikeImageKey(key)) {
        const url = previewAssetUrl(getImageUrlFromValue(value), settings?.publicSiteOrigin);
        if (url) {
          return (
            <img
              src={url}
              alt=""
              className="su-table-img-thumb"
              loading="lazy"
            />
          );
        }
      }
      const labelish =
        value.title ||
        value.name ||
        value.slug ||
        value.filename ||
        value.file_name;
      if (labelish) return labelish;
      return JSON.stringify(value);
    }

    if (typeof value === 'string') {
      if (looksLikeDateKey(key) || /^\d{4}-\d{2}-\d{2}/.test(value)) {
        return formatDate(value);
      }

      if (looksLikeImageKey(key) && previewAssetUrl(value, settings?.publicSiteOrigin)) {
        return (
          <img
            src={previewAssetUrl(value, settings?.publicSiteOrigin)}
            alt={row?.data?.alt || row?.title || ''}
            className="su-table-img-thumb"
            loading="lazy"
          />
        );
      }

      if (looksLikeDescriptionKey(key)) {
        const max = 80;
        if (value.length > max) return value.slice(0, max - 1) + '…';
        return value;
      }

      return value;
    }

    return String(value);
  }

  // ---------------------------------------------------------------------------
  // Column labels: show labels instead of slugs/keys in table header
  // Priority:
  // 1) Active list-view config column labels
  // 2) Content type field labels
  // 3) Built-in prettified labels
  // ---------------------------------------------------------------------------
  const labelByKey = useMemo(() => {
    const map = {};

    map.title = 'Title';
    map.slug = 'Slug';
    map.status = 'Status';
    map.created_at = 'Created';
    map.updated_at = 'Updated';

    const tCfg = activeView?.config?.title;
    if (tCfg && typeof tCfg === 'object' && tCfg.label) {
      map.title = String(tCfg.label);
    }

    const ctFields = Array.isArray(contentType?.fields) ? contentType.fields : [];
    for (const f of ctFields) {
      if (!f) continue;
      const key = f.field_key || f.key;
      const label = f.label || f.name || f.title;
      if (key && label) map[key] = label;
    }

    const cols = activeView?.config?.columns;
    if (Array.isArray(cols)) {
      for (const c of cols) {
        if (!c) continue;
        const key = c.key || c.field_key || c.field;
        const label = c.label || c.name || c.title;
        if (key && label) map[key] = label;
      }
    }

    return map;
  }, [contentType, activeView]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  if (loading) {
    return <LoadingPanel label="Loading entries…" />;
  }

  return (
    <div className="su-page">
      <div className="su-page-header su-flex su-justify-between su-items-center su-mb-md">
        <div>
          <h1 className="su-page-title">
            {pageTitle}
          </h1>
          <p className="su-page-subtitle">Manage entries for this content type.</p>

          {settings?.showListViewSwitcher !== false && listViews.length > 1 && activeViewLabel && (
            <p className="su-text-xs su-text-muted">
              Using view: <strong>{activeViewLabel}</strong>{' '}
              {activeViewIsDefaultForRole && '(default for this role)'}
            </p>
          )}

        </div>

        <div className="su-flex su-gap-sm">
          {canCreateEntries && <button
            type="button"
            className="su-btn primary"
            onClick={handleClickNew}
          >
            + New entry
          </button>}
        </div>
      </div>

      {settings?.showListViewSwitcher !== false && listViews.length > 1 && (
        <div className="su-card su-mb-md">
          <div className="su-card-body su-flex su-flex-wrap su-gap-sm su-items-center">
            <span className="su-text-sm su-text-muted">Views:</span>
            {listViews.map((v) => {
              const cfg = v.config || {};
              const dRoles = Array.isArray(cfg.default_roles)
                ? cfg.default_roles.map((r) => String(r || '').toUpperCase())
                : [];
              const isDefaultForRole = dRoles.length
                ? dRoles.includes(roleUpper)
                : !!v.is_default;

              return (
                <button
                  key={v.slug}
                  type="button"
                  className={'su-btn su-view-btn' + (v.slug === activeViewSlug ? ' primary' : '')}
                  onClick={() => handleChooseView(v.slug)}
                >
                  {v.label || v.slug}
                  {isDefaultForRole && <span className="su-chip-badge">default</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="su-card">
        <div className="su-card-body">
          {error && <div className="su-alert su-alert-danger su-mb-md">{error}</div>}

          {(searchConfig.enabled === true || interactiveFilters.length > 0) && (
            <div className="su-card su-mb-md">
              <div className="su-card-body su-grid su-gap-sm">
                {searchConfig.enabled === true && (
                  <label className="su-label">
                    Search
                    <input
                      type="search"
                      className="su-input"
                      value={searchText}
                      placeholder={searchConfig.placeholder || 'Search entries…'}
                      onChange={(event) => setSearchText(event.target.value)}
                    />
                  </label>
                )}
                {interactiveFilters.map((filter) => {
                  const options = optionsForFilter(filter);
                  const selected = interactiveFilterValues[filter.id] || [];
                  const setSelected = (values) => setInteractiveFilterValues((current) => ({ ...current, [filter.id]: values }));
                  return (
                    <fieldset key={filter.id} className="su-field" style={{ border: 0, padding: 0, margin: 0 }}>
                      <legend className="su-label">{filter.label || 'Filter'}</legend>
                      {filter.control === 'checkboxes' ? (
                        <div className="su-flex su-flex-wrap su-gap-sm">
                          {options.map((option) => (
                            <label key={option.value} className="su-chip su-items-center su-gap-xs">
                              <input
                                type="checkbox"
                                checked={selected.includes(option.value)}
                                onChange={(event) => setSelected(event.target.checked
                                  ? [...selected, option.value]
                                  : selected.filter((value) => value !== option.value))}
                              />
                              {option.label}
                            </label>
                          ))}
                        </div>
                      ) : filter.control === 'radio' ? (
                        <div className="su-flex su-flex-wrap su-gap-sm">
                          <label className="su-chip su-items-center su-gap-xs">
                            <input type="radio" name={`filter-${filter.id}`} checked={!selected.length} onChange={() => setSelected([])} /> All
                          </label>
                          {options.map((option) => (
                            <label key={option.value} className="su-chip su-items-center su-gap-xs">
                              <input type="radio" name={`filter-${filter.id}`} checked={selected[0] === option.value} onChange={() => setSelected([option.value])} />
                              {option.label}
                            </label>
                          ))}
                        </div>
                      ) : (
                        <select
                          className="su-select"
                          multiple={filter.multiple === true}
                          value={filter.multiple === true ? selected : (selected[0] || '')}
                          onChange={(event) => setSelected(filter.multiple === true
                            ? Array.from(event.target.selectedOptions).map((option) => option.value)
                            : (event.target.value ? [event.target.value] : []))}
                        >
                          {filter.multiple !== true && <option value="">All</option>}
                          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      )}
                    </fieldset>
                  );
                })}
                {(searchText || Object.values(interactiveFilterValues).some((values) => values?.length)) && (
                  <button type="button" className="su-btn su-btn-sm su-btn-ghost" onClick={() => { setSearchText(''); setInteractiveFilterValues({}); }}>
                    Reset search and filters
                  </button>
                )}
              </div>
            </div>
          )}

          {!loading && !rows.length && !error && (
            <p className="su-text-muted">
              No entries yet. Click “New entry” to create the first one.
            </p>
          )}

          {!!rows.length && (
            <div className="su-table-wrapper">
              <table className="su-table" style={horizontalScroll ? { minWidth: `${tableMinWidth}px` } : undefined}>
                <thead>
                  <tr>
                    {displayColumns.map((key) => (
                      <th key={key} style={columnStyle(key)}>{labelByKey[key] || key}</th>
                    ))}
                    {canDeleteEntries && <th className="su-table-actions">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {displayRows.map((row) => {
                    const id = row.id || row._id;
                    return (
                      <tr
                        key={id}
                        className="su-table-row su-table-row--clickable"
                        onClick={() => handleClickRow(row)}
                      >
                        {displayColumns.map((key) => (
                          <td key={key} style={columnStyle(key)}>{renderCell(row, key)}</td>
                        ))}
                        {canDeleteEntries && (
                          <td className="su-table-actions">
                            <button
                              type="button"
                              className="su-btn danger su-btn-xs"
                              disabled={deletingId === String(id) || (row.status !== "draft" && !canPublishEntries)}
                              onClick={(event) => handleDeleteRow(event, row)}
                            >
                              {deletingId === String(id) ? 'Deleting…' : 'Delete'}
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {!!rows.length && !displayRows.length && (
            <p className="su-text-muted">No entries match the current search and filters.</p>
          )}
        </div>
      </div>

      {showDebug && <div className="su-card su-mt-lg">
        <div className="su-card-header">
          <h2 className="su-card-title">Debug</h2>
        </div>
        <div className="su-card-body">
          <pre className="su-code-block">
            {JSON.stringify(
              {
                typeSlug,
                role: roleUpper,
                hasContentType: !!contentType,
                listViewsCount: listViews.length,
                activeViewSlug,
                activeViewLabel,
                activeViewIsDefaultForRole,
                columns: displayColumns,
                entriesCount: rows.length,
                availableKeys,
                titleKey,
                listViewsVersion,
                urlViewParam: searchParams.get('view'),
              },
              null,
              2,
            )}
          </pre>
        </div>
      </div>}
    </div>
  );
}
