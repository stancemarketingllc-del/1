'use strict';
/**
 * Existing TOKEN-2022 test-token CLEANUP ONLY.
 * After run 48790875742, six real transactions finalized including four
 * revoked authorities. The checker incorrectly expected fee-config authorities
 * to be JS null; SDK returned default PublicKey (OptionalNonZeroPubkey).
 * This recovery burns exact existing balances in both OWNED ATAs, closes them
 * and verifies final 0 supply, WITHOUT recreating mint or paying mint rent.
 * ONE manually approved live run ONLY; do not rerun on partial progress.
 */
const path=require('path'),fs=require('fs'),crypto=require('crypto');
const {createRequire}=require('module'),req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,Transaction}=req('@solana/web3.js');
const {
 TOKEN_2022_PROGRAM_ID,getMint,getAccount,getTransferFeeConfig,getTransferFeeAmount,
 getAssociatedTokenAddressSync,createBurnCheckedInstruction,createCloseAccountInstruction,
}=req('@solana/spl-token');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const MINT='2VKwx8tvGBYVLj4jzaqhUsPiqzMKkDmgSmDxcvqJ3hrd';
const ADM='BEKxTXEMP961MdKzbfjMQLwJspEo2mdTv2Br5vEUsR6n';
const RCV='5QEJc1vSShzjfxVNvHYwWc6pytj3NTKVLdF3oCgz5Xwg';
const MINT_LABEL='qa-token2022-transfer-fee-mint-2026-12-11-v1';
const RECIPIENT_LABEL='qa-token2022-fee-recipient-2026-12-11-v1';
const REVOCATION='3jwNbM5e1o4uNjZTPuoKmDgW2yABNKM1Jt48L3ab14rKxuE6Q4KgNqgfYGPPizRARVb7od6WSe1o1pYGaPZzf5E8';
const SESSION='qa_token2022_cleanup_after_6_finalized_20261211_v1';
const APPROVAL='RECOVER_EXISTING_TOKEN2022_TEST_MINT_ONLY';
const BEFORE_OWNER=900010000n,BEFORE_CHILD=99990000n,BEFORE_SUPPLY=1000000000n;
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const rpc=process.env.RPC_URL,root=process.env.TOKEN2022_RECOVER_OUT;
const mode=process.argv[2],live=mode==='--live';
if(!['--preflight','--live'].includes(mode))throw Error('EXPLICIT_RECOVERY_MODE_REQUIRED');
if(live&&(process.env.TOKEN2022_RECOVERY_APPROVAL!==APPROVAL||
 process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
 process.env.GITHUB_RUN_ATTEMPT!=='1'||
 process.env.DRY_RUN!=='false'||process.env.JITO_ENABLED!=='false'))
 throw Error('OWNER_APPROVAL_REQUIRED_FOR_EXISTING_MINT_RECOVERY');
if(!live&&process.env.DRY_RUN!=='true')throw Error('READ_ONLY_PREFLIGHT_REQUIRED');
if(!/^https:\/\//.test(rpc||''))throw Error('HTTPS_RPC_REQUIRED');
if(!root||!path.isAbsolute(root))throw Error('OUTPUT_DIR_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const report={mode:live?'LIVE_RECOVERY':'READ_ONLY_PREFLIGHT',
 mint:MINT,owner:OWNER,adminATA:ADM,recipientATA:RCV,
 priorRevocationSignature:REVOCATION,
 noNewMint:true,noPool:true,noTrades:true,
 stage:'start',verifiedStages:[],signatureReceipts:[],completed:false};
function log(stage,details={}){
 report.stage=stage;report.verifiedStages.push({stage,...details});
 fs.writeFileSync(path.join(root,'public-report.json'),JSON.stringify(report,null,2),{mode:0o600});
 console.log('TOKEN2022_RECOVER_'+stage+' '+JSON.stringify(details));
}
const scrub=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,320);
function revoked(p){return p===null||p===undefined||
 p.toBase58?.()==='11111111111111111111111111111111';}
