/**
 * Incident 2026-12-10 regression tests. Pure read-only checks, no signing,
 * broadcasting, private keys, real funds, or calls to remote Solana RPC.
 */
import * as path from 'path';
const {requireRecentLease,assertSubmissionPreflight}=require(
  path.resolve(__dirname,'../../../qa/guards/blockhashGuard.js')
);
const {writeAuditIdempotently}=require(
  path.resolve(__dirname,'../../../qa/guards/auditWriter.js')
);
const hash='GUvkjCvbjnspM9cgr1KU8Jws837bangtqnV1fAZWttYz';
const runTime=Date.parse('2026-12-10T17:10:07.829Z');
const created=Date.parse('2026-12-10T17:09:22.296Z');
const lease=(patch:any={})=>({
 blockhash:hash,lastValidBlockHeight:457886279,fetchedAtMs:created,...patch,
});
function rpc(h=457886200,valid=true){
 return {getBlockHeight:jest.fn(async()=>h),isBlockhashValid:jest.fn(async()=>({value:valid}))};
}
describe('confirmed BlockhashNotFound incident guard',()=>{
 test('real 45-second stale signing handoff is rejected without any RPC submission',async()=>{
  const connection=rpc();
  await expect(assertSubmissionPreflight(lease(),connection,{nowMs:runTime}))
    .rejects.toThrow('QA_BLOCKHASH_STALE_REQUIRES_NEW_SIGNATURE');
  expect(connection.getBlockHeight).not.toHaveBeenCalled();
  expect(connection.isBlockhashValid).not.toHaveBeenCalled();
 });
 test('recent blockhash + verified live RPC + sufficient block margin passes',async()=>{
  const connection=rpc();
  await expect(assertSubmissionPreflight(lease(),connection,{
   nowMs:created+3000
  })).resolves.toEqual({remainingBlocks:79,ageMs:3000});
  expect(connection.getBlockHeight).toHaveBeenCalledTimes(1);
  expect(connection.isBlockhashValid).toHaveBeenCalledWith(hash,'confirmed');
 });
 test('a fresh timestamp does NOT override near-expired blockheight',async()=>{
  const connection=rpc(457886251);
  await expect(assertSubmissionPreflight(lease(),connection,{nowMs:created+1000}))
   .rejects.toThrow('QA_BLOCKHASH_TOO_CLOSE_TO_EXPIRY');
  expect(connection.isBlockhashValid).not.toHaveBeenCalled();
 });
 test('fresh timestamp and height still fail when broadcast RPC does not recognize blockhash',async()=>{
  const connection=rpc(457886200,false);
  await expect(assertSubmissionPreflight(lease(),connection,{nowMs:created+1000}))
   .rejects.toThrow('QA_BLOCKHASH_NOT_VALID_ON_BROADCAST_RPC');
 });
 test('RPC errors cannot be interpreted as permission to submit',async()=>{
  const connection=rpc();
  connection.getBlockHeight.mockRejectedValue(new Error('HTTP 429'));
  await expect(assertSubmissionPreflight(lease(),connection,{nowMs:created+1000}))
   .rejects.toThrow('HTTP 429');
 });
 test('invalid heights, future timestamps, and permissive delay limits are rejected',()=>{
  expect(()=>requireRecentLease(lease({lastValidBlockHeight:-1}),created+1000)).toThrow();
  expect(()=>requireRecentLease(lease(),created-1000)).toThrow();
  expect(()=>requireRecentLease(lease(),created+3000,{maxAgeMs:115000}))
    .toThrow('QA_UNSAFE_MAX_BLOCKHASH_AGE');
 });
 test('missing RPC validity endpoint fails closed',async()=>{
  await expect(assertSubmissionPreflight(lease(),{getBlockHeight:async()=>10},{nowMs:created+1000}))
   .rejects.toThrow('QA_READ_ONLY_RPC_REQUIRED');
 });
});

describe('GitHub audit write reliability after HTTP 500',()=>{
 test('a transient HTTP 500 is retried and verified against the same immutable payload',async()=>{
  const records=new Map<string,string>();
  const read=jest.fn(async(p:string)=>records.get(p)||null);
  const create=jest.fn(async(p:string,json:string)=>{
   if(create.mock.calls.length===1)throw new Error('GITHUB_PUT_500');
   records.set(p,json);
  });
  const result=await writeAuditIdempotently({
   path:'.qa/test-run/failure.json',
   record:{state:'rejected',code:'BlockhashNotFound',submitted:0},
   read,create,backoff:async()=>{},
  });
  expect(result.status).toBe('created');
  expect(result.attempt).toBe(2);
  expect(create).toHaveBeenCalledTimes(2);
 });
 test('500 response after successful write never creates duplicate entries',async()=>{
  const records=new Map<string,string>();
  const create=jest.fn(async(p:string,json:string)=>{
   records.set(p,json);
   throw new Error('GITHUB_PUT_500');
  });
  const result=await writeAuditIdempotently({
   path:'.qa/test-run/failure.json',record:{state:'unknown'},read:async(p:string)=>records.get(p),
   create,
  });
  expect(result.status).toBe('created-after-error');
  expect(create).toHaveBeenCalledTimes(1);
 });
 test('a conflicting preexisting audit record cannot be overwritten',async()=>{
  const create=jest.fn(async()=>{});
  await expect(writeAuditIdempotently({
   path:'.qa/test-run/failure.json',record:{state:'unknown'},
   read:async()=>({state:'confirmed'}),create,
  })).rejects.toThrow('QA_AUDIT_CONFLICT_OTHER_RECORD');
  expect(create).not.toHaveBeenCalled();
 });
 test('persistent API 500 remains explicit failure, not a claimed success',async()=>{
  const create=jest.fn(async()=>{throw new Error('GITHUB_PUT_500')});
  await expect(writeAuditIdempotently({
   path:'.qa/test-run/failure.json',record:{state:'unknown'},
   read:async()=>null,create,attempts:3,backoff:async()=>{},
  })).rejects.toThrow('QA_AUDIT_PERSISTENCE_UNVERIFIED');
  expect(create).toHaveBeenCalledTimes(3);
 });
});
