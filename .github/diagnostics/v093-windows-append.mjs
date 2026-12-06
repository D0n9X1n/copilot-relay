// Diagnostics only. Run the exact tagged binary on disposable synthetic logs, never live state.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, appendFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {testHomeEnv} from '../../tests/fixtures/test-home.mjs';
assert.equal(process.platform, 'win32');
const entry = path.resolve('dist/main.js');
const trials = [];
const WPS = 'powershell.exe';
// Keep the application checks identical to the baseline. The raw broken PowerShell control is not part of the corrected application.
for (const [mode,lag] of Array.from({length:4},()=>[['source',0],['dist',0],['source',1500],['dist',1500]]).flat()) {
  const home = await mkdtemp(path.join(tmpdir(),'relay-append-diagnostic-'));
  let child;
  try {
    const dir = path.join(home,'.copilot-relay','logs'); await mkdir(dir,{recursive:true});
    const file=path.join(dir,`copilot-relay.${new Date().toISOString().slice(0,10)}.log`);
    const seed=Array.from({length:15},(_,i)=>`2026-12-05T00:00:${String(i).padStart(2,'0')}.000Z info entry-${i+1}`); await writeFile(file,seed.join('\n')+'\n');
    const env={...process.env,...testHomeEnv(home),TZ:'UTC',NO_COLOR:'1',COPILOT_RELAY_LOG_PATH:file};
    const direct="$ErrorActionPreference='Stop'; $u=New-Object System.Text.UTF8Encoding($false); $w=New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(),$u,4096,$true); $w.AutoFlush=$true; Get-Content -LiteralPath $env:COPILOT_RELAY_LOG_PATH -Encoding UTF8 -Tail 10 -Wait -ErrorAction Stop | ForEach-Object { $w.WriteLine([string]$_) }";
    const argv=mode==='source'?['--import','tsx',path.resolve('src/main.ts'),'logs']:mode==='direct'?['-NoProfile','-NonInteractive','-Command',direct]:[entry,'logs'];
    child=spawn(mode==='direct'?WPS:process.execPath,argv,{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe'],windowsHide:true});
    let out='',err='',failed=null,notify=()=>{};
    child.stdout.setEncoding('utf8').on('data',s=>{out+=s;notify()}); child.stderr.setEncoding('utf8').on('data',s=>{err+=s;});
    child.once('error',e=>{failed=e;notify()}); child.once('exit',(code,sig)=>{failed=new Error(`early exit: ${code}/${sig}`);notify()});
    const lines=()=>out.replace(/\r\n/g,'\n').split('\n').slice(0,-1);
    const waitFor=(predicate,ms)=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{notify=()=>{};resolve(false)},ms);
      notify=()=>{if(failed || predicate()){clearTimeout(timer);notify=()=>{};if(failed)reject(failed);else resolve(true)}};notify();
    });
    if (!await waitFor(()=>lines().length>=10,12000)) {const row={mode,lagMs:lag,phase:'initial',lineCount:lines().length,stdoutBytes:Buffer.byteLength(out),stderrBytes:Buffer.byteLength(err)};console.log(JSON.stringify(row));trials.push(row);continue;} assert.deepEqual(lines(),seed.slice(-10));
    if(lag)await delay(lag);
    const t=Date.now(); await appendFile(file,'first-append\n'); assert.ok((await readFile(file,'utf8')).endsWith('first-append\n'));
    const first=await waitFor(()=>lines().includes('first-append'),15000); const elapsed=Date.now()-t;
    let awakened=null;
    if(!first){await appendFile(file,'second-append\n'); awakened=await waitFor(()=>lines().includes('second-append'),5000);}
    const seen=lines().slice(10); const ordered=JSON.stringify(seen)===JSON.stringify(awakened?['first-append','second-append']:['first-append']);
    const row={trial:trials.length+1,mode,phase:'append',lagMs:lag,firstWithin15s:first,elapsedMs:elapsed,afterSecondWrite:awakened,seen,ordered,stderrEmpty:err==='' }; trials.push(row); console.log(JSON.stringify(row));
  } finally {
    if(child?.pid && child.exitCode===null && child.signalCode===null){const kill=spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{timeout:8000,windowsHide:true,stdio:'ignore'});assert.equal(kill.status,0,'could not stop owned child tree');}
    await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
}
console.log('SUMMARY',JSON.stringify({trials:trials.length,immediateMisses:trials.filter(x=>!x.firstWithin15s && !x.lagMs).length,delayedMisses:trials.filter(x=>!x.firstWithin15s && x.lagMs).length,revivedBySecondWrite:trials.filter(x=>x.afterSecondWrite && x.ordered).length}));
assert.ok(trials.every(x=>x.firstWithin15s && x.ordered && x.stderrEmpty),'one or more appends did not reach stdout on time');
