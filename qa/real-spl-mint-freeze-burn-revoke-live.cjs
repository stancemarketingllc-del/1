'use strict';
/**
 * One-time MAINNET funded real SPL Token Classic acceptance:
 * create mint & ATA -> verify minted supply -> freeze & verify on chain
 * -> thaw & verify -> burn part & verify -> revoke both authorities & verify
 * -> burn remaining & verify -> close ATA, recover ATA rent.
 *
 * All 7 actual on-chain transactions are signed using existing QA owner key,
 * journaled BEFORE broadcast and verified as finalized. There is NO pool
 * deployment, no trade, no LP burn and no third-party account interaction.
 * DRY_RUN preflight never signs or submits.
 *
 * Never rerun live after any transaction was attempted. Inspect archived
 * custody journal and all receipts first; the mint is deterministic.
 */
const path=require('path'),fs=require('fs'),crypto=require('crypto');
const {createRequire}=require('module'),req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,SystemProgram,Transaction}=req('@solana/web3.js');
const {
  TOKEN_PROGRAM_ID,MINT_SIZE,AuthorityType,
  getMinimumBalanceForRentExemptMint,getAssociatedTokenAddressSync,
  createInitializeMintInstruction,createAssociatedTokenAccountInstruction,
  createMintToInstruction,createFreezeAccountInstruction,
  createThawAccountInstruction,createBurnCheckedInstruction,
  createSetAuthorityInstruction,createCloseAccountInstruction,
  getMint,getAccount
}=req('@solana/spl-token');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LABEL='qa-token-authority-real-mainnet-2026-12-11-v1';
const SESSION='qa_real_spl_token_authority_20261211_v1';
const APPROVAL='AUTHORIZE_REAL_SPL_TOKEN_AUTHORITY_TEST';
const INITIAL=1000000000n,BURN_FIRST=100000000n;
const mode=process.argv[2],live=mode==='--live';
if(!['--live','--preflight'].includes(mode))throw Error('MODE_MUST_BE_EXPLICIT');
if(live&&(
  process.env.TOKEN_AUTHORITY_LIVE_APPROVAL!==APPROVAL||
  process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
  process.env.GITHUB_RUN_ATTEMPT!=='1'||
  process.env.DRY_RUN!=='false' ||
  process.env.JITO_ENABLED!=='false'
))throw Error('LIVE_TOKEN_AUTHORITY_OWNER_APPROVAL_REQUIRED');
if(!live&&process.env.DRY_RUN!=='true')throw Error('SIMULATION_ONLY_PREFLIGHT_REQUIRED');
const rpc=process.env.RPC_URL,root=process.env.TOKEN_REAL_QA_DIR;
if(!rpc||!/^https:\/\//.test(rpc))throw Error('HTTPS_MAINNET_RPC_REQUIRED');
if(!root||!path.isAbsolute(root))throw Error('ABSOLUTE_PUBLIC_REPORT_DIR_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const report={mode:live?'LIVE_MAINNET':'READ_ONLY_PREFLIGHT',
 owner:OWNER,session:SESSION,tokenProgram:TOKEN_PROGRAM_ID.toBase58(),
 noPoolDeployment:true,noThirdPartyFreeze:true,
 sevenTransactionStages:['createMintAndATA','freezeOwnedATA','thawOwnedATA',
 'burn10Percent','revokeFreezeAndMintAuthorities','burnRemainder','closeEmptyATA'],
 stages:[],liveTransactionSignatures:[]};
const error=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,350);
function emit(stage,details={}){
 report.stages.push({stage,...details});
 fs.writeFileSync(path.join(root,'public-results.json'),JSON.stringify(report,null,2),{mode:0o600});
 console.log('REAL_SPL_AUTHORITY_QA_'+stage+' '+JSON.stringify(details));
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function readVerified(conn,mint,ata){
 const m=await getMint(conn,mint,'finalized',TOKEN_PROGRAM_ID);
 const a=await getAccount(conn,ata,'finalized',TOKEN_PROGRAM_ID);
 return {supply:m.supply,amount:a.amount,frozen:a.isFrozen,
   mintAuthority:m.mintAuthority?.toBase58()||null,
   freezeAuthority:m.freezeAuthority?.toBase58()||null,
   decimals:m.decimals};
}
async function receipt(conn,sig){
 for(let n=0;n<40;n++){
  const status=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  if(status.value?.err)throw Error('ONCHAIN_TRANSACTION_FAILED_'+sig+'_'+JSON.stringify(status.value.err));
  if(status.value?.confirmationStatus==='finalized'){
   const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(tx&&tx.meta&&!tx.meta.err)return {slot:tx.slot,networkFeeLamports:tx.meta.fee};
  }
  if(n<39)await sleep(1200);
 }
 throw Error('FINALIZATION_UNCERTAIN_DO_NOT_RERUN_'+sig);
}
async function run(){
 let saved;try{saved=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('INVALID_OWNER_BACKUP_JSON')};
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(saved)||saved.length!==64||
  saved.some(x=>!Number.isInteger(x)||x<0||x>255))throw Error('PROTECTED_OWNER_WALLET_MISSING');
 const admin=Keypair.fromSecretKey(Uint8Array.from(saved));saved.fill(0);
 if(admin.publicKey.toBase58()!==OWNER)throw Error('WRONG_QA_OWNER');
 const seed=crypto.createHmac('sha512',admin.secretKey).update(LABEL).digest().subarray(0,32);
 const mint=Keypair.fromSeed(seed);seed.fill(0);
 const ata=getAssociatedTokenAddressSync(mint.publicKey,admin.publicKey);
 report.tokenMint=mint.publicKey.toBase58();
 report.tokenAccount=ata.toBase58();
 const conn=new Connection(rpc,{commitment:'confirmed'});
 if(!live){
  for(const method of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
    conn[method]=()=>{throw Error('BROADCAST_FORBIDDEN_PREFLIGHT')};
 }
 const [genesis,balance,originalMint,originalATA,mintRent,ataRent]=await Promise.all([
  conn.getGenesisHash(),conn.getBalance(admin.publicKey,'finalized'),
  conn.getAccountInfo(mint.publicKey,'finalized'),
  conn.getAccountInfo(ata,'finalized'),
  getMinimumBalanceForRentExemptMint(conn),
  conn.getMinimumBalanceForRentExemption(165,'finalized')
 ]);
 if(genesis!==GENESIS)throw Error('NOT_MAINNET');
 if(originalMint||originalATA)throw Error('TEST_TOKEN_ALREADY_EXISTS_NO_REPEAT');
 if(balance<3000000)throw Error('UNDERFUNDED_OWNER_MINIMUM_0_003_SOL');
 emit('PREFLIGHT_PASS',{
  balanceLamports:balance,estimatedMintRentLamports:mintRent,
  estimatedATARecoverableRentLamports:ataRent,
  maxExpectedNetworkFeesLamports:140000,
  mintAddress:report.tokenMint,tokenAccount:report.tokenAccount,
  noBroadcast:!live,liveApproval:live,
  recovery:'All signatures are journaled before submission; do not rerun after partial work.'
 });
 if(!live)return;
 process.env.BOT_SESSION_ID=SESSION;
 process.env.SESSION_DIR=path.join(root,'session');
 process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
 process.env.TRADE_JOURNAL_DIR=path.join(root,'trade-journal');
 fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
 const {submitCustodyTransfer}=req('./custodySettlement');
 const {listCustodyJournal}=req('./custodyJournal');
 // The deterministic mint key is reproducible only from the existing
 // secret backup, which is never output, stored or uploaded here.
 async function send(label,tx,extra=[]){
  // A previous unknown journal blocks any further on-chain mutation.
  const entries=listCustodyJournal(SESSION);
  if(entries.some(x=>x.state!=='confirmed'))
   throw Error('UNRESOLVED_PRIOR_TX_NO_SUBMISSION');
  const sig=await submitCustodyTransfer(conn,tx,admin,extra,{sessionId:SESSION});
  report.liveTransactionSignatures.push({label,signature:sig});
  emit(label+'_CONFIRMED',{signature:sig});
  const final=await receipt(conn,sig);
  emit(label+'_FINALIZED',{signature:sig,...final});
  return sig;
 }
 // 1: Create real mint and own ATA and supply in one signed transaction.
 await send('CREATE_MINT_AND_ATA',new Transaction().add(
  SystemProgram.createAccount({
   fromPubkey:admin.publicKey,newAccountPubkey:mint.publicKey,
   lamports:mintRent,space:MINT_SIZE,programId:TOKEN_PROGRAM_ID
  }),
  createInitializeMintInstruction(mint.publicKey,6,admin.publicKey,admin.publicKey),
  createAssociatedTokenAccountInstruction(admin.publicKey,ata,admin.publicKey,mint.publicKey),
  createMintToInstruction(mint.publicKey,ata,admin.publicKey,INITIAL)
 ),[mint]);
 let current=await readVerified(conn,mint.publicKey,ata);
 if(current.supply!==INITIAL||current.amount!==INITIAL||current.frozen||
    current.decimals!==6||current.mintAuthority!==OWNER||current.freezeAuthority!==OWNER)
  throw Error('MINT_ONCHAIN_STATE_INVALID_AFTER_CREATE');
 emit('REAL_TOKEN_CREATED_VERIFIED',{mint:report.tokenMint,
  mintedUnits:current.amount.toString(),decimals:6,
  mintAuthority:current.mintAuthority,freezeAuthority:current.freezeAuthority});
 // 2: Freeze ONLY the ATA owned by this test's signer. Observe finalized state.
 await send('FREEZE_OWNED_ATA',new Transaction().add(
  createFreezeAccountInstruction(ata,mint.publicKey,admin.publicKey)
 ));
 current=await readVerified(conn,mint.publicKey,ata);
 if(!current.frozen||current.amount!==INITIAL)
  throw Error('OWNED_ATA_DID_NOT_FREEZE');
 emit('REAL_FREEZE_VERIFIED',{onChainFrozen:true});
 // 3: Thaw it before any burn or irrevocable authority revocation.
 await send('THAW_OWNED_ATA',new Transaction().add(
  createThawAccountInstruction(ata,mint.publicKey,admin.publicKey)
 ));
 current=await readVerified(conn,mint.publicKey,ata);
 if(current.frozen||current.amount!==INITIAL)
  throw Error('OWNED_ATA_DID_NOT_THAW');
 emit('REAL_THAW_VERIFIED',{onChainFrozen:false});
 // 4: Burn 10% (100 tokens) and check mint supply and token account.
 await send('BURN_10_PERCENT',new Transaction().add(
  createBurnCheckedInstruction(ata,mint.publicKey,admin.publicKey,BURN_FIRST,6)
 ));
 current=await readVerified(conn,mint.publicKey,ata);
 if(current.amount!==INITIAL-BURN_FIRST||current.supply!==INITIAL-BURN_FIRST)
  throw Error('TOKEN_BURN_ONCHAIN_BALANCE_MISMATCH');
 emit('REAL_BURN_VERIFIED',{burnedUnits:BURN_FIRST.toString(),
  remainingSupplyUnits:current.supply.toString()});
 // 5: Revoke both token authorities. Mint must be THAWED before freeze
 // authority is permanently removed; otherwise holders can remain stuck.
 if(current.frozen)throw Error('NEVER_REVOKE_WITH_FROZEN_ATA');
 await send('REVOKE_BOTH_AUTHORITIES',new Transaction().add(
  createSetAuthorityInstruction(mint.publicKey,admin.publicKey,AuthorityType.FreezeAccount,null),
  createSetAuthorityInstruction(mint.publicKey,admin.publicKey,AuthorityType.MintTokens,null)
 ));
 current=await readVerified(conn,mint.publicKey,ata);
 if(current.freezeAuthority!==null||current.mintAuthority!==null||current.frozen)
  throw Error('IRREVERSIBLE_AUTHORITIES_NOT_REVOKED');
 emit('REAL_AUTHORITY_REVOCATION_VERIFIED',{mintAuthority:null,freezeAuthority:null});
 // 6: Token holder may still burn own balance after mint authority revocation.
 await send('BURN_REMAINING_TEST_TOKENS',new Transaction().add(
  createBurnCheckedInstruction(ata,mint.publicKey,admin.publicKey,INITIAL-BURN_FIRST,6)
 ));
 current=await readVerified(conn,mint.publicKey,ata);
 if(current.supply!==0n||current.amount!==0n||current.frozen)
  throw Error('FINAL_TEST_SUPPLY_NOT_ZERO');
 emit('ALL_TEST_TOKENS_BURNED_VERIFIED',{remainingSupplyUnits:'0'});
 // 7: Close the empty owned ATA and reclaim its rent, leaving zero test tokens.
 await send('CLOSE_OWNED_EMPTY_ATA',new Transaction().add(
  createCloseAccountInstruction(ata,admin.publicKey,admin.publicKey)
 ));
 if(await conn.getAccountInfo(ata,'finalized'))
  throw Error('TEST_ATA_NOT_CLOSED_ONCHAIN');
 const mintInfo=await getMint(conn,mint.publicKey,'finalized',TOKEN_PROGRAM_ID);
 if(mintInfo.supply!==0n||mintInfo.mintAuthority!==null||mintInfo.freezeAuthority!==null)
  throw Error('FINAL_REVOKED_EMPTY_MINT_INCONSISTENT');
 report.completed=true;
 emit('SEVEN_REAL_MAINNET_STAGES_PASS',{
  mint:report.tokenMint,ataClosed:true,finalSupplyUnits:'0',
  mintAuthority:null,freezeAuthority:null,
  finalizedTxCount:report.liveTransactionSignatures.length,
  mintRentNotRefundableLamports:mintRent,
  noLiquidityPoolCreated:true
 });
}
run().catch(e=>{
 emit('STOPPED',{error:error(e),
  instruction:'If any chain stage occurred, inspect custody journal and signatures; NEVER rerun workflow.'});
 process.exitCode=1;
});
