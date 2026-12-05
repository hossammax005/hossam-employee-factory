'use strict';
const { createHash } = require('node:crypto');
const { JsonFileStore } = require('./storage/json-file-store');
const { EMPLOYEE_ID_PATTERN } = require('./employees/employee-repository');
const DELIVERY_STATES = Object.freeze({ PROCESSING:'PROCESSING', REPLY_READY:'REPLY_READY', SEND_UNCERTAIN:'SEND_UNCERTAIN', SENT_PENDING_SAVE:'SENT_PENDING_SAVE', COMPLETED:'COMPLETED', NEEDS_REVIEW:'NEEDS_REVIEW' });
class DeliveryLedger {
  constructor(dataDir) { if (!dataDir) throw new TypeError('DeliveryLedger requires dataDir.'); this.store = new JsonFileStore(dataDir); this.locks = new Map(); }
  _assertEmployeeId(id) { if (typeof id !== 'string' || !EMPLOYEE_ID_PATTERN.test(id)) throw new TypeError('employeeId may contain only letters, numbers, underscore, and hyphen (1-64 chars).'); }
  _assertMessageId(id) { if (typeof id !== 'string' || !id.trim() || id.length > 512) throw new TypeError('A stable WhatsApp message ID is required (1-512 characters).'); }
  _path(employeeId, messageId) { this._assertEmployeeId(employeeId); this._assertMessageId(messageId); return 'delivery-ledger/' + employeeId + '/' + createHash('sha256').update(messageId).digest('hex') + '.json'; }
  async _withLock(key, fn) { const previous=this.locks.get(key)||Promise.resolve(); let release; const current=new Promise(r=>{release=r;}); this.locks.set(key,current); await previous; try{return await fn();}finally{release();if(this.locks.get(key)===current)this.locks.delete(key);} }
  async get(employeeId,messageId) { const p=this._path(employeeId,messageId); return this._withLock(p,()=>this.store.readJson(p)); }
  async begin({employeeId,messageId,customerId,inboundText}) {
    if(typeof customerId!=='string'||!customerId.trim())throw new TypeError('customerId is required.');
    if(typeof inboundText!=='string'||!inboundText.trim())throw new TypeError('inboundText is required.');
    const p=this._path(employeeId,messageId);
    return this._withLock(p,async()=>{
      const existing=await this.store.readJson(p);
      if(existing){if(existing.customerId!==customerId||existing.inboundText!==inboundText)throw new Error('WhatsApp message ID collision: stored message content does not match.');return existing;}
      const now=new Date().toISOString(), record={schemaVersion:1,employeeId,messageId,customerId,inboundText,replyText:null,status:DELIVERY_STATES.PROCESSING,attempts:0,createdAt:now,updatedAt:now,lastError:null};
      await this.store.writeJsonExclusive(p,record); return record;
    });
  }
  async saveReply(employeeId,messageId,replyText) {
    if(typeof replyText!=='string'||!replyText.trim())throw new TypeError('A non-empty replyText is required.');
    return this._transition(employeeId,messageId,[DELIVERY_STATES.PROCESSING,DELIVERY_STATES.REPLY_READY],DELIVERY_STATES.REPLY_READY,{replyText:replyText.trim(),lastError:null});
  }
  async markSendUncertain(employeeId,messageId) { return this._transition(employeeId,messageId,[DELIVERY_STATES.REPLY_READY],DELIVERY_STATES.SEND_UNCERTAIN,{attempts:'increment',lastAttemptAt:new Date().toISOString(),lastError:null}); }
  async markSentPendingSave(employeeId,messageId) { return this._transition(employeeId,messageId,[DELIVERY_STATES.SEND_UNCERTAIN],DELIVERY_STATES.SENT_PENDING_SAVE,{sentAt:new Date().toISOString(),lastError:null}); }
  async complete(employeeId,messageId) { return this._transition(employeeId,messageId,[DELIVERY_STATES.SENT_PENDING_SAVE],DELIVERY_STATES.COMPLETED,{completedAt:new Date().toISOString(),lastError:null}); }
  async _transition(employeeId,messageId,allowed,next,patch) {
    const p=this._path(employeeId,messageId);
    return this._withLock(p,async()=>{
      const record=await this.store.readJson(p); if(!record)throw new Error('Delivery ledger record not found for message: '+messageId);
      if(record.status===next)return record;
      if(!allowed.includes(record.status))throw new Error('Invalid delivery transition: '+record.status+' -> '+next+'.');
      const updated={...record,status:next,updatedAt:new Date().toISOString()};
      for(const [key,value] of Object.entries(patch||{}))updated[key]=value==='increment'?(Number(record[key])||0)+1:value;
      await this.store.writeJson(p,updated); return updated;
    });
  }
  async resolveUncertain(employeeId,messageId,outcome) {
    if(!['confirmed_sent','confirmed_not_sent'].includes(outcome))throw new TypeError('outcome must be confirmed_sent or confirmed_not_sent.');
    const p=this._path(employeeId,messageId);
    return this._withLock(p,async()=>{
      const record=await this.store.readJson(p); if(!record)throw new Error('Delivery ledger record not found for message: '+messageId);
      if(record.status!==DELIVERY_STATES.SEND_UNCERTAIN)throw new Error('Only SEND_UNCERTAIN records can be reconciled.');
      const now=new Date().toISOString();
      const updated=outcome==='confirmed_sent'
        ? {...record,status:DELIVERY_STATES.COMPLETED,sentAt:now,completedAt:now,reconciledAt:now,reconciliation:outcome,updatedAt:now}
        : {...record,status:DELIVERY_STATES.REPLY_READY,reconciledAt:now,reconciliation:outcome,updatedAt:now};
      await this.store.writeJson(p,updated); return updated;
    });
  }
  async list(employeeId) {
    this._assertEmployeeId(employeeId); const dir='delivery-ledger/'+employeeId, entries=await this.store.list(dir), records=[];
    for(const entry of entries){if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name))continue;const r=await this.store.readJson(dir+'/'+entry.name);if(r)records.push(r);}
    return records.sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  }
  async holdPending(employeeId) {
    const records = await this.list(employeeId);
    let held = 0;
    for (const record of records) {
      if (![DELIVERY_STATES.PROCESSING, DELIVERY_STATES.REPLY_READY].includes(record.status)) continue;
      await this._transition(
        employeeId,
        record.messageId,
        [record.status],
        DELIVERY_STATES.NEEDS_REVIEW,
        {
          previousStatus: record.status,
          heldAt: new Date().toISOString(),
          lastError: 'Automatic historical delivery recovery is disabled; operator review is required.'
        }
      );
      held++;
    }
    return { held, needsReview: records.filter(record => record.status === DELIVERY_STATES.NEEDS_REVIEW).length + held };
  }
  async recover() {
    const employees = await this.store.list('delivery-ledger');
    const summary = { completed: 0, uncertain: 0, processing: 0, replyReady: 0, needsReview: 0 };
    for (const employee of employees) {
      if (!employee.isDirectory() || !EMPLOYEE_ID_PATTERN.test(employee.name)) continue;
      for (const record of await this.list(employee.name)) {
        if (record.status === DELIVERY_STATES.SENT_PENDING_SAVE) {
          await this.complete(record.employeeId, record.messageId);
          summary.completed++;
        } else if (record.status === DELIVERY_STATES.SEND_UNCERTAIN) {
          summary.uncertain++;
        } else if ([DELIVERY_STATES.PROCESSING, DELIVERY_STATES.REPLY_READY].includes(record.status)) {
          await this._transition(
            record.employeeId,
            record.messageId,
            [record.status],
            DELIVERY_STATES.NEEDS_REVIEW,
            {
              previousStatus: record.status,
              heldAt: new Date().toISOString(),
              lastError: 'Automatic historical delivery recovery is disabled; operator review is required.'
            }
          );
          summary.needsReview++;
        } else if (record.status === DELIVERY_STATES.NEEDS_REVIEW) {
          summary.needsReview++;
        }
      }
    }
    return summary;
  }
}
module.exports={DeliveryLedger,DELIVERY_STATES};
