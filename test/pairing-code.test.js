'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {WhatsAppAdapter}=require('../src/adapters/whatsapp-adapter');
const {SESSION_OWNERS}=require('../src/adapters/whatsapp-session-owner');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');

function setup(registered=false){
  let calls=0;
  const handlers=new Map();
  const transport=new EventEmitter();
  transport.isOpen=true;
  const socket={
    ws:transport,
    waitForSocketOpen:async()=>{},
    ev:{
      on(n,h){if(!handlers.has(n))handlers.set(n,new Set());handlers.get(n).add(h);},
      off(n,h){handlers.get(n)?.delete(h);}
    },
    end:async()=>{},
    requestPairingCode:async phone=>{calls++;return 'PAIR-'+phone;}
  };
  const baileys={
    useMultiFileAuthState:async dir=>({state:{creds:{registered},dir},saveCreds:async()=>{}}),
    makeWASocket:()=>socket,
    Browsers:{macOS:browser=>['Mac OS',browser,'14.4.1']}
  };
  return{baileys,socket,transport,get calls(){return calls;}};
}
function employee(){return{id:'E1',config:{instructions:{systemPrompt:'Test only.'}}};}
async function cleanup(adapter){await adapter.stop();SESSION_OWNERS.delete(adapter.sessionDir);}
async function withSessionDir(creds,fn){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'e1-session-'));
  await fs.writeFile(path.join(dir,'creds.json'),JSON.stringify(creds));
  try{await fn(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}
}

test('pairing code is requested only by an explicit operator call after transport and handshake readiness',async()=>{
  const m=setup();
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-explicit',baileys:m.baileys,groqClient:{complete:async()=> 'ok'},pairingHandshakeGraceMs:30});
  await a.start();
  assert.equal(m.calls,0);
  const pending=a.requestPairingCode('+20 128 125 5684');
  await new Promise(setImmediate);
  assert.equal(m.calls,0,'pairing must wait for the server handshake frame');
  m.transport.emit('frame',Buffer.from('handshake'));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(m.calls,0,'pairing must allow the asynchronous Noise handshake to settle');
  assert.equal(await pending,'PAIR-201281255684');
  assert.equal(m.calls,1);
  await cleanup(a);
});

test('pairing code is refused for registered sessions and invalid numbers',async()=>{
  await withSessionDir({registered:true,me:{id:'15550000001@s.whatsapp.net'},account:{details:{type:'Buffer',data:[0,1,2]},accountSignatureKey:{type:'Buffer',data:[0,1,2]},accountSignature:{type:'Buffer',data:[0,1,2]},deviceSignature:{type:'Buffer',data:[0,1,2]}}},async dir=>{
    const m=setup(true);
    m.baileys.useMultiFileAuthState=async sessionDir=>({state:{creds:{registered:true,me:{id:'15550000001@s.whatsapp.net'},account:{details:{type:'Buffer',data:[0,1,2]},accountSignatureKey:{type:'Buffer',data:[0,1,2]},accountSignature:{type:'Buffer',data:[0,1,2]},deviceSignature:{type:'Buffer',data:[0,1,2]}}},dir:sessionDir},saveCreds:async()=>{}});
    const a=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
    await a.start();
    await assert.rejects(()=>a.requestPairingCode('201281255684'),/Pairing is allowed only/);
    await cleanup(a);
  });
  const n=setup();
  const b=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-invalid',baileys:n.baileys,groqClient:{complete:async()=> 'ok'}});
  await b.start();
  await assert.rejects(()=>b.requestPairingCode('abc'),/valid international/);
  assert.equal(n.calls,0);
  await cleanup(b);
});

test('startup refuses incomplete me-without-account auth state before creating a socket',async()=>withSessionDir({registered:false,me:{id:'15550000001@s.whatsapp.net'}},async dir=>{
  const m=setup();
  m.baileys.useMultiFileAuthState=async sessionDir=>({state:{creds:{registered:false,me:{id:'15550000001@s.whatsapp.net'}},dir:sessionDir},saveCreds:async()=>{}});
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
  await assert.rejects(()=>a.start(),/AUTH_STATE_INCOMPLETE/);
  assert.equal(a.socket,null);
  await cleanup(a);
}));

test('pairing code is refused for an existing recorded identity even when registered is false',async()=>withSessionDir({registered:false,me:{id:'15550000001@s.whatsapp.net'},account:{details:{type:'Buffer',data:[0,1,2]},accountSignatureKey:{type:'Buffer',data:[0,1,2]},accountSignature:{type:'Buffer',data:[0,1,2]},deviceSignature:{type:'Buffer',data:[0,1,2]}}},async dir=>{
  const m=setup();
  m.baileys.useMultiFileAuthState=async sessionDir=>({state:{creds:{registered:false,me:{id:'15550000001@s.whatsapp.net'},account:{details:{type:'Buffer',data:[0,1,2]},accountSignatureKey:{type:'Buffer',data:[0,1,2]},accountSignature:{type:'Buffer',data:[0,1,2]},deviceSignature:{type:'Buffer',data:[0,1,2]}}},dir:sessionDir},saveCreds:async()=>{}});
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:dir,baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
  await a.start();
  await assert.rejects(()=>a.requestPairingCode('15550000001'),/Pairing is allowed only/);
  assert.equal(m.calls,0);
  await cleanup(a);
}));

test('pairing is refused when the transport closes before the handshake frame',async()=>{
  const m=setup();
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-close',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});
  await a.start();
  const pending=a.requestPairingCode('201281255684');
  await new Promise(setImmediate);
  m.transport.emit('close',new Error('network reset'));
  await assert.rejects(pending,/closed before pairing became ready.*network reset/);
  assert.equal(m.calls,0);
  await cleanup(a);
});

test('pairing readiness has a bounded timeout',async()=>{
  const m=setup();
  m.socket.waitForSocketOpen=()=>new Promise(()=>{});
  const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-timeout',baileys:m.baileys,groqClient:{complete:async()=> 'ok'},pairingReadyTimeoutMs:1000});
  await a.start();
  await assert.rejects(()=>a.requestPairingCode('201281255684'),/Timed out waiting for WhatsApp pairing readiness/);
  assert.equal(m.calls,0);
  await cleanup(a);
});
