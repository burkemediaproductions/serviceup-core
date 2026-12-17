import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveDashboardNavigation, mergeDashboardSettings,
  exportDashboardNavigation, summarizeDashboardNavigation,
} from '../lib/tenantNavigation.js';

const sidebar = [
  { label: 'Dashboard', to: '/admin', roles: [] },
  { label: 'Content', roles: ['ADMIN', 'EDITOR'], target: '_blank', children: [
    { label: 'Pages', to: '/admin/content/page?view=main', roles: ['EDITOR'], target: '_self', icon: 'file' },
    { label: 'Website', to: 'https://example.test/', roles: [] }, // inherits parent target
  ] },
  { label: 'Menus', to: '/admin/menus', permission: 'menus.manage' },
];
const topbar = [{ label: 'Tools', target: '_blank', children: [
  { label: 'Preview', to: 'https://example.test/?preview=1', roles: ['ADMIN'] },
]}];
const current = { navSidebar: sidebar, navTopbarButtons: topbar, theme: { mode: 'dark' }, logoUrl: '/brand.svg', unrelated: { retain: true } };

test('existing parent/child trees round-trip via portable export with role, target, permission, extension metadata and order intact', () => {
  const exported = exportDashboardNavigation(current);
  assert.equal(exported.navigation[1].children[0].url, sidebar[1].children[0].to);
  assert.equal(exported.topbar_navigation[0].children[0].url, topbar[0].children[0].to);
  assert.equal('to' in exported.navigation[1].children[0], false);
  const merged = mergeDashboardSettings({}, { settings: current, ...exported });
  assert.deepEqual(merged, current);
  // Works with no raw settings payload too.
  assert.deepEqual(mergeDashboardSettings({ theme: current.theme }, exported), {
    theme: current.theme, navSidebar: sidebar, navTopbarButtons: topbar,
  });
  assert.deepEqual(summarizeDashboardNavigation(exported), {
    dashboard_navigation: 3, dashboard_navigation_children: 2,
    dashboard_topbar_navigation: 1, dashboard_topbar_navigation_children: 1,
  });
  assert.equal('target' in merged.navSidebar[1].children[1], false);
});

test('recover full settings tree from historical lossy v1 flattened exports', () => {
  const navigation = sidebar.map(item => ({ label: item.label, url: item.to || item.url, roles: item.roles || [] }));
  assert.deepEqual(mergeDashboardSettings({}, { settings: current, navigation }), current);
  assert.deepEqual(mergeDashboardSettings({}, { settings: current, navigation: [] }), current);
});

test('legacy flat manifests still work; intentional legacy navigation overrides a different raw tree', () => {
  const navigation = [{ label: 'Custom page', url: '/admin/content/page', roles: [' editor '] }];
  const merged = mergeDashboardSettings(current, { navigation, settings: { navSidebar: sidebar } });
  assert.deepEqual(merged.navSidebar, [{ label: 'Custom page', to: '/admin/content/page', roles: ['EDITOR'] }]);
  assert.deepEqual(merged.navTopbarButtons, topbar);
  assert.deepEqual(merged.theme, current.theme);
});

test('navigation-only imports leave theme, unrelated settings and unmentioned navigation intact', () => {
  const sidebar_navigation = [{ label: 'Content', roles: ['ADMIN'], children: [
    { label: 'Pages', url: '/admin/content/page', roles: ['EDITOR'], target: '_blank' },
  ] }];
  const merged = mergeDashboardSettings(current, { sidebar_navigation });
  assert.deepEqual(merged, { ...current, navSidebar: [
    { label: 'Content', roles: ['ADMIN'], children: [{ label: 'Pages', to: '/admin/content/page', roles: ['EDITOR'], target: '_blank' }] },
  ] });
  assert.deepEqual(mergeDashboardSettings(current, { topbar_navigation: [] }), { ...current, navTopbarButtons: [] });
  assert.deepEqual(mergeDashboardSettings(current, { sidebar_navigation: [] }), { ...current, navSidebar: [] });
  assert.deepEqual(mergeDashboardSettings(current, { settings: { navSidebar: [] } }), { ...current, navSidebar: [] });
  assert.deepEqual(mergeDashboardSettings(current, { navigation: [] }), current);
  assert.deepEqual(mergeDashboardSettings(current, {}), current);
  assert.deepEqual(mergeDashboardSettings(current, { widgets: [] }), current);
  assert.deepEqual(current.navSidebar, sidebar);
});

test('explicit new sidebar key takes precedence without accidentally merging old child links', () => {
  assert.deepEqual(resolveDashboardNavigation({ sidebar_navigation: [], navigation: [{ label: 'Old', url: '/admin' }], settings: current }).sidebar, []);
});

test('malformed navigation or unsupported grandchildren fail without silently broadening role visibility or losing data', () => {
  for (const bad of [
    { navigation: {} },
    { sidebar_navigation: [null] },
    { sidebar_navigation: [{ label: 'Bad', url: '/admin', roles: 'ADMIN' }] },
    { sidebar_navigation: [{ label: 'Bad', url: '/admin', roles: [''] }] },
    { sidebar_navigation: [{ label: 'Bad', url: '/admin', target: {} }] },
    { topbar_navigation: [{ label: 'Bad', children: [{ label: 'Nested', children: [{ url: '/admin' }] }] }] },
    { settings: { navSidebar: 'wrong' } },
    { settings: [] },
    { navigation: [{ label: 'Bad', url: 'javascript:alert(1)' }] },
    { navigation: [{ label: 'Bad', url: 'data:text/html,test' }] },
    { navigation: [{ label: 'Bad', url: 'java\nscript:alert(1)' }] },
    { navigation: [{ label: 'Bad', url: 'https://' }] },
  ]) {
    assert.throws(() => mergeDashboardSettings(current, bad));
    assert.doesNotThrow(() => summarizeDashboardNavigation(bad));
  }
  assert.deepEqual(current.navSidebar, sidebar);
});

test('legacy fallback settings and supported links are retained', () => {
  const links = ['/admin/content/page?view=main', 'https://Example.test/', 'mailto:info@example.test', 'tel:+15551234567', '#section', '?view=main', '../some-page', '//example.test/path'];
  const navigation = links.map((url, i) => ({ label: String(i), url }));
  const merged = mergeDashboardSettings({ nav: [{ label: 'Legacy', to: '/admin' }] }, { navigation });
  assert.deepEqual(merged.navSidebar.map(item => item.to), links);
  assert.deepEqual(merged.nav, [{ label: 'Legacy', to: '/admin' }]);
});
