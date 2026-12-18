import React, {useEffect,useState} from 'react';
import {api} from '../../lib/api';
import './youtube-sync.css';

const root='/api/gizmos/youtube-sync';
const defaults={channels:[],collection:'',interval_minutes:60,pages:2,new_status:'draft',fields:{id:'youtube_video_id',title:'source_title',published:'source_published_at',description:'source_description',category:''},default_category:''};
const labels={id:'YouTube video ID',title:'YouTube source title',published:'YouTube publish date (ISO)',description:'YouTube source description',category:'Category for new entries'};
const intervals=[15,30,60,120,360,1440];
const fmtDate=value=>value?new Date(value).toLocaleString():'—';
const busyRun=run=>['queued','running'].includes(run?.state);
function Field({label,children}){
  return <label className="su-youtube-field"><span>{label}</span>{children}</label>;
}

export default function YouTubeSync(){
  const [state,setState]=useState(null),[collections,setCollections]=useState([]);
  const [settings,setSettings]=useState(defaults),[channels,setChannels]=useState(''),[enabled,setEnabled]=useState(false),[key,setKey]=useState('');
  const [pages,setPages]=useState(5),[message,setMessage]=useState(''),[error,setError]=useState(''),[pending,setPending]=useState(false),[dirty,setDirty]=useState(false);
  const load=async()=>{const row=await api.get(root+'/config');setState(row);return row;};
  const initialize=row=>{
    setSettings(row.settings||defaults);setChannels((row.settings?.channels||[]).join('\n'));setEnabled(row.is_enabled);setKey('');setDirty(false);
  };
  useEffect(()=>{
    let alive=true;
    Promise.all([api.get(root+'/config'),api.get(root+'/collections')]).then(([row,types])=>{
      if(!alive)return;setState(row);setCollections(types);initialize(row);
    }).catch(e=>alive&&setError(e.message));
    return()=>{alive=false;};
  },[]);
  // Poll only status; never replace a user's unsaved settings.
  useEffect(()=>{
    if(!state?.configured)return;
    let alive=true;
    const refresh=()=>api.get(root+'/config').then(row=>{if(alive)setState(row);}).catch(e=>{if(alive)setError(e.message);});
    const timer=setInterval(refresh,busyRun(state.run)?2500:15000);
    return()=>{alive=false;clearInterval(timer);};
  },[state?.configured,state?.run?.state]);

  const change=(field,value)=>{setSettings(s=>({...s,[field]:value}));setDirty(true);};
  const mapping=(field,value)=>{setSettings(s=>({...s,fields:{...s.fields,[field]:value}}));setDirty(true);};
  const selected=collections.find(t=>t.slug===settings.collection);
  const options=kind=>(selected?.fields||[]).filter(f=>f.type==='text'||(kind==='description'&&f.type==='textarea'));
  function changeCollection(slug){
    const next=collections.find(t=>t.slug===slug),keys=new Set((next?.fields||[]).map(f=>f.key));
    const fields=Object.fromEntries(Object.entries(defaults.fields).map(([k,v])=>[k,keys.has(v)?v:'']));
    setSettings(s=>({...s,collection:slug,fields,default_category:''}));setDirty(true);
  }
  async function save(){
    setPending(true);setError('');setMessage('');
    try{
      const row=await api.put(root+'/config',{is_enabled:enabled,settings:{...settings,channels:channels.split(/[\s,]+/).filter(Boolean)},...(key.trim()?{api_key:key.trim()}:{})});
      setState(row);initialize(row);setMessage('YouTube Sync settings saved for this client.');
    }catch(e){setError(e.message);}
    finally{setPending(false);}
  }
  async function run(mode){
    setPending(true);setError('');setMessage('');
    try{
      const job=await api.post(root+'/run',{mode,pages});
      setState(s=>({...s,run:job}));setMessage(mode==='preview'?'Preview queued. No entries will change.':'Import queued. Results appear below.');
    }catch(e){setError(e.message);}
    finally{setPending(false);}
  }
  async function disconnect(){
    if(!window.confirm('Disconnect YouTube Sync? This removes saved credentials and stops automatic syncing. Existing video entries will remain.'))return;
    setPending(true);setError('');setMessage('');
    try{
      await api.delete(root+'/config');const row=await load();initialize(row);setMessage('YouTube Sync disconnected. Existing videos are unchanged.');
    }catch(e){setError(e.message);}
    finally{setPending(false);}
  }
  const running=busyRun(state?.run),runResult=state?.run?.result;
  const disabled=pending||running;
  return <section className="su-card su-youtube" aria-labelledby="su-youtube-heading">
    <header className="su-youtube-header">
      <div><h2 id="su-youtube-heading">YouTube Sync</h2><p>Import public videos from YouTube into a content collection.</p></div>
      <span className="su-youtube-status">{state?.is_enabled?'Automatic sync on':state?.configured?'Manual only':'Not configured'}</span>
    </header>
    {error&&<p role="alert" className="su-youtube-error">{error}</p>}
    {message&&<p role="status">{message}</p>}
    {!state?(!error&&<p role="status">Loading YouTube Sync…</p>):<>
      {!state.worker_enabled&&<p role="alert" className="su-youtube-error">The server worker is disabled. Ask your administrator to enable it before running imports.</p>}
      {!state.encryption_configured&&<p role="alert" className="su-youtube-error">Server credential encryption is not configured. Ask your platform administrator to set SERVICEUP_CREDENTIALS_KEY before saving.</p>}
      <fieldset disabled={disabled} className="su-youtube-fieldset">
        <legend>Connection</legend>
        <Field label="YouTube channel IDs (one per line, up to five)">
          <textarea className="su-input" rows={2} value={channels} placeholder="UC…" onChange={e=>{setChannels(e.target.value);setDirty(true);}}/>
        </Field>
        <Field label="YouTube API key">
          <input type="password" className="su-input" autoComplete="new-password" value={key} placeholder={state.has_credentials?'Saved — enter only to replace':'Enter API key'} onChange={e=>{setKey(e.target.value);setDirty(true);}}/>
        </Field>
        <Field label="Destination collection">
          <select className="su-select" value={settings.collection} onChange={e=>changeCollection(e.target.value)}>
            <option value="">Select collection</option>
            {collections.map(c=><option key={c.slug} value={c.slug}>{c.label_plural||c.name||c.slug}</option>)}
          </select>
        </Field>
      </fieldset>
      <fieldset disabled={disabled||!selected} className="su-youtube-fieldset">
        <legend>Field mapping</legend>
        <p className="su-youtube-help">Only the mapped source fields are updated. Editorial fields, existing slugs and publication statuses are preserved.</p>
        <div className="su-youtube-grid">
          {Object.keys(labels).map(kind=><Field key={kind} label={labels[kind]+(['id','title'].includes(kind)?' (required)':' (optional)')}>
            <select className="su-select" value={settings.fields[kind]||''} onChange={e=>mapping(kind,e.target.value)}>
              <option value="">No field selected</option>
              {options(kind).map(f=><option key={f.key} value={f.key}>{f.label} ({f.key})</option>)}
            </select>
          </Field>)}
          {settings.fields.category&&<Field label="Default category for new videos"><input className="su-input" value={settings.default_category} onChange={e=>change('default_category',e.target.value)}/></Field>}
        </div>
      </fieldset>
      <fieldset disabled={disabled} className="su-youtube-fieldset">
        <legend>Publishing and schedule</legend>
        <div className="su-youtube-grid">
          <Field label="New video status"><select className="su-select" value={settings.new_status} onChange={e=>change('new_status',e.target.value)}><option value="draft">Draft — review first</option><option value="published">Published — add to website</option></select></Field>
          <Field label="Check for new videos"><select className="su-select" value={settings.interval_minutes} onChange={e=>change('interval_minutes',Number(e.target.value))}>{intervals.map(n=><option key={n} value={n}>{n===1440?'Every day':n>=60?'Every '+n/60+' hour'+(n===60?'':'s'):'Every '+n+' minutes'}</option>)}</select></Field>
          <Field label="Recent uploads per channel per scheduled run"><select className="su-select" value={settings.pages} onChange={e=>change('pages',Number(e.target.value))}>{[1,2,3,4,5].map(n=><option key={n} value={n}>Up to {n*50} videos</option>)}</select></Field>
        </div>
        <label className="su-youtube-check"><input type="checkbox" checked={enabled} onChange={e=>{setEnabled(e.target.checked);setDirty(true);}}/> Enable automatic sync</label>
        <p className="su-youtube-help">Previously imported IDs are rechecked on each sync. Automatic runs begin after enabling and saving.</p>
      </fieldset>
      <div className="su-youtube-actions">
        <button type="button" className="su-btn primary" disabled={disabled||!dirty||!state.encryption_configured} onClick={save}>{pending?'Working…':'Save settings'}</button>
        {state.configured&&<button type="button" className="su-btn" disabled={disabled} onClick={disconnect}>Disconnect</button>}
      </div>
      <div className="su-youtube-run">
        <h3>Sync videos</h3>
        <Field label="Manual history depth per channel"><select className="su-select" value={pages} disabled={disabled} onChange={e=>setPages(Number(e.target.value))}>{[1,2,5,10,20].map(n=><option key={n} value={n}>Up to {n*50} recent uploads</option>)}</select></Field>
        <div className="su-youtube-actions">
          <button type="button" className="su-btn" disabled={disabled||dirty||!state.has_credentials||!state.worker_enabled} onClick={()=>run('preview')}>Preview import</button>
          <button type="button" className="su-btn primary" disabled={disabled||dirty||!state.has_credentials||!state.worker_enabled} onClick={()=>run('sync')}>Import now</button>
        </div>
        {dirty&&<p className="su-youtube-help">Save your settings before running an import.</p>}
        <p className="su-youtube-help">Preview checks the channel, mapping and duplicate IDs without writing video entries. Manual runs work with automatic sync turned off.</p>
      </div>
      <div className="su-youtube-run" aria-live="polite">
        <h3>Last run</h3>
        {!state.run?<p>No sync runs yet.</p>:<>
          <p><strong>{state.run.state}</strong> · {state.run.mode==='preview'?'Preview':'Import'} · {fmtDate(state.run.finished_at||state.run.started_at||state.run.queued_at)}</p>
          {running&&<p>Waiting for the server worker to finish. This can take a few minutes.</p>}
          {state.run.error&&<p className="su-youtube-error">{state.run.error}</p>}
          {runResult&&<>
            <div className="su-youtube-results">
              {[[runResult.checked,'Checked'],[runResult.created,'New'],[runResult.updated,'Updated'],[runResult.unchanged,'Unchanged'],[runResult.unavailable_count,'Unavailable']].map(([n,label])=><div key={label}><strong>{n||0}</strong><span>{label}</span></div>)}
            </div>
            {state.run.mode==='preview'&&<p>Preview only — no video entries changed.</p>}
            {runResult.more_history&&<p className="su-youtube-help">More uploads exist beyond the selected history depth. Increase the manual scan to import older videos.</p>}
            {runResult.examples?.length>0&&<details><summary>Examples of {state.run.mode==='preview'?'proposed changes':'changes'}</summary><ul>{runResult.examples.map((v,i)=><li key={i}>{v.kind==='create'?'New':'Updated'}: {v.title}</li>)}</ul></details>}
            {runResult.unavailable_count>0&&<details open><summary>Review unavailable or out-of-channel entries ({runResult.unavailable_count})</summary><p>These existing entries may be private, deleted, not embeddable, or no longer in the selected channels. Nothing was deleted or unpublished; promptly review the records and remove stale YouTube data as appropriate.</p><ul>{runResult.unavailable.map(v=><li key={v.video_id}>{v.slug||v.video_id} ({v.video_id})</li>)}</ul>{runResult.unavailable_count>runResult.unavailable.length&&<p>Showing first 100.</p>}</details>}
          </>}
        </>}
        {state.is_enabled&&state.next_sync_at&&<p>Next scheduled check: {fmtDate(state.next_sync_at)}</p>}
        {state.history?.length>1&&<details><summary>Recent run history</summary><ul>{state.history.map(r=><li key={r.id}>{fmtDate(r.finished_at)} — {r.mode} — {r.state}{r.result?' ('+r.result.created+' new, '+r.result.updated+' updated)':''}</li>)}</ul></details>}
      </div>
    </>}
  </section>;
}
