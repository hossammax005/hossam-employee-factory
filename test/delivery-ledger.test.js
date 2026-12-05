'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {DeliveryLedger,DELIVERY_STATES}=require('../src/delivery-ledger');
async function fixture(){const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'hossam-delivery-ledger-'));return{dataDir,ledger:new DeliveryLedger(dataDir),cleanup:()=>fs.rm(dataDir,{recursive:true,force:true})};}
test('begin persists PROCESSING and deduplicates the same inbound message across ledger instances',async()=>{const f=await fixture();try{const input={employeeId:'E1',messageId:'wamid-001',customerId:'123@s.whatsapp.net',inboundText:'Hello'};const first=await f.ledger.begin(input),second=await new DeliveryLedger(f.dataDir).begin(input);assert.equal(first.status,DELIVERY_STATES.PROCESSING);assert.deepEqual(second,first);assert.equal((await f.ledger.list('E1')).length,1);}finally{await f.cleanup();}});
test('rejects a message ID collision with different inbound content',async()=>{const f=await fixture();try{await f.ledger.begin({employeeId:'E1',messageId:'same-id',customerId:'a',inboundText:'first'});await assert.rejects(()=>f.ledger.begin({employeeId:'E1',messageId:'same-id',customerId:'b',inboundText:'second'}),/collision/);}finally{await f.cleanup();}});
test('enforces the full delivery state transition sequence',async()=>{const f=await fixture();try{await f.ledger.begin({employeeId:'E1',messageId:'wamid-002',customerId:'c',inboundText:'Hi'});await assert.rejects(()=>f.ledger.markSendUncertain('E1','wamid-002'),/Invalid delivery transition/);await f.ledger.saveReply('E1','wamid-002','Hello back');await f.ledger.markSendUncertain('E1','wamid-002');await f.ledger.markSentPendingSave('E1','wamid-002');await f.ledger.complete('E1','wamid-002');const r=await f.ledger.get('E1','wamid-002');assert.equal(r.status,DELIVERY_STATES.COMPLETED);assert.equal(r.replyText,'Hello back');assert.equal(r.attempts,1);}finally{await f.cleanup();}});
test('recovery completes SENT_PENDING_SAVE but never retries SEND_UNCERTAIN',async()=>{const f=await fixture();try{for(const id of ['wamid-sent','wamid-uncertain']){await f.ledger.begin({employeeId:'E1',messageId:id,customerId:'c',inboundText:'Hi'});await f.ledger.saveReply('E1',id,'Reply');await f.ledger.markSendUncertain('E1',id);}await f.ledger.markSentPendingSave('E1','wamid-sent');const s=await f.ledger.recover();assert.deepEqual(s,{completed:1,uncertain:1,processing:0,replyReady:0,needsReview:0});assert.equal((await f.ledger.get('E1','wamid-sent')).status,DELIVERY_STATES.COMPLETED);assert.equal((await f.ledger.get('E1','wamid-uncertain')).status,DELIVERY_STATES.SEND_UNCERTAIN);}finally{await f.cleanup();}});
test('uncertain delivery requires explicit reconciliation',async()=>{const f=await fixture();try{await f.ledger.begin({employeeId:'E1',messageId:'wamid-reconcile',customerId:'c',inboundText:'Hi'});await f.ledger.saveReply('E1','wamid-reconcile','Reply');await f.ledger.markSendUncertain('E1','wamid-reconcile');await assert.rejects(()=>f.ledger.complete('E1','wamid-reconcile'),/Invalid delivery transition/);assert.equal((await f.ledger.resolveUncertain('E1','wamid-reconcile','confirmed_not_sent')).status,DELIVERY_STATES.REPLY_READY);await f.ledger.markSendUncertain('E1','wamid-reconcile');assert.equal((await f.ledger.resolveUncertain('E1','wamid-reconcile','confirmed_sent')).status,DELIVERY_STATES.COMPLETED);}finally{await f.cleanup();}});
test('requires safe employee IDs and stable message IDs',async()=>{const f=await fixture();try{await assert.rejects(()=>f.ledger.begin({employeeId:'../outside',messageId:'m',customerId:'c',inboundText:'x'}),/employeeId/);await assert.rejects(()=>f.ledger.begin({employeeId:'E1',messageId:'',customerId:'c',inboundText:'x'}),/stable WhatsApp message ID/);}finally{await f.cleanup();}});

test('recover reports pending records without mutating another employee; holdPending is scoped',async()=>{
  const f=await fixture();
  try{
    await f.ledger.begin({employeeId:'E1',messageId:'e1-processing',customerId:'123@s.whatsapp.net',inboundText:'E1 pending'});
    await f.ledger.begin({employeeId:'E3_KOSHARY',messageId:'old-processing',customerId:'123@s.whatsapp.net',inboundText:'Old inbound'});
    await f.ledger.begin({employeeId:'E3_KOSHARY',messageId:'old-ready',customerId:'123@s.whatsapp.net',inboundText:'Old inbound'});
    await f.ledger.saveReply('E3_KOSHARY','old-ready','Old saved reply');
    const summary=await f.ledger.recover();
    assert.equal(summary.processing,2);
    assert.equal(summary.replyReady,1);
    assert.equal((await f.ledger.get('E1','e1-processing')).status,DELIVERY_STATES.PROCESSING);
    const result=await f.ledger.holdPending('E3_KOSHARY');
    assert.equal(result.held,2);
    assert.equal((await f.ledger.get('E1','e1-processing')).status,DELIVERY_STATES.PROCESSING);
    assert.equal((await f.ledger.get('E3_KOSHARY','old-processing')).status,DELIVERY_STATES.NEEDS_REVIEW);
    const held=await f.ledger.get('E3_KOSHARY','old-ready');
    assert.equal(held.status,DELIVERY_STATES.NEEDS_REVIEW);
    assert.equal(held.previousStatus,DELIVERY_STATES.REPLY_READY);
    assert.equal(held.replyText,'Old saved reply');
  }finally{await f.cleanup();}
});
