'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {WhatsAppAdapter}=require('../src/adapters/whatsapp-adapter');
const {DeliveryLedger,DELIVERY_STATES}=require('../src/delivery-ledger');
const {SESSION_OWNERS}=require('../src/adapters/whatsapp-session-owner');
function employee(){return{id:'E1',config:{instructions:{systemPrompt:'Be safe.'}}};}
function mockBaileys(sendMessage){
  const handlers=new Map(),sock={ev:{on(n,h){if(!handlers.has(n))handlers.set(n,new Set());handlers.get(n).add(h);},off(n,h){handlers.get(n)?.delete(h);}},end:async()=>{},sendMessage};
  return{baileys:{useMultiFileAuthState:async dir=>({state:{creds:{registered:false},dir},saveCreds:async()=>{}}),makeWASocket:()=>sock,Browsers:{macOS:browser=>['Mac OS',browser,'14.4.1']},DisconnectReason:{loggedOut:401}},sock,emit(name,payload){return Promise.all([...(handlers.get(name)||[])].map(handler=>handler(payload)));}};
}
async function fixture(sendMessage,complete=async()=> 'Saved reply'){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hossam-wa-ledger-')),dataDir=path.join(root,'data'),sessionDir=path.join(root,'session');
  let aiCalls=0,sends=0;
  const mock=mockBaileys(async(...args)=>{sends++;return sendMessage(...args);});
  const ledger=new DeliveryLedger(dataDir);
  const adapter=new WhatsAppAdapter({employee:employee(),sessionDir,baileys:mock.baileys,deliveryLedger:ledger,groqClient:{complete:async input=>{aiCalls++;return complete(input);}},logger:{warn(){},error(){}}});
  return{root,ledger,adapter,mock,get aiCalls(){return aiCalls;},get sends(){return sends;},cleanup:async()=>{await adapter.stop();SESSION_OWNERS.delete(adapter.sessionDir);await fs.rm(root,{recursive:true,force:true});}};
}
const inbound={key:{id:'wamid-test-1',remoteJid:'123@s.whatsapp.net',fromMe:false},message:{conversation:'Hello'}};
test('adapter persists reply before sending and deduplicates completed messages across redelivery',async()=>{const f=await fixture(async()=>({key:{id:'outbound'}}));try{await f.adapter.start();f.mock.emit('connection.update',{connection:'open'});assert.equal(await f.adapter._handleMessage(inbound),true);assert.equal(f.sends,1);assert.equal(f.aiCalls,1);assert.equal((await f.ledger.get('E1','wamid-test-1')).status,DELIVERY_STATES.COMPLETED);assert.equal(await f.adapter._handleMessage(inbound),true);assert.equal(f.sends,1);assert.equal(f.aiCalls,1);}finally{await f.cleanup();}});
test('a send error remains SEND_UNCERTAIN and is never automatically resent',async()=>{const f=await fixture(async()=>{throw new Error('socket timed out after request');});try{await f.adapter.start();f.mock.emit('connection.update',{connection:'open'});await assert.rejects(()=>f.adapter._handleMessage(inbound),/socket timed out/);assert.equal((await f.ledger.get('E1','wamid-test-1')).status,DELIVERY_STATES.SEND_UNCERTAIN);assert.equal(await f.adapter._handleMessage(inbound),true);assert.equal(f.sends,1);assert.equal(f.aiCalls,1);}finally{await f.cleanup();}});
test('ledger-enabled adapter skips messages without a stable WhatsApp ID',async()=>{const f=await fixture(async()=>({}));try{await f.adapter.start();f.mock.emit('connection.update',{connection:'open'});assert.equal(await f.adapter._handleMessage({key:{remoteJid:'123@s.whatsapp.net'},message:{conversation:'Hello'}}),false);assert.equal(f.sends,0);assert.equal(f.aiCalls,0);}finally{await f.cleanup();}});
test('old REPLY_READY is quarantined and never automatically sent on startup or redelivery',async()=>{const f=await fixture(async()=>({}));try{await f.ledger.begin({employeeId:'E1',messageId:'wamid-test-1',customerId:'123@s.whatsapp.net',inboundText:'Hello'});await f.ledger.saveReply('E1','wamid-test-1','Previously saved');await f.adapter.start();f.mock.emit('connection.update',{connection:'open'});await f.adapter.pendingRecovery;assert.equal(f.aiCalls,0);assert.equal(f.sends,0);assert.equal((await f.ledger.get('E1','wamid-test-1')).status,DELIVERY_STATES.NEEDS_REVIEW);assert.equal(await f.adapter._handleMessage(inbound),true);assert.equal(f.sends,0);}finally{await f.cleanup();}});

test('connection recovery holds REPLY_READY without sending or regenerating a historical reply',async()=>{
  const f=await fixture(async()=>({key:{id:'outbound'}}));
  try{
    await f.ledger.begin({employeeId:'E1',messageId:'wamid-resume-ready',customerId:'123@s.whatsapp.net',inboundText:'Hello'});
    await f.ledger.saveReply('E1','wamid-resume-ready','Previously saved reply');
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    assert.equal(f.aiCalls,0);
    assert.equal(f.sends,0);
    assert.equal((await f.ledger.get('E1','wamid-resume-ready')).status,DELIVERY_STATES.NEEDS_REVIEW);
  }finally{await f.cleanup();}
});

test('connection recovery quarantines PROCESSING and never regenerates an old reply',async()=>{
  const f=await fixture(async()=>({key:{id:'outbound'}}));
  try{
    await f.ledger.begin({employeeId:'E1',messageId:'wamid-resume-processing',customerId:'123@s.whatsapp.net',inboundText:'Hello'});
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    assert.equal(f.aiCalls,0);
    assert.equal(f.sends,0);
    assert.equal((await f.ledger.get('E1','wamid-resume-processing')).status,DELIVERY_STATES.NEEDS_REVIEW);
  }finally{await f.cleanup();}
});

