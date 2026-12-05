'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const os=require('node:os');const path=require('node:path');
const {main,applyMessagingEnvironment,parseSenderList}=require('../index');
const {EmployeeRepository}=require('../src/employees/employee-repository');
function mockProcess(){return{handlers:new Map(),once(name,fn){this.handlers.set(name,fn);},exit(code){this.exitCode=code;}};}
function mockBaileys(){const handlers=new Map();const sock={ev:{on(n,h){if(!handlers.has(n))handlers.set(n,new Set());handlers.get(n).add(h);},off(n,h){handlers.get(n)?.delete(h);}},end:async()=>{},sendMessage:async()=>({})};return{useMultiFileAuthState:async dir=>({state:{creds:{registered:false},dir},saveCreds:async()=>{}}),makeWASocket:()=>sock,Browsers:{macOS:browser=>['Mac OS',browser,'14.4.1']},DisconnectReason:{loggedOut:401}};}
test('startup recovers only E1 and does not rewrite other employee lifecycle records', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hx-runtime-'));
  try {
    const repository = new EmployeeRepository(dataDir);
    const now = new Date().toISOString();
    await repository.create({
      schemaVersion: 1,
      id: 'E2',
      createdAt: now,
      updatedAt: now,
      lifecycle: 'RUNNING',
      currentConfigVersion: 1,
      config: {
        identity: { name: 'E2', role: 'test' },
        instructions: { systemPrompt: 'test' },
        groq: { model: 'openai/gpt-oss-120b' },
        limits: { maxConcurrentAiRequests: 1 }
      }
    });

    const proc = mockProcess();
    const result = await main({ dataDir, env: {}, processLike: proc });
    assert.equal(result.employee.lifecycle, 'STOPPED');
    assert.equal(result.lifecycle.getStatus('E1'), 'STOPPED');
    assert.equal((await repository.get('E2')).lifecycle, 'RUNNING');
    assert.equal(proc.handlers.has('SIGINT'), true);
    assert.equal(proc.handlers.has('SIGTERM'), true);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
test('WhatsApp start requires explicit HOSSAM_AUTO_START=true',async()=>{const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'hx-runtime-'));try{const proc=mockProcess();const result=await main({dataDir,env:{HOSSAM_AUTO_START:'true'},processLike:proc,baileys:mockBaileys(),groqClient:{complete:async()=> 'ok'},logger:{warn(){},error(){},info(){}}});assert.equal(result.lifecycle.getStatus('E1'),'RUNNING');await result.lifecycle.stop('E1');}finally{await fs.rm(dataDir,{recursive:true,force:true});}});

test('messaging environment overrides allowed senders and extends blocked senders',()=>{
  const employee={id:'E3_KOSHARY',config:{identity:{name:'Koshary'},messaging:{blockedSenders:['100@s.whatsapp.net']}}};
  const runtime=applyMessagingEnvironment(employee,{HOSSAM_ALLOWED_SENDERS:'200@s.whatsapp.net, 300@s.whatsapp.net',HOSSAM_BLOCKED_SENDERS:'400@s.whatsapp.net,100@s.whatsapp.net'});
  assert.deepEqual(runtime.config.messaging.allowedSenders,['200@s.whatsapp.net','300@s.whatsapp.net']);
  assert.deepEqual(runtime.config.messaging.blockedSenders,['100@s.whatsapp.net','400@s.whatsapp.net']);
  assert.equal(employee.config.messaging.allowedSenders,undefined);
  assert.deepEqual(parseSenderList(undefined),null);
  assert.deepEqual(parseSenderList(''),[]);
});
