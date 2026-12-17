// admin/src/pages/Dashboards/index.jsx
import React, { useEffect, useMemo, useState } from "react";
import { useDashboard } from "../../hooks/useDashboard";
import { useAuth } from "../../context/AuthContext";
import { useSettings } from "../../context/SettingsContext";
import {visibleNav} from "../../lib/navigationAccess";
import {api} from "../../lib/api";

// Basic library of widget "types" the builder can create
const WIDGET_LIBRARY = [
  {
    type: "quick-links",
    title: "Quick Links",
    description:
      "A list of links for fast navigation (client tools, reports, favorite pages).",
    defaultConfig: {
      links: [
        { id: "content", label: "Content", href: "/admin/content" },
        { id: "users", label: "Users", href: "/admin/users" },
      ],
    },
    roles: ["ADMIN", "EDITOR"],
  },
  {
    type: "html-block",
    title: "HTML Block",
    description:
      "Free-form HTML content: announcements, instructions, embedded iframes, etc.",
    defaultConfig: {
      html: "<p>Edit this HTML block to add announcements or instructions.</p>",
    },
    roles: ["ADMIN", "EDITOR"],
  },
  {
    type: "stats",
    title: "Stats",
    description: "Simple metrics (totals, counts) you can wire up later.",
    defaultConfig: {
      items: [
        { id: "entries", label: "Entries", value: 0 },
        { id: "users", label: "Users", value: 0 },
      ],
    },
    roles: ["ADMIN"],
  },
];

const DASHBOARD_ROLES = ["ADMIN", "EDITOR", "VIEWER"];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  })[character]);
}

function getCurrentRole() {
  try {
    const raw = localStorage.getItem("serviceup.user");
    if (!raw) return "ADMIN";
    const parsed = JSON.parse(raw);
    return (parsed.role || "VIEWER").toUpperCase();
  } catch {
    return "ADMIN";
  }
}

