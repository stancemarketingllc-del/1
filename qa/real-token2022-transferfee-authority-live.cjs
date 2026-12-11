'use strict';
/**
 * REAL TOKEN-2022 MAINNET QA — ONE USE ONLY, OWNER-APPROVED.
 *
 * Mint with TransferFeeConfig; mint to owner and create second owned ATA.
 * Freeze + verify, thaw + verify, transfer with 1.5% capped fee + verify,
 * withdraw withheld fee + verify, revoke four authorities + verify,
 * burn remaining minted tokens from both owned accounts, close both ATAs.
 *
 * NO liquidity pool, no swap, no Jito bundle, no third-party freezing.
 * The operator's existing QA wallet owns all involved accounts/authorities.
 * Each mutation is independently signed, fsync-journaled and finalized.
 * A failed/unknown receipt stops all further sends. NEVER rerun live.
 */
const path=require('path'),fs=require('fs'),crypto=require('crypto');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,SystemProgram,Transaction}=req('@solana/web3.js');
const {
  TOKEN_2022_PROGRAM_ID,ExtensionType,AuthorityType,
  getMintLen,getAccountLen,getAssociatedTokenAddressSync,
  createInitializeTransferFeeConfigInstruction,createInitializeMintInstruction,
  createAssociatedTokenAccountInstruction,createMintToInstruction,
  createFreezeAccountInstruction,createThawAccountInstruction,
  createTransferCheckedWithFeeInstruction,
  createWithdrawWithheldTokensFromAccountsInstruction,
  createSetAuthorityInstruction,createBurnCheckedInstruction,
  createCloseAccountInstruction,
  getMint,getAccount,getTransferFeeConfig,getTransferFeeAmount
}=req('@solana/spl-token');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT_LABEL='qa-token2022-transfer-fee-mint-2026-12-11-v1';
const RECIPIENT_LABEL='qa-token2022-fee-recipient-2026-12-11-v1';
const SESSION='qa_token2022_transfer_fee_mainnet_20261211_v1';
const APPROVAL='AUTHORIZE_REAL_TOKEN2022_TRANSFER_FEE_AND_AUTHORITIES';
const SUPPLY=1000000000n;         // 1000 tokens, 6 decimals
const TRANSFER=100000000n;       // 100 tokens
const BP=150;                    // 1.5%
const MAX_FEE=10000n;            // 0.01 token upper bound
const FEE=10000n;                // min(100 tokens * 1.5%, 0.01 token cap)
const rpc=process.env.RPC_URL,root=process.env.TOKEN2022_QA_OUT;
const mode=process.argv[2],live=mode==='--live';
if(!['--preflight','--live'].includes(mode))throw Error('EXPLICIT_QA_MODE_REQUIRED');
if(live&&(
 process.env.TOKEN2022_LIVE_APPROVAL!==APPROVAL||
 process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
 process.env.GITHUB_RUN_ATTEMPT!=='1'||
 process.env.DRY_RUN!=='false'||
 process.env.JITO_ENABLED!=='false'
))throw Error('REAL_MAINNET_TOKEN2022_AUTHORIZATION_REQUIRED');
if(!live && process.env.DRY_RUN!=='true')throw Error('PREFLIGHT_REQUIRES_DRY_RUN');
if(!/^https:\/\//.test(rpc||''))throw Error('HTTPS_SOLANA_RPC_REQUIRED');
if(!root||!path.isAbsolute(root))throw Error('TOKEN2022_ABSOLUTE_OUTPUT_PATH_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const report={
 mode:live?'REAL_MAINNET':'SIGNED_SIMULATION_NO_SEND',
 programId:TOKEN_2022_PROGRAM_ID.toBase58(),
 owner:OWNER,session:SESSION,
 irreversibleOperations:['mint_and_freeze_authority_revocation',
  'transfer_fee_config_and_withheld_withdraw_authority_revocation',
  'all_test_tokens_burned'],
 noPoolCreation:true,noMarketTrade:true,noExternalHolderAccounts:true,
 stages:[],signatures:[],passed:false
};
const sanitize=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,340);
function note(stage,details={}){
 report.stages.push({stage,...details});
 fs.writeFileSync(path.join(root,'public-results.json'),JSON.stringify(report,null,2),{mode:0o600});
 console.log('TOKEN2022_REAL_QA_'+stage+' '+JSON.stringify(details));
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function finalized(conn,sig){
 for(let n=0;n<36;n++){
  const st=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  if(st.value?.err)throw Error('TOKEN2022_TX_FAILED_'+sig+'_'+JSON.stringify(st.value.err));
  if(st.value?.confirmationStatus==='finalized'){
   const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(tx?.meta&&!tx.meta.err)return {signature:sig,slot:tx.slot,networkFeeLamports:tx.meta.fee};
  }
  if(n<35)await delay(1100);
 }
 throw Error('TOKEN2022_FINALIZED_RECEIPT_UNCERTAIN_NO_RERUN_'+sig);
}
async function account(conn,addr){
 return getAccount(conn,addr,'finalized',TOKEN_2022_PROGRAM_ID);
}
async function readMint(conn,mint){
 const info=await getMint(conn,mint,'finalized',TOKEN_2022_PROGRAM_ID);
 const fee=getTransferFeeConfig(info);
 if(!fee)throw Error('TOKEN2022_MISSING_TRANSFER_FEE_EXTENSION');
 return {info,fee};
}
function authorityEquals(value,expected){
 return value?.toBase58?.()===expected;
}
async function main(){
 const essential=[
 'getMintLen','getAccountLen','createInitializeTransferFeeConfigInstruction',
 'createTransferCheckedWithFeeInstruction',
 'createWithdrawWithheldTokensFromAccountsInstruction',
 'getTransferFeeConfig','getTransferFeeAmount'
 ];
 for(const name of essential){
  if(typeof req('@solana/spl-token')[name]!=='function')
   throw Error('TOKEN2022_SDK_FUNCTION_UNAVAILABLE_'+name);
 }
 if(ExtensionType.TransferFeeConfig===undefined||
    ExtensionType.TransferFeeAmount===undefined||
    ['TransferFeeConfig','WithheldWithdraw'].some(n=>AuthorityType[n]===undefined))
    throw Error('TOKEN2022_SDK_AUTHORITY_OR_EXTENSION_ENUM_MISSING');
 let raw;try{raw=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('OWNER_SECRET_MALFORMED')};
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(raw)||raw.length!==64||
    raw.some(x=>!Number.isInteger(x)||x<0||x>255))
   throw Error('QA_PROTECTED_OWNER_MISSING');
 const owner=Keypair.fromSecretKey(Uint8Array.from(raw));raw.fill(0);
 if(owner.publicKey.toBase58()!==OWNER)throw Error('OWNER_IDENTITY_MISMATCH');
 const mintSeed=crypto.createHmac('sha512',owner.secretKey).update(MINT_LABEL).digest().subarray(0,32);
 const childSeed=crypto.createHmac('sha512',owner.secretKey).update(RECIPIENT_LABEL).digest().subarray(0,32);
 const mint=Keypair.fromSeed(mintSeed),recipient=Keypair.fromSeed(childSeed);
 mintSeed.fill(0);childSeed.fill(0);
 const adminATA=getAssociatedTokenAddressSync(
    mint.publicKey,owner.publicKey,false,TOKEN_2022_PROGRAM_ID);
 const childATA=getAssociatedTokenAddressSync(
    mint.publicKey,recipient.publicKey,false,TOKEN_2022_PROGRAM_ID);
 report.mint=mint.publicKey.toBase58();
 report.ownerATA=adminATA.toBase58();
 report.recipientATA=childATA.toBase58();
 report.recipientOwner=recipient.publicKey.toBase58();
 const conn=new Connection(rpc,{commitment:'confirmed'});
 if(!live)for(const method of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
  conn[method]=()=>{throw Error('TOKEN2022_PREFLIGHT_NO_SEND_ALLOWED')};
 const mintLen=getMintLen([ExtensionType.TransferFeeConfig]);
 const tokenAccountLen=getAccountLen([ExtensionType.TransferFeeAmount]);
 const [genesis,ownerBalance,originalMint,originalATA,originalChildATA,
       mintRent,ataRent,tokenProgramInfo]=await Promise.all([
  conn.getGenesisHash(),
  conn.getBalance(owner.publicKey,'finalized'),
  conn.getAccountInfo(mint.publicKey,'finalized'),
  conn.getAccountInfo(adminATA,'finalized'),
  conn.getAccountInfo(childATA,'finalized'),
  conn.getMinimumBalanceForRentExemption(mintLen,'finalized'),
  conn.getMinimumBalanceForRentExemption(tokenAccountLen,'finalized'),
  conn.getAccountInfo(TOKEN_2022_PROGRAM_ID,'finalized')
 ]);
 if(genesis!==GENESIS)throw Error('WRONG_CHAIN_NOT_SOLANA_MAINNET');
 if(!tokenProgramInfo?.executable)throw Error('TOKEN2022_MAINNET_PROGRAM_NOT_EXECUTABLE');
 if(originalMint||originalATA||originalChildATA)
   throw Error('TOKEN2022_DETERMINISTIC_MINT_ALREADY_USED_NO_REPEAT');
 if(ownerBalance<15_000_000)
   throw Error('TOKEN2022_OWNER_LESS_THAN_0_015_SOL_NO_BROADCAST');
 const createTx=new Transaction().add(
   SystemProgram.createAccount({
    fromPubkey:owner.publicKey,newAccountPubkey:mint.publicKey,
    lamports:mintRent,space:mintLen,programId:TOKEN_2022_PROGRAM_ID,
   }),
   createInitializeTransferFeeConfigInstruction(
    mint.publicKey,owner.publicKey,owner.publicKey,BP,MAX_FEE,TOKEN_2022_PROGRAM_ID),
   createInitializeMintInstruction(
    mint.publicKey,6,owner.publicKey,owner.publicKey,TOKEN_2022_PROGRAM_ID),
   createAssociatedTokenAccountInstruction(
    owner.publicKey,adminATA,owner.publicKey,mint.publicKey,TOKEN_2022_PROGRAM_ID),
   createAssociatedTokenAccountInstruction(
    owner.publicKey,childATA,recipient.publicKey,mint.publicKey,TOKEN_2022_PROGRAM_ID),
   createMintToInstruction(
    mint.publicKey,adminATA,owner.publicKey,SUPPLY,[],TOKEN_2022_PROGRAM_ID)
 );
 const latest=await conn.getLatestBlockhash('finalized');
 createTx.feePayer=owner.publicKey;
 createTx.recentBlockhash=latest.blockhash;
 createTx.sign(owner,mint);
 const serialized=createTx.serialize();
 if(serialized.length>1232)throw Error('TOKEN2022_CREATE_TRANSACTION_TOO_LARGE');
 const res=await fetch(rpc,{
  method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({jsonrpc:'2.0',id:2022,method:'simulateTransaction',params:[
   Buffer.from(serialized).toString('base64'),
   {encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed'}
  ]}),signal:AbortSignal.timeout(23000)
 });
 if(!res.ok)throw Error('TOKEN2022_CREATE_SIM_HTTP_'+res.status);
 const j=await res.json();
 if(j.error||j.result?.value?.err)
  throw Error('TOKEN2022_CREATE_SIGNED_SIM_FAILED_'+
    JSON.stringify(j.error||j.result?.value?.err).slice(0,250));
 // Verify ALL extension instruction builders before the owner can authorize
 // real spending. In particular the withdrawal SDK signature is
 // (mint,destination,authority,signers,SOURCES,programId), not the reverse.
 const transferProbe=createTransferCheckedWithFeeInstruction(
  adminATA,mint.publicKey,childATA,owner.publicKey,
  TRANSFER,6,FEE,[],TOKEN_2022_PROGRAM_ID);
 const withdrawProbe=createWithdrawWithheldTokensFromAccountsInstruction(
  mint.publicKey,adminATA,owner.publicKey,[],[childATA],TOKEN_2022_PROGRAM_ID);
 const authorityProbes=[
  AuthorityType.MintTokens,AuthorityType.FreezeAccount,
  AuthorityType.TransferFeeConfig,AuthorityType.WithheldWithdraw,
 ].map(kind=>createSetAuthorityInstruction(
  mint.publicKey,owner.publicKey,kind,null,[],TOKEN_2022_PROGRAM_ID));
 for(const [name,ix] of [
   ['TRANSFER_WITH_FEE',transferProbe],['WITHDRAW_WITHHELD',withdrawProbe],
   ...authorityProbes.map((ix,i)=>['REVOKE_'+i,ix])
 ]){
  if(!ix.programId.equals(TOKEN_2022_PROGRAM_ID))
   throw Error('TOKEN2022_WRONG_INSTRUCTION_PROGRAM_'+name);
 }
 const withdrawalSources=withdrawProbe.keys.map(k=>k.pubkey.toBase58());
 if(!withdrawalSources.includes(childATA.toBase58())||
    !withdrawalSources.includes(adminATA.toBase58())||
    !withdrawalSources.includes(mint.publicKey.toBase58()))
  throw Error('TOKEN2022_FEE_WITHDRAWAL_MISSING_SOURCE_OR_DESTINATION');
 note('SIGNED_PREFLIGHT_PASS',{
  mint:report.mint,ownerATA:report.ownerATA,recipientATA:report.recipientATA,
  ownerBalanceLamports:ownerBalance,
  mintAccountRentLamports:mintRent,
  eachTokenAccountEstimatedRentLamports:ataRent,
  tokenAccountCount:2,extensionBuilderChecks:6,
  totalInitialRentApproxLamports:mintRent+2*ataRent,
  transferFeeBasisPoints:BP,maxTransferFeeRawUnits:MAX_FEE.toString(),
  signedCreateMintSimulationUnits:j.result.value.unitsConsumed,
  txBytes:serialized.length,noBroadcast:!live
 });
 if(!live)return;
 // Signed journals survive process failures within this run and artifacts
 // are uploaded even when a step fails. Derived mint/recipient keys remain
 // recoverable from the existing protected QA owner key and two public labels.
 process.env.BOT_SESSION_ID=SESSION;
 process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
 process.env.SESSION_DIR=path.join(root,'sessions');
 fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
 const {submitCustodyTransfer}=req('./custodySettlement');
 const {listCustodyJournal}=req('./custodyJournal');
 const send=async(label,tx,signers=[])=>{
  if(listCustodyJournal(SESSION).some(x=>x.state!=='confirmed'))
   throw Error('TOKEN2022_UNRESOLVED_CUSTODY_JOURNAL_NO_NEW_BROADCAST');
  // Every stage uses a fresh blockhash, signed once and journaled BEFORE send.
  const sig=await submitCustodyTransfer(conn,tx,owner,signers,{sessionId:SESSION});
  report.signatures.push({stage:label,signature:sig});
  note(label+'_SUBMITTED_AND_CONFIRMED',{signature:sig});
  const rcpt=await finalized(conn,sig);
  note(label+'_FINALIZED',rcpt);
  return rcpt;
 };
 const ensureOwners=async()=>{
  const [a,b]=await Promise.all([account(conn,adminATA),account(conn,childATA)]);
  if(!a.mint.equals(mint.publicKey)||!b.mint.equals(mint.publicKey)||
    !a.owner.equals(owner.publicKey)||!b.owner.equals(recipient.publicKey))
   throw Error('TOKEN2022_ACCOUNT_OWNERS_OR_MINT_WRONG');
  return {a,b};
 };
 // 1 — Real native Token-2022 mint with initialized transfer-fee extension.
 await send('CREATE_2022_MINT_AND_TWO_ATAS',createTx,[mint]);
 let m=await readMint(conn,mint.publicKey);
 let accts=await ensureOwners();
 if(m.info.decimals!==6||m.info.supply!==SUPPLY||
    !authorityEquals(m.info.mintAuthority,OWNER)||
    !authorityEquals(m.info.freezeAuthority,OWNER)||
    accts.a.amount!==SUPPLY||accts.b.amount!==0n||accts.a.isFrozen||accts.b.isFrozen)
  throw Error('TOKEN2022_MINT_INITIALIZED_STATE_INVALID');
 if(!authorityEquals(m.fee.transferFeeConfigAuthority,OWNER)||
    !authorityEquals(m.fee.withdrawWithheldAuthority,OWNER))
  throw Error('TOKEN2022_FEE_CONFIG_INITIAL_AUTHORITIES_WRONG');
 note('REAL_TOKEN2022_MINT_AND_FEE_EXTENSION_VERIFIED',{
  supplyRaw:SUPPLY.toString(),decimals:6,programId:TOKEN_2022_PROGRAM_ID.toBase58(),
  transferFeeBasisPoints:BP,maxFeeRaw:MAX_FEE.toString(),
  mintAuthority:OWNER,freezeAuthority:OWNER
 });
 // 2 — Freeze admin's ONLY owned ATA, not any third-party account.
 await send('FREEZE_OWN_ACCOUNT',new Transaction().add(
  createFreezeAccountInstruction(
   adminATA,mint.publicKey,owner.publicKey,[],TOKEN_2022_PROGRAM_ID)
 ));
 accts=await ensureOwners();
 if(!accts.a.isFrozen||accts.b.isFrozen)throw Error('TOKEN2022_FREEZE_STATE_NOT_FINALIZED');
 note('TOKEN2022_FROZEN_STATE_VERIFIED',{ownerFrozen:true,recipientFrozen:false});
 // 3 — Thaw same account before transfers/revocation.
 await send('THAW_OWN_ACCOUNT',new Transaction().add(
  createThawAccountInstruction(
   adminATA,mint.publicKey,owner.publicKey,[],TOKEN_2022_PROGRAM_ID)
 ));
 accts=await ensureOwners();
 if(accts.a.isFrozen)throw Error('TOKEN2022_THAW_NOT_FINALIZED');
 note('TOKEN2022_THAW_STATE_VERIFIED',{ownerFrozen:false});
 // 4 — Real fee-bearing 2022 transfer: a capped 1.5% fee is withheld
 // on destination's transfer-fee extension, not sent to a third party.
 await send('TRANSFER_WITH_CAPPED_FEE',new Transaction().add(
  createTransferCheckedWithFeeInstruction(
   adminATA,mint.publicKey,childATA,owner.publicKey,
   TRANSFER,6,FEE,[],TOKEN_2022_PROGRAM_ID)
 ));
 accts=await ensureOwners();
 const withheld=getTransferFeeAmount(accts.b);
 if(accts.a.amount!==SUPPLY-TRANSFER||
    accts.b.amount!==TRANSFER-FEE||
    !withheld||withheld.withheldAmount!==FEE)
  throw Error('TOKEN2022_TRANSFER_FEE_ONCHAIN_AMOUNTS_WRONG');
 note('REAL_TOKEN2022_TRANSFER_FEE_WITHHELD_VERIFIED',{
  transferUnits:TRANSFER.toString(),
  feeWithheldUnits:FEE.toString(),
  recipientUnits:accts.b.amount.toString(),
  ownerUnits:accts.a.amount.toString()
 });
 // 5 — Withdraw withheld fees to another owned account.
 await send('WITHDRAW_WITHHELD_TRANSFER_FEE',new Transaction().add(
  createWithdrawWithheldTokensFromAccountsInstruction(
   mint.publicKey,adminATA,owner.publicKey,[],[childATA],TOKEN_2022_PROGRAM_ID)
 ));
 accts=await ensureOwners();
 const afterFee=getTransferFeeAmount(accts.b);
 if(!afterFee||afterFee.withheldAmount!==0n||
    accts.b.amount!==TRANSFER-FEE||accts.a.amount!==SUPPLY-TRANSFER+FEE)
  throw Error('TOKEN2022_WITHHELD_FEE_NOT_RECOVERED');
 note('TRANSFER_FEE_RECOVERY_FINALIZED',{
  withheldAfter:'0',amountRecoveredUnits:FEE.toString(),
  ownerUnits:accts.a.amount.toString()
 });
 // 6 — Permanently revoke mint, freeze, fee-config and withheld-withdraw
 // authorities; verify all four NULL on the actual finalized mint.
 if(accts.a.isFrozen||accts.b.isFrozen)throw Error('FROZEN_ACCOUNTS_BLOCK_AUTHORITY_REVOCATION');
 await send('REVOKE_ALL_FOUR_AUTHORITIES',new Transaction().add(
  createSetAuthorityInstruction(
   mint.publicKey,owner.publicKey,AuthorityType.FreezeAccount,null,[],TOKEN_2022_PROGRAM_ID),
  createSetAuthorityInstruction(
   mint.publicKey,owner.publicKey,AuthorityType.MintTokens,null,[],TOKEN_2022_PROGRAM_ID),
  createSetAuthorityInstruction(
   mint.publicKey,owner.publicKey,AuthorityType.TransferFeeConfig,null,[],TOKEN_2022_PROGRAM_ID),
  createSetAuthorityInstruction(
   mint.publicKey,owner.publicKey,AuthorityType.WithheldWithdraw,null,[],TOKEN_2022_PROGRAM_ID)
 ));
 m=await readMint(conn,mint.publicKey);
 // Token-2022 fee authorities encode revoked as OptionalNonZeroPubkey(0):
 // the pinned SDK exposes the default SystemProgram public key rather
 // than null, unlike the base SPL mint's nullable authority fields.
 const revoked=x=>x===null||x===undefined||
   x.toBase58?.()==='11111111111111111111111111111111';
 if(![m.info.mintAuthority,m.info.freezeAuthority,
   m.fee.transferFeeConfigAuthority,
   m.fee.withdrawWithheldAuthority].every(revoked))
  throw Error('TOKEN2022_AUTHORITIES_NOT_ALL_REVOKED');
 note('REAL_TOKEN2022_FOUR_AUTHORITY_REVOKES_VERIFIED',{
  mintAuthority:null,freezeAuthority:null,feeConfigAuthority:null,
  withheldWithdrawAuthority:null
 });
 // 7 — Burn tokens belonging to the recipient (only its derived signer).
 accts=await ensureOwners();
 const recipientBurn=accts.b.amount;
 if(recipientBurn<=0n)throw Error('NO_RECEIVER_BALANCE_TO_BURN');
 await send('BURN_RECIPIENT_TOKENS',new Transaction().add(
  createBurnCheckedInstruction(
   childATA,mint.publicKey,recipient.publicKey,recipientBurn,6,[],TOKEN_2022_PROGRAM_ID)
 ),[recipient]);
 accts=await ensureOwners();
 if(accts.b.amount!==0n)throw Error('CHILD_TOKEN2022_BURN_NOT_COMPLETE');
 // 8 — Burn all remaining test tokens from admin.
 const ownerBurn=accts.a.amount;
 await send('BURN_OWNER_TOKENS',new Transaction().add(
  createBurnCheckedInstruction(
   adminATA,mint.publicKey,owner.publicKey,ownerBurn,6,[],TOKEN_2022_PROGRAM_ID)
 ));
 m=await readMint(conn,mint.publicKey);
 accts=await ensureOwners();
 if(m.info.supply!==0n||accts.a.amount!==0n||accts.b.amount!==0n)
  throw Error('TOKEN2022_FINAL_SUPPLY_NOT_ZERO');
 note('ALL_REAL_TOKEN2022_TEST_SUPPLY_BURNED',{finalMintSupply:'0'});
 // 9 — Close both token accounts, returning rent to admin.
 await send('CLOSE_BOTH_EMPTY_ATAS',new Transaction().add(
  createCloseAccountInstruction(
   childATA,owner.publicKey,recipient.publicKey,[],TOKEN_2022_PROGRAM_ID),
  createCloseAccountInstruction(
   adminATA,owner.publicKey,owner.publicKey,[],TOKEN_2022_PROGRAM_ID)
 ),[recipient]);
 const [closedAdmin,closedChild,finalMint]=await Promise.all([
  conn.getAccountInfo(adminATA,'finalized'),
  conn.getAccountInfo(childATA,'finalized'),
  readMint(conn,mint.publicKey),
 ]);
 if(closedAdmin!==null||closedChild!==null||finalMint.info.supply!==0n||
    ![finalMint.info.mintAuthority,finalMint.info.freezeAuthority,
      finalMint.fee.transferFeeConfigAuthority,
      finalMint.fee.withdrawWithheldAuthority].every(x=>x===null||x===undefined||
      x.toBase58?.()==='11111111111111111111111111111111'))
  throw Error('TOKEN2022_FINAL_ACCOUNT_CLEANUP_NOT_VERIFIED');
 report.passed=true;
 note('ALL_NINE_REAL_MAINNET_TOKEN2022_STAGES_PASS',{
  mint:report.mint,
  tokenProgram:TOKEN_2022_PROGRAM_ID.toBase58(),
  transferFeeWithheldAndRecovered:true,
  freezeAndThawVerified:true,
  allFourAuthoritiesIrreversiblyRevoked:true,
  supplyFinalRaw:'0',
  closedAdminATA:true,closedChildATA:true,
  finalTransactionCount:report.signatures.length,
  lockedMintRentLamports:mintRent,
  recoveredATAsRentApproxLamports:ataRent*2,
  raydiumPoolCreated:false
 });
}
main().catch(e=>{
 note('STOPPED',{
  error:sanitize(e),
  instruction:'If ANY live transaction was submitted, check archived journals and signed receipts; NEVER re-run this same QA.'
 });
 process.exitCode=1;
});
