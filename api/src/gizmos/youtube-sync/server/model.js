// Pure configuration, eligibility and reconciliation logic. No tenant or secret is hardcoded.
export const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
export const INTERVALS = [15, 30, 60, 120, 360, 1440];
export const DEFAULT_SETTINGS = {
  channels: [], collection: '', interval_minutes: 60, pages: 2,
  new_status: 'draft',
  fields: { id: 'youtube_video_id', title: 'source_title', published: 'source_published_at', description: 'source_description', category: '' },
  default_category: '',
};
export class SyncError extends Error {}
const fail = message => { throw new SyncError(message); };
const fieldName = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(value) && !['constructor','prototype','__proto__'].includes(value);
export function normalizeSettings(value) {
  if (!value || typeof value !== 'object') fail('Settings are required.');
  const channels = Array.isArray(value.channels) ? [...new Set(value.channels.map(x => typeof x === 'string' ? x.trim() : ''))] : [];
  if (channels.length < 1 || channels.length > 5 || !channels.every(x=>CHANNEL_ID.test(x))) fail('Enter 1–5 valid YouTube channel IDs (UC followed by 22 characters).');
  if (!fieldName(value.collection)) fail('Select a target content collection.');
  if (!INTERVALS.includes(value.interval_minutes)) fail('Select a supported sync interval.');
  if (!Number.isInteger(value.pages) || value.pages < 1 || value.pages > 5) fail('Scheduled scan must be 1–5 pages per channel.');
  if (!['draft','published'].includes(value.new_status)) fail('Select Draft or Published for new records.');
  const fields = {};
  for (const k of ['id','title','published','description','category']) {
    const f = value.fields?.[k] || '';
    if ((k==='id'||k==='title') && !f) fail('Video ID and source title fields are required.');
    if (f && !fieldName(f)) fail('Invalid field key.');
    fields[k] = f;
  }
  const selected = Object.values(fields).filter(Boolean);
  if (new Set(selected).size !== selected.length) fail('Each mapped field must be different.');
  return {channels, collection:value.collection, interval_minutes:value.interval_minutes, pages:value.pages, new_status:value.new_status, fields, default_category:typeof value.default_category==='string'?value.default_category.trim().slice(0,160):''};
}
export function validateMapping(settings, fields) {
  const byKey = new Map(fields.map(f => [f.field_key, f]));
  for (const [kind, key] of Object.entries(settings.fields)) {
    if (!key) continue;
    const f = byKey.get(key);
    const allowed = kind === 'description' ? ['text','textarea'] : ['text'];
    if (!f || !allowed.includes(f.type)) fail('Mapped field "'+key+'" must be a compatible plain text field.');
  }
  // Do not silently create incomplete records if a client maps a type with unmapped required fields.
  const assigned = Object.values(settings.fields).filter(Boolean);
  for (const f of fields) {
    if (f.required && (!assigned.includes(f.field_key) || (f.field_key===settings.fields.category && !settings.default_category))) fail('Target collection has an unmapped required field: '+f.field_key+'.');
  }
}
export function eligibleVideo(v, channels) {
  return !!(VIDEO_ID.test(v?.id || '') && channels.includes(v.snippet?.channelId) &&
    v.status?.privacyStatus === 'public' && v.status?.uploadStatus === 'processed' &&
    v.status?.embeddable === true && v.snippet?.liveBroadcastContent === 'none' &&
    !(v.liveStreamingDetails?.actualStartTime && !v.liveStreamingDetails?.actualEndTime) &&
    typeof v.snippet?.title === 'string' && v.snippet.title.trim() &&
    typeof v.snippet.publishedAt === 'string' && !Number.isNaN(Date.parse(v.snippet.publishedAt)));
}
export function planSync(settings, existing, videos) {
  const f = settings.fields, byId = new Map(), bySlug = new Set();
  for (const row of existing) {
    bySlug.add(row.slug);
    const id = row.data?.[f.id];
    if (!VIDEO_ID.test(id || '') || typeof id !== 'string') continue;
    if (byId.has(id)) fail('Duplicate video IDs already exist in this collection. Resolve duplicates before syncing.');
    byId.set(id, row);
  }
  const seen = new Set(), writes = [], unavailable = [];
  const counts = {created:0, updated:0, unchanged:0, unavailable:0, published_changes:0};
  for (const v of videos) {
    if (!eligibleVideo(v, settings.channels) || seen.has(v.id)) continue;
    seen.add(v.id);
    const old = byId.get(v.id), source = {[f.id]:v.id, [f.title]:v.snippet.title};
    if (f.published) source[f.published] = v.snippet.publishedAt;
    if (f.description) source[f.description] = String(v.snippet.description || '');
    if (old) {
      const title = old.title === old.data[f.title] ? v.snippet.title : old.title;
      if (title === old.title && Object.keys(source).every(k => old.data[k] === source[k])) { counts.unchanged++; continue; }
      writes.push({kind:'update', id:old.id, title, data:source});
      counts.updated++;
      if (old.status === 'published') counts.published_changes++;
    } else {
      const slug = 'youtube-'+v.id;
      if (bySlug.has(slug)) fail('Existing slug conflicts with a YouTube video: '+slug+'. Resolve it before syncing.');
      if (f.category && settings.default_category) source[f.category] = settings.default_category;
      writes.push({kind:'create', title:v.snippet.title, slug, status:settings.new_status, data:source});
      counts.created++;
      if (settings.new_status === 'published') counts.published_changes++;
    }
  }
  for (const [id, row] of byId) {
    if (!seen.has(id)) unavailable.push({video_id:id, slug:row.slug});
  }
  counts.unavailable = unavailable.length;
  return {writes, counts, unavailable:unavailable.slice(0,100)};
}
