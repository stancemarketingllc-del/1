'use strict';
// Read-only independent verification of the Jito bundle already landed.
// No secret keys are accepted or used; no transaction submission methods.
const fs=require('fs'),path=require('path');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const SELF_SIG='oR4hho3gi59aMhg4DwGwXqJKz72KqfHBj7G96ubZgjfrBcK35DeWGae9vQ6EAZ2EQPYFWpYfc7zuDMZ8kHvTCNT';
const BUNDLE='8f9d7fc96b134455b24fea9df29885bdb21b3293ef669ff799fe1eb39e968f6d';
const JITO='https://ny.mainnet.block-engine.jito.wtf';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const url=process.env.RPC_URL;
if(!url||!/^https:\/\//.test(url))throw Error('HTTPS_RPC_REQUIRED');
const output=process.env.JITO_VERIFY_OUT;
if(!output||!path.isAbsolute(output))throw Error('ABSOLUTE_REPORT_DIR_REQUIRED');
fs.mkdirSync(output,{recursive:true,mode:0o700});
if(process.env.QA_WALLET_BACKUP_JSON||process.env.ADMIN_WALLET_PRIVATE_KEY)
  throw Error('READ_ONLY_VERIFIER_REJECTS_PRIVATE_KEYS');
let nonce=0;
async function callRpc(method,params){
  const reply=await fetch(url,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:++nonce,method,params}),
    signal:AbortSignal.timeout(20000)
  });
  if(!reply.ok)throw Error('RPC_HTTP_'+method+'_'+reply.status);
  const j=await reply.json();
  if(j.error)throw Error('RPC_'+method+'_ERROR_'+JSON.stringify(j.error).slice(0,240));
  return j.result;
}
async function callJito(method,params){
  const reply=await fetch(JITO+'/api/v1/'+method,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:++nonce,method,params}),
    signal:AbortSignal.timeout(15000)
  });
  if(!reply.ok)throw Error('JITO_HTTP_'+method+'_'+reply.status);
  const j=await reply.json();
  if(j.error)throw Error('JITO_'+method+'_ERROR_'+JSON.stringify(j.error).slice(0,240));
  return j.result;
}
const info={
  owner:OWNER,bundleId:BUNDLE,swapSignature:SELF_SIG,readOnly:true,
  noPrivateKeys:true,noBroadcast:true
};
function emit(tag,extra={}){
  Object.assign(info,extra);
  info.stage=tag;
  fs.writeFileSync(path.join(output,'verified-bundle.json'),JSON.stringify(info,null,2),{mode:0o600});
  console.log('JITO_EXISTING_'+tag+' '+JSON.stringify(extra));
}
function parsedTransfers(tx){
  return (tx?.transaction?.message?.instructions||[]).filter(ix=>
    ix.program==='system'&&ix.parsed?.type==='transfer'
  ).map(ix=>ix.parsed.info);
}
async function main(){
  const genesis=await callRpc('getGenesisHash',[]);
  if(genesis!==GENESIS)throw Error('WRONG_CHAIN');
  const [status,receipt,history,tipRes,ownerBalance]=await Promise.all([
    callRpc('getSignatureStatuses',[[SELF_SIG],{searchTransactionHistory:true}]),
    callRpc('getTransaction',[SELF_SIG,{encoding:'jsonParsed',commitment:'finalized',maxSupportedTransactionVersion:0}]),
    callRpc('getSignaturesForAddress',[OWNER,{limit:100,commitment:'finalized'}]),
    callJito('getTipAccounts',[]),
    callRpc('getBalance',[OWNER,{commitment:'finalized'}])
  ]);
  const st=status?.value?.[0];
  if(!st||st.err||st.confirmationStatus!=='finalized'||!receipt||receipt.meta?.err)
    throw Error('SELF_TRANSFER_NOT_FINALIZED');
  if(!history.some(h=>h.signature===SELF_SIG&&h.slot===receipt.slot&&!h.err))
    throw Error('SELF_TRANSFER_MISSING_FROM_OWNER_HISTORY');
  const selfTransfers=parsedTransfers(receipt);
  if(selfTransfers.length!==1||selfTransfers[0].source!==OWNER ||
     selfTransfers[0].destination!==OWNER||Number(selfTransfers[0].lamports)!==1)
    throw Error('SELF_TRANSACTION_INSTRUCTIONS_WRONG');
  const tipSet=new Set(tipRes);
  if(tipSet.size!==8)throw Error('INVALID_JITO_TIP_ALLOWLIST');
  const slot=receipt.slot;
  const candidates=history.filter(h=>h.slot===slot&&h.signature!==SELF_SIG&&!h.err);
  if(candidates.length>20)throw Error('TOO_MANY_SAME_SLOT_CANDIDATES');
  const tips=[];
  for(const candidate of candidates){
    const tx=await callRpc('getTransaction',[candidate.signature,{
      encoding:'jsonParsed',commitment:'finalized',maxSupportedTransactionVersion:0
    }]);
    if(!tx||tx.meta?.err||tx.slot!==slot)continue;
    const transfers=parsedTransfers(tx);
    if(transfers.length!==1)continue;
    const transfer=transfers[0];
    if(transfer.source===OWNER&&tipSet.has(transfer.destination)&&
       Number(transfer.lamports)===10000){
      tips.push({signature:candidate.signature,slot:tx.slot,
        feeLamports:tx.meta.fee,destination:transfer.destination,
        transferLamports:Number(transfer.lamports)});
    }
  }
  if(tips.length!==1)throw Error('JITO_TIP_NOT_UNIQUELY_FINALIZED_IN_SAME_SLOT_'+tips.length);
  const tip=tips[0];
  const [tipStatus]=[await callRpc('getSignatureStatuses',[[tip.signature],{
    searchTransactionHistory:true
  }])];
  if(!tipStatus?.value?.[0]||tipStatus.value[0].confirmationStatus!=='finalized'||
    tipStatus.value[0].err)throw Error('TIP_SIGNATURE_NOT_FINALIZED');
  if(!Number.isSafeInteger(receipt.meta.fee)||!Number.isSafeInteger(tip.feeLamports))
    throw Error('NETWORK_FEES_NOT_VERIFIED');
  const spent=receipt.meta.fee+tip.feeLamports+10000;
  if(spent>30000||spent<=10000)throw Error('BUNDLE_COST_BOUNDS_UNEXPECTED');
  const details={
    bundleId:BUNDLE,slot,txCount:2,
    signatures:[SELF_SIG,tip.signature],finalized:true,
    selfTransferLamports:1,tipLamports:10000,
    selfNetworkFeeLamports:receipt.meta.fee,tipNetworkFeeLamports:tip.feeLamports,
    exactCostLamports:spent,ownerCurrentLamports:ownerBalance.value,
    sameSlot:true,tipOnJitoAllowlist:true
  };
  emit('BUNDLE_FINALIZED_AND_TIP_VERIFIED',details);
  // Jito historical getBundleStatuses has a bounded lookup window and may
  // become unavailable. Confirm chain data independently even if absent.
  try{
    const bundle=await callJito('getBundleStatuses',[[BUNDLE]]);
    emit('VERIFIED_WITH_JITO_HISTORY',{
      ...details,jitoHistoricalStatus:bundle?.value?.[0]?.confirmation_status||'not_available',
      jitoHistoricalSlot:bundle?.value?.[0]?.slot||null
    });
  }catch(e){
    emit('VERIFIED_ON_CHAIN_JITO_HISTORY_UNAVAILABLE',{
      ...details,jitoHistoryError:String(e?.message||e).slice(0,180)
    });
  }
}
main().catch(e=>{
  emit('STOPPED',{error:String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC_URL hidden]').slice(0,300)});
  process.exitCode=1;
});