test('adapter never resumes SEND_UNCERTAIN records after WhatsApp reconnects',async()=>{
  const f=await fixture(async()=>({key:{id:'outbound'}}));
  try{
    await f.ledger.begin({employeeId:'E1',messageId:'wamid-resume-uncertain',customerId:'123@s.whatsapp.net',inboundText:'Hello'});
    await f.ledger.saveReply('E1','wamid-resume-uncertain','Previously saved reply');
    await f.ledger.markSendUncertain('E1','wamid-resume-uncertain');
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    assert.equal(f.aiCalls,0);
    assert.equal(f.sends,0);
    assert.equal((await f.ledger.get('E1','wamid-resume-uncertain')).status,DELIVERY_STATES.SEND_UNCERTAIN);
  }finally{await f.cleanup();}
});

test('adapter does not cross the send boundary if stopped while AI is generating a reply',async()=>{
  let announceStarted,releaseReply;
  const started=new Promise(resolve=>{announceStarted=resolve;});
  const replyGate=new Promise(resolve=>{releaseReply=resolve;});
  const f=await fixture(async()=>({key:{id:'outbound'}}),async()=>{announceStarted();await replyGate;return 'Saved reply';});
  try{
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    const handling=f.adapter._handleMessage(inbound);
    await started;
    await f.adapter.stop();
    releaseReply();
    assert.equal(await handling,false);
    assert.equal(f.sends,0);
    assert.equal((await f.ledger.get('E1','wamid-test-1')).status,DELIVERY_STATES.REPLY_READY);
  }finally{await f.cleanup();}
});

test('Baileys append history is visible but never triggers AI or a WhatsApp reply',async()=>{
  const f=await fixture(async()=>({key:{id:'outbound'}}));
  const logs=[];
  f.adapter.logger={info:value=>logs.push(String(value)),warn(){},error(){}};
  try{
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    await f.mock.emit('messages.upsert',{type:'append',messages:[inbound]});
    assert.equal(f.aiCalls,0);
    assert.equal(f.sends,0);
    assert.ok(logs.some(line=>line.includes('HISTORY')&&line.includes('Hello')));
  }finally{await f.cleanup();}
});

test('notify inbound and bot outbound text are printed to Termux while manual outbound is only logged',async()=>{
  const f=await fixture(async()=>({key:{id:'bot-out-1'}}));
  const logs=[];
  f.adapter.logger={info:value=>logs.push(String(value)),warn(){},error(){}};
  try{
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    await f.mock.emit('messages.upsert',{type:'notify',messages:[inbound]});
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(f.aiCalls,1);
    assert.equal(f.sends,1);
    assert.ok(logs.some(line=>line.includes('[INBOUND]')&&line.includes('Hello')));
    assert.ok(logs.some(line=>line.includes('[BOT OUTBOUND]')&&line.includes('Saved reply')));
    const before=f.aiCalls;
    await f.mock.emit('messages.upsert',{type:'notify',messages:[{key:{id:'manual-out-1',remoteJid:'123@s.whatsapp.net',fromMe:true},message:{conversation:'Manual answer from phone'}}]});
    assert.equal(f.aiCalls,before);
    assert.ok(logs.some(line=>line.includes('[MANUAL OUTBOUND]')&&line.includes('Manual answer from phone')));
  }finally{await f.cleanup();}
});

test('blocked employee sender is logged and never reaches AI or sendMessage',async()=>{
  const f=await fixture(async()=>({}));
  const logs=[];
  f.adapter.blockedSenders=new Set(['201281255684@s.whatsapp.net']);
  f.adapter.logger={info:value=>logs.push(String(value)),warn(){},error(){}};
  try{
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    const blocked={key:{id:'employee-message',remoteJid:'201281255684@s.whatsapp.net',fromMe:false},message:{conversation:'employee loop attempt'}};
    await f.mock.emit('messages.upsert',{type:'notify',messages:[blocked]});
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(f.aiCalls,0);
    assert.equal(f.sends,0);
    assert.ok(logs.some(line=>line.includes('BLOCKED INBOUND')));
  }finally{await f.cleanup();}
});

test('sender allowlist matches the alternate phone JID when WhatsApp supplies a LID',async()=>{
  const f=await fixture(async()=>({key:{id:'outbound'}}));
  f.adapter.allowedSenders=new Set(['201113122320@s.whatsapp.net']);
  try{
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    const lidMessage={key:{id:'lid-allowed',remoteJid:'123456789@lid',remoteJidAlt:'201113122320@s.whatsapp.net',fromMe:false},message:{conversation:'hello from allowed test account'}};
    assert.equal(await f.adapter._handleMessage(lidMessage),true);
    assert.equal(f.aiCalls,1);
    assert.equal(f.sends,1);
  }finally{await f.cleanup();}
});

test('blocked sender matches the alternate phone JID when WhatsApp supplies a LID',async()=>{
  const f=await fixture(async()=>({}));
  f.adapter.blockedSenders=new Set(['201281255684@s.whatsapp.net']);
  try{
    await f.adapter.start();
    f.mock.emit('connection.update',{connection:'open'});
    await f.adapter.pendingRecovery;
    const lidMessage={key:{id:'lid-blocked',remoteJid:'987654321@lid',remoteJidAlt:'201281255684@s.whatsapp.net',fromMe:false},message:{conversation:'employee loop attempt'}};
    assert.equal(await f.adapter._handleMessage(lidMessage),false);
    assert.equal(f.aiCalls,0);
    assert.equal(f.sends,0);
  }finally{await f.cleanup();}
});
