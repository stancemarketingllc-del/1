'use strict';
/**
 * Read-only blockhash preflight gate for a future approved signing workflow.
 * A blockhash must be from the same RPC used to broadcast, and the gate must
 * be called immediately before submission. No signing or sending here.
 */
const DEFAULT_MAX_AGE_MS=10000;
const DEFAULT_MIN_BLOCKS_LEFT=35;
const MAX_SAFE_BLOCKHASH_LIFETIME_MS=30000;

function requireSafeInt(value,name){
 if(!Number.isSafeInteger(value)||value<0)throw new Error('QA_INVALID_'+name);
}
function requireRecentLease(lease,nowMs,opts={}){
 if(!lease||typeof lease!=='object')throw new Error('QA_MISSING_BLOCKHASH_LEASE');
 const {blockhash,lastValidBlockHeight,fetchedAtMs}=lease;
 if(typeof blockhash!=='string'||!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(blockhash)){
  throw new Error('QA_INVALID_BLOCKHASH');
 }
 requireSafeInt(lastValidBlockHeight,'LAST_VALID_BLOCK_HEIGHT');
 requireSafeInt(fetchedAtMs,'FETCH_TIMESTAMP');
 requireSafeInt(nowMs,'CLOCK');
 const maxAgeMs=opts.maxAgeMs??DEFAULT_MAX_AGE_MS;
 requireSafeInt(maxAgeMs,'MAX_AGE');
 if(maxAgeMs>MAX_SAFE_BLOCKHASH_LIFETIME_MS)throw new Error('QA_UNSAFE_MAX_BLOCKHASH_AGE');
 const age=nowMs-fetchedAtMs;
 if(age<0||age>maxAgeMs)throw new Error('QA_BLOCKHASH_STALE_REQUIRES_NEW_SIGNATURE');
 return {blockhash,lastValidBlockHeight,ageMs:age};
}
async function assertSubmissionPreflight(lease,rpc,options={}){
 const {nowMs=Date.now(),minBlocksLeft=DEFAULT_MIN_BLOCKS_LEFT}=options;
 const parsed=requireRecentLease(lease,nowMs,options);
 requireSafeInt(minBlocksLeft,'BLOCK_MARGIN');
 if(minBlocksLeft<20||minBlocksLeft>100)throw new Error('QA_UNSAFE_BLOCK_MARGIN');
 if(!rpc||typeof rpc.getBlockHeight!=='function'||typeof rpc.isBlockhashValid!=='function'){
  throw new Error('QA_READ_ONLY_RPC_REQUIRED');
 }
 // Do not treat RPC errors as authorization to submit.
 const currentHeight=await rpc.getBlockHeight('confirmed');
 requireSafeInt(currentHeight,'CURRENT_HEIGHT');
 const blocksLeft=parsed.lastValidBlockHeight-currentHeight;
 if(blocksLeft<minBlocksLeft)throw new Error('QA_BLOCKHASH_TOO_CLOSE_TO_EXPIRY');
 const valid=await rpc.isBlockhashValid(parsed.blockhash,'confirmed');
 if(!valid || valid.value!==true)throw new Error('QA_BLOCKHASH_NOT_VALID_ON_BROADCAST_RPC');
 return Object.freeze({remainingBlocks:blocksLeft,ageMs:parsed.ageMs});
}
module.exports={requireRecentLease,assertSubmissionPreflight,
 DEFAULT_MAX_AGE_MS,DEFAULT_MIN_BLOCKS_LEFT};
