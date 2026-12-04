'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EmployeeLifecycle}=require('../src/runtime/employee-lifecycle');
test('employee RUNNING lifecycle state is distinct from WhatsApp CONNECTED state',async()=>{
  const record={id:'E1',lifecycle:'STOPPED',updatedAt:new Date().toISOString()};
  const repository={async withEmployeeLock(id,fn){return fn();},async get(){return record;},async save(value){Object.assign(record,value);return record;}};
  let connectionState='CONNECTING';
  const lifecycle=new EmployeeLifecycle({repository,adapterFactory:async()=>({start:async()=>{},stop:async()=>{},getConnectionState:()=>connectionState})});
  await lifecycle.start(record);
  assert.equal(lifecycle.getStatus('E1'),'RUNNING');
  assert.equal(lifecycle.getConnectionState('E1'),'CONNECTING');
  connectionState='CONNECTED';
  assert.equal(lifecycle.getConnectionState('E1'),'CONNECTED');
});
