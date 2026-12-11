'use strict';
// Jito mainnet acceptance test. A single owner-signed 1-lamport self-transfer
// plus the production Jito tip transaction verifies a two-transaction bundle.
// No token swaps, liquidity, new wallets, or automatic retries.
const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,TransactionMessage,VersionedTransaction,SystemProgram}=req('@solana/web3.js');
const bs58=req('bs58');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const JITO_HOST='https://ny.mainnet.block-engine.jito.wtf';
const TIP_LAMPORTS=10000;
const SESSION='jito_two_tx_mainnet_qa_20261211_v1';
const mode=process.argv[2];
const live=mode==='--live';
if(mode!=='--live'&&mode!=='--preflight')throw Error('MODE_REQUIRED');
if(live&&(process.env.JITO_LIVE_APPROVAL!=='AUTHORIZE_JITO_MAINNET_BUNDLE'||
  process.env.DRY_RUN!=='false'||process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
  process.env.GITHUB_RUN_ATTEMPT!=='1'))
  throw Error('LIVE_JITO_OWNER_AUTHORIZATION_REQUIRED');
if(!live&&process.env.DRY_RUN!=='true')throw Error('NON_BROADCAST_PREFLIGHT_REQUIRED');
const rpc=process.env.RPC_URL;
if(!rpc||!/^https:\/\//.test(rpc))throw Error('SECURE_MAINNET_RPC_REQUIRED');
if(process.env.JITO_BLOCK_ENGINE_URL &&
  process.env.JITO_BLOCK_ENGINE_URL!==JITO_HOST)
  throw Error('JITO_ENDPOINT_NOT_ALLOWLISTED');
process.env.JITO_BLOCK_ENGINE_URL=JITO_HOST;
const root=process.env.JITO_QA_OUTPUT_DIR;
if(!root||!path.isAbsolute(root))throw Error('OUTPUT_DIRECTORY_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const journal=path.join(root,'trade-journal');
process.env.TRADE_JOURNAL_DIR=journal;
process.env.BOT_SESSION_ID=SESSION;
fs.mkdirSync(journal,{recursive:true,mode:0o700});
const result={mode,owner:OWNER,session:SESSION,tipLamports:TIP_LAMPORTS,
  maxExpectedTotalCostLamports:30000,stage:'initial'};
function out(stage,extras){
  Object.assign(result,extras||{});
  result.stage=stage;
  fs.writeFileSync(path.join(root,'public-result.json'),JSON.stringify(result,null,2),{mode:0o600});
  console.log('JITO_QA_'+stage+' '+JSON.stringify(extras||{}));
}
function safeError(e){
  return String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC_URL_REDACTED]').slice(0,450);
}
async function rpcCall(method,params) {
  const reply=await fetch(rpc,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:3,method,params}),
    signal:AbortSignal.timeout(20000)});
  if(!reply.ok)throw Error('RPC_'+method+'_HTTP_'+reply.status);
  const data=await reply.json();
  if(data.error)throw Error('RPC_'+method+'_REJECTED_'+JSON.stringify(data.error).slice(0,220));
  return data.result;
}
async function tipAccounts(){
  const reply=await fetch(JITO_HOST+'/api/v1/getTipAccounts',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getTipAccounts',params:[]}),
    signal:AbortSignal.timeout(16000)
  });
  if(!reply.ok)throw Error('JITO_READ_ONLY_HTTP_'+reply.status);
  const data=await reply.json();
  if(data.error||!Array.isArray(data.result)||data.result.length!==8 ||
     new Set(data.result).size!==8)throw Error('JITO_READ_ONLY_TIP_RESPONSE_INVALID');
  return new Set(data.result);
}
async function signedSimulation(serialized){
  const answer=await rpcCall('simulateTransaction',[
    Buffer.from(serialized).toString('base64'),
    {encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed'}
  ]);
  if(answer?.value?.err)throw Error('SIGNED_SELF_TRANSFER_SIMULATION_FAILED_'+JSON.stringify(answer.value.err));
  return answer.value?.unitsConsumed||0;
}
async function run(){
  let secret;
  try{secret=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null');}
  catch{throw Error('OWNER_BACKUP_INVALID_FORMAT');}
  delete process.env.QA_WALLET_BACKUP_JSON;
  if(!Array.isArray(secret)||secret.length!==64||
    secret.some(x=>!Number.isInteger(x)||x<0||x>255))
    throw Error('OWNER_BACKUP_MISSING_OR_INVALID');
  const owner=Keypair.fromSecretKey(Uint8Array.from(secret));
  secret.fill(0);
  if(owner.publicKey.toBase58()!==OWNER)throw Error('OWNER_KEY_MISMATCH');
  const conn=new Connection(rpc,{commitment:'confirmed'});
  // This QA bundle has already landed on mainnet. Even if the user selects
  // the old live approval again, block all repeat sends and Jito tips.
  // Keep the push preflight independently testable without broadcasting.
  if(live){
    const previous='oR4hho3gi59aMhg4DwGwXqJKz72KqfHBj7G96ubZgjfrBcK35DeWGae9vQ6EAZ2EQPYFWpYfc7zuDMZ8kHvTCNT';
    const prior=await conn.getSignatureStatus(previous,{searchTransactionHistory:true});
    if(prior.value?.confirmationStatus==='confirmed'||prior.value?.confirmationStatus==='finalized')
      throw Error('JITO_QA_ALREADY_LANDED_DO_NOT_RESUBMIT');
    // A broken or lagging RPC must NEVER authorize a repeat. This test's
    // one-time purpose is finished; future tests use fresh workflows.
    throw Error('JITO_QA_ALREADY_USED_READ_ONLY_VERIFICATION_REQUIRED');
  }
  // The nonlive mode cannot call any transaction submission, even accidentally.
  if(!live){
    conn.sendTransaction=()=>{throw Error('BROADCAST_FORBIDDEN_IN_PREFLIGHT')};
    conn.sendRawTransaction=()=>{throw Error('BROADCAST_FORBIDDEN_IN_PREFLIGHT')};
  }
  const genesis=await conn.getGenesisHash();
  if(genesis!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
  const [balance,tips]=await Promise.all([
    conn.getBalance(owner.publicKey,'finalized'),tipAccounts()
  ]);
  // Require a healthy margin so this cannot drain the owner's main wallet.
  if(balance<1_000_000)throw Error('OWNER_BALANCE_TOO_LOW_NO_SEND_'+balance);
  // Use finalized blockhash for multi-backend RPC consistency: the previous
  // confirmed hash was unknown to the load balancer's simulation backend.
  const {context,value:block}=await conn.getLatestBlockhashAndContext('finalized');
  const message=new TransactionMessage({
    payerKey:owner.publicKey,
    recentBlockhash:block.blockhash,
    instructions:[SystemProgram.transfer({
      fromPubkey:owner.publicKey,
      toPubkey:owner.publicKey,
      lamports:1
    })]
  }).compileToV0Message();
  const tx=new VersionedTransaction(message);
  tx.sign([owner]);
  const signed=tx.serialize();
  const swapSignature=bs58.encode(Buffer.from(tx.signatures[0]));
  const [units,fee,nowHeight]=await Promise.all([
    signedSimulation(signed),
    conn.getFeeForMessage(message,'confirmed'),
    conn.getBlockHeight('confirmed')
  ]);
  if(!Number.isSafeInteger(fee.value)||fee.value<1||fee.value>10000)
    throw Error('UNEXPECTED_SELF_TRANSFER_TX_FEE');
  if(block.lastValidBlockHeight-nowHeight<80)
    throw Error('STALE_BLOCKHASH_NO_BROADCAST');
  const totalExpected=fee.value*2+TIP_LAMPORTS;
  if(totalExpected>30000||totalExpected>balance/10)
    throw Error('COST_CAP_REJECTED_NO_BROADCAST');
  out('SIGNED_PREFLIGHT_PASS',{
    balanceLamports:balance,jitoTipAccountCount:tips.size,
    transactionSignature:swapSignature,signedSimulationUnits:units,
    expectedMaxTotalCostLamports:30000,expectedCostLamports:totalExpected,
    signedBlockhashValidityBlocks:block.lastValidBlockHeight-nowHeight,
    noMarketTrade:true,noTokenAccount:true
  });
  if(!live)return;
  // One call into PRODUCTION sendJitoBundle. No client retry, no RPC fallback.
  const {sendJitoBundle}=req('./jito');
  const {listTradeJournal}=req('./tradeJournal');
  out('BROADCAST_AUTHORIZED',{swapSignature,tipLamports:TIP_LAMPORTS});
  let bundle;
  try {
    bundle=await sendJitoBundle([tx],conn,owner,TIP_LAMPORTS,SESSION);
  }catch(e){
    const journalEntries=listTradeJournal(SESSION).map(x=>({
      signature:x.signature,state:x.state,slot:x.slot||null,note:x.note||''
    }));
    out('BUNDLE_OUTCOME_UNCERTAIN',{error:safeError(e),journalEntries});
    throw e;
  }
  out('BUNDLE_RESPONSE',{bundleId:bundle.bundleId,bundleStatus:bundle.status,
    tradeSignatures:bundle.signatures});
  if(bundle.status!=='landed')throw Error('JITO_BUNDLE_NOT_ONCHAIN_PROVEN_NO_RETRY');
  const saved=listTradeJournal(SESSION);
  if(saved.length!==2||saved.some(x=>x.state!=='confirmed')||
    !saved.some(x=>x.signature===swapSignature) ||
    new Set(saved.map(x=>x.slot)).size!==1)
    throw Error('JITO_SIGNED_RECEIPT_JOURNAL_NOT_COMPLETE');
  const signatures=saved.map(x=>x.signature);
  let receipts;
  for(let i=0;i<25;i++){
    receipts=await Promise.all(signatures.map(signature=>
      conn.getParsedTransaction(signature,{
        commitment:'finalized',maxSupportedTransactionVersion:0
      })
    ));
    if(receipts.every(x=>x&&x.meta&&!x.meta.err))break;
    if(i!==24)await new Promise(r=>setTimeout(r,1000));
  }
  if(!receipts||receipts.some(x=>!x||!x.meta||x.meta.err)||
    new Set(receipts.map(x=>x.slot)).size!==1)
    throw Error('JITO_FINALIZED_TWO_RECEIPTS_NOT_VERIFIED');
  const tipReceipt=receipts.find((x,i)=>signatures[i]!==swapSignature);
  if(!tipReceipt)throw Error('JITO_TIP_FINALIZED_RECEIPT_NOT_FOUND');
  const tipTransfer=tipReceipt.transaction.message.instructions.find(ix=>
    ix.program==='system'&&ix.parsed?.type==='transfer'&&
    ix.parsed?.info?.source===OWNER &&
    tips.has(ix.parsed?.info?.destination) &&
    ix.parsed?.info?.lamports===TIP_LAMPORTS
  );
  if(!tipTransfer)throw Error('JITO_TIP_RECEIPT_AMOUNT_OR_ADDRESS_MISMATCH');
  const spent=receipts.reduce((n,x)=>n+(x.meta.fee||0),TIP_LAMPORTS);
  if(spent>30000)throw Error('JITO_COST_EXCEEDED_EXPECTED_LIMIT');
  out('MAINNET_BUNDLE_LANDED_AND_FINALIZED',{
    bundleId:bundle.bundleId,signatures,slot:receipts[0].slot,
    feesAndTipLamports:spent,tipLamports:TIP_LAMPORTS,
    sameSlot:true,receiptErrors:0,noMarketTrade:true
  });
}
run().catch(e=>{
  out('STOPPED',{error:safeError(e)});
  process.exitCode=1;
});
