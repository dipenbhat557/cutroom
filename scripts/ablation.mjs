/* Reproduces the claim in the README: the orchestrator is load-bearing.
   Runs the SAME open model on the SAME instruction twice — once wired
   straight to FilmCraft with the real 387-command catalogue, once through
   Cutroom's pipeline — and compares the resulting timeline, not the
   commands' return values.

     OPENROUTER_API_KEY=sk-or-... node scripts/ablation.mjs
     CR_URL=http://localhost:3000 node scripts/ablation.mjs   (local)

   Needs: npm i -D playwright && npx playwright install chrome */
import { chromium } from 'playwright';
import { readFileSync } from 'fs';
const KEY = process.env.OPENROUTER_API_KEY
  || readFileSync(new URL('../.env.local', import.meta.url), 'utf8').match(/OPENROUTER_API_KEY=(.+)/)[1].trim();
const URL_BASE = process.env.CR_URL || 'https://cutroom-delta.vercel.app';
const INSTRUCTION='half speed, cool blue grade, big captions saying SLOW DOWN';

const b=await chromium.launchPersistentContext('/tmp/cutroom-abl2',{channel:'chrome',headless:false,viewport:{width:1400,height:900},args:['--enable-unsafe-webgpu','--use-angle=metal','--enable-gpu','--hide-crash-restore-bubble']});
const p=b.pages()[0]||await b.newPage();
await p.goto(URL_BASE+'/edit',{waitUntil:'domcontentloaded'});
await p.waitForFunction(()=>{const t=document.querySelector('#cr-instruction'); return t&&!t.disabled;},null,{timeout:300000});

const outcome = async () => p.evaluate(async()=>{
  const s = await window.filmcraft.execute('sequence.inspect',{});
  const it = s.video?.[0]?.items?.[0];
  let caps=0; try{ caps=(await window.filmcraft.execute('captions.list',{})).captions?.length||0; }catch{}
  return {
    speed: it?.speed ?? null,
    effects: (it?.effects||[]).map(e=>e.effect).join(',') || 'none',
    captions: caps,
  };
});
console.log('BEFORE          ', JSON.stringify(await outcome()));

// ---- baseline ----
const cat = await p.evaluate(async()=>(await window.filmcraft.commands())
  .filter(c=>/^(clip|sequence|effects|lumetri|captions|graphics|timeline|edit|markers)\./.test(c.id))
  .map(c=>c.id+' '+(c.params||'{}')).join('\n'));
const r=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',
  headers:{'Authorization':'Bearer '+KEY,'Content-Type':'application/json'},
  body:JSON.stringify({model:'deepseek/deepseek-v4.1-flash',messages:[
    {role:'system',content:'You drive the FilmCraft video editor. Commands:\n\n'+cat+'\n\nReturn ONLY a JSON array of {"command","params"}. Ticks: 254016000000/sec.'},
    {role:'user',content:INSTRUCTION}]})});
const txt=(await r.json()).choices[0].message.content.trim().replace(/^```json?|```$/g,'').trim();
let plan=[]; try{plan=JSON.parse(txt);}catch{}
let ok=0,fail=0;
for(const st of plan){ const x=await p.evaluate(async s=>{try{await window.filmcraft.execute(s.command,s.params||{});return 1}catch{return 0}},st); x?ok++:fail++; }
console.log('BASELINE  '+ok+' ok/'+fail+' fail ->', JSON.stringify(await outcome()));

// reset by reloading
await p.goto(URL_BASE+'/edit',{waitUntil:'domcontentloaded'});
await p.waitForFunction(()=>{const t=document.querySelector('#cr-instruction'); return t&&!t.disabled;},null,{timeout:300000});

// ---- ours ----
await p.fill('#cr-instruction',INSTRUCTION);
await p.click('.cr-run');
await p.waitForFunction(()=>document.querySelector('.cr-summary')||document.querySelector('.cr-error'),null,{timeout:240000});
console.log('CUTROOM   '+await p.$eval('.cr-summary',e=>e.textContent).catch(()=>'')+' ->', JSON.stringify(await outcome()));
await b.close();
