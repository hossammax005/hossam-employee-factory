'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {main}=require('../index');
const {DeliveryLedger,DELIVERY_STATES}=require('../src/delivery-ledger');

function mockProcess(){return{handlers:new Map(),once(name,fn){this.handlers.set(name,fn);},exit(code){this.exitCode=code;}};}

test('runtime recovers SENT_PENDING_SAVE without starting WhatsApp or resending',async()=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'hx-runtime-ledger-'));
  try{
    const ledger=new DeliveryLedger(dataDir);
    await ledger.begin({employeeId:'E1',messageId:'wamid-runtime-sent',customerId:'123@s.whatsapp.net',inboundText:'Hello'});
    await ledger.saveReply('E1','wamid-runtime-sent','Saved reply');
    await ledger.markSendUncertain('E1','wamid-runtime-sent');
    await ledger.markSentPendingSave('E1','wamid-runtime-sent');
    const result=await main({dataDir,env:{},processLike:mockProcess()});
    assert.deepEqual(result.deliveryRecovery,{completed:1,uncertain:0,processing:0,replyReady:0,needsReview:0});
    assert.equal((await result.deliveryLedger.get('E1','wamid-runtime-sent')).status,DELIVERY_STATES.COMPLETED);
    assert.equal(result.lifecycle.getStatus('E1'),'STOPPED');
    assert.equal(result.lifecycle.getConnectionState('E1'),'UNKNOWN');
  }finally{await fs.rm(dataDir,{recursive:true,force:true});}
});

test('runtime reports SEND_UNCERTAIN for operator reconciliation and does not auto-start',async()=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'hx-runtime-ledger-'));
  try{
    const ledger=new DeliveryLedger(dataDir);
    await ledger.begin({employeeId:'E1',messageId:'wamid-runtime-uncertain',customerId:'123@s.whatsapp.net',inboundText:'Hello'});
    await ledger.saveReply('E1','wamid-runtime-uncertain','Saved reply');
    await ledger.markSendUncertain('E1','wamid-runtime-uncertain');
    const result=await main({dataDir,env:{},processLike:mockProcess(),logger:{warn(){}}});
    assert.deepEqual(result.deliveryRecovery,{completed:0,uncertain:1,processing:0,replyReady:0,needsReview:0});
    assert.equal((await result.deliveryLedger.get('E1','wamid-runtime-uncertain')).status,DELIVERY_STATES.SEND_UNCERTAIN);
    assert.equal(result.lifecycle.getStatus('E1'),'STOPPED');
  }finally{await fs.rm(dataDir,{recursive:true,force:true});}
});

test('runtime reports pending records without mutating employee ledgers or starting WhatsApp',async()=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'hx-runtime-ledger-'));
  try{
    const ledger=new DeliveryLedger(dataDir);
    await ledger.begin({employeeId:'E1',messageId:'wamid-runtime-processing',customerId:'123@s.whatsapp.net',inboundText:'Old inbound'});
    await ledger.begin({employeeId:'E1',messageId:'wamid-runtime-ready',customerId:'123@s.whatsapp.net',inboundText:'Old inbound'});
    await ledger.saveReply('E1','wamid-runtime-ready','Old reply');
    const result=await main({dataDir,env:{},processLike:mockProcess(),logger:{warn(){}}});
    assert.deepEqual(result.deliveryRecovery,{completed:0,uncertain:0,processing:1,replyReady:1,needsReview:0});
    assert.equal((await ledger.get('E1','wamid-runtime-processing')).status,DELIVERY_STATES.PROCESSING);
    assert.equal((await ledger.get('E1','wamid-runtime-ready')).status,DELIVERY_STATES.REPLY_READY);
    assert.equal(result.lifecycle.getStatus('E1'),'STOPPED');
  }finally{await fs.rm(dataDir,{recursive:true,force:true});}
});
