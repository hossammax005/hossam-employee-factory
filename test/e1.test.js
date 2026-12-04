'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {EmployeeService,VersionConflictError}=require('../src/employees/employee-service');
const {EmployeeRepository}=require('../src/employees/employee-repository');
const {EmployeeLifecycle}=require('../src/runtime/employee-lifecycle');
const {ensureE1}=require('../scripts/create-e1');
const cfg=(prompt='Internal test only.')=>({identity:{name:'E1',role:'Internal Test Employee'},instructions:{systemPrompt:prompt},limits:{maxConcurrentAiRequests:2}});
async function root(fn){const d=await fs.mkdtemp(path.join(os.tmpdir(),'hossam-e1-'));try{await fn(d);}finally{await fs.rm(d,{recursive:true,force:true});}}
async function service(fn){await root(async d=>fn(new EmployeeService({dataDir:d}),d));}
test('E1 bootstrap creates safe STOPPED employee and is idempotent',()=>root(async d=>{const a=await ensureE1({dataDir:d});assert.equal(a.created,true);assert.equal(a.employee.lifecycle,'STOPPED');assert.match(a.employee.config.instructions.systemPrompt,/لا تتصل بعملاء/);const b=await ensureE1({dataDir:d});assert.equal(b.created,false);assert.equal(b.employee.currentConfigVersion,1);}));
test('creation stores version 1 and leaves employee STOPPED',()=>service(async s=>{const e=await s.createEmployee({id:'E1',config:cfg()});assert.equal(e.lifecycle,'STOPPED');assert.equal(e.currentConfigVersion,1);assert.equal((await s.listConfigurationVersions('E1')).length,1);}));
test('configuration updates create immutable sequential versions',()=>service(async s=>{await s.createEmployee({id:'E1',config:cfg()});await s.saveConfiguration('E1',cfg('Updated'));const v=await s.listConfigurationVersions('E1');assert.equal(v.length,2);assert.equal(v[0].config.instructions.systemPrompt,'Internal test only.');}));
test('restoring old config creates a new version',()=>service(async s=>{await s.createEmployee({id:'E1',config:cfg()});await s.saveConfiguration('E1',cfg('v2'));const e=await s.restoreConfiguration('E1',1);assert.equal(e.currentConfigVersion,3);assert.equal(e.config.instructions.systemPrompt,'Internal test only.');const v=await s.listConfigurationVersions('E1');assert.equal(v[2].reason,'RESTORE');assert.equal(v[2].sourceVersion,1);}));
test('employee records are isolated',()=>service(async s=>{await s.createEmployee({id:'E1',config:cfg('One')});await s.createEmployee({id:'E2',config:cfg('Two')});assert.equal((await s.getEmployee('E1')).config.instructions.systemPrompt,'One');assert.equal((await s.listConfigurationVersions('E2')).length,1);}));
test('invalid IDs and concurrency limits are rejected',()=>service(async s=>{await assert.rejects(()=>s.createEmployee({id:'../E1',config:cfg()}),/employeeId/);await assert.rejects(()=>s.createEmployee({id:'E1',config:{...cfg(),limits:{maxConcurrentAiRequests:3}}}),/between 1 and 2/);}));
test('immutable version files reject overwrite attempts',()=>root(async d=>{const r=new EmployeeRepository(d),s=new EmployeeService({repository:r});await s.createEmployee({id:'E1',config:cfg()});await assert.rejects(()=>r.saveVersion('E1',1,{version:1,config:cfg('tampered')}),{code:'EEXIST'});assert.equal((await r.getVersion('E1',1)).config.instructions.systemPrompt,'Internal test only.');}));
test('20 concurrent saves serialize into unique sequential versions',()=>service(async s=>{await s.createEmployee({id:'E1',config:cfg()});await Promise.all(Array.from({length:20},(_,i)=>s.saveConfiguration('E1',cfg('parallel-'+i))));const e=await s.getEmployee('E1'),v=await s.listConfigurationVersions('E1');assert.equal(e.currentConfigVersion,21);assert.deepEqual(v.map(x=>x.version),Array.from({length:21},(_,i)=>i+1));}));
test('expectedVersion rejects stale writes',()=>service(async s=>{await s.createEmployee({id:'E1',config:cfg()});await s.saveConfiguration('E1',cfg('v2'),{expectedVersion:1});await assert.rejects(()=>s.saveConfiguration('E1',cfg('stale'),{expectedVersion:1}),VersionConflictError);assert.equal((await s.getEmployee('E1')).currentConfigVersion,2);}));
test('failed initial version creation leaves no partial employee directory',()=>root(async d=>{const r=new EmployeeRepository(d),original=r.store.writeJsonExclusive.bind(r.store);r.store.writeJsonExclusive=async()=>{throw new Error('injected failure');};const s=new EmployeeService({repository:r});await assert.rejects(()=>s.createEmployee({id:'E1',config:cfg()}),/injected/);assert.equal(await r.get('E1'),null);assert.deepEqual(await fs.readdir(path.join(d,'employees')),[]);r.store.writeJsonExclusive=original;}));
test('history retains more than ten versions without pruning',()=>service(async s=>{await s.createEmployee({id:'E1',config:cfg()});for(let i=0;i<12;i++)await s.saveConfiguration('E1',cfg('v'+i));const v=await s.listConfigurationVersions('E1');assert.equal(v.length,13);assert.equal(v[0].version,1);assert.equal(v.at(-1).version,13);}));
test('startup recovery persists INTERRUPTED and never auto-starts',()=>root(async d=>{const r=new EmployeeRepository(d),s=new EmployeeService({repository:r});await s.createEmployee({id:'E1',config:cfg()});const e=await r.get('E1');e.lifecycle='RUNNING';await r.save(e);let starts=0;const l=new EmployeeLifecycle({repository:r,adapterFactory:async()=>({start:async()=>starts++,stop:async()=>{}})});assert.deepEqual(await l.recoverInterrupted(),{interrupted:['E1'],autoStarted:[]});assert.equal((await r.get('E1')).lifecycle,'INTERRUPTED');assert.equal(starts,0);}));
test('lifecycle start and stop persist explicit states',()=>root(async d=>{const r=new EmployeeRepository(d),s=new EmployeeService({repository:r}),e=await s.createEmployee({id:'E1',config:cfg()});const l=new EmployeeLifecycle({repository:r,adapterFactory:async()=>({start:async()=>{},stop:async()=>{}})});await l.start(e);assert.equal((await r.get('E1')).lifecycle,'RUNNING');await l.stop('E1');assert.equal((await r.get('E1')).lifecycle,'STOPPED');}));
test('lifecycle requires explicit start and supports idempotent start',async()=>{let starts=0,stops=0;const l=new EmployeeLifecycle({adapterFactory:async()=>({start:async()=>starts++,stop:async()=>stops++})}),e={id:'E1'};assert.equal(l.getStatus('E1'),'STOPPED');assert.equal(starts,0);assert.deepEqual(await l.start(e),{status:'RUNNING',alreadyRunning:false});assert.deepEqual(await l.start(e),{status:'RUNNING',alreadyRunning:true});await l.stop('E1');assert.equal(stops,1);});
test('failed adapter start is recorded as FAILED',async()=>{const l=new EmployeeLifecycle({adapterFactory:async()=>({start:async()=>{throw Error('test failure');},stop:async()=>{}})});await assert.rejects(()=>l.start({id:'E1'}),/test failure/);assert.equal(l.getStatus('E1'),'FAILED');});
test('exclusive version publication recovers an interrupted empty reservation',()=>root(async d=>{
  const r=new EmployeeRepository(d),s=new EmployeeService({repository:r});
  await s.createEmployee({id:'E1',config:cfg()});
  const versionPath=path.join(d,'employees','E1','versions','v000002.json');
  await fs.writeFile(versionPath,'',{flag:'wx'});
  assert.equal(await r.getVersion('E1',2),null);
  await r.saveVersion('E1',2,{version:2,config:cfg('recovered')});
  assert.equal((await r.getVersion('E1',2)).config.instructions.systemPrompt,'recovered');
}));
test('version readers wait for the employee publication lock',()=>root(async d=>{
  const r=new EmployeeRepository(d),s=new EmployeeService({repository:r});
  await s.createEmployee({id:'E1',config:cfg()});
  let enteredResolve,releaseResolve;
  const entered=new Promise(resolve=>{enteredResolve=resolve;});
  const gate=new Promise(resolve=>{releaseResolve=resolve;});
  const writer=r.withEmployeeLock('E1',async()=>{enteredResolve();await gate;await r.saveVersion('E1',2,{version:2,config:cfg('published')});});
  await entered;
  let readerFinished=false;
  const reader=r.getVersion('E1',2).then(value=>{readerFinished=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(readerFinished,false);
  releaseResolve();
  await writer;
  assert.equal((await reader).config.instructions.systemPrompt,'published');
}));
