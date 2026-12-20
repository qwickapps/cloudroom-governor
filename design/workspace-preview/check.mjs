/* global window, document, innerWidth, console */
// Offline acceptance check. Run from the repository with installed Google Chrome.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {URL,fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
const dir=new URL('.',import.meta.url);
const axe=createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const browser=await chromium.launch({channel:'chrome'});
let audits=0;
try {
 for(const [device,width,height] of [['desktop',1280,900],['mobile',390,844]]) {
  for(const theme of ['light','dark']) {
   const p=await browser.newPage({viewport:{width,height},colorScheme:theme});
   const errors=[]; p.on('pageerror',err=>errors.push(err.message));
   const shot=name=>p.screenshot({animations:'disabled',path:fileURLToPath(new URL('renders/'+device+'-'+theme+'-'+name+'.png',dir))});
   async function audit(name) {
    const result=await p.evaluate(async()=>await window.axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}}));
    const issues=result.violations.map(v=>({id:v.id,nodes:v.nodes.map(n=>[n.target,n.failureSummary])}));
    assert.deepEqual(issues,[],device+' '+theme+' '+name+': '+JSON.stringify(issues));
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' horizontal overflow');
    audits++;
   }
   await p.goto(new URL('threads-'+theme+'.html',dir).href);
   // Reproduce the inherited host font and the plugin’s measured layout at this panel size.
   await p.evaluate(({width,height})=>{
    document.querySelector('.op').dataset.layout=width<760?'phone':'desktop';
    document.querySelector('.op').style.setProperty('--ask-view-h',height+'px');
    document.body.style.fontFamily='-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif';
    const meta=document.createElement('meta');meta.name='viewport';meta.content='width=device-width, initial-scale=1';document.head.append(meta);
   },{width,height});
   await shot('before');
   await p.goto(new URL('index.html?theme='+theme,dir).href);
   const opener=p.getByRole('button',{name:'Ask about this thread'});
   await p.addScriptTag({path:axe});
   const navigation=p.getByRole('navigation',{name:'Optimus',exact:true});
   const destinations=['Overview','Threads','Machines','Presets','Settings','History','Logs'];
   assert.deepEqual(await navigation.getByRole('button').allTextContents(),destinations);
   assert.equal(await navigation.locator('[aria-current="page"]').textContent(),'Overview');
   for(const page of ['Overview','Presets','Settings','History','Logs','Machines']) {
    const button=navigation.getByRole('button',{name:page,exact:true});
    await button.focus();await p.keyboard.press('Enter');
    await (page==='Machines'?p.getByRole('heading',{name:'Machines',exact:true}):p.getByTestId('optimus-'+page.toLowerCase())).waitFor();
    assert.equal(await button.getAttribute('aria-current'),'page');
    await audit(page);await shot(page.toLowerCase());
    const askButton=p.getByRole('button',{name:'Ask Optimus',exact:true});
    await askButton.focus();await p.keyboard.press('Enter');
    await p.getByText('Looking at: '+(page==='Machines'?'Studio':page),{exact:true}).waitFor();
    await p.keyboard.press('Escape');
    assert.ok(await askButton.evaluate(el=>el===document.activeElement));
   }
   await p.goto(new URL('index.html?theme='+theme+'&page=threads',dir).href);
   await opener.waitFor();await p.addScriptTag({path:axe});
   await shot('after');
   await audit('workspace');
   await p.keyboard.press('Tab');
   assert.equal(await p.evaluate(()=>document.activeElement.textContent),'Skip to workspace');
   await p.keyboard.press('Enter');
   assert.equal(await p.evaluate(()=>document.activeElement.id),'main');
   await opener.focus();await p.keyboard.press('Enter');
   const input=p.getByRole('textbox',{name:'Message Optimus'});
   await input.waitFor();await p.waitForFunction(()=>document.querySelector('.ask-dock textarea')?.value.includes('Run accessibility checks'));assert.match(await input.inputValue(),/Run accessibility checks/);
   await audit('contextual Ask');
   await p.waitForTimeout(1500); // Let Chrome finish scrolling the focused composer into view.
   const box=await input.boundingBox();assert.ok(box && box.y>=0 && box.y+box.height<=height,'composer fits viewport');
   await shot('ask');
   await p.keyboard.press('Enter');await p.getByText(/Run accessibility checks\. All 3 shared slots/).waitFor();
   await p.keyboard.press('Escape');
   assert.ok(await opener.evaluate(el=>el===document.activeElement));
   await p.getByRole('navigation',{name:'Optimus',exact:true}).getByRole('button',{name:'Machines'}).click();
   const build=p.getByRole('button',{name:'Build Mac',exact:true});
   await build.focus();await p.keyboard.press('Enter');
   assert.equal(await build.getAttribute('aria-pressed'),'true');
   assert.match(await p.locator('.catalog-list').textContent(),/Studio only/);
   await audit('machine catalog');
   await p.getByRole('button',{name:'Threads',exact:true}).click();
   const group=p.getByRole('button',{name:/Release readiness family/});
   await group.focus();await p.keyboard.press('Space');
   assert.equal(await group.getAttribute('aria-expanded'),'false');
   const child=p.locator('button.thread').filter({hasText:'Run accessibility checks'});
   assert.equal(await child.count(),0);await shot('collapsed');
   const search=p.getByRole('searchbox');await search.fill('accessibility');
   assert.equal(await child.count(),1);await search.fill('');
   assert.equal(await child.count(),0);
   await group.focus();await p.keyboard.press('Enter');
   assert.equal(await group.getAttribute('aria-expanded'),'true');await shot('expanded');
   await p.getByRole('button',{name:/^Release readiness.*Running$/}).click();
   await p.locator('summary').focus();await p.keyboard.press('Enter');
   for(const action of ['Archive','Delete']) {
    const trigger=p.getByRole('button',{name:action+' thread',exact:true});
    await trigger.focus();await p.keyboard.press('Enter');
    const dlg=p.getByRole('dialog');await dlg.getByRole('heading',{name:action+' Release readiness?'}).waitFor();
    await dlg.getByRole('button',{name:action+' thread family',exact:true}).waitFor();
    assert.match(await dlg.textContent(),/Includes 1 descendant thread: Run accessibility checks/);
    assert.equal(await p.evaluate(()=>document.activeElement.textContent),'Cancel');
    const primary=dlg.getByRole('button',{name:action+' thread family',exact:true});
    await primary.hover();
    assert.equal(await primary.evaluate(el=>window.getComputedStyle(el).backgroundColor),action==='Delete'?'rgb(137, 32, 29)':'rgb(38, 63, 149)');
    await audit(action+' scope');await shot(action.toLowerCase());assert.equal(await dlg.getByRole('heading').textContent(),action+' Release readiness?');
    await p.keyboard.press('Escape');assert.ok(await trigger.evaluate(el=>el===document.activeElement));
   }
   assert.deepEqual(errors,[]);await p.close();
   console.log(device,theme,'passed');
  }
 }
 console.log(audits+' axe audits passed, plus keyboard, focus, scope, viewport and context checks.');
} finally {await browser.close();}
