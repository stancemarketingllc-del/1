'use strict';
/**
 * One-use Pump.fun MAINNET token creation QA using the real bot's
 * buildCreateTx() implementation on the pinned development commit.
 * No Jito, snipe wallets, platform fee transfer, pool creation or volume session.
 * Preflight: real endpoint, funded owner and signed mainnet simulation, NO SEND.
 * Live: one explicitly authorized submission, then finalized chain reconciliation.
 * A token is a permanent public object; no automatic retry after an uncertain result.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module'),req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,LAMPORTS_PER_SOL,VersionedTransaction}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,getMint,getTokenMetadata}=req('@solana/spl-token');
const bs58=req('bs58');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const PUMP='6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const METAPLEX='metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const LABEL='pumpfun-single-token-creation-QA-20261211-v1';
const APPROVAL='AUTHORIZE_ONE_PUMPFUN_QA_TOKEN_CREATE_MAINNET';
const NAME='Stance Pump Launch QA 2026';
const SYMBOL='SPQA26';
const URI='https://raw.githubusercontent.com/stancemarketingllc-del/1/main/qa/fixtures/pumpfun-launch-qa.json';
const DEV_BUY_SOL=0.0001;
const MAX_COST_LAMPORTS=25000000; // at most 0.025 SOL total effect on owner
const mode=process.argv[2],live=mode==='--live';
if(!['--preflight','--live'].includes(mode))throw Error('EXPLICIT_MODE_REQUIRED');
if(live&&(process.env.PUMPFUN_CREATE_APPROVAL!==APPROVAL||
 process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||process.env.GITHUB_RUN_ATTEMPT!=='1'||
 process.env.DRY_RUN!=='false'||process.env.JITO_ENABLED!=='false'))throw Error('PUMPFUN_QA_OWNER_APPROVAL_REQUIRED');
if(!live&&process.env.DRY_RUN!=='true')throw Error('SIGNED_PREFLIGHT_ONLY');
const rpc=process.env.RPC_URL,out=process.env.PUMPFUN_CREATE_QA_OUT;
if(!/^https:\/\//.test(rpc||''))throw Error('MAINNET_HTTPS_RPC_REQUIRED');
if(!out||!path.isAbsolute(out))throw Error('OUTPUT_DIR_REQUIRED');
fs.mkdirSync(out,{recursive:true,mode:0o700});
const report={mode:live?'REAL_MAINNET':'SIGNED_PRECHECK_NO_SEND',name:NAME,symbol:SYMBOL,
 owner:OWNER,metadataUri:URI,devBuySol:DEV_BUY_SOL,maxOwnerSolDebit:0.025,
 noJito:true,noMultiwallet:true,noPool:true,noExtraPlatformFee:true,stages:[],signatures:[]};
function scrub(err){return String(err?.message||err).replace(/https?:\/\/[^\s"'<>]+/gi,'[url hidden]').slice(0,450)}
function emit(stage,details={}){
 report.stages.push({stage,...details});
 const dst=path.join(out,'public-results.json');
 const fd=fs.openSync(dst,'w',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(report,null,2));fs.fsyncSync(fd)}
 finally{fs.closeSync(fd)}
 console.log('PUMPFUN_ONE_TOKEN_QA_'+stage+' '+JSON.stringify(details));
}
async function main(){
 if(process.env.LAUNCH_TOKEN_NAME!==NAME||process.env.LAUNCH_TOKEN_SYMBOL!==SYMBOL||
  Number(process.env.LAUNCH_PUMPFUN_DEV_BUY_SOL)!==DEV_BUY_SOL||
  Number(process.env.PUMPSWAP_PRIORITY_FEE_SOL)>0.00005)
  throw Error('QA_LAUNCH_BUILDER_ENV_NOT_PINNED');
 let a;try{a=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('QA_WALLET_JSON_INVALID')}
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(a)||a.length!==64||a.some(x=>!Number.isInteger(x)||x<0||x>255))
  throw Error('PROTECTED_OWNER_KEY_UNAVAILABLE');
 const owner=Keypair.fromSecretKey(Uint8Array.from(a));a.fill(0);
 if(owner.publicKey.toBase58()!==OWNER)throw Error('QA_OWNER_WRONG_KEY');
 const seed=crypto.createHmac('sha512',owner.secretKey).update(LABEL).digest().subarray(0,32);
 const mint=Keypair.fromSeed(seed);seed.fill(0);
 report.mint=mint.publicKey.toBase58();
 const conn=new Connection(rpc,{commitment:'confirmed'});
 if(!live)for(const m of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])
  conn[m]=()=>{throw Error('PREFLIGHT_BROADCAST_FORBIDDEN')};
 if(await conn.getGenesisHash()!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
 const [prev,balance]=await Promise.all([
  conn.getAccountInfo(mint.publicKey,'finalized'),conn.getBalance(owner.publicKey,'finalized')]);
 if(prev)throw Error('PUMPFUN_QA_TOKEN_ALREADY_EXISTS_NO_RERUN');
 if(balance<40000000)throw Error('QA_BALANCE_BELOW_0_04_SOL_NO_SEND');
 const response=await fetch(URI,{signal:AbortSignal.timeout(10000)});
 if(!response.ok)throw Error('QA_TOKEN_METADATA_HTTP_'+response.status);
 const details=await response.json();
 if(details.name!==NAME||details.symbol!==SYMBOL||!details.image)throw Error('QA_METADATA_INVALID');
 const img=await fetch(details.image,{signal:AbortSignal.timeout(10000)});
 if(!img.ok)throw Error('QA_IMAGE_UNAVAILABLE');
 emit('MAINNET_AND_METADATA_VERIFIED',{mint:report.mint,balanceLamports:balance,metadataUri:URI});
 // Production source's own current PumpPortal create transaction builder.
 const {buildCreateTx}=req('./launch/pumpfunLaunch');
 if(typeof buildCreateTx!=='function')throw Error('PRODUCTION_PUMP_CREATE_BUILDER_NOT_EXPORTED');
 const tx=await buildCreateTx(owner,mint,URI);
 if(!(tx instanceof VersionedTransaction))throw Error('PUMPPORTAL_DID_NOT_RETURN_V0');
 const lookupAccounts=[];
 for(const lookup of tx.message.addressTableLookups){
  const response=await conn.getAddressLookupTable(lookup.accountKey);
  if(!response.value)throw Error('PUMP_CREATE_LOOKUP_TABLE_NOT_FOUND_'+lookup.accountKey.toBase58());
  if(response.value.state.deactivationSlot!==18446744073709551615n)
   throw Error('PUMP_CREATE_DEACTIVATED_LOOKUP_TABLE');
  lookupAccounts.push(response.value);
 }
 const accountKeys=tx.message.getAccountKeys({addressLookupTableAccounts:lookupAccounts});
 const keys=Array.from({length:accountKeys.length},(_,i)=>accountKeys.get(i).toBase58());
 emit('LOOKUP_TABLE_ACCOUNTS_RESOLVED_READONLY',{
   lookupTables:tx.message.addressTableLookups.map(l=>l.accountKey.toBase58()),
   resolvedKeyCount:keys.length
 });
 if(keys[0]!==OWNER||!keys.includes(report.mint))throw Error('PUMP_CREATE_UNEXPECTED_PAYER_OR_MINT');
 const programIds=[...new Set(tx.message.compiledInstructions.map(i=>keys[i.programIdIndex]))];
 const allow=new Set([PUMP,METAPLEX,TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58(),
  '11111111111111111111111111111111','ComputeBudget111111111111111111111111111111',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL','FAdo9NCw1ssek6Z6yeWzWjhLVsr8uiCwcWNUnKgzTnHe','SysvarRent111111111111111111111111111111111',
  'Sysvar1nstructions1111111111111111111111111']);
 if(!programIds.includes(PUMP))throw Error('PUMP_CREATE_PROGRAM_MISSING');
 const unapproved=programIds.filter(p=>!allow.has(p));
 if(unapproved.length)throw Error('PUMP_CREATE_UNAPPROVED_PROGRAM_'+unapproved.join(','));
 if(tx.serialize().length>1232)throw Error('CREATE_TRANSACTION_TOO_LARGE');
 if(!tx.signatures.length || tx.signatures.some(s=>s.every(x=>x===0)))
  throw Error('PUMP_CREATE_NOT_FULLY_SIGNED');
 // Independent pre-broadcast simulation; reject any unexpected debit.
 const simulated=await conn.simulateTransaction(tx,{
   sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed',
   accounts:{encoding:'base64',addresses:[OWNER]},
 });
 const v=simulated.value;
 if(v.err)throw Error('PUMP_CREATE_MAINNET_SIMULATION_FAILED_'+JSON.stringify(v.err)+'_'+String(v.logs?.slice(-4)));
 const post=v.accounts?.[0]?.lamports;
 if(!Number.isSafeInteger(post))throw Error('SIMULATION_OWNER_BALANCE_UNAVAILABLE_NO_SEND');
 const debit=balance-post;
 if(debit<0||debit>MAX_COST_LAMPORTS)throw Error('SIMULATED_OWNER_DEBIT_EXCEEDS_CAP_'+debit);
 emit('SIGNED_MAINNET_SIMULATION_PASS',{programIds,signature:bs58.encode(tx.signatures[0]),
   mint:report.mint,computeUnits:v.unitsConsumed,simulationDebitLamports:debit,
   costCapLamports:MAX_COST_LAMPORTS,noBroadcast:!live});
 if(!live){
  report.passed=true;emit('PREFLIGHT_ACCEPTED_FOR_ONE_MANUAL_LIVE_RUN',{noBroadcast:true});
  return;
 }
 const signature=bs58.encode(tx.signatures[0]);
 report.signatures.push(signature);
 emit('SIGNED_TRANSACTION_JOURNALED_BEFORE_BROADCAST',{signature,mint:report.mint});
 // Only ONE send. RPC retry only rebroadcasts identical bytes/signature.
 let submit;
 try{submit=await conn.sendRawTransaction(tx.serialize(),{skipPreflight:false,
  preflightCommitment:'confirmed',maxRetries:9})}
 catch(e){throw Error('SUBMISSION_OUTCOME_UNCERTAIN_RECONCILE_SIGNATURE_'+signature+'_'+scrub(e))}
 if(submit!==signature)throw Error('RPC_SIGNATURE_MISMATCH_RECONCILE_'+signature);
 emit('MAINNET_SUBMISSION_ACCEPTED',{signature});
 let receipt;
 for(let i=0;i<50;i++){
  const s=await conn.getSignatureStatus(signature,{searchTransactionHistory:true});
  if(s.value?.err)throw Error('PUMP_MAINNET_TX_FAILED_'+JSON.stringify(s.value.err));
  if(s.value?.confirmationStatus==='finalized'){
   receipt=await conn.getParsedTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(receipt?.meta?.err)throw Error('PUMP_FINALIZED_TRANSACTION_ERROR');
   if(receipt?.meta)break;
  }
  await new Promise(resolve=>setTimeout(resolve,1200));
 }
 if(!receipt?.meta)throw Error('FINALIZATION_UNKNOWN_RECONCILE_EXISTING_SIGNATURE_'+signature);
 emit('CREATE_FINALIZED',{signature,slot:receipt.slot,feeLamports:receipt.meta.fee});
 const mintInfo=await conn.getAccountInfo(mint.publicKey,'finalized');
 if(!mintInfo)throw Error('PUMP_MINT_MISSING_AFTER_FINALIZATION');
 if(![TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58()].includes(mintInfo.owner.toBase58()))
  throw Error('PUMP_MINT_NOT_OWNED_BY_TOKEN_PROGRAM');
 const curve=PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'),mint.publicKey.toBuffer()],new PublicKey(PUMP))[0];
 const curveInfo=await conn.getAccountInfo(curve,'finalized');
 if(!curveInfo||curveInfo.owner.toBase58()!==PUMP)throw Error('PUMP_BONDING_CURVE_NOT_VERIFIED');
 if(mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)){
  const metadata=await getTokenMetadata(conn,mint.publicKey,'finalized',TOKEN_2022_PROGRAM_ID);
  if(!metadata||metadata.name!==NAME||metadata.symbol!==SYMBOL||metadata.uri!==URI)
   throw Error('PUMP_TOKEN2022_METADATA_MISMATCH');
 }else{
  const m=PublicKey.findProgramAddressSync(
   [Buffer.from('metadata'),new PublicKey(METAPLEX).toBuffer(),mint.publicKey.toBuffer()],new PublicKey(METAPLEX))[0];
  const met=await conn.getAccountInfo(m,'finalized');
  if(!met||!met.data.includes(Buffer.from(NAME))||!met.data.includes(Buffer.from(SYMBOL))||
   !met.data.includes(Buffer.from(URI)))throw Error('PUMP_METAPLEX_METADATA_NOT_VERIFIED');
 }
 const after=await conn.getBalance(owner.publicKey,'finalized');
 if(balance-after>MAX_COST_LAMPORTS)throw Error('REAL_OWNER_SPEND_EXCEEDED_QA_CAP');
 report.passed=true;
 emit('ONE_REAL_PUMPFUN_CREATION_PASS',{mint:report.mint,signature,
  bondingCurve:curve.toBase58(),tokenProgram:mintInfo.owner.toBase58(),
  metadataVerified:true,ownerLamportDelta:balance-after,
  noSnipeNoJitoNoPool:true});
}
main().catch(e=>{emit('STOPPED',{error:scrub(e),
 recovery:'Do not rerun live if signature was journaled. Reconcile transaction, mint and owner balance first.'});process.exitCode=1});
