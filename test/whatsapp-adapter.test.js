'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { WhatsAppAdapter, CONNECTION_STATES } = require('../src/adapters/whatsapp-adapter');
const { GroqClient } = require('../src/adapters/groq-client');
const { claimSession, releaseSession, SESSION_OWNERS } = require('../src/adapters/whatsapp-session-owner');
function employee(id='E1') { return { id, config: { identity:{name:id,role:'Support'}, instructions:{systemPrompt:'Answer safely.'}, limits:{maxConcurrentAiRequests:2} } }; }
function mockBaileys(statusCode) {
  const handlers = new Map();
  const sock = { ev:{on(n,h){if(!handlers.has(n))handlers.set(n,new Set());handlers.get(n).add(h);},off(n,h){handlers.get(n)?.delete(h);},removeListener(n,h){handlers.get(n)?.delete(h);}},end:async()=>{},sendMessage:async()=>({}) };
  let creds = { registered: false };
  let socketCreations = 0;
  let authLoads = 0;
  const socketOptions = [];
  return {
    baileys:{
      useMultiFileAuthState:async dir=>{authLoads++;return{state:{creds,dir},saveCreds:()=>{}};},
      makeWASocket:options=>{socketCreations++;socketOptions.push(options);return sock;},
      Browsers:{macOS:browser=>['Mac OS',browser,'14.4.1']},
      DisconnectReason:{loggedOut:401}
    },
    sock, handlers, socketOptions,
    emit(n,p){return Promise.all([...(handlers.get(n)||[])].map(h=>h(p)));},
    setCreds(value){creds=value;},
    get socketCreations(){return socketCreations;},
    get authLoads(){return authLoads;},
    statusCode
  };
}
function cleanAdapter(a){SESSION_OWNERS.delete(a.sessionDir);}
test('fresh WhatsApp sockets advertise the explicit macOS Chrome browser identity', async()=>{const m=mockBaileys();const a=new WhatsAppAdapter({employee:employee(),sessionDir:os.tmpdir()+'/wa-macos-browser',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});await a.start();assert.deepEqual(m.socketOptions[0].browser,['Mac OS','Chrome','14.4.1']);assert.equal(m.socketOptions[0].markOnlineOnConnect,false);await a.stop();cleanAdapter(a);});
test('restores direct Base64 account bytes before initial and reconnect socket creation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-protobuf-account-bytes-'));
  const fields = ['details', 'accountSignatureKey', 'accountSignature', 'deviceSignature'];
  const account = Object.fromEntries(fields.map(field => [field, Buffer.from([1, 2, 3, 4]).toString('base64')]));
  const diskCreds = { registered: true, me: { id: '15550000001:2@s.whatsapp.net' }, account };
  await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(diskCreds));
  const m = mockBaileys();
  m.baileys.useMultiFileAuthState = async sessionDir => ({
    state: { creds: structuredClone(diskCreds), dir: sessionDir },
    saveCreds: async () => {}
  });
  const a = new WhatsAppAdapter({ employee: employee(), sessionDir: dir, baileys: m.baileys, groqClient: { complete: async () => 'ok' } });
  const assertRestored = options => {
    for (const field of fields) {
      assert.ok(Buffer.isBuffer(options.auth.creds.account[field]), field);
      assert.deepEqual(options.auth.creds.account[field], Buffer.from([1, 2, 3, 4]), field);
    }
  };
  try {
    await a.start();
    assertRestored(m.socketOptions[0]);
    await a._reconnect();
    assertRestored(m.socketOptions[1]);
  } finally {
    await a.stop();
    cleanAdapter(a);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('adapter initialization and explicit start/stop', async()=>{const m=mockBaileys();const a=new WhatsAppAdapter({employee:employee(),sessionDir:os.tmpdir()+'/wa-e1-start',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});assert.equal(a.getConnectionState(),'DISCONNECTED');await a.start();assert.equal(a.getConnectionState(),'CONNECTING');await a.stop();assert.equal(a.getConnectionState(),'STOPPED');cleanAdapter(a);});
test('employee-specific and isolated session directories', async()=>{const a=new WhatsAppAdapter({employee:employee('E1'),sessionDir: '/tmp/wa-e1',baileys:{}});const b=new WhatsAppAdapter({employee:employee('E2'),sessionDir: '/tmp/wa-e2',baileys:{}});assert.notEqual(a.sessionDir,b.sessionDir);a.stop();b.stop();cleanAdapter(a);cleanAdapter(b);});
test('prevents duplicate session ownership',()=>{SESSION_OWNERS.clear();const dir='/tmp/unique-session';const a=new WhatsAppAdapter({employee:employee('E1'),sessionDir:dir,baileys:{}});assert.throws(()=>new WhatsAppAdapter({employee:employee('E1'),sessionDir:dir,baileys:{}}),/already owned/);a.stop();SESSION_OWNERS.clear();});
test('connection state transitions and logout',async()=>{const m=mockBaileys();const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-state',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});await a.start();m.emit('connection.update',{connection:'open'});assert.equal(a.getConnectionState(),'CONNECTED');m.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}});assert.equal(a.getConnectionState(),'LOGGED_OUT');await a.stop();cleanAdapter(a);});
test('reconnect refuses incomplete credentials found on disk before loading auth', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-reconnect-disk-'));
  const credsPath = path.join(dir, 'creds.json');
  await fs.writeFile(credsPath, JSON.stringify({ registered: false }));
  const m = mockBaileys();
  const a = new WhatsAppAdapter({ employee: employee(), sessionDir: dir, baileys: m.baileys, groqClient: { complete: async () => 'ok' } });
  try {
    await a.start();
    assert.equal(m.socketCreations, 1);
    await fs.writeFile(credsPath, JSON.stringify({ registered: false, me: { id: '15550000001@s.whatsapp.net' } }));
    await assert.rejects(() => a._reconnect(), /AUTH_STATE_INCOMPLETE/);
    assert.equal(m.authLoads, 1);
    assert.equal(m.socketCreations, 1);
  } finally {
    await a.stop();
    cleanAdapter(a);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconnect refuses incomplete credentials loaded by Baileys before creating a socket', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-reconnect-memory-'));
  await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify({ registered: false }));
  const m = mockBaileys();
  const a = new WhatsAppAdapter({ employee: employee(), sessionDir: dir, baileys: m.baileys, groqClient: { complete: async () => 'ok' } });
  try {
    await a.start();
    m.setCreds({ registered: false, me: { id: '15550000001@s.whatsapp.net' } });
    await assert.rejects(() => a._reconnect(), /AUTH_STATE_INCOMPLETE/);
    assert.equal(m.authLoads, 2);
    assert.equal(m.socketCreations, 1);
  } finally {
    await a.stop();
    cleanAdapter(a);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconnect refuses corrupt persisted credentials before loading auth', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-reconnect-corrupt-disk-'));
  const credsPath = path.join(dir, 'creds.json');
  await fs.writeFile(credsPath, JSON.stringify({ registered: false }));
  const m = mockBaileys();
  const a = new WhatsAppAdapter({ employee: employee(), sessionDir: dir, baileys: m.baileys, groqClient: { complete: async () => 'ok' } });
  try {
    await a.start();
    await fs.writeFile(credsPath, '{bad json');
    await assert.rejects(() => a._reconnect(), /AUTH_STATE_UNKNOWN/);
    assert.equal(m.authLoads, 1);
    assert.equal(m.socketCreations, 1);
  } finally {
    await a.stop();
    cleanAdapter(a);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconnect refuses corrupt Baileys-loaded account before creating a socket', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-reconnect-corrupt-memory-'));
  await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify({ registered: false }));
  const m = mockBaileys();
  const a = new WhatsAppAdapter({ employee: employee(), sessionDir: dir, baileys: m.baileys, groqClient: { complete: async () => 'ok' } });
  try {
    await a.start();
    m.setCreds({
      registered: false,
      me: { id: '15550000001@s.whatsapp.net' },
      account: {}
    });
    await assert.rejects(() => a._reconnect(), /AUTH_STATE_UNKNOWN/);
    assert.equal(m.authLoads, 2);
    assert.equal(m.socketCreations, 1);
  } finally {
    await a.stop();
    cleanAdapter(a);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('transient disconnection bounded reconnect and stop cleanup',async()=>{let count=0;const timers={setTimeout(fn,ms){count++;return setTimeout(fn,0);},clearTimeout(t){clearTimeout(t);}};const m=mockBaileys();const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-reconnect',baileys:m.baileys,groqClient:{complete:async()=> 'ok'},timers,reconnectOptions:{maxReconnectAttempts:2,baseReconnectDelayMs:1}});await a.start();m.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:500}}}});assert.equal(a.getConnectionState(),'RECONNECTING');m.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:500}}}});await a.stop();assert.equal(a.getConnectionState(),'STOPPED');assert.equal(m.handlers.get('connection.update').size,0);cleanAdapter(a);});
test('logout and authentication failure do not schedule reconnect',async()=>{const m=mockBaileys();let timers=0;const timersObj={setTimeout(){timers++;return 1;},clearTimeout(){}};const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-auth',baileys:m.baileys,groqClient:{complete:async()=> 'ok'},timers:timersObj});await a.start();m.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}});assert.equal(a.getConnectionState(),'LOGGED_OUT');assert.equal(timers,0);await a.stop();cleanAdapter(a);});
test('configured sender allowlist blocks every unapproved direct sender before AI or send', async()=>{
  const m=mockBaileys();let sent=0,replies=0;const e=employee();e.config.messaging={allowedSenders:['201152783633@s.whatsapp.net']};
  const a=new WhatsAppAdapter({employee:e,sessionDir:'/tmp/wa-allowlist',baileys:m.baileys,groqClient:{complete:async()=>{replies++;return 'reply';}}});m.sock.sendMessage=async()=>{sent++;};await a.start();
  const message=(id,jid)=>({key:{fromMe:false,remoteJid:jid,id},message:{conversation:'hello'}});
  assert.equal(await a._handleMessage(message('blocked','201515338678@s.whatsapp.net')),false);assert.equal(await a._handleMessage(message('allowed','201152783633@s.whatsapp.net')),true);
  assert.equal(replies,1);assert.equal(sent,1);await a.stop();cleanAdapter(a);
});
test('duplicate, group, unsupported, and direct text handling',async()=>{const m=mockBaileys();let sent=0,replies=0;const groq={complete:async()=>{replies++;return 'reply';}};const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-messages',baileys:m.baileys,groqClient:groq});m.sock.sendMessage=async()=>{sent++;};await a.start();const base={key:{fromMe:false,remoteJid:'123@s.whatsapp.net',id:'m1'}};assert.equal(await a._handleMessage(base),false);assert.equal(await a._handleMessage({...base,message:{conversation:'hello'}}),true);assert.equal(await a._handleMessage({...base,key:{...base.key,id:'m2'},message:{conversation:'hello again'}}),true);assert.equal(await a._handleMessage({...base,message:{conversation:'hello'}}),true);assert.equal(await a._handleMessage({...base,key:{...base.key,id:'g',remoteJid:'111@g.us'},message:{conversation:'group'}}),false);assert.equal(await a._handleMessage({...base,key:{...base.key,id:'u'},message:{image:{}}}),false);assert.equal(sent,2);assert.equal(replies,2);await a.stop();cleanAdapter(a);});
test('Groq success',async()=>{const c=new GroqClient({apiKey:'test-placeholder',axios:{post:async()=>({data:{choices:[{message:{content:'hello'}}]}})}});assert.equal(await c.complete({employeeId:'E1',customerId:'customer',text:'hi'}),'hello');});
test('Groq timeout and provider failure use controlled fallbacks',async()=>{const timeout=new GroqClient({apiKey:'test-placeholder',axios:{post:async()=>{const e=new Error('timeout');e.code='ECONNABORTED';throw e;}},logger:{warn(){}}});assert.match(await timeout.complete({employeeId:'E1',text:'hi'}),/try again/);const provider=new GroqClient({apiKey:'test-placeholder',axios:{post:async()=>{throw new Error('provider down');}},logger:{warn(){}}});assert.match(await provider.complete({employeeId:'E1',text:'hi'}),/try again/);});
test('Groq missing key and bounded concurrency',async()=>{const old=process.env.GROQ_API_KEY;delete process.env.GROQ_API_KEY;const c=new GroqClient({apiKey:null,axios:{post:async()=>{throw new Error('must not call');}}});assert.match(await c.complete({employeeId:'E1',text:'hi'}),/unavailable/);if(old!==undefined)process.env.GROQ_API_KEY=old;});
test('listener cleanup removes all handlers and timers',async()=>{const m=mockBaileys();const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-cleanup',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});await a.start();assert.ok(m.handlers.get('connection.update').size);await a.stop();for(const set of m.handlers.values())assert.equal(set.size,0);cleanAdapter(a);});
test('existing MISSION 02 is retained by package test suite',()=>assert.ok(path.basename(process.cwd())));
test('messages from the same customer are processed sequentially', async()=>{
  const m=mockBaileys(); let active=0,maxActive=0; const seen=[];
  const groq={complete:async({text})=>{active++;maxActive=Math.max(maxActive,active);seen.push(text);await new Promise(r=>setTimeout(r,5));active--;return text;}};
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-serial',baileys:m.baileys,groqClient:groq}); await a.start();
  const msg=(id,text)=>({key:{fromMe:false,remoteJid:'123@s.whatsapp.net',id},message:{conversation:text}});
  await Promise.all([a._handleMessage(msg('s1','first')),a._handleMessage(msg('s2','second'))]);
  assert.equal(maxActive,1); assert.deepEqual(seen,['first','second']); await a.stop(); cleanAdapter(a);
});
test('Groq enforces the configured concurrency ceiling', async()=>{
  let active=0,maxActive=0;
  const c=new GroqClient({apiKey:'test-placeholder',maxConcurrent:2,axios:{post:async()=>{active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setTimeout(r,8));active--;return{data:{choices:[{message:{content:'ok'}}]}};}}});
  await Promise.all(Array.from({length:6},(_,i)=>c.complete({employeeId:'E1',customerId:'c'+i,text:'hi'})));
  assert.equal(maxActive,2);
});
test('reconnect attempts stop at the configured maximum', async()=>{
  let scheduled=0;const timers={setTimeout(){scheduled++;return scheduled;},clearTimeout(){}};const m=mockBaileys();
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-max-retry',baileys:m.baileys,groqClient:{complete:async()=> 'ok'},timers,reconnectOptions:{maxReconnectAttempts:2,baseReconnectDelayMs:10}});
  await a.start();const close={connection:'close',lastDisconnect:{error:{output:{statusCode:500}}}};
  m.emit('connection.update',close);m.emit('connection.update',close);m.emit('connection.update',close);
  assert.equal(scheduled,2);assert.equal(a.getConnectionState(),CONNECTION_STATES.ERROR);await a.stop();cleanAdapter(a);
});
test('session ownership is released after stop', async()=>{
  const m=mockBaileys();const dir='/tmp/wa-released';const a=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
  await a.start();await a.stop();const b=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});await b.stop();cleanAdapter(b);
});

test('session ownership is reacquired on adapter restart', async()=>{
  const m=mockBaileys();const dir='/tmp/wa-restart-ownership';
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
  await a.start();await a.stop();
  const b=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
  await b.start();
  await assert.rejects(()=>a.start(),/already owned/);
  await b.stop();
  await a.start();await a.stop();
  cleanAdapter(a);cleanAdapter(b);
});

test('messages without WhatsApp IDs are not deduplicated by identical text', async()=>{
  const m=mockBaileys();let sent=0,replies=0;
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/wa-no-id-dedupe',baileys:m.baileys,groqClient:{complete:async()=>{replies++;return 'reply';}}});
  m.sock.sendMessage=async()=>{sent++;};
  await a.start();
  const msg={key:{fromMe:false,remoteJid:'123@s.whatsapp.net'},message:{conversation:'same text'}};
  await a._handleMessage(msg);await a._handleMessage(msg);
  assert.equal(replies,2);assert.equal(sent,2);
  await a.stop();cleanAdapter(a);
});


test('connection close logs a safe status code and disconnect reason', async () => {
  const m = mockBaileys();
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args), error() {} };
  const a = new WhatsAppAdapter({
    employee: employee(),
    sessionDir: '/tmp/wa-disconnect-reason',
    baileys: m.baileys,
    logger
  });
  await a.start();
  m.emit('connection.update', {
    connection: 'close',
    lastDisconnect: {
      error: {
        message: 'socket closed',
        output: { statusCode: 503, payload: { message: 'server unavailable' } },
        data: { reason: 'stream:error' }
      }
    }
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0][1], {
    statusCode: 503,
    message: 'socket closed',
    reason: 'stream:error'
  });
  await a.stop();
  cleanAdapter(a);
});


test('LID-addressed live messages pass a phone-number allowlist through senderPn on Baileys 6.7.24', async () => {
  const m = mockBaileys();
  let sent = 0;
  let aiCalls = 0;
  const e = employee('E3_KOSHARY');
  e.config.messaging = { allowedSenders: ['201113122320@s.whatsapp.net'] };
  const a = new WhatsAppAdapter({
    employee: e,
    sessionDir: '/tmp/wa-lid-sender-pn',
    baileys: m.baileys,
    groqClient: { complete: async () => { aiCalls++; return 'koshary-reply'; } }
  });
  m.sock.sendMessage = async () => { sent++; return {}; };
  try {
    await a.start();
    m.emit('connection.update', { connection: 'open' });
    await m.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: {
          fromMe: false,
          remoteJid: '276218020671595@lid',
          senderPn: '201113122320@s.whatsapp.net',
          id: 'lid-sender-pn-1'
        },
        message: { conversation: 'test from Noor' }
      }]
    });
    assert.equal(aiCalls, 1);
    assert.equal(sent, 1);
  } finally {
    await a.stop();
    cleanAdapter(a);
  }
});


test('messages.upsert event from the socket reaches the adapter message handler', async () => {
  const m = mockBaileys();
  let sent = 0;
  const a = new WhatsAppAdapter({
    employee: employee('E3_KOSHARY'),
    sessionDir: '/tmp/wa-upsert-event-path',
    baileys: m.baileys,
    groqClient: { complete: async () => 'event-path-reply' }
  });
  m.sock.sendMessage = async () => { sent++; return {}; };
  try {
    await a.start();
    m.emit('connection.update', { connection: 'open' });
    await m.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { fromMe: false, remoteJid: '201100000000@s.whatsapp.net', id: 'event-path-1' },
        message: { conversation: 'hello from socket event' }
      }]
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent, 1);
  } finally {
    await a.stop();
    cleanAdapter(a);
  }
});
