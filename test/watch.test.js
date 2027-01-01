import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {appendFile,mkdir,mkdtemp,open,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const tty=['--import','data:text/javascript,'+encodeURIComponent("Object.defineProperty(process.stdout,'isTTY',{value:true})")];
const failure=code=>`src/a.ts(8,2): error ${code}: Type A is not assignable to B.\n`;
const running=new Set();
const CLEAR='\x1b[H\x1b[2J';

async function folder(t){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'cifuse-watch-')));
  // Windows does not remove a folder that is still watched.
  t.after(async()=>{
    for(const child of running){
      running.delete(child);
      if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await once(child,'close');}
    }
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  return dir;
}
function start(file,args=[],node=[]){
  const env={...process.env};delete env.CI;delete env.GITHUB_ACTIONS;
  const child=spawn(process.execPath,[...node,'bin/cifuse.js',file,'--watch',...args],{env});
  running.add(child);
  const run={child,out:'',err:''};
  child.stdout.setEncoding('utf8').on('data',text=>{run.out+=text;});
  child.stderr.setEncoding('utf8').on('data',text=>{run.err+=text;});
  run.rounds=()=>run.err.split(/watching|observando/).length-1;
  // Waits for output, and then for the round that printed it to end.
  run.until=async(what,ready)=>{
    for(const end=Date.now()+20000;!ready();await delay(20))
      if(Date.now()>end||child.exitCode!==null)assert.fail(`${what}\nstdout: ${run.out}\nstderr: ${run.err}`);
  };
  run.sees=async text=>{
    await run.until(`report with ${text}`,()=>run.out.includes(text));
    const before=run.out.lastIndexOf(text);
    await run.until('end of the round',()=>run.rounds()>=run.out.slice(0,before).split('failure report').length-1);
  };
  return run;
}

test('--watch reports again when the log is appended to, truncated, replaced and created again',async t=>{
  const file=join(await folder(t),'build.log');
  await writeFile(file,failure('TS1001'));
  const run=start(file);
  await run.sees('TS1001');
  await appendFile(file,failure('TS1002'));
  await run.sees('TS1002');
  await writeFile(file,failure('TS1003'));
  await run.sees('TS1003');
  const last=run.out.slice(run.out.lastIndexOf('failure report'));
  assert.doesNotMatch(last,/TS1001|TS1002/);
  await writeFile(file+'.new',failure('TS1004'));
  await rename(file+'.new',file);
  await run.sees('TS1004');
  await appendFile(file,failure('TS1005'));         // the replacement is watched too
  await run.sees('TS1005');
  await rm(file);
  await run.until('a note that the file is gone',()=>run.err.includes('the log file does not exist at the moment'));
  await writeFile(file,failure('TS1006'));
  await run.sees('TS1006');
  assert.equal(run.child.exitCode,null);
  assert.doesNotMatch(run.out,/\x1b/,'nothing is cleared when stdout is not a terminal');
});

test('--watch reports while the build still has the log open',async t=>{
  const file=join(await folder(t),'build.log');
  await writeFile(file,'');
  const run=start(file);
  await run.sees('failure report');
  const log=await open(file,'a');
  try{
    for(const code of ['TS1001','TS1002']){
      await log.write(failure(code));
      await log.sync();
      await run.sees(code);
    }
  }finally{await log.close();}
});

test('--watch goes on when the build removes and creates the folder of the log',async t=>{
  const dir=join(await folder(t),'target'),file=join(dir,'build.log');
  await mkdir(dir);
  await writeFile(file,failure('TS1001'));
  const run=start(file);
  await run.sees('TS1001');
  const remove=()=>rm(dir,{recursive:true,maxRetries:5,retryDelay:20});
  await remove();                                  // at once
  await mkdir(dir);
  await writeFile(file,failure('TS1002'));
  await run.sees('TS1002');
  await remove();                                  // and for long enough to be noticed
  await run.until('a note that the file is gone',()=>run.err.includes('the log file does not exist at the moment'));
  await delay(500);
  await mkdir(dir);
  await writeFile(file,failure('TS1003'));
  await run.sees('TS1003');
  await writeFile(file+'.new',failure('TS1004'));  // only the folder's new watcher sees this
  await rename(file+'.new',file);
  await run.sees('TS1004');
});

