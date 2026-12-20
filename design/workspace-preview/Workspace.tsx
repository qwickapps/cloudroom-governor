import { Overview } from '../../src/ui/Overview';
import { Presets } from '../../src/ui/Presets';
import { SettingsPage } from '../../src/ui/SettingsPage';
import { History } from '../../src/ui/History';
import { Logs } from '../../src/ui/Logs';
import { AskContext } from '../../src/ui/OptimusAsk';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AskDock, SparkIcon } from '../../src/ui/ask/AskDock';
import { BrandFooter } from '../../src/ui/brand/Brand';
import { LegalPage } from '../../src/ui/brand/LegalPage';
import { OPTIMUS, OPTIMUS_LEGAL, OptimusMark } from '../../src/ui/product';
import '../../app.css';
import '../../src/ui/brand/brand.css';
import '../../src/ui/ask/ask-dock.css';
import './workspace.css';

const tabs = ['Overview','Threads','Machines','Presets','Settings','History','Logs'] as const;
type Page = typeof tabs[number] | 'terms' | 'privacy';
function entryPage(): Page {
  const requested=new URLSearchParams(location.search).get('page');
  return tabs.find(tab=>tab.toLowerCase()===requested) ?? (requested==='terms'||requested==='privacy'?requested:'Overview');
}
type Machine = 'Studio' | 'Build Mac';
type State = 'Waiting' | 'Running' | 'Idle';
type Thread = { id: string; title: string; state: State; parent?: string; machine: Machine; model: string };
const local = 'Qwen3 Coder 30B';
const fixture: Thread[] = [
  { id: 'a', title: 'Release readiness', state: 'Running', machine: 'Studio', model: local },
  { id: 'd', title: 'Run accessibility checks', state: 'Waiting', parent: 'a', machine: 'Studio', model: local },
  { id: 'b', title: 'Verify checkout flow', state: 'Running', machine: 'Studio', model: local },
  { id: 'c', title: 'Build API reference', state: 'Running', machine: 'Studio', model: local },
  { id: 'e', title: 'Package desktop build', state: 'Idle', machine: 'Build Mac', model: 'Codex Mini' },
];
const models = [
  { name: local, route: 'OpenCode · Local', hosts: ['Studio'] },
  { name: 'Qwen4', route: 'LiteLLM · Gateway', hosts: ['Studio', 'Build Mac'] },
  { name: 'Codex Mini', route: 'Codex · Account', hosts: ['Build Mac'] },
];
function Status({ state }: {state: State}) {
  return <span className={'status '+state.toLowerCase()}><span aria-hidden="true" />{state}</span>;
}
function Workspace() {
  const [threads,setThreads] = useState(fixture);
  const [selected,setSelected] = useState('d');
  const thread = threads.find(t => t.id === selected);
  const [page,showPage] = useState<Page>(entryPage);
  function setPage(next:Page) {
    if(next!==page) {
      const url=new URL(location.href); url.searchParams.set('page',next.toLowerCase()); url.hash='';
      window.history.pushState(null,'',url);
    }
    showPage(next);setNotice('');setAsk(false);setMachineAsk(false);window.scrollTo(0,0);
  }
  useEffect(()=>{
    const back=()=>{showPage(entryPage());setAsk(false);setMachineAsk(false);};
    window.addEventListener('popstate',back);return ()=>window.removeEventListener('popstate',back);
  },[]);
  function go(path:string) {
    const [route,id]=path.split('/');
    if(route==='threads' && id) {const target=threads.find(t=>t.id===decodeURIComponent(id));if(target){pick(target);return;}}
    setPage(tabs.find(tab=>tab.toLowerCase()===route) ?? 'Overview');
  }
  const [machine,setMachine] = useState<Machine>('Studio');
  const [dark,setDark] = useState(() => new URLSearchParams(location.search).get('theme') === 'dark' || (!location.search && matchMedia('(prefers-color-scheme: dark)').matches));
  const [width,setWidth] = useState(innerWidth);
  const [ask,setAsk] = useState(false);
  const [machineAsk,setMachineAsk] = useState(false);
  const [prefill,setPrefill] = useState<string|null>(null);
  const [collapsed,setCollapsed] = useState<string[]>([]);
  const [search,setSearch] = useState('');
  const [notice,setNotice] = useState('');
  const [action,setAction] = useState<'Archive'|'Delete'|null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const scope = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { const resize=()=>setWidth(innerWidth); window.addEventListener('resize', resize); return ()=>window.removeEventListener('resize',resize); },[]);
  useEffect(()=>{ document.documentElement.style.colorScheme = dark?'dark':'light'; },[dark]);
  useEffect(()=>{ if(action) dialog.current?.showModal(); },[action]);
  const context = ask && machineAsk ? machine : page === 'Threads' && thread ? thread.title : page === 'Machines' ? machine : page;
  const counts = (state: State) => threads.filter(t=>t.state===state).length;
  const busy = threads.filter(t=>t.machine==='Studio' && t.state==='Running').length;
  function pick(t:Thread) {
    setSelected(t.id); setMachine(t.machine); setPage('Threads'); setNotice('');
    requestAnimationFrame(()=>title.current?.focus());
  }
  function openAsk(text='', forMachine=false) { setMachineAsk(forMachine); setPrefill(text || null); setAsk(true); }
  function reason(t:Thread) {
    if(t.state==='Waiting') return `All ${busy} shared slots for ${local} on Studio are in use. This thread starts automatically when one frees up.`;
    if(t.state==='Running') return `This thread is using a shared slot on ${t.machine}. Its current model is ${t.model}.`;
    return 'No turn is queued. This thread last ran on Build Mac.';
  }
  function answer(text:string) {
    const host = machineAsk || page==='Machines' ? machine : thread?.machine ?? machine;
    const guide = {Overview:'Overview shows account capacity, running threads, and the next waiting thread.',Presets:'Presets list model lanes in the order Optimus tries them. Open Machines to compare where a model is available.',Settings:'Settings shows capacity, pacing and recovery controls for the governor.',History:'History records proposed, applied and undone changes.',Logs:'Logs records decisions such as starting or holding a thread. Filter by lane, thread or event group.'};
    if(page in guide) return guide[page as keyof typeof guide];
    if (/model|machine|gateway|available/i.test(text)) return models.map(m=>m.name+' — '+(m.hosts.includes(host)?'available on '+host:'available only on '+m.hosts.join(' and '))).join('. ')+'. Availability comes from this preview catalog.';
    if(page==='Threads' && thread && /wait|slot|running|thread|explain|idle/i.test(text)) return thread.title+'. '+reason(thread);
    return 'This offline preview can explain the selected thread’s status or list the models on '+machine+'.';
  }
  const family = thread ? [thread] : [];
  for (const parent of family) family.push(...threads.filter(t=>t.parent===parent.id && !family.includes(t)));
  function dismiss() {
    dialog.current?.close();
    setAction(null);
  }
  function confirm() {
    const ids = family.map(t=>t.id);
    const removed = family.filter(t=>action==='Delete'||t.state==='Idle');
    const rest = threads.filter(t=>!removed.includes(t));
    if (rest.filter(t=>t.state==='Running' && t.machine==='Studio').length<3) {
      const next=rest.findIndex(t=>t.state==='Waiting');
      if(next>=0) rest[next]={...rest[next],state:'Running'};
    }
    setThreads(rest); setNotice(action==='Delete' ? `Deleted ${ids.length} preview thread(s).` : `Archived ${removed.length} preview thread(s). Kept ${family.length-removed.length} live.`);
    if(!rest.some(t=>t.id===selected)) {setSelected(rest[0]?.id??''); setMachine(rest[0]?.machine??'Studio');}
    dismiss();
  }
  const matches=threads.filter(t=>t.title.toLowerCase().includes(search.trim().toLowerCase()));
  const rows=threads.filter(t=>matches.includes(t)||matches.some(m=>m.parent===t.id));
  function threadRow(t:Thread) { return <button className={'thread '+(t.parent?'child':'')} aria-current={t.id===selected?'true':undefined} onClick={()=>pick(t)}><span className="row-name"><span className="branch" aria-hidden="true">{t.parent?'↳':'▤'}</span>{t.title}{t.parent&&<span className="sr">, subagent of {threads.find(x=>x.id===t.parent)?.title}</span>}</span><span className="row-machine">{t.machine}</span><Status state={t.state}/></button>; }
  function catalog() {
    return <section className="catalog panel" aria-labelledby="models-heading">
      <div className="section-line"><span aria-hidden="true" className="machine-icon">▣</span><h2 id="models-heading">Model availability</h2></div>
      <fieldset className="machines"><legend className="sr">Choose a machine</legend>{(['Studio','Build Mac'] as const).map(m=><button key={m} aria-pressed={machine===m} onClick={()=>setMachine(m)}>{m}</button>)}</fieldset>
      <ul className="catalog-list">{models.map(m=><li key={m.name}><div><strong>{m.name}</strong><small>{m.route}</small></div><span className={m.hosts.includes(machine)?'available':'elsewhere'}>{m.hosts.includes(machine)?'✓ Available':m.hosts[0]+' only'}</span></li>)}</ul>
      <button className="text-btn" onClick={()=>openAsk('Which models are available on '+machine+'?',true)}>Ask about {machine} <span aria-hidden="true">↗</span></button>
    </section>;
  }
  const originalPages = {Overview:<Overview go={go}/>,Presets:<Presets/>,Settings:<SettingsPage/>,History:<History/>,Logs:<Logs go={go} thread={null}/>};
  const original=page in originalPages ? originalPages[page as keyof typeof originalPages] : null;
  const Content=original?'div':'main';
  return <div className="op preview"  ref={scope} data-docked={ask && width>=1180} data-op-theme={dark?'dark':'light'} data-layout={width<760?'phone':'desktop'}>
    <a href="#main" className="skip">Skip to workspace</a>
    <header className="top"><div className="frame mast"><div className="wordmark"><OptimusMark size={32}/>Optimus</div>
      <nav aria-label="Optimus">{tabs.map(p=><button key={p} aria-current={page===p?'page':undefined} onClick={()=>setPage(p)}>{p}</button>)}</nav>
      <button className="theme" aria-label={dark?'Use light theme':'Use dark theme'} onClick={()=>setDark(!dark)}>{dark?'☀':'◐'}</button>
      <button className="top-ask" onClick={()=>openAsk()}><SparkIcon size={16}/> Ask Optimus</button>
    </div></header>
    <Content id="main" tabIndex={-1} className="frame content">
      {original?<AskContext.Provider value={openAsk}>{original}</AskContext.Provider>:page==='terms'||page==='privacy'?<LegalPage doc={page} facts={OPTIMUS_LEGAL} onBack={()=>setPage('Threads')} onOther={setPage}/>:<>
      <div className="page-heading"><div><p className="overline">Optimus / {page}</p><h1>{page==='Machines'?'Machines':'Thread workspace'}</h1></div>
      {page==='Threads'&&<a href="#queue" className="queue-link">{threads.length} threads <span aria-hidden="true">↓</span></a>}</div>
      {notice && <p role="status" className="notice">{notice}</p>}
      {page==='Machines'?catalog():<>
      <div className="board">
      {thread?<section className="focus panel" aria-labelledby="focus-title" key={thread.id}>
        <div className="focus-top"><div className="eyebrow"><span className="signal" aria-hidden="true"/> {thread.state==='Waiting'?'Needs attention':'Selected thread'}</div><Status state={thread.state}/></div>
        <h2 id="focus-title" ref={title} tabIndex={-1}>{thread.title}</h2>
        <p className="byline">{thread.parent ? 'Subagent of '+threads.find(t=>t.id===thread.parent)?.title : 'Top-level thread'} <span>·</span> {thread.machine}</p>
        <div className="reason"><div className="reason-head"><strong>{thread.state==='Waiting'?'Waiting for a shared slot':thread.state==='Running'?'Work in progress':'No pending work'}</strong>{thread.state==='Waiting'&&<span className="meter" role="img" aria-label={busy+' shared slots occupied'}>{Array.from({length:3},(_,i)=><i key={i} className={i<busy?'filled':''}/>)}</span>}</div><p>{reason(thread)}</p></div>
        <button className="ask-thread" onClick={()=>openAsk(thread.state==='Waiting'?'Why is '+thread.title+' waiting?':'Explain this thread’s status.')}><SparkIcon/>Ask about this thread <span aria-hidden="true">↗</span></button>
      </section>:<section className="panel"><h2>No threads left</h2><button onClick={()=>{setThreads(fixture);setSelected('d');setMachine('Studio');setNotice('');}}>Reset preview</button></section>}
      {catalog()}</div>
      <section id="queue" className="queue panel" aria-labelledby="queue-title"><div className="queue-head"><div><h2 id="queue-title">Thread queue</h2><p>{counts('Waiting')} waiting · {counts('Running')} running · {counts('Idle')} idle</p></div><label><span className="sr">Find a thread</span><input type="search" placeholder="Find a thread" value={search} onChange={e=>setSearch(e.target.value)}/></label></div>
      <ul className="families">{rows.filter(t=>!t.parent).map(root=>{
        const children=threads.filter(t=>t.parent===root.id);
        const expanded=Boolean(search.trim()) || !collapsed.includes(root.id);
        return <li key={root.id} className="family">
          {children.length>0 && <button className="family-toggle" disabled={Boolean(search.trim())} aria-expanded={expanded} aria-controls={'children-'+root.id} onClick={()=>setCollapsed(old=>old.includes(root.id)?old.filter(id=>id!==root.id):[...old,root.id])}><span aria-hidden="true">{expanded?'▾':'▸'}</span> {root.title} family <span>{children.length} {children.length===1?'child':'children'}</span></button>}
          {threadRow(root)}
          {children.length>0 && <ul id={'children-'+root.id}>{expanded && children.filter(t=>matches.includes(t)||matches.includes(root)).map(t=><li key={t.id}>{threadRow(t)}</li>)}</ul>}
        </li>;
      })}</ul>{!rows.length&&<p>No matching threads.</p>}</section>
      {thread && <details key={thread.id} className="advanced"><summary>Manage {thread.title}</summary><p>Actions affect the selected preview thread and its descendants.</p>{(['Archive','Delete'] as const).map(a=><button key={a} className={a==='Delete'?'op-btn op-btn-danger danger-action':'op-btn'} onClick={()=>setAction(a)}>{a} thread</button>)}</details>}
      </>}</>}
    </Content>
    <div className="frame foot"><span>Design preview 2 · Anonymized sample data</span><BrandFooter product={OPTIMUS} compact onLegal={setPage}/></div>
    <AskDock key={context} title="Ask Optimus" subtitle="Offline design preview" storageKey={'preview-ask-'+context} prompts={page==='Threads' && thread ? ['Explain this thread’s status.','Which models are available?'] : page==='Machines'?['Which models are available?']:['Explain this page.']} open={ask} onOpenChange={setAsk} prefill={prefill} onPrefilled={()=>setPrefill(null)} contextLabel={context} layout={width<760?'sheet':width>=1180?'docked':'overlay'} shortcutScope={scope} send={async text=>({text:answer(text)})}/>
    <dialog ref={dialog} aria-labelledby="confirm-title" onCancel={event=>{event.preventDefault();dismiss();}}><h2 id="confirm-title">{action ? action+' '+thread?.title+'?' : ''}</h2><p>{family.length>1?`Includes ${family.length-1} descendant thread: ${family.slice(1).map(t=>t.title).join(', ')}.`:'Only this thread is in scope.'} {action==='Archive'?'Live threads stay open. In Cloudroom, archiving the last managed worktree thread may remove its folder.':'Deletion is permanent in Cloudroom.'}</p><p>This preview changes sample data only.</p><button className="op-btn" autoFocus onClick={dismiss}>Cancel</button><button className={action==='Delete'?'op-btn danger-primary':'op-btn op-btn-primary confirm-primary'} onClick={confirm}>{action ? action+(family.length===1?' thread':' thread family') : ''}</button></dialog>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Workspace/>);
