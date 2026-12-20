import {build} from 'vite';
import {writeFile} from 'node:fs/promises';
import {URL,fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('.',import.meta.url));
const built=await build({configFile:false,root,resolve:{alias:{'@cloudroom-dev/plugin-sdk/app':root+'preview-sdk.tsx'}},logLevel:'error',define:{'process.env.NODE_ENV':'"production"'},build:{write:false,lib:{entry:root+'Workspace.tsx',name:'Preview',formats:['iife']}}});
const output=built[0]?.output ?? built.output;
const script=output.find(x=>x.type==='chunk').code.replaceAll('</script','<\\/script');
const css=output.find(x=>x.fileName.endsWith('.css')).source;
await writeFile(root+'index.html',`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Optimus · Workspace design preview 2</title><style>${css}</style></head><body><div id="root"></div><script>${script}</script></body></html>`);
const states = {overview:'Overview',presets:'Presets',settings:'Settings',history:'History',logs:'Logs',machines:'Machines',before:'Optimus 0.6.10', after:'Design preview 2', ask:'Contextual Ask', expanded:'Expanded family', collapsed:'Collapsed family', archive:'Archive confirmation', delete:'Delete confirmation'};
const sections = ['desktop','mobile'].flatMap(device=>['light','dark'].map(theme=>{
  const figures = Object.entries(states).map(([key,label])=>{
    const file='renders/'+device+'-'+theme+'-'+key+'.png';
    return '<figure><figcaption>'+label+'</figcaption><a href="'+file+'"><img loading="lazy" src="'+file+'" alt="'+device+' '+theme+' '+label+'"></a></figure>';
  });
  return '<section><h2>'+device+' · '+theme+'</h2><div>'+figures.join('')+'</div></section>';
}));
await writeFile(root+'gallery.html','<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Optimus design review</title><style>body{font:16px system-ui;margin:2rem;color:#172337;background:#f4f6fa}section div{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:1rem}figure{background:white;margin:0;padding:.75rem}figcaption{font-weight:600;margin-bottom:.5rem}img{width:100%;height:260px;object-fit:contain;object-position:top left}h2{text-transform:capitalize}</style><h1>Optimus design review</h1><a href="index.html">Open interactive preview</a>'+sections.join('')+'</html>');
