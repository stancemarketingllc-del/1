'use strict';
// One-time, public-auditable mainnet custody test.
// NEVER receives or stores wallet private keys. Signed bytes only.
// Live transfers: fixed 0.005 SOL to a dedicated test child; all recoverable
// lamports returned to the funding wallet after finalized receipt.
const {createHash,createPublicKey,verify,randomBytes}=require('crypto');
const fs=require('fs');
const feeWallet='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const recoveryWallet='5p5xq2ziGg5LvXowe22WMSL8FC5LsB24xhexGdFqtR7t';
const initialTransferLamports=5_000_000;
const repo=process.env.GITHUB_REPOSITORY;
const token=process.env.GITHUB_TOKEN;
const runId=process.env.GITHUB_RUN_ID;
const prefix='.qa/live-run/'+runId;
const endpoints=['https://api.mainnet-beta.solana.com','https://solana-rpc.publicnode.com'];
const b58alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s){
 let n=0n;
 for(const c of s){const v=b58alphabet.indexOf(c);if(v<0)throw Error('INVALID_BASE58');n=n*58n+BigInt(v);}
 let v=n===0n?Buffer.alloc(0):Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length/2)*2,'0'),'hex');
 const z=(s.match(/^1*/)||[''])[0].length;return Buffer.concat([Buffer.alloc(z),v]);
}
function b58encode(b){
 let n=BigInt('0x'+Buffer.from(b).toString('hex'));let out='';
 while(n>0n){out=b58alphabet[Number(n%58n)]+out;n/=58n;}
 for(const byte of b){if(byte)break;out='1'+out;}
 return out;
}
function u64(n){const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b;}
function message(payer,recipient,blockhash,amount){
 const p=b58decode(payer),d=b58decode(recipient),h=b58decode(blockhash);
 if(p.length!==32||d.length!==32||h.length!==32||p.equals(d))throw Error('BAD_TRANSFER_ACCOUNTS');
 if(!Number.isSafeInteger(amount)||amount<1||amount>initialTransferLamports)throw Error('BAD_TRANSFER_AMOUNT');
 return Buffer.concat([
  Buffer.from([1,0,1,3]),p,d,Buffer.alloc(32),h,
  Buffer.from([1,2,2,0,1,12,2,0,0,0]),u64(amount)
 ]);
}
function signedTx(b64,expected){
 const raw=Buffer.from(b64,'base64');
 const msg=message(expected.payer,expected.recipient,expected.blockhash,expected.lamports);
 if(raw.length!==65+msg.length||raw[0]!==1||!raw.subarray(65).equals(msg))
  throw Error('SIGNED_TX_NOT_EXACTLY_APPROVED_SYSTEM_TRANSFER');
 const pub=b58decode(expected.payer);
 const pk=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),pub]),format:'der',type:'spki'});
 if(!verify(null,msg,pk,raw.subarray(1,65)))throw Error('SIGNED_TX_SIGNATURE_INVALID');
 return {raw,signature:b58encode(raw.subarray(1,65))};
}
async function githubApi(path,method='GET',body){
 const resp=await fetch('https://api.github.com/repos/'+repo+'/contents/'+path+(method==='GET'?'?ref=main&t='+Date.now():''),{
  method,headers:{'accept':'application/vnd.github+json','authorization':'Bearer '+token,
   'x-github-api-version':'2022-11-28','content-type':'application/json'},
  body:body?JSON.stringify(body):undefined
 });
 if(method==='GET'&&resp.status===404)return null;
 if(!resp.ok)throw Error('GITHUB_'+method+'_'+resp.status+'_'+(await resp.text()).slice(0,150));
 return await resp.json();
}
async function publish(path,obj){
 const json=JSON.stringify(obj,null,2)+'\n';
 const data=Buffer.from(json).toString('base64');
 await githubApi(path,'PUT',{message:'QA mainnet custody audit '+runId+' '+path.split('/').at(-1),content:data,branch:'main'});
 console.log('QA_STAGE_PUBLISHED '+path);
}
async function receive(stage,expected){
 const path=prefix+'/stage-'+stage+'-signed.json';
 const stop=Date.now()+110000;
 while(Date.now()<stop){
  try{
   const response=await githubApi(path);
   if(response&&response.content){
    const obj=JSON.parse(Buffer.from(response.content.replace(/\n/g,''),'base64').toString('utf8'));
    if(obj.runId!==runId||obj.stage!==stage||obj.nonce!==expected.nonce)
      throw Error('QA_SIGNED_RESPONSE_IDENTITY_MISMATCH');
    return signedTx(obj.signedTxBase64,expected);
   }
  }catch(e){if(String(e.message).startsWith('SIGNED_TX_')||String(e.message).includes('IDENTITY_MISMATCH'))throw e;console.log('QA_READ_RETRY '+e.message);}
  await new Promise(r=>setTimeout(r,900));
 }
 throw Error('QA_SIGNATURE_RESPONSE_TIMEOUT_STAGE_'+stage);
}
async function rpc(method,params,write=false){
 let last='';
 const candidates=write?[endpoints[0]]:endpoints;
 for(const url of candidates){
  for(let attempt=0;attempt<(write?1:3);attempt++){
   const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),9000);
   try{
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:ctrl.signal});
    if(!res.ok)throw Error('HTTP '+res.status);
    const j=await res.json();
    if(j.error)throw Error('RPC '+JSON.stringify(j.error).slice(0,260));
    return j.result;
   }catch(e){last=url+' '+e.message;if(write)throw Error('SUBMISSION_OUTCOME_UNKNOWN '+last);}
   finally{clearTimeout(timer);}
   await new Promise(r=>setTimeout(r,350));
  }
 }
 throw Error('RPC_READ_FAILED '+method+' '+last);
}
async function balance(addr,commitment='finalized'){
 const x=await rpc('getBalance',[addr,{commitment}]);
 if(!x||!Number.isSafeInteger(x.value)||x.value<0)throw Error('INVALID_BALANCE');
 return x.value;
}
async function fee(messageBuffer){
 const r=await rpc('getFeeForMessage',[messageBuffer.toString('base64'),{commitment:'confirmed'}]);
 const v=r?.value;
 if(!Number.isSafeInteger(v)||v<5000||v>50000)throw Error('INVALID_FEE_ESTIMATE '+v);
 return v;
}
async function completed(signature){
 const stop=Date.now()+105000;
 while(Date.now()<stop){
  try{
   const r=await rpc('getSignatureStatuses',[[signature],{searchTransactionHistory:true}]);
   const v=r?.value?.[0];
   if(v?.err)throw Error('ONCHAIN_EXECUTION_FAILED '+JSON.stringify(v.err));
   if(v?.confirmationStatus==='finalized')return {slot:v.slot,signature};
  }catch(e){
   if(String(e.message).startsWith('ONCHAIN_EXECUTION_FAILED'))throw e;
   console.log('QA_RECEIPT_READ_RETRY '+e.message);
  }
  await new Promise(r=>setTimeout(r,1400));
 }
 throw Error('RECEIPT_UNRESOLVED_NO_AUTOMATIC_RETRY '+signature);
}
async function stage(number,payer,recipient,lamports,before){
 const latest=await rpc('getLatestBlockhash',[{commitment:'confirmed'}]);
 const blockhash=latest?.value?.blockhash;
 const expectedFee=await fee(message(payer,recipient,blockhash,lamports));
 const req={runId,stage:number,nonce:randomBytes(16).toString('hex'),network:'mainnet-beta',
  payer,recipient,blockhash,lamports,expectedFee,
  lastValidBlockHeight:latest.value.lastValidBlockHeight,createdAt:new Date().toISOString(),
  before};
 await publish(prefix+'/stage-'+number+'-request.json',req);
 const {raw,signature}=await receive(number,req);
 if(Date.now()-Date.parse(req.createdAt)>115000)throw Error('BLOCKHASH_TOO_OLD_REFUSING_SEND');
 console.log('QA_READY_TO_SUBMIT stage='+number+' signature='+signature+' amountLamports='+lamports);
 // EXACTLY ONE submission attempt; on a lost ack only poll this same signature.
 let receiptError='';
 try{
  const submitted=await rpc('sendTransaction',[raw.toString('base64'),
   {encoding:'base64',skipPreflight:false,preflightCommitment:'confirmed',maxRetries:0}],true);
  if(submitted!==signature)throw Error('RPC_SUBMITTED_DIFFERENT_SIGNATURE');
 }catch(e){receiptError=String(e.message);console.log('QA_SUBMISSION_UNCERTAIN '+receiptError);}
 const confirmed=await completed(signature);
 await publish(prefix+'/stage-'+number+'-confirmed.json',{...confirmed,stage:number,
  expectedFee,nonce:req.nonce,submissionUncertainty:receiptError,confirmedAt:new Date().toISOString()});
 return {signature,slot:confirmed.slot,estimatedFee:expectedFee};
}
async function run(){
 if(!repo||!token||!runId)throw Error('GITHUB_ACTIONS_CONTEXT_REQUIRED');
 if(await githubApi(prefix+'/stage-1-request.json'))throw Error('QA_RUN_ALREADY_STARTED_REFUSE_DUPLICATE');
 const initialSource=await balance(feeWallet);
 const initialRecipient=await balance(recoveryWallet);
 if(initialSource<20_000_000)throw Error('SOURCE_BALANCE_TOO_LOW_FOR_APPROVED_TEST');
 if(initialRecipient!==0)throw Error('RECOVERY_WALLET_NOT_EMPTY_REFUSE_TRANSFER');
 const first=await stage(1,feeWallet,recoveryWallet,initialTransferLamports,
  {payerLamports:initialSource,recipientLamports:initialRecipient});
 const afterFirstSource=await balance(feeWallet),afterFirstRecipient=await balance(recoveryWallet);
 if(afterFirstRecipient!==initialTransferLamports)
  throw Error('FIRST_CREDIT_NOT_RECONCILED recipient='+afterFirstRecipient);
 const debitFirst=initialSource-afterFirstSource;
 if(debitFirst<initialTransferLamports||debitFirst>initialTransferLamports+50000)
  throw Error('FIRST_DEBIT_NOT_RECONCILED '+debitFirst);
 // Fee depends only on the message signature count, not on transfer amount.
 const latest=await rpc('getLatestBlockhash',[{commitment:'confirmed'}]);
 const estimatedFee=await fee(message(recoveryWallet,feeWallet,latest.value.blockhash,
  afterFirstRecipient-5000));
 const returnLamports=afterFirstRecipient-estimatedFee;
 if(returnLamports<1)throw Error('RECOVERY_WALLET_UNFUNDABLE');
 const second=await stage(2,recoveryWallet,feeWallet,returnLamports,
  {payerLamports:afterFirstRecipient,recipientLamports:afterFirstSource});
 const finalSource=await balance(feeWallet);
 const finalRecipient=await balance(recoveryWallet);
 if(finalRecipient!==0)throw Error('RECOVERY_NOT_EMPTY '+finalRecipient);
 if(finalSource<=afterFirstSource)throw Error('RETURN_NOT_RECEIVED');
 const accounting={network:'mainnet-beta',source:feeWallet,testReceiver:recoveryWallet,
  first,second,initialSource,initialRecipient,afterFirstSource,afterFirstRecipient,
  finalSource,finalRecipient,netCostLamports:initialSource-finalSource,
  verifiedAt:new Date().toISOString()};
 await publish(prefix+'/final-audit.json',accounting);
 console.log('QA_LIVE_ROUNDTRIP_SUCCESS='+JSON.stringify(accounting));
}
run().catch(async e=>{
 const error=String(e?.message||e);
 console.error('QA_LIVE_ROUNDTRIP_HALTED '+error);
 try{await publish(prefix+'/failure.json',{error,at:new Date().toISOString(),note:
  'Do not blindly retry: inspect on-chain signatures and saved wallet backups first.'});}catch(ex){console.error('QA_AUDIT_WRITE_FAILED',ex.message)}
 process.exitCode=1;
});
