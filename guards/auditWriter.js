'use strict';
/**
 * Durable audit writer with explicit state and bounded retries.
 * Intended for reporting only; NEVER determines whether to submit a transfer.
 */
const crypto=require('crypto');
function stableJson(record){
 if(!record||typeof record!=='object'||Array.isArray(record))throw new Error('QA_AUDIT_RECORD_REQUIRED');
 return JSON.stringify(record);
}
async function writeAuditIdempotently({path,record,read,create,attempts=4,backoff=async()=>{}}){
 if(typeof path!=='string'||!/^[a-zA-Z0-9_.\/-]+\.json$/.test(path)||
    path.includes('..')||path.startsWith('/'))throw new Error('QA_INVALID_AUDIT_PATH');
 if(typeof read!=='function'||typeof create!=='function')throw new Error('QA_AUDIT_CALLBACKS_REQUIRED');
 if(!Number.isInteger(attempts)||attempts<1||attempts>6)throw new Error('QA_AUDIT_RETRY_BOUNDS_INVALID');
 const json=stableJson(record);
 const hash=crypto.createHash('sha256').update(json).digest('hex');
 const checkExisting=async()=>{
  const existing=await read(path);
  if(!existing)return false;
  const decoded=typeof existing==='string'?existing:JSON.stringify(existing);
  if(crypto.createHash('sha256').update(decoded).digest('hex')===hash)return true;
  throw new Error('QA_AUDIT_CONFLICT_OTHER_RECORD');
 };
 // Evidence must never be overwritten by a different status for the same name.
 if(await checkExisting())return Object.freeze({status:'already-present',sha256:hash});
 let last;
 for(let n=1;n<=attempts;n++){
  try{
   await create(path,json);
   if(!await checkExisting())throw new Error('QA_AUDIT_WRITE_NOT_VISIBLE');
   return Object.freeze({status:'created',sha256:hash,attempt:n});
  }catch(err){
   last=err;
   if(String(err.message).includes('QA_AUDIT_CONFLICT'))throw err;
   // A 500 could happen after GitHub accepted the write. Always check
   // whether the exact record is now persisted before considering retry.
   if(await checkExisting())return Object.freeze({status:'created-after-error',sha256:hash,attempt:n});
   if(n===attempts)break;
   await backoff(n);
  }
 }
 throw new Error('QA_AUDIT_PERSISTENCE_UNVERIFIED: '+String(last?.message||last));
}
module.exports={writeAuditIdempotently};