export default function DashboardPage() {
  const { user,permissions } = useAuth();
  const { settings } = useSettings();
  const {
    widgets,
    loading,
    saving,
    error,
    addWidget,
    updateWidget,
    removeWidget,
  } = useDashboard();

  const [isAdding, setIsAdding] = useState(false);
  const [selectedType, setSelectedType] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState(null);

  const currentRole = String(user?.role || "VIEWER").toUpperCase();
  const canCustomize = currentRole === "ADMIN";
  const [dashboardRoles,setDashboardRoles]=useState(DASHBOARD_ROLES);
  useEffect(()=>{
    if(!canCustomize)return;
    let cancelled=false;
    api.get('/api/roles').then(rows=>{if(!cancelled&&Array.isArray(rows))setDashboardRoles(rows.map(r=>r.slug));}).catch(()=>{});
    return ()=>{cancelled=true};
  },[canCustomize]);
  const fullName = String(user?.name || '').trim();
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const userName = String(user?.email || 'there').split('@')[0];
  const greetingValues = {
    name: fullName || userName,
    name_first: nameParts[0] || userName,
    name_last: nameParts.length > 1 ? nameParts[nameParts.length - 1] : '',
    user_name: userName,
    date: new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date()),
  };
  const renderTemplate = (value, html = false) => String(value || '')
    .replace(/\{\{\s*(name|name_first|name_last|user_name|date)\s*\}\}/gi, (_, key) => html ? escapeHtml(greetingValues[key.toLowerCase()]) : greetingValues[key.toLowerCase()]);

  // Only show widgets allowed for the current role
  const visibleWidgets = useMemo(
    () =>
      (widgets || []).filter(
        (w) =>
          !w.roles ||
          !w.roles.length ||
          w.roles.map((r) => r.toUpperCase()).includes(currentRole)
      ),
    [widgets, currentRole]
  );

  const availableWidgetTypes = useMemo(
    () =>
      WIDGET_LIBRARY.filter((w) =>
        !w.roles || w.roles.includes(currentRole)
      ),
    [currentRole]
  );

  function handleAddWidgetClick(type) {
    const def = WIDGET_LIBRARY.find((w) => w.type === type);
    if (!def) {
      alert("Unknown widget type.");
      return;
    }
    addWidget({
      id: `${type}-${Date.now()}`,
      type: def.type,
      title: def.title,
      config: def.defaultConfig,
      roles: def.roles || [],
    });
    setIsAdding(false);
    setSelectedType("");
  }

  function renderWidget(widget) {
    const { id, type, title, config = {} } = widget;
    const key = id || `${type}-${Math.random()}`;

    // Safety guard: if type is unknown, show a placeholder instead of crashing
    const libraryDef = WIDGET_LIBRARY.find((w) => w.type === type);

    return (
      <div key={key} className="su-card su-dashboard-widget">
        <div className="su-dashboard-widget__header">
          <h3>{renderTemplate(title || libraryDef?.title || "Widget")}</h3>
          {canCustomize && <div className="su-dashboard-widget__actions">
            <button
              type="button"
              className="su-btn"
              onClick={() => { setEditingId(id); setDraft({ ...widget, config: { ...(widget.config || {}) } }); }}
            >
              Edit
            </button>
            <button
              type="button"
              className="su-btn danger"
              onClick={() => removeWidget(id)}
            >
              Remove
            </button>
          </div>}
        </div>

        {editingId === id && draft && type === 'html-block' && (
          <p className="su-help">Optional tokens: <code>{'{{name}}'}</code>, <code>{'{{name_first}}'}</code>, <code>{'{{name_last}}'}</code>, <code>{'{{user_name}}'}</code>, and <code>{'{{date}}'}</code>.</p>
        )}

        {editingId === id && draft && <div className="su-card--soft" style={{padding:12,marginBottom:12}}><label className="su-label">Widget title<input className="su-input" value={draft.title || ''} onChange={(e)=>setDraft({...draft,title:e.target.value})}/></label><fieldset className="su-fieldset"><legend>Visible to roles</legend><div style={{display:'flex',gap:16,flexWrap:'wrap'}}>{dashboardRoles.map((role)=><label key={role} className="su-checkbox-row"><input type="checkbox" checked={(draft.roles||[]).map((value)=>String(value).toUpperCase()).includes(role)} onChange={(e)=>{const current=(draft.roles||[]).map((value)=>String(value).toUpperCase());setDraft({...draft,roles:e.target.checked?Array.from(new Set([...current,role])):current.filter((value)=>value!==role)})}}/>{role.charAt(0)+role.slice(1).toLowerCase()}</label>)}</div><small className="su-text-muted">Choose every role that should see this widget.</small></fieldset>{type === 'html-block' && <label className="su-label">HTML content<textarea className="su-input" rows="5" value={draft.config?.html || ''} onChange={(e)=>setDraft({...draft,config:{...draft.config,html:e.target.value}})}/></label>}{type === 'quick-links' && <div><strong>Quick links</strong>{(draft.config?.links||[]).map((link,index)=><div key={link.id||index} style={{display:'grid',gridTemplateColumns:'1fr 1fr auto',gap:8}}><input className="su-input" value={link.label||''} onChange={(e)=>setDraft({...draft,config:{...draft.config,links:draft.config.links.map((x,i)=>i===index?{...x,label:e.target.value}:x)}})}/><input className="su-input" value={link.href||''} onChange={(e)=>setDraft({...draft,config:{...draft.config,links:draft.config.links.map((x,i)=>i===index?{...x,href:e.target.value}:x)}})}/><button className="su-btn danger" onClick={()=>setDraft({...draft,config:{...draft.config,links:draft.config.links.filter((_,i)=>i!==index)}})}>Remove</button></div>)}<button className="su-btn" onClick={()=>setDraft({...draft,config:{...draft.config,links:[...(draft.config?.links||[]),{id:`link-${Date.now()}`,label:'New link',href:'/'}]}})}>+ Add link</button></div>}<div style={{display:'flex',gap:8,marginTop:10}}><button className="su-btn primary" onClick={()=>{updateWidget(id,{title:draft.title,config:draft.config,roles:draft.roles||[]});setEditingId(null);setDraft(null)}}>Save Widget</button><button className="su-btn" onClick={()=>{setEditingId(null);setDraft(null)}}>Cancel</button></div></div>}

        <div className="su-dashboard-widget__body">
          {type === "quick-links" && (
            <ul className="su-dashboard-quicklinks">
              {(config.links || []).filter(link=>visibleNav({...link,to:link.href},user,permissions)).map((link) => (
                <li key={link.id || link.href}>
                  <a href={link.href} className="su-link">
                    {link.label || link.href}
                  </a>
                </li>
              ))}
              {(!config.links || config.links.length === 0) && (
                <p className="su-text-muted">
                  No links yet. A future editor will let you customize these.
                </p>
              )}
            </ul>
          )}

          {type === "html-block" && (
            <div
              className="su-dashboard-html"
              // This is specifically for trusted admin-created content
              dangerouslySetInnerHTML={{ __html: renderTemplate(config.html || "", true) }}
            />
          )}

          {type === "stats" && (
            <div className="su-dashboard-stats">
              {(config.items || []).map((item) => (
                <div
                  key={item.id}
                  className="su-dashboard-stat su-card--soft"
                >
                  <div className="su-dashboard-stat__label">
                    {item.label}
                  </div>
                  <div className="su-dashboard-stat__value">
                    {item.value}
                  </div>
                </div>
              ))}
            </div>
          )}

          {!["quick-links", "html-block", "stats"].includes(type) && (
            <p className="su-text-muted">
              Unknown widget type: <code>{type}</code>. Update the dashboard
              code to support this widget.
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="su-page su-page--dashboard">
      <div className="su-page-header">
        <div>
          <h1 className="su-page-title">Dashboard</h1>
          <p className="su-page-subtitle">
            {renderTemplate(settings?.dashboardMessage || 'Your dashboard.')}
          </p>
        </div>
        <div className="su-page-header__actions">
          {saving && (
            <span className="su-text-muted" style={{ fontSize: 12 }}>
              Saving…
            </span>
          )}
        </div>
      </div>

      {error && (
        <div className="su-alert su-alert--error">
          <div className="su-alert__title">Dashboard error</div>
          <div className="su-alert__body">{error}</div>
        </div>
      )}

      {canCustomize && <section className="su-dashboard-add">
        <div className="su-card su-dashboard-add__card">
          <div className="su-dashboard-add__header">
            <h2>Add Widget</h2>
            <p>
              Choose a widget type to add to the team dashboard. Widget role
              visibility determines which team members see it.
            </p>
          </div>
          <div className="su-dashboard-add__types">
            {availableWidgetTypes.map((wt) => (
              <button
                key={wt.type}
                type="button"
                className="su-dashboard-add__type su-btn ghost"
                onClick={() => handleAddWidgetClick(wt.type)}
              >
                <div className="su-dashboard-add__type-title">{wt.title}</div>
                <div className="su-dashboard-add__type-description">
                  {wt.description}
                </div>
              </button>
            ))}
            {availableWidgetTypes.length === 0 && (
              <p className="su-text-muted">
                No widget types are available for this role yet.
              </p>
            )}
          </div>
        </div>
      </section>}

      <section className="su-dashboard-widgets">
        {loading ? (
          <p className="su-text-muted">Loading dashboard…</p>
        ) : visibleWidgets.length === 0 ? (
          <p className="su-text-muted">
            {canCustomize
              ? 'No widgets yet. Use “Add Widget” above to create one.'
              : 'No dashboard items are available for your role.'}
          </p>
        ) : (
          <div className="su-grid cols-2 gap-lg">
            {visibleWidgets.map((w) => renderWidget(w))}
          </div>
        )}
      </section>
    </div>
  );
}
