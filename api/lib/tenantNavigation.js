// Tenant-transfer navigation adapter. v1 portable navigation uses "url";
// application settings use "to". No tenant-specific rules or database changes.
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const array = value => Array.isArray(value) ? value : [];
const specified = (obj, key) => own(obj, key) && obj[key] != null;

function checkedArray(obj, key, path) {
  if (!specified(obj, key)) return undefined;
  if (!Array.isArray(obj[key])) throw new Error(path + ' must be an array.');
  return obj[key];
}

function checkedURL(value, path) {
  if (typeof value !== 'string') throw new Error(path + ' must be a string.');
  const url = value.trim();
  // Reject control characters, ambiguous slashes and executable schemes.
  // Relative routes, hashes, query strings and supported external links remain intact.
  if (/[\u0000-\u001f\u007f]/.test(value) || url.includes('\\')) {
    throw new Error(path + ' contains an unsafe URL.');
  }
  const scheme = url.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  if (scheme && !['http', 'https', 'mailto', 'tel'].includes(scheme)) {
    throw new Error(path + ' uses an unsupported URL scheme.');
  }
  if (scheme === 'http' || scheme === 'https') {
    try {
      if (!/^https?:\/\//i.test(url) || !new URL(url).hostname) throw new Error();
    } catch { throw new Error(path + ' must be a valid HTTP(S) URL.'); }
  }
  return url;
}

// Native ServiceUp renders one parent + direct children, for both navigations.
// Reject deeper children instead of claiming they will appear in the UI.
function normalizeTree(items, path, depth = 0) {
  return items.map((item, index) => {
    const at = path + '[' + index + ']';
    if (!object(item)) throw new Error(at + ' must be an object.');
    const result = { ...item };
    if (specified(item, 'label') && typeof item.label !== 'string') {
      throw new Error(at + '.label must be a string.');
    }
    if (specified(item, 'to') || specified(item, 'url')) {
      // "to" is the actual application setting. Prefer it when both keys exist.
      result.to = checkedURL(item.to ?? item.url, at + '.url');
    } else {
      delete result.to;
    }
    delete result.url;
    for (const key of ['target', 'permission']) {
      if (specified(item, key) && typeof item[key] !== 'string') {
        throw new Error(at + '.' + key + ' must be a string.');
      }
    }
    if (specified(item, 'roles')) {
      if (!Array.isArray(item.roles) || item.roles.some(role => typeof role !== 'string' || !role.trim())) {
        throw new Error(at + '.roles must be an array of nonempty role names.');
      }
      result.roles = item.roles.map(role => role.trim().toUpperCase());
    }
    const children = checkedArray(item, 'children', at + '.children');
    if (children !== undefined) {
      if (depth >= 1 && children.length) {
        throw new Error(at + ': ServiceUp supports one level of child navigation links.');
      }
      result.children = normalizeTree(children, at + '.children', depth + 1);
    }
    // Keep group links optional and preserve draft/blank links from old settings;
    // the renderer already ignores a link with no destination and no children.
    return result;
  });
}

// Old exported v1 packages contain both the actual settings tree and a
// truncated flat projection. When they agree on root labels/routes/roles,
// recover the complete tree rather than treating that projection as an edit.
function legacyProjectionMatches(portable, raw) {
  if (!Array.isArray(raw) || portable.length !== raw.length) return false;
  const keys = ['label', 'url', 'to', 'roles'];
  return portable.every((item, i) => {
    const original = raw[i];
    if (!object(item) || !object(original) || Object.keys(item).some(k => !keys.includes(k))) return false;
    return item.label === original.label
      && (item.url ?? item.to ?? '') === (original.to || original.url || '')
      && JSON.stringify(item.roles || []) === JSON.stringify(original.roles || []);
  });
}

function dashboardObject(dashboard) {
  if (dashboard == null) return {};
  if (!object(dashboard)) throw new Error('dashboard must be an object.');
  if (dashboard.settings != null && !object(dashboard.settings)) {
    throw new Error('dashboard.settings must be an object.');
  }
  return dashboard;
}

// undefined = no change; [] = explicit reset. Legacy navigation: [] alone was
// used as a placeholder in existing packages, so keep it a no-op. New packages
// can explicitly reset with sidebar_navigation: [] or settings.navSidebar: [].
export function resolveDashboardNavigation(dashboard) {
  const d = dashboardObject(dashboard);
  const settings = d.settings || {};
  const sidebar = checkedArray(d, 'sidebar_navigation', 'dashboard.sidebar_navigation');
  const legacy = checkedArray(d, 'navigation', 'dashboard.navigation');
  const rawSidebar = checkedArray(settings, 'navSidebar', 'dashboard.settings.navSidebar');
  const topbar = checkedArray(d, 'topbar_navigation', 'dashboard.topbar_navigation');
  const rawTopbar = checkedArray(settings, 'navTopbarButtons', 'dashboard.settings.navTopbarButtons');

  let sidebarSource, sidebarPath;
  if (sidebar !== undefined) {
    sidebarSource = sidebar; sidebarPath = 'dashboard.sidebar_navigation';
  } else if (legacy?.length && !legacyProjectionMatches(legacy, rawSidebar)) {
    sidebarSource = legacy; sidebarPath = 'dashboard.navigation';
  } else if (rawSidebar !== undefined) {
    sidebarSource = rawSidebar; sidebarPath = 'dashboard.settings.navSidebar';
  }
  const topbarSource = topbar ?? rawTopbar;
  const topbarPath = topbar !== undefined ? 'dashboard.topbar_navigation' : 'dashboard.settings.navTopbarButtons';
  return {
    sidebar: sidebarSource === undefined ? undefined : normalizeTree(sidebarSource, sidebarPath),
    topbar: topbarSource === undefined ? undefined : normalizeTree(topbarSource, topbarPath),
  };
}

export function mergeDashboardSettings(current, dashboard) {
  const d = dashboardObject(dashboard);
  const incoming = { ...d.settings };
  // Never allow raw settings to override the resolved tree a second time.
  delete incoming.navSidebar;
  delete incoming.navTopbarButtons;
  const nav = resolveDashboardNavigation(d);
  const merged = { ...current, ...incoming };
  if (nav.sidebar !== undefined) merged.navSidebar = nav.sidebar;
  if (nav.topbar !== undefined) merged.navTopbarButtons = nav.topbar;
  return merged;
}

// Export without validating old stored data: even imperfect configurations can
// be backed up. The import validator rejects unsupported/malformed nodes.
// Retain every item's metadata and ordering; transform only "to" -> "url".
function toPortable(items, depth = 0) {
  return array(items).map(item => {
    if (!object(item)) return item;
    const result = { ...item };
    if (item.to != null) result.url = item.to;
    delete result.to;
    if (Array.isArray(item.children) && depth < 1) {
      result.children = toPortable(item.children, depth + 1);
    }
    return result;
  });
}

export function exportDashboardNavigation(settings = {}) {
  const result = { navigation: toPortable(settings?.navSidebar) };
  if (Array.isArray(settings?.navTopbarButtons)) {
    result.topbar_navigation = toPortable(settings.navTopbarButtons);
  }
  return result;
}

export function summarizeDashboardNavigation(dashboard) {
  // Validation reports errors separately. Invalid navigation must not turn a
  // normal validation response into HTTP 500 just while computing its counts.
  let nav;
  try { nav = resolveDashboardNavigation(dashboard); } catch { nav = {}; }
  const childCount = items => array(items).reduce((total, item) => total + array(item.children).length, 0);
  return {
    dashboard_navigation: array(nav.sidebar).length,
    dashboard_navigation_children: childCount(nav.sidebar),
    dashboard_topbar_navigation: array(nav.topbar).length,
    dashboard_topbar_navigation_children: childCount(nav.topbar),
  };
}