const sleep=n=>new Promise(r=>setTimeout(r,n));
async function finalized(conn,sig){
 for(let i=0;i<40;i++){
  const st=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  if(st.value?.err)throw Error('TOKEN2022_RECOVER_CHAIN_REJECTED_'+sig+'_'+JSON.stringify(st.value.err));
  if(st.value?.confirmationStatus==='finalized'){
   const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(tx?.meta&&!tx.meta.err)return {signature:sig,slot:tx.slot,feeLamports:tx.meta.fee};
  }
  if(i<39)await sleep(1100);
 }
 throw Error('TOKEN2022_RECOVER_RECEIPT_UNKNOWN_DO_NOT_RERUN_'+sig);
}
async function state(conn,mint,adminATA,childATA){
 const [m,a,b]=await Promise.all([
  getMint(conn,mint,'finalized',TOKEN_2022_PROGRAM_ID),
  getAccount(conn,adminATA,'finalized',TOKEN_2022_PROGRAM_ID),
  getAccount(conn,childATA,'finalized',TOKEN_2022_PROGRAM_ID),
 ]);
 const f=getTransferFeeConfig(m),childFee=getTransferFeeAmount(b);
 if(!f||!childFee)throw Error('MISSING_EXPECTED_TOKEN2022_FEE_EXTENSION');
 if(![m.mintAuthority,m.freezeAuthority,
   f.transferFeeConfigAuthority,f.withdrawWithheldAuthority].every(revoked))
  throw Error('TEST_MINT_AUTHORITIES_NOT_FULLY_REVOKED');
 if(m.decimals!==6||a.isFrozen||b.isFrozen||
   childFee.withheldAmount!==0n||f.withheldAmount!==0n)
  throw Error('TOKEN2022_PENDING_FEES_OR_FROZEN_ACCOUNTS');
 if(!a.owner.toBase58()||!b.owner.toBase58())throw Error('TOKEN_ACCOUNT_INVALID_OWNER');
 return {m,a,b,f,childFee};
}
async function main(){
 let raw;try{raw=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('PROTECTED_OWNER_KEY_BAD_JSON')};
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(raw)||raw.length!==64||raw.some(x=>!Number.isInteger(x)||x<0||x>255))
  throw Error('PROTECTED_OWNER_KEY_MISSING');
 const owner=Keypair.fromSecretKey(Uint8Array.from(raw));raw.fill(0);
 if(owner.publicKey.toBase58()!==OWNER)throw Error('OWNER_PUBKEY_MISMATCH');
 const mintSeed=crypto.createHmac('sha512',owner.secretKey).update(MINT_LABEL).digest().subarray(0,32);
 const kidSeed=crypto.createHmac('sha512',owner.secretKey).update(RECIPIENT_LABEL).digest().subarray(0,32);
 const mint=Keypair.fromSeed(mintSeed),kid=Keypair.fromSeed(kidSeed);
 mintSeed.fill(0);kidSeed.fill(0);
 if(mint.publicKey.toBase58()!==MINT)throw Error('MINT_LABEL_DERIVATION_MISMATCH');
 const tokenProgram=TOKEN_2022_PROGRAM_ID;
 const adminATA=getAssociatedTokenAddressSync(mint.publicKey,owner.publicKey,false,tokenProgram);
 const kidATA=getAssociatedTokenAddressSync(mint.publicKey,kid.publicKey,false,tokenProgram);
 if(adminATA.toBase58()!==ADM||kidATA.toBase58()!==RCV)
  throw Error('DERIVED_OWNED_TOKEN_ACCOUNTS_NOT_EXPECTED');
 const conn=new Connection(rpc,{commitment:'confirmed'});
 if(!live)for(const method of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
  conn[method]=()=>{throw Error('READ_ONLY_RECOVERY_PREFLIGHT_NO_SEND')};
 if((await conn.getGenesisHash())!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
 const [revokeStatus,bal,current]=await Promise.all([
  conn.getSignatureStatus(REVOCATION,{searchTransactionHistory:true}),
  conn.getBalance(owner.publicKey,'finalized'),
  state(conn,mint.publicKey,adminATA,kidATA),
 ]);
 if(revokeStatus.value?.confirmationStatus!=='finalized'||revokeStatus.value?.err)
  throw Error('PRIOR_REVOCATION_NOT_FINALIZED');
 if(current.a.owner.toBase58()!==OWNER||
    current.b.owner.toBase58()!==kid.publicKey.toBase58())
  throw Error('TOKEN2022_ACCOUNT_OWNER_UNEXPECTED');
 if(current.m.supply!==BEFORE_SUPPLY||
  current.a.amount!==BEFORE_OWNER||current.b.amount!==BEFORE_CHILD)
  throw Error('RECOVERY_MINT_OR_ACCOUNT_BALANCES_CHANGED_STOP_NO_NEW_TX');
 if(bal<1000000)throw Error('OWNER_BALANCE_TOO_LOW_FOR_RECOVERY_FEES');
 const [adminRent,kidRent]=await Promise.all([
  conn.getBalance(adminATA,'finalized'),conn.getBalance(kidATA,'finalized')]);
 // A completed rent recovery should be net-positive for the main wallet.
 log('READ_ONLY_RECONCILED',{
  revokedAuthorities:4,priorRevokeSlot:revokeStatus.value.slot,
  balanceLamports:bal,ownerTokenUnits:current.a.amount.toString(),
  recipientTokenUnits:current.b.amount.toString(),
  testSupplyUnits:current.m.supply.toString(),
  tokenAccountsNotFrozen:true,withheldFeesRaw:'0',
  recoverableRentLamports:adminRent+kidRent,
  estimatedNetworkFeeBudgetLamports:50000,noBroadcast:!live
 });
 // Before accepting ANY live recovery spending, sign and simulate the
 // complete four-instruction burn+close sequence against current mainnet state.
 // This proves both authority signatures and Token-2022 extension closure
 // rules while leaving the actual test accounts untouched.
 const preview=new Transaction().add(
  createBurnCheckedInstruction(kidATA,mint.publicKey,kid.publicKey,
    BEFORE_CHILD,6,[],tokenProgram),
  createBurnCheckedInstruction(adminATA,mint.publicKey,owner.publicKey,
    BEFORE_OWNER,6,[],tokenProgram),
  createCloseAccountInstruction(kidATA,owner.publicKey,kid.publicKey,[],tokenProgram),
  createCloseAccountInstruction(adminATA,owner.publicKey,owner.publicKey,[],tokenProgram)
 );
 const block=await conn.getLatestBlockhash('finalized');
 preview.feePayer=owner.publicKey;
 preview.recentBlockhash=block.blockhash;
 preview.sign(owner,kid);
 const wire=preview.serialize();
 if(wire.length>1232)throw Error('TOKEN2022_RECOVERY_SIGNED_PREVIEW_TOO_LARGE');
 const simRes=await fetch(rpc,{
  method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({jsonrpc:'2.0',id:200,method:'simulateTransaction',params:[
   wire.toString('base64'),
   {encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,
    commitment:'confirmed'}
  ]}),signal:AbortSignal.timeout(22000)
 });
 if(!simRes.ok)throw Error('TOKEN2022_RECOVERY_SIGNED_SIM_HTTP_'+simRes.status);
 const sim=await simRes.json();
 if(sim.error||sim.result?.value?.err)
  throw Error('TOKEN2022_RECOVERY_SIGNED_SIM_FAILED_'+
    JSON.stringify(sim.error||sim.result?.value?.err).slice(0,260));
 log('FOUR_RECOVERY_INSTRUCTIONS_SIGNED_SIMULATION_PASS',{
  signerCount:preview.signatures.length,
  instructionCount:preview.instructions.length,
  wireBytes:wire.length,unitsConsumed:sim.result.value.unitsConsumed,
  noBroadcast:!live,realBalanceStillUnchanged:true
 });
 if(!live)return;
 process.env.BOT_SESSION_ID=SESSION;
 process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
 process.env.SESSION_DIR=path.join(root,'sessions');
 fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
 const {submitCustodyTransfer}=req('./custodySettlement');
 const {listCustodyJournal}=req('./custodyJournal');
 async function submit(label,transaction,additional=[]){
  if(listCustodyJournal(SESSION).some(x=>x.state!=='confirmed'))
   throw Error('PRIOR_CUSTODY_RECEIPT_UNCERTAIN_NO_NEW_SEND');
  const sig=await submitCustodyTransfer(conn,transaction,owner,additional,{sessionId:SESSION});
  const rcpt=await finalized(conn,sig);
  report.signatureReceipts.push({label,...rcpt});
  log(label+'_FINALIZED',rcpt);
  return rcpt;
 }
 // 1. Recipient burns exactly its OWN token balance.
 await submit('BURN_RECIPIENT_EXACT_UNITS',new Transaction().add(
  createBurnCheckedInstruction(kidATA,mint.publicKey,kid.publicKey,
    BEFORE_CHILD,6,[],tokenProgram)),[kid]);
 let after=await state(conn,mint.publicKey,adminATA,kidATA);
 if(after.b.amount!==0n||after.m.supply!==BEFORE_OWNER||
    after.a.amount!==BEFORE_OWNER)
  throw Error('RECIPIENT_BURN_STATE_MISMATCH_STOP');
 log('RECIPIENT_BURN_ACCOUNT_VERIFIED',{remainingChildUnits:'0',
   remainingSupplyUnits:after.m.supply.toString()});
 // 2. Admin burns exactly its OWN remaining token balance.
 await submit('BURN_ADMIN_EXACT_UNITS',new Transaction().add(
  createBurnCheckedInstruction(adminATA,mint.publicKey,owner.publicKey,
    BEFORE_OWNER,6,[],tokenProgram)));
 after=await state(conn,mint.publicKey,adminATA,kidATA);
 if(after.a.amount!==0n||after.b.amount!==0n||after.m.supply!==0n)
  throw Error('ADMIN_BURN_OR_SUPPLY_STATE_MISMATCH_STOP');
 log('ZERO_TOKEN2022_SUPPLY_VERIFIED',{mintSupplyRaw:'0'});
 // 3. Close only the two EMPTY owned ATAs, reclaiming rent to admin.
 await submit('CLOSE_BOTH_OWNED_EMPTY_ATAS',new Transaction().add(
  createCloseAccountInstruction(kidATA,owner.publicKey,kid.publicKey,[],tokenProgram),
  createCloseAccountInstruction(adminATA,owner.publicKey,owner.publicKey,[],tokenProgram)
 ),[kid]);
 const [a,b,m]=await Promise.all([
  conn.getAccountInfo(adminATA,'finalized'),
  conn.getAccountInfo(kidATA,'finalized'),
  getMint(conn,mint.publicKey,'finalized',tokenProgram)
 ]);
 if(a||b||m.supply!==0n)throw Error('RECOVERY_FINAL_ZERO_CLEANUP_NOT_VERIFIED');
 const cfg=getTransferFeeConfig(m);
 if(!cfg||![m.mintAuthority,m.freezeAuthority,
   cfg.transferFeeConfigAuthority,cfg.withdrawWithheldAuthority].every(revoked))
  throw Error('RECOVERY_FINAL_AUTHORITY_STATE_CHANGED');
 report.completed=true;
 log('THREE_REAL_MAINNET_RECOVERY_STAGES_PASS',{
  mint:MINT,allFourAuthoritiesRevoked:true,
  supplyRaw:'0',bothOwnedATAsClosed:true,
  submittedAndFinalizedTransactions:report.signatureReceipts.length,
  reclaimableATARentLamports:adminRent+kidRent,
  noNewMint:true,noPool:true
 });
}
main().catch(e=>{
 log('STOPPED',{error:scrub(e),
  warning:'If any transaction was submitted, reconcile the signed receipt journal; never rerun the same live workflow.'});
 process.exitCode=1;
});
