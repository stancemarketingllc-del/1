'use strict';
/**
 * Manually approved, real mainnet consolidation of only inventoried wallets
 * with keypairs already stored as GitHub ENV secrets. Recipient is ALWAYS
 * the public key DERIVED FROM the ADMIN_WALLET_PRIVATE_KEY signer. Never
 * accepts a destination wallet from an untrusted address argument.
 *
 * Sends are delegated to the pinned production bot custody implementation:
 * closeTokenAccountsAndSendBalance() -> signed custody journal.
 */
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createRequire}=require('node:module');
const {signerInventory}=require('./admin-sweep-key-utils.cjs');
const {Connection,Keypair}=createRequire(path.resolve('bot/src/package.json'))('@solana/web3.js');
const requireBot=createRequire(path.resolve('bot/src/package.json'));
const bs58=requireBot('bs58');
const {getAssociatedTokenAddressSync}=requireBot('@solana/spl-token');
const known=JSON.parse(fs.readFileSync(path.join(__dirname,'consolidation-wallet-public-inventory.json'),'utf8'));
const allow=new Map(known.addresses.map(x=>[x.address,x]));
const active=new Set(known.requiredActivePublicKeys);
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const mode=process.env.SWEEP_LIVE_APPROVAL;
const approvalModes=['RECOVER_AVAILABLE_VERIFIED_WALLETS','RECOVER_ALL_27_VERIFIED_WALLETS'];
const outdir=process.env.SWEEP_EVIDENCE_DIR||path.join(process.cwd(),'sweep-evidence');
fs.mkdirSync(outdir,{recursive:true,mode:0o700});
let journalStatus='not_started',phase='initial',adminAddress=null,sourceAddresses=[],verified=[],transfersStarted=false;
function safe(e){return String(e?.message||e).replace(/https?:\/\/[^\s"<>]+/gi,'[RPC URL]').slice(0,1100)}
function write(obj){
 const report={schemaVersion:1,at:new Date().toISOString(),runId:process.env.GITHUB_RUN_ID||null,
  approvalMode:mode,adminWallet:adminAddress,sourceAddresses,phase,journalStatus,completedWallets:verified,
  ...obj,privateKeysStored:false};
 fs.writeFileSync(path.join(outdir,'public-recovery-result.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
}
async function main(){
 if(process.argv.length!==3||process.argv[2]!=='--live'||
    process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
    process.env.GITHUB_RUN_ATTEMPT!=='1'||
    process.env.DRY_RUN!=='false'||process.env.JITO_ENABLED!=='false'||
    !approvalModes.includes(mode)||
    !/^https:\/\//.test(process.env.RPC_URL||''))
  throw Error('LIVE_RECOVERY_MANUAL_APPROVAL_REQUIRED');
 const expected=process.env.CONFIRM_ADMIN_PUBLIC_ADDRESS;
 if(!expected||!(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(expected)))
  throw Error('CONFIRM_ADMIN_PUBLIC_ADDRESS_REQUIRED');
 const maximumSol=Number(process.env.MAX_ADMIN_RENT_AND_FEES_SOL);
 if(![0.05,0.15,0.30,0.50].includes(maximumSol))
  throw Error('APPROVED_FEE_BUDGET_NOT_RECOGNIZED');
 const secrets=signerInventory();
 if(!secrets.admin)throw Error('QA_WALLET_BACKUP_JSON_SESSION_ADMIN_MISSING_IN_ENV');
 const admin=Keypair.fromSecretKey(Uint8Array.from(secrets.admin.secret));
 adminAddress=admin.publicKey.toBase58();
 if(adminAddress!==expected)throw Error('ADMIN_SIGNER_DOES_NOT_MATCH_TYPED_DESTINATION_NO_SEND');
 if(adminAddress!=='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb')
  throw Error('ADMIN_MUST_BE_SESSION_QA_WALLET_NO_SEND');
 if(!secrets.sources.length)throw Error('NO_SOURCE_WALLETS_IN_ENV');
 const unexpected=secrets.sources.filter(x=>!allow.has(x.address)||
  ['exclude_platform_fee_wallet','2026_external_sign_receiver'].includes(allow.get(x.address)?.group));
 if(unexpected.length)throw Error('SECRET_WALLET_NOT_IN_PUBLIC_AUDIT_ALLOWLIST_NO_SEND');
 if(secrets.sources.some(x=>x.address===adminAddress))
  throw Error('SOURCE_MUST_NOT_EQUAL_ADMIN');
 const provided=new Set(secrets.sources.map(x=>x.address));
 const missing=known.requiredActivePublicKeys.filter(x=>x!==adminAddress&&!provided.has(x));
 if(mode==='RECOVER_ALL_27_VERIFIED_WALLETS'&&missing.length)
  throw Error('ALL_MODE_REQUIRES_ALL_27_KEYS;MISSING_PUBLIC_ADDRESSES='+missing.join(','));
 sourceAddresses=secrets.sources.map(x=>x.address).sort();
 phase='read_only_owner_precheck';
 const conn=new Connection(process.env.RPC_URL,{commitment:'confirmed'});
 if((await conn.getGenesisHash())!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
 const adminBefore=await conn.getBalance(admin.publicKey,'finalized');
 if(adminBefore<30_000_000)throw Error('ADMIN_NEEDS_0_03_SOL_BEFORE_RECOVERY_FEES');
 const {readCustodyTokenInventory}=requireBot('./custodyInventory');
 const liveSources=[],mints=new Map();
 let totalTokenAccounts=0,totalTransfers=0;
 for(const s of secrets.sources){
  const kp=Keypair.fromSecretKey(Uint8Array.from(s.secret));
  const sourceBalance=await conn.getBalance(kp.publicKey,'confirmed');
  const inventory=await readCustodyTokenInventory(conn,kp.publicKey);
  if(sourceBalance===0&&inventory.length===0)continue;
  liveSources.push({keypair:kp,secretSource:s.name,address:s.address,sol:sourceBalance,
    tokenAccounts:inventory.length,nonzero:inventory.filter(x=>x.amount>0n).length});
  totalTokenAccounts+=inventory.length;
  for(const token of inventory){
   if(token.isFrozen&&token.amount>0n)
    throw Error('FROZEN_SOURCE_TOKEN_REQUIRES_MANUAL_RECOVERY_'+s.address);
   if(token.amount>0n){
    totalTransfers++;
    const key=token.mint.toBase58()+'|'+token.programId.toBase58();
    if(!mints.has(key))mints.set(key,{mint:token.mint,program:token.programId});
   }
  }
 }
 if(!liveSources.length)throw Error('ALL_PROVIDED_SOURCE_WALLETS_ARE_ALREADY_EMPTY');
 const newAtas=[];
 for(const x of mints.values()){
  const dest=getAssociatedTokenAddressSync(x.mint,admin.publicKey,false,x.program);
  const account=await conn.getAccountInfo(dest,'confirmed');
  if(account){
   if(!account.owner.equals(x.program))throw Error('ADMIN_ATA_WRONG_PROGRAM');
  }else newAtas.push(dest.toBase58());
 }
 // Conservative spending bound: 0.004 SOL per NEW admin ATA covers rent
 // for common SPL/Token-2022 layouts, + 20k lamports per transaction.
 // We also enforce the admin reserve BEFORE any funded action.
 const boundLamports=newAtas.length*4_000_000+
  (totalTransfers+totalTokenAccounts+newAtas.length+liveSources.length)*20_000;
 const budgetLamports=Math.round(maximumSol*1e9);
 if(boundLamports>budgetLamports)
  throw Error('ESTIMATED_ADMIN_RENT_AND_TX_COST_EXCEEDS_USER_CAP_NO_SEND');
 if(adminBefore<boundLamports+15_000_000)
  throw Error('ADMIN_WALLET_BALANCE_TOO_LOW_FOR_WORST_CASE_RENT_BUDGET_NO_SEND');
 phase='approved_to_broadcast';
 const plan={sources:liveSources.map(x=>({address:x.address,lamports:x.sol,
    tokens:x.tokenAccounts,nonzeroTokens:x.nonzero})),
   missingPreviouslyActiveSigners:missing,estimatedTransactionsUpperBound:totalTransfers+totalTokenAccounts+newAtas.length+liveSources.length,
   newAdminAtaCount:newAtas.length,estimatedConservativeFeeAndRentCapLamports:boundLamports,
   userApprovedMaximumLamports:budgetLamports,startingAdminLamports:adminBefore,
   expectedAdminAddress:expected};
 write({plan,sendStarted:false});
 console.log('SWEEP_LIVE_LOCKED_PLAN '+JSON.stringify(plan));
 // Every source can only be sent to the admin derived from its PRIVATE
 // GitHub ENV signing key. No new destination addresses are accepted.
 process.env.SESSION_DIR=path.join(outdir,'sessions');
 process.env.CUSTODY_JOURNAL_DIR=path.join(outdir,'custody-journal');
 process.env.BOT_SESSION_ID='admin_sweep_'+process.env.GITHUB_RUN_ID;
 process.env.SESSION_ENCRYPTION_KEY=crypto.createHash('sha256').update(admin.secretKey).update('admin-sweep-journal-key').digest('hex');
 const Wallet=requireBot('./wallet').default;
 const {swapConfig}=requireBot('./swapConfig');
 if(swapConfig.DRY_RUN||swapConfig.JITO_ENABLED||
  swapConfig.SESSION_DIR!==process.env.SESSION_DIR)
  throw Error('UNSAFE_PRODUCTION_CUSTODY_CONFIG');
 const {closeTokenAccountsAndSendBalance}=requireBot('./addedOptions');
 const {listCustodyJournal}=requireBot('./custodyJournal');
 const adminW=Wallet.fromPrivateKey(bs58.encode(admin.secretKey),0);
 const sourcesW=liveSources.map((s,i)=>Wallet.fromPrivateKey(bs58.encode(s.keypair.secretKey),i+1));
 phase='real_custody_send_in_progress';
 transfersStarted=true;
 write({plan,sendStarted:true});
 // WARNING: production helper explicitly forbids token burns and will not
 // drain SOL until source tokens are transferred and accounts closed.
 await closeTokenAccountsAndSendBalance(adminW,sourcesW,
  'So11111111111111111111111111111111111111112',conn);
 phase='post_sweep_verification';
 for(const s of liveSources){
  const remaining=await conn.getBalance(s.keypair.publicKey,'confirmed');
  const tokens=await readCustodyTokenInventory(conn,s.keypair.publicKey);
  if(tokens.length>0||remaining>10_000)throw Error('RESIDUAL_CUSTODY_NOT_SETTLED_'+s.address);
  verified.push({wallet:s.address,remainingLamports:remaining,openTokenAccounts:tokens.length});
  write({plan,sendStarted:true});
 }
 const journal=listCustodyJournal(process.env.BOT_SESSION_ID);
 journalStatus=journal.some(x=>x.state!=='confirmed')?'unresolved':'confirmed';
 const adminAfter=await conn.getBalance(admin.publicKey,'finalized');
 if(journalStatus!=='confirmed')throw Error('CUSTODY_JOURNAL_UNRESOLVED_MANUAL_RECONCILIATION');
 phase='verified_complete';
 write({plan,sendStarted:true,adminAfterLamports:adminAfter,
  signatures:journal.map(x=>({signature:x.signature,state:x.state,payer:x.payer})),
  readyForTwoLaps:adminAfter>=40_000_000,
  completeHistoricalConsolidation:missing.length===0,
  incompleteDueToMissingKeys:missing.length>0});
 console.log('ADMIN_SWEEP_LIVE_RECOVERY_SUCCESS '+JSON.stringify({
  admin:adminAddress,sourceWalletsRecovered:verified.length,
  adminAfterLamports:adminAfter,remainingUncoveredKeys:missing.length,
  verifiedJournalReceipts:journal.length,readyForTwoLaps:adminAfter>=40_000_000,
  allHistoricSourceKeysPresent:missing.length===0}));
}
main().catch(e=>{
 phase='stopped_for_review';
 write({error:safe(e),sendMayHaveStarted:transfersStarted});
 console.error('ADMIN_SWEEP_STOPPED '+safe(e));
 console.error('DO_NOT_RERUN_UNTIL_CUSTODY_JOURNALS_AND_ONCHAIN_RECEIPTS_RECONCILED');
 process.exitCode=1;
});
