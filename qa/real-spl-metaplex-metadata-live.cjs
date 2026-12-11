'use strict';
/**
 * ONE-TIME public Solana mainnet classic SPL token + Metaplex V3 metadata
 * acceptance with the existing funded QA wallet. No pool, no Jito, no trades.
 *
 * --preflight: signed REAL MAINNET simulation, no broadcast.
 * --live: 1 journaled mint/metadata transaction, manual approval required.
 * Never rerun live after a signed submission or ambiguous RPC response.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module'),req=createRequire(path.resolve('bot/src/package.json'));
const {Keypair,Connection,TransactionMessage,VersionedTransaction}=req('@solana/web3.js');
const {getMint,getAccount,getAssociatedTokenAddressSync,TOKEN_PROGRAM_ID}=req('@solana/spl-token');
const {buildAtomicSplMintWithMetadata}=req('./launch/splMintWithMetadata');
const {findFungibleMetadataPda,decodeFungibleMetadataAccount,verifyFungibleMetadataAccount,METAPLEX_TOKEN_METADATA_PROGRAM}
 =req('./launch/metaplexMetadata');
const {submitCustodyTransfer}=req('./custodySettlement');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LABEL='stance-atomic-metaplex-mainnet-simulation-20261211-v1';
const SESSION='stance_spl_legacy_metaplex_mint_mainnet_v1';
const APPROVAL='AUTHORIZE_REAL_LEGACY_SPL_METADATA_MINT';
const fields={name:'Stance Legacy SPL Metadata QA',symbol:'SLSMQA',
 uri:'https://raw.githubusercontent.com/stancemarketingllc-del/1/main/qa/fixtures/legacy-spl-metadata-qa.json'};
const rawSupply=1000000000000000000n, COST_CAP=30000000;
const mode=process.argv[2],live=mode==='--live';
if(!['--preflight','--live'].includes(mode))throw Error('MODE_REQUIRED');
if(live&&(
 process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||process.env.GITHUB_RUN_ATTEMPT!=='1'||
 process.env.SPL_METADATA_LIVE_APPROVAL!==APPROVAL||process.env.DRY_RUN!=='false'||
 process.env.JITO_ENABLED!=='false'))throw Error('EXPLICIT_OWNER_MAINNET_APPROVAL_REQUIRED');
if(!live&&process.env.DRY_RUN!=='true')throw Error('PREFLIGHT_DRY_RUN_REQUIRED');
const rpc=process.env.RPC_URL,root=process.env.SPL_METADATA_LIVE_QA_OUT;
if(!/^https:\/\//.test(rpc||'')||!root||!path.isAbsolute(root))throw Error('RPC_AND_OUTPUT_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
process.env.BOT_SESSION_ID=SESSION;
process.env.SESSION_DIR=path.join(root,'session');
process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
process.env.TRADE_JOURNAL_DIR=path.join(root,'trade-journal');
for(const key of ['SESSION_DIR','CUSTODY_JOURNAL_DIR','TRADE_JOURNAL_DIR'])
 fs.mkdirSync(process.env[key],{recursive:true,mode:0o700});
const report={test:'ATOMIC_CLASSIC_SPL_METAPLEX_V3',mode:live?'REAL_MAINNET':'SIGNED_NO_SEND',
 owner:OWNER,fields,session:SESSION,noPool:true,noJito:true,noDexTrading:true,
 costCapLamports:COST_CAP,steps:[],signatures:[],passed:false};
function note(stage,fields={}){
 report.steps.push({stage,...fields});
 const file=path.join(root,'results.json');
 const fd=fs.openSync(file,'w',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(report,null,2));fs.fsyncSync(fd)}
 finally{fs.closeSync(fd)}
 console.log('SPL_METAPLEX_LIVE_QA_'+stage+' '+JSON.stringify(fields));
}
const safe=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[URL]').slice(0,1000);
async function finalize(conn,sig){
 for(let i=0;i<45;i++){
  const s=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  if(s.value?.err)throw Error('ONCHAIN_TX_FAILED_'+sig+'_'+JSON.stringify(s.value.err));
  if(s.value?.confirmationStatus==='finalized'){
   const t=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(t?.meta && !t.meta.err)return {slot:t.slot,networkFeeLamports:t.meta.fee};
  }
  await new Promise(resolve=>setTimeout(resolve,1300));
 }
 throw Error('FINALIZATION_UNKNOWN_DO_NOT_RESUBMIT_'+sig);
}
async function main(){
 let bytes;
 try{bytes=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('INVALID_QA_WALLET_SECRET_JSON')}
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(bytes)||bytes.length!==64||bytes.some(x=>!Number.isInteger(x)||x<0||x>255))
  throw Error('QA_SECRET_NOT_AVAILABLE');
 const owner=Keypair.fromSecretKey(Uint8Array.from(bytes));bytes.fill(0);
 if(owner.publicKey.toBase58()!==OWNER)throw Error('WRONG_SIGNER');
 const seed=crypto.createHmac('sha512',owner.secretKey).update(LABEL).digest().subarray(0,32);
 const mint=Keypair.fromSeed(seed);seed.fill(0);
 report.mint=mint.publicKey.toBase58();
 const conn=new Connection(rpc,{commitment:'confirmed'});
 if(!live)for(const op of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
  conn[op]=()=>{throw Error('BROADCAST_PROHIBITED')};
 if(await conn.getGenesisHash()!==GENESIS)throw Error('WRONG_CHAIN');
 const [exists,balance]=await Promise.all([
  conn.getAccountInfo(mint.publicKey,'finalized'),
  conn.getBalance(owner.publicKey,'finalized'),
 ]);
 if(exists)throw Error('TEST_MINT_ALREADY_EXISTS_NEVER_RERUN');
 if(balance<COST_CAP+2000000)throw Error('QA_WALLET_BALANCE_BELOW_SPEND_CAP_PLUS_RESERVE');
 report.balanceBeforeLamports=balance;
 const response=await fetch(fields.uri,{signal:AbortSignal.timeout(10000)});
 if(!response.ok)throw Error('OFFCHAIN_METADATA_UNAVAILABLE');
 const metadata=await response.json();
 if(metadata.name!==fields.name||metadata.symbol!==fields.symbol||typeof metadata.image!=='string')
  throw Error('OFFCHAIN_METADATA_MISMATCH');
 const image=await fetch(metadata.image,{signal:AbortSignal.timeout(10000)});
 if(!image.ok)throw Error('OFFCHAIN_IMAGE_UNAVAILABLE');
 const tx=await buildAtomicSplMintWithMetadata(owner,mint,conn,1_000_000_000,9,fields);
 const pda=findFungibleMetadataPda(mint.publicKey);
 report.metadataAccount=pda.toBase58();
 note('SIGNATURE_AND_METADATA_BUILDER_PASS',{
  mint:report.mint,pda:report.metadataAccount,bytes:tx.serialize().length,
  instructionCount:tx.instructions.length,balanceLamports:balance});
 const message=new TransactionMessage({
  payerKey:owner.publicKey,recentBlockhash:tx.recentBlockhash,instructions:tx.instructions
 }).compileToV0Message();
 const signed=new VersionedTransaction(message);
 signed.sign([owner,mint]);
 const sim=await conn.simulateTransaction(signed,{
  sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed',
  accounts:{addresses:[owner.publicKey.toBase58(),report.mint,pda.toBase58()],encoding:'base64'}
 });
 if(sim.value.err)throw Error('SIGNED_MAINNET_SIMULATION_FAILED_'+JSON.stringify(sim.value.err)+
  '_'+JSON.stringify((sim.value.logs||[]).slice(-6)));
 const ownerPost=sim.value.accounts?.[0]?.lamports;
 const debit=balance-ownerPost;
 if(!Number.isSafeInteger(ownerPost)||debit<0||debit>COST_CAP)
  throw Error('SIMULATED_OWNER_SOL_DEBIT_EXCEEDS_CAP_OR_UNAVAILABLE_'+debit);
 const simulatedMeta=sim.value.accounts?.[2];
 if(!simulatedMeta||simulatedMeta.owner!==METAPLEX_TOKEN_METADATA_PROGRAM.toBase58())
  throw Error('MAINNET_SIMULATION_METAPLEX_PDA_MISSING');
 const decoded=decodeFungibleMetadataAccount(Buffer.from(simulatedMeta.data[0],'base64'));
 if(decoded.name!==fields.name||decoded.symbol!==fields.symbol||decoded.uri!==fields.uri||
  !decoded.mint.equals(mint.publicKey)||!decoded.updateAuthority.equals(owner.publicKey))
  throw Error('SIMULATED_METAPLEX_METADATA_FIELDS_MISMATCH');
 note('SIGNED_SIMULATION_PASS',{
  computeUnits:sim.value.unitsConsumed,
  simulatedDebitLamports:debit,
  correctMintAndMetadata:true,noBroadcast:!live});
 if(!live){report.passed=true;note('NO_SEND_PREFLIGHT_PASS_READY_FOR_MANUAL_REAL_SOL_APPROVAL');return;}
 // The custody settlement journal retains the signed signature before RPC send.
 const sig=await submitCustodyTransfer(conn,tx,owner,[mint],{sessionId:SESSION});
 report.signatures.push(sig);
 note('JOURNALED_MAINNET_SUBMISSION',{signature:sig});
 const receipt=await finalize(conn,sig);
 note('FINALIZED',{signature:sig,...receipt});
 const mintState=await getMint(conn,mint.publicKey,'finalized',TOKEN_PROGRAM_ID);
 if(mintState.decimals!==9||mintState.supply!==rawSupply)
  throw Error('FINALIZED_MINT_SUPPLY_OR_DECIMALS_MISMATCH');
 const ata=getAssociatedTokenAddressSync(mint.publicKey,owner.publicKey);
 const ataState=await getAccount(conn,ata,'finalized',TOKEN_PROGRAM_ID);
 if(ataState.amount!==rawSupply)throw Error('ADMIN_ATA_TOKEN_SUPPLY_INCORRECT');
 const metadataPda=await verifyFungibleMetadataAccount(conn,mint.publicKey,owner.publicKey,fields);
 const after=await conn.getBalance(owner.publicKey,'finalized');
 if(balance-after>COST_CAP)throw Error('OWNER_DEBIT_EXCEEDED_TEST_CAP');
 report.passed=true;
 note('ALL_REAL_CLASSIC_SPL_METAPLEX_METADATA_VERIFIED',{
  mint:report.mint,metadataPda:metadataPda.toBase58(),signature:sig,
  finalSupply:mintState.supply.toString(),decimals:mintState.decimals,
  adminAta:ata.toBase58(),ownerSolDebitLamports:balance-after,
  noPoolNoJitoNoDex:true});
}
main().catch(e=>{
 note('STOPPED',{error:safe(e),recovery:'If any signature exists, reconcile it and its custody journal; never rerun the live job.'});
 process.exitCode=1;
});