test('--watch makes one report of a burst and none of an unchanged file',async t=>{
  const dir=await folder(t),file=join(dir,'build.log');
  await writeFile(file,failure('TS1001'));
  const run=start(file);
  await run.sees('TS1001');
  await delay(600);
  const before=run.rounds();
  await writeFile(join(dir,'other.log'),failure('TS9999'));
  await delay(600);
  assert.equal(run.rounds(),before,'another file in the folder');
  for(let i=0;i<50;i++)await appendFile(file,failure('TS10'+(10+i)));
  await run.sees('TS1059');
  assert.ok(run.rounds()-before<25,`${run.rounds()-before} reports for 50 writes`);
});

test('Ctrl+C ends --watch with exit code 0 after a whole report',{skip:process.platform==='win32'&&'no SIGINT for a child process'},async t=>{
  const file=join(await folder(t),'build.log');
  await writeFile(file,failure('TS1001'));
  const run=start(file);
  await run.sees('TS1001');
  const ended=once(run.child,'close');
  run.child.kill('SIGINT');
  assert.deepEqual(await ended,[0,null]);
  assert.equal(run.out,spawnSync(process.execPath,['bin/cifuse.js',file],{encoding:'utf8'}).stdout);
});

test('--watch replaces the report in a terminal and keeps the other options',async t=>{
  const file=join(await folder(t),'build.log');
  await writeFile(file,failure('TS1001')+'tests/test_a.py::test_one FAILED\nError: pytest exploded\n');
  const run=start(file,['--local-details','--lang','pt-BR','--only','node','--no-color'],tty);
  await run.sees('TS1001');
  await run.until('the note in Portuguese',()=>/observando .*build\.log\. Ctrl\+C encerra\./.test(run.err));
  assert.ok(!run.out.includes(CLEAR),'what was on the screen before stays');
  assert.match(run.out,/> src\/a\.ts\(8,2\): error TS1001/);
  assert.doesNotMatch(run.out,/pytest exploded/);
  await appendFile(file,failure('TS1002'));
  await run.sees('TS1002');
  assert.equal(run.out.split(CLEAR).length,2);
  await rm(file);
  await run.until('the note in Portuguese',()=>run.err.includes('o arquivo de log não existe no momento'));
});

test('--watch goes on after a log it cannot read',async t=>{
  const file=join(await folder(t),'build.log');
  await writeFile(file,failure('TS1001'));
  const run=start(file);
  await run.sees('TS1001');
  await writeFile(file,Buffer.from([0x61,0xe2,0x82]));      // the first two bytes of a three-byte character
  await run.until('an error',()=>/CIFuse: Invalid input/.test(run.err));
  await writeFile(file,failure('TS1002'));
  await run.sees('TS1002');
});

test('--watch does not call the log missing when another input is',async t=>{
  const dir=await folder(t),file=join(dir,'build.log'),baseline=join(dir,'base.json');
  await writeFile(file,failure('TS1001'));
  await writeFile(baseline,spawnSync(process.execPath,['bin/cifuse.js',file,'--format','json'],{encoding:'utf8'}).stdout);
  const run=start(file,['--baseline',baseline]);
  await run.sees('TS1001');
  await rm(baseline);
  await appendFile(file,failure('TS1002'));
  await run.until('an error',()=>/CIFuse: Invalid input/.test(run.err));
  assert.doesNotMatch(run.err,/does not exist/);
});

test('--watch refuses what it cannot watch or repeat',async t=>{
  const dir=await folder(t),file=join(dir,'build.log');
  await writeFile(file,failure('TS1001'));
  const cli=(...args)=>spawnSync(process.execPath,['bin/cifuse.js','--watch',...args],{encoding:'utf8',input:'',timeout:20000});
  for(const args of [[],['-'],[file,file],[file,'-'],['--github-run','a/b/1'],[file,'--github-run','a/b/1']]){
    const result=cli(...args);
    assert.equal(result.status,2,args.join(' '));
    assert.match(result.stderr,/--watch requires exactly one log file/);
  }
  for(const args of [['--format','json'],['--output',join(dir,'r.md')],['--summary'],['--copy'],['--fail-on','findings'],
    ['--fail-on-count','1'],['--repo','.','--validate','["node","--version"]'],['--repo','.','--fix','--patch',join(dir,'p')]]){
    const result=cli(file,...args);
    assert.equal(result.status,2,args.join(' '));
    assert.match(result.stderr,/--watch cannot be combined with/);
    assert.equal(result.stdout,'');
  }
  for(const missing of [join(dir,'missing.log'),join(dir,'missing','build.log')]){
    const result=cli(missing);
    assert.equal(result.status,2);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/^CIFuse: Invalid input/);
  }
});
