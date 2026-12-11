'use strict';
/**
 * ONE-TIME real Solana mainnet Token-2022 metadata acceptance.
 * Metadata pointer + on-mint TokenMetadata + name update + revoked update authority.
 * Owner signs all transactions; no liquidity pool, trades, Jito tips, ATA, or airdrop.
 * Unique deterministic mint; if any live send is attempted, NEVER rerun live.
 * Successful mainnet receipt and account state required for each acceptance claim.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,SystemProgram,Transaction,TransactionMessage,VersionedTransaction}=req('@solana/web3.js');
const {
 TOKEN_2022_PROGRAM_ID,ExtensionType,getMintLen,LENGTH_SIZE,TYPE_SIZE,
 createInitializeMetadataPointerInstruction,createInitializeMintInstruction,
 getMint,getMetadataPointerState,getTokenMetadata,
}=req('@solana/spl-token');
const {pack,createInitializeInstruction,createUpdateFieldInstruction,createUpdateAuthorityInstruction}=req('@solana/spl-token-metadata');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LABEL='stance-token2022-metadata-onmint-qa-20261211-v1';
const SESSION='stance_token2022_metadata_mainnet_20261211_v1';
const APPROVAL='AUTHORIZE_REAL_TOKEN2022_METADATA_MAINNET';
const INITIAL_NAME='Stance Solana Metadata QA';
const FINAL_NAME='Stance Solana Metadata QA v2';
const SYMBOL='SMDQA';
const URI='https://raw.githubusercontent.com/stancemarketingllc-del/1/main/qa/fixtures/token2022-metadata.json';
const mode=process.argv[2],live=mode==='--live';
if(!['--preflight','--live'].includes(mode))throw Error('EXPLICIT_MODE_REQUIRED');
if(live && (
 process.env.METADATA_LIVE_APPROVAL!==APPROVAL ||
 process.env.GITHUB_EVENT_NAME!=='workflow_dispatch' ||
 process.env.GITHUB_RUN_ATTEMPT!=='1' ||
 process.env.DRY_RUN!=='false' ||
 process.env.JITO_ENABLED!=='false'
))throw Error('MAINNET_METADATA_OWNER_APPROVAL_REQUIRED');
if(!live && process.env.DRY_RUN!=='true')throw Error('PREFLIGHT_MUST_USE_DRY_RUN');
const rpc=process.env.RPC_URL,root=process.env.METADATA_QA_OUTPUT;
if(!/^https:\/\//.test(rpc||''))throw Error('HTTPS_RPC_REQUIRED');
if(!root||!path.isAbsolute(root))throw Error('ABSOLUTE_QA_OUTPUT_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const report={test:'TOKEN2022_ONMINT_METADATA',mode:live?'MAINNET':'SIGNED_NO_SEND_PREFLIGHT',
 owner:OWNER,session:SESSION,program:TOKEN_2022_PROGRAM_ID.toBase58(),
 expectedNameAfterUpdate:FINAL_NAME,expectedSymbol:SYMBOL,expectedUri:URI,
 noRaydiumPool:true,noDexTrades:true,noJito:true,noOffchainUpload:true,
 stages:[],signatures:[],passed:false};
const safe=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[URL]').slice(0,330);
function record(name,detail={}){
 report.stages.push({name,...detail});
 fs.writeFileSync(path.join(root,'public-results.json'),JSON.stringify(report,null,2),{mode:0o600});
 console.log('TOKEN2022_METADATA_QA_'+name+' '+JSON.stringify(detail));
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function finalize(conn,sig){
 for(let i=0;i<44;i++){
  const st=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  if(st.value?.err)throw Error('MAINNET_TX_FAILED_'+sig+'_'+JSON.stringify(st.value.err));
  if(st.value?.confirmationStatus==='finalized'){
   const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(tx?.meta&&!tx.meta.err)return {slot:tx.slot,networkFeeLamports:tx.meta.fee};
  }
  if(i<43)await sleep(1100);
 }
 throw Error('FINALIZATION_UNKNOWN_NEVER_RERUN_'+sig);
}
function pubkeyOrNull(x){return x?.toBase58?.()||null}
function revoked(x){return x==null||pubkeyOrNull(x)==='11111111111111111111111111111111'}
async function state(conn,mint) {
 const m=await getMint(conn,mint,'finalized',TOKEN_2022_PROGRAM_ID);
 const ptr=getMetadataPointerState(m);
 const meta=await getTokenMetadata(conn,mint,'finalized',TOKEN_2022_PROGRAM_ID);
 if(!ptr || pubkeyOrNull(ptr.metadataAddress)!==mint.toBase58())
  throw Error('ONCHAIN_METADATA_POINTER_MISMATCH');
 if(!meta || pubkeyOrNull(meta.mint)!==mint.toBase58() || meta.symbol!==SYMBOL || meta.uri!==URI)
  throw Error('ONCHAIN_TOKEN_METADATA_FIELDS_MISMATCH');
 if(m.supply!==0n)throw Error('QA_METADATA_MINT_NONZERO_SUPPLY');
 return {m,ptr,meta};
}
async function main(){
 let bytes;
 try{bytes=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('INVALID_OWNER_WALLET_JSON')}
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(bytes)||bytes.length!==64||
   bytes.some(v=>!Number.isInteger(v)||v<0||v>255))
  throw Error('OWNER_QA_WALLET_SECRET_MISSING');
 const owner=Keypair.fromSecretKey(Uint8Array.from(bytes));bytes.fill(0);
 if(owner.publicKey.toBase58()!==OWNER)throw Error('WRONG_QA_SIGNER');
 const seed=crypto.createHmac('sha512',owner.secretKey).update(LABEL).digest().subarray(0,32);
 const mint=Keypair.fromSeed(seed);seed.fill(0);
 report.mint=mint.publicKey.toBase58();
 const conn=new Connection(rpc,{commitment:'confirmed'});
 if(!live)for(const key of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
  conn[key]=()=>{throw Error('PREFLIGHT_BROADCAST_FORBIDDEN')};
 if((await conn.getGenesisHash())!==GENESIS)throw Error('NOT_SOLANA_MAINNET');

 const response=await fetch(URI,{signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw Error('OFFCHAIN_METADATA_JSON_HTTP_'+response.status);
 const external=await response.json();
 if(external.name!==FINAL_NAME||external.symbol!==SYMBOL||
    typeof external.image!=='string'||!external.image.startsWith('https://'))
   throw Error('OFFCHAIN_METADATA_JSON_CONTENT_MISMATCH');
 const img=await fetch(external.image,{signal:AbortSignal.timeout(12000)});
 if(!img.ok || !(img.headers.get('content-type')||'').includes('image/'))
   throw Error('OFFCHAIN_METADATA_IMAGE_UNAVAILABLE_'+img.status);
 record('OFFCHAIN_JSON_IMAGE_VERIFIED',{uri:URI,image:external.image,offchainName:external.name,offchainSymbol:external.symbol});
 const already=await conn.getAccountInfo(mint.publicKey,'finalized');
 if(already)throw Error('METADATA_QA_MINT_ALREADY_EXISTS_NEVER_RERUN');
 const maxMetadata={updateAuthority:owner.publicKey,mint:mint.publicKey,
   name:FINAL_NAME,symbol:SYMBOL,uri:URI,additionalMetadata:[]};
 const mintSpace=getMintLen([ExtensionType.MetadataPointer]);
 const rentSpace=mintSpace+TYPE_SIZE+LENGTH_SIZE+pack(maxMetadata).length;
 const [rent,balance]=await Promise.all([
  conn.getMinimumBalanceForRentExemption(rentSpace,'finalized'),
  conn.getBalance(owner.publicKey,'finalized'),
 ]);
 if(balance<rent+1500000)throw Error('QA_OWNER_INSUFFICIENT_SOL_FOR_METADATA_RENT_AND_RESERVE');
 report.expectedRentLamports=rent;
 record('MAINNET_BUDGET_AND_MINT_UNIQUENESS_PASS',{
  mint:report.mint,balanceLamports:balance,rentLamports:rent,
  metadataSpaceBytes:rentSpace,noBroadcast:!live,
 });
 record('BUILD_CREATE_METADATA_INSTRUCTION_START');
 const create=new Transaction().add(
  SystemProgram.createAccount({fromPubkey:owner.publicKey,newAccountPubkey:mint.publicKey,
    lamports:rent,space:mintSpace,programId:TOKEN_2022_PROGRAM_ID}),
  createInitializeMetadataPointerInstruction(mint.publicKey,owner.publicKey,mint.publicKey,TOKEN_2022_PROGRAM_ID),
  createInitializeMintInstruction(mint.publicKey,6,owner.publicKey,owner.publicKey,TOKEN_2022_PROGRAM_ID),
  createInitializeInstruction({programId:TOKEN_2022_PROGRAM_ID,metadata:mint.publicKey,
    updateAuthority:owner.publicKey,mint:mint.publicKey,mintAuthority:owner.publicKey,
    name:INITIAL_NAME,symbol:SYMBOL,uri:URI}),
 );
 record('BUILD_CREATE_METADATA_INSTRUCTION_PASS');
 record('BUILD_UPDATE_NAME_INSTRUCTION_START');
 const update=new Transaction().add(createUpdateFieldInstruction({
  programId:TOKEN_2022_PROGRAM_ID,metadata:mint.publicKey,
  updateAuthority:owner.publicKey,field:'name',value:FINAL_NAME}));
 record('BUILD_UPDATE_NAME_INSTRUCTION_PASS');
 record('BUILD_REVOKE_METADATA_INSTRUCTION_START');
 const revoke=new Transaction().add(createUpdateAuthorityInstruction({
  programId:TOKEN_2022_PROGRAM_ID,metadata:mint.publicKey,
  oldAuthority:owner.publicKey,newAuthority:null}));
 record('BUILD_REVOKE_METADATA_INSTRUCTION_PASS');
 for(const [name,tx,extras] of [
  ['CREATE_ONCHAIN_METADATA',create,[mint]],
  ['UPDATE_METADATA_NAME',update,[]],
  ['REVOKE_UPDATE_AUTHORITY',revoke,[]],
 ]){
  // Transaction size is checked after assigning the recent blockhash and payer.
  if(!live && name!=='CREATE_ONCHAIN_METADATA') {
   record(name+'_BUILDER_PASS',{instructionCount:tx.instructions.length,notBroadcast:true});
   continue;
  }
  if(!live){
   const {blockhash}=await conn.getLatestBlockhash('confirmed');
   const message=new TransactionMessage({
     payerKey:owner.publicKey,recentBlockhash:blockhash,instructions:tx.instructions
   }).compileToV0Message();
   const signed=new VersionedTransaction(message);
   signed.sign([owner,...extras]);
   const serializedBytes=signed.serialize().length;
   if(serializedBytes>1232)throw Error('METADATA_TX_EXCEEDS_PACKET_SIZE');
   const sim=await conn.simulateTransaction(signed,{sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed'});
   if(sim.value.err)throw Error('SIGNED_MAINNET_METADATA_SIMULATION_FAILED_'+JSON.stringify(sim.value.err)+'_'+String((sim.value.logs||[]).slice(-4)));
   record('SIGNED_MAINNET_CREATE_SIMULATION_PASS',{unitsConsumed:sim.value.unitsConsumed,serializedBytes,notBroadcast:true});
   continue;
  }
  process.env.BOT_SESSION_ID=SESSION;
  process.env.SESSION_DIR=path.join(root,'session');
  process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
  process.env.TRADE_JOURNAL_DIR=path.join(root,'trade-journal');
  fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
  const {submitCustodyTransfer}=req('./custodySettlement');
  const {listCustodyJournal}=req('./custodyJournal');
  const journal=listCustodyJournal(SESSION);
  if(journal.some(j=>j.state!=='confirmed'))throw Error('PRIOR_UNCERTAIN_CUSTODY_TRANSACTION_STOP');
  const sig=await submitCustodyTransfer(conn,tx,owner,extras,{sessionId:SESSION});
  report.signatures.push({name,signature:sig});
  record(name+'_SUBMITTED',{signature:sig});
  const receipt=await finalize(conn,sig);
  record(name+'_FINALIZED',{signature:sig,...receipt});
  const v=await state(conn,mint.publicKey);
  if(name==='CREATE_ONCHAIN_METADATA' && (v.meta.name!==INITIAL_NAME||pubkeyOrNull(v.meta.updateAuthority)!==OWNER))
   throw Error('CREATED_METADATA_STATE_MISMATCH');
  if(name==='UPDATE_METADATA_NAME' && (v.meta.name!==FINAL_NAME||pubkeyOrNull(v.meta.updateAuthority)!==OWNER))
   throw Error('UPDATED_METADATA_STATE_MISMATCH');
  if(name==='REVOKE_UPDATE_AUTHORITY' && (v.meta.name!==FINAL_NAME||!revoked(v.meta.updateAuthority)))
   throw Error('METADATA_UPDATE_AUTHORITY_NOT_REVOKED');
  record(name+'_STATE_VERIFIED',{name:v.meta.name,updateAuthority:pubkeyOrNull(v.meta.updateAuthority)});
 }
 if(live){
  report.passed=true;
  record('ALL_THREE_REAL_MAINNET_METADATA_TRANSACTIONS_PASS',{mint:report.mint,
   finalizedTxCount:report.signatures.length,
   onchainName:FINAL_NAME,onchainSymbol:SYMBOL,updateAuthorityRevoked:true,
   mintSupplyUnits:'0',noPoolOrSwap:true});
 } else record('PREFLIGHT_PASS_READY_FOR_MANUAL_LIVE_APPROVAL',{mint:report.mint,noBroadcast:true});
}
main().catch(e=>{
 record('STOPPED',{error:safe(e),instruction:'If any mainnet signature exists, reconcile the recorded transactions. Do not rerun the live workflow.'});
 process.exitCode=1;
});
