'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {WhatsAppAdapter}=require('../src/adapters/whatsapp-adapter');
const {SESSION_OWNERS}=require('../src/adapters/whatsapp-session-owner');
function setup(registered=false){let calls=0;const handlers=new Map();const socket={ev:{on(n,h){if(!handlers.has(n))handlers.set(n,new Set());handlers.get(n).add(h);},off(n,h){handlers.get(n)?.delete(h);}},end:async()=>{},requestPairingCode:async phone=>{calls++;return 'PAIR-'+phone;}};const baileys={useMultiFileAuthState:async dir=>({state:{creds:{registered},dir},saveCreds:async()=>{}}),makeWASocket:()=>socket};return{baileys,socket,get calls(){return calls;}};}
function employee(){return{id:'E1',config:{instructions:{systemPrompt:'Test only.'}}};}
async function cleanup(adapter){await adapter.stop();SESSION_OWNERS.delete(adapter.sessionDir);}
test('pairing code is requested only by an explicit operator call',async()=>{const m=setup();const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-explicit',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});await a.start();assert.equal(m.calls,0);assert.equal(await a.requestPairingCode('+20 128 125 5684'),'PAIR-201281255684');assert.equal(m.calls,1);await cleanup(a);});
test('pairing code is refused for registered sessions and invalid numbers',async()=>{const m=setup(true);const a=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-registered',baileys:m.baileys,groqClient:{complete:async()=> 'ok'}});await a.start();await assert.rejects(()=>a.requestPairingCode('201281255684'),/already registered/);await cleanup(a);const n=setup();const b=new WhatsAppAdapter({employee:employee(),sessionDir:'/tmp/e1-pairing-invalid',baileys:n.baileys,groqClient:{complete:async()=> 'ok'}});await b.start();await assert.rejects(()=>b.requestPairingCode('abc'),/valid international/);await cleanup(b);});
