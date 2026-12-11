'use strict';
/**
 * Resume no trades. Recover only 0.00095 SOL remaining after a successful
 * real RAY CPMM buy, sell, collection and token account closure.
 *
 * --simulate: signs an exactly-zero-dust transfer and simulates, no broadcast.
 * --broadcast: first repeats signed simulation then calls the PRODUCTION
 * closeTokenAccountsAndSendBalance helper. Manual owner approval required.
 * Wallet source is reproducible from the existing protected QA owner backup.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const bs58=req('bs58');
const {Keypair,Connection,Transaction,SystemProgram,PublicKey}=req('@solana/web3.js');
const {readCustodyTokenInventory}=req('./custodyInventory');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const CHILD='595EPQo2rSaz4YdCTz9tV1L3dhqjjT8sBXXRtJEiukjw';
const MINT='4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LABEL='qa-singlewallet-custody-v2-2026-12-11';
const SESSION_ID='qa_closing_existing_funded_wallet_20261211_v1';
const HISTORY=[
 '3HxieD8RJTjhh8hdha3cVQbd9oYKehF1qZUQcVjiHWXJYVoFVPcVPEiev9CgCaK6RTaqmts7C4UndnxjxWYWBHnW',
 '4p3VvDnm5Ffvi3gtFHxswC5VyQ4MUVyrZFEsRYucoMTJRm7sifP28uVfDLbpDzRe7M6JRC6EU7GTcxRdSf5X2LyX',
 '3VH1fBH6GZwpWyfFugHWrfgRmbq1BfdvPnm4y3dWohgB6VDCT71BAUtGyFLtxCqozxuSi5U6oF2knaM3sU6K51no',
 '5q1tbHJtBxMikqFFYWEiJDz2Q3rCnu1gbwizR5LZC67fRwQLAaV4LpWNraZFm15JTzhEvnPBCQrwsDncBw18y7xG',
 '3e8DfLCH1XAZfSaX7rBJEHCYfbD6e15RPALhTdMWkr6hCddsksJr2KUbfFMWuQf5YLyFYbnNdwUJBNx3DDaW8UMt',
];
const PREVIOUS_UNKNOWN=[
 '3pZpCvY4uJGu8vZkfimrxWbc4BMbayrZjLKjnWPLFBWMGeTCfLtKiMLMZspWjDsFAFeK5QMd4oouqcnCsbb7KYWm',
 '3KMbKGX7EqzgzVGATmVJbHpEdXb6SAZokKc2HGVb13fxZDfckEjKFuxeMRwAcyUQDmXwB9BWGFes3gWHxwMvQmZn',
 '2qq6s8zxuUXSfEM3aFd4RuujrsEu9bj9f1SM9Tv777BrTNsavysuf69wk9yGNa2Ydyvs4KnsWttGeEb2qwNRAGQv',
];
const mode=process.argv[2],live=mode==='--broadcast';
if(!['--broadcast','--simulate'].includes(mode))throw Error('EXPLICIT_MODE_REQUIRED');
if(!/^https:\/\//.test(process.env.RPC_URL||''))throw Error('SECURE_RPC_REQUIRED');
if(live && (process.env.DRY_RUN!=='false' ||
  process.env.JITO_ENABLED!=='false' ||
  process.env.CUSTODY_QA_APPROVAL!=='RECOVER_ONLY_EXISTING_QA_WALLET'))
  throw Error('OWNER_APPROVAL_REQUIRED_NO_BROADCAST');
if(!live&&process.env.DRY_RUN!=='true')throw Error('SIMULATION_MUST_USE_DRY_RUN_TRUE');
const outdir=process.env.QA_CLOSE_OUTPUT_DIR;
if(!outdir||!path.isAbsolute(outdir))throw Error('QA_OUTPUT_DIR_REQUIRED');
fs.mkdirSync(outdir,{recursive:true,mode:0o700});
const results={mode,stage:'start',wallet:CHILD,owner:OWNER,
  expectedBalanceLamports:950000,requiredHistory:HISTORY};
function log(stage,details){
  results.stage=stage;Object.assign(results,details||{});
  fs.writeFileSync(path.join(outdir,'public-results.json'),JSON.stringify(results,null,2),{mode:0o600});
  console.log('QA_CLOSE_'+stage+' '+JSON.stringify(details||{}));
}
const scrub=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,400);
async function main(){
  const input=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null');
  delete process.env.QA_WALLET_BACKUP_JSON;
  if(!Array.isArray(input)||input.length!==64||input.some(x=>!Number.isInteger(x)||x<0||x>255))
    throw Error('UNAVAILABLE_QA_OWNER_SECRET');
  const ownerKey=Keypair.fromSecretKey(Uint8Array.from(input));input.fill(0);
  if(ownerKey.publicKey.toBase58()!==OWNER)throw Error('UNEXPECTED_QA_OWNER');
  const seed=crypto.createHmac('sha512',ownerKey.secretKey).update(LABEL).digest().subarray(0,32);
  const childKey=Keypair.fromSeed(seed);seed.fill(0);
  if(childKey.publicKey.toBase58()!==CHILD)throw Error('WRONG_CHILD_DERIVATION');
  const conn=new Connection(process.env.RPC_URL,{commitment:'confirmed'});
  if((await conn.getGenesisHash())!==GENESIS)throw Error('WRONG_MAINNET');
  if(!live){
    // A runtime error cannot accidentally turn simulation into a broadcast.
    conn.sendRawTransaction=()=>{throw Error('NO_BROADCAST_SIMULATION_MODE')};
    conn.sendTransaction=()=>{throw Error('NO_BROADCAST_SIMULATION_MODE')};
  }
  const pub=new PublicKey(CHILD);
  const [balance,inventory,history,statuses]=await Promise.all([
    conn.getBalance(pub,'finalized'),
    readCustodyTokenInventory(conn,pub),
    conn.getSignaturesForAddress(pub,{limit:12,commitment:'finalized'}),
    conn.getSignatureStatuses([...HISTORY,...PREVIOUS_UNKNOWN],{searchTransactionHistory:true}),
  ]);
  if(balance!==950000)throw Error('CHILD_BALANCE_CHANGED_NO_SEND '+balance);
  if(inventory.length!==0)throw Error('CHILD_TOKEN_ACCOUNT_NOT_EMPTY_NO_SEND');
  const found=new Set(history.map(x=>x.signature));
  if(found.size!==HISTORY.length || HISTORY.some(sig=>!found.has(sig)) ||
     history.some(x=>x.err))throw Error('CHILD_HISTORY_NOT_EXACT_MATCH_NO_SEND');
  if(statuses.value.length!==HISTORY.length+PREVIOUS_UNKNOWN.length ||
    statuses.value.slice(0,HISTORY.length).some(x=>!x||x.err||x.confirmationStatus!=='finalized')||
    statuses.value.slice(HISTORY.length).some(x=>x!==null))
    throw Error('PRIOR_RECEIPTS_NOT_RECONCILED_NO_SEND');
  log('RECONCILED',{balanceLamports:balance,tokenAccounts:0,finalizedHistory:history.length,
    expiredUnconfirmed:PREVIOUS_UNKNOWN.length});
  // Dynamically calculate the exact fee for a one-signer SOL transfer.
  const latest=await conn.getLatestBlockhash('confirmed');
  const probe=new Transaction({feePayer:pub,recentBlockhash:latest.blockhash})
    .add(SystemProgram.transfer({fromPubkey:pub,toPubkey:ownerKey.publicKey,lamports:1}));
  const feeResp=await conn.getFeeForMessage(probe.compileMessage(),'confirmed');
  const fee=feeResp.value;
  if(!Number.isSafeInteger(fee)||fee<=0||fee>200000||fee>=balance)
    throw Error('INVALID_EXACT_DRAIN_FEE_NO_SEND');
  const amount=balance-fee;
  const tx=new Transaction({feePayer:pub,recentBlockhash:latest.blockhash})
    .add(SystemProgram.transfer({
      fromPubkey:pub,toPubkey:ownerKey.publicKey,lamports:amount
    }));
  tx.sign(childKey);
  if(!tx.signature)throw Error('UNSIGNED_DRAIN_NO_SEND');
  const simulation=await fetch(process.env.RPC_URL,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:51,method:'simulateTransaction',params:[
      tx.serialize().toString('base64'),
      {encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed'}
    ]}),signal:AbortSignal.timeout(20000)
  });
  if(!simulation.ok)throw Error('SIMULATE_HTTP_'+simulation.status);
  const response=await simulation.json();
  if(response.error||response.result?.value?.err)
    throw Error('SIGNED_EXACT_DRAIN_SIM_REJECTED '+JSON.stringify(response.error||response.result.value.err).slice(0,260));
  log('SIGNED_SIMULATION_PASS',{feeLamports:fee,sendLamports:amount,
    expectedRemainingLamports:0,unitsConsumed:response.result.value.unitsConsumed});
  if(!live)return;
  // Final owner approval is checked at entry. Back up keys with the same
  // durable, encrypted session persistence used by the normal bot.
  const {swapConfig}=req('./swapConfig');
  process.env.SESSION_ENCRYPTION_KEY=crypto.createHmac('sha256',ownerKey.secretKey)
    .update('qa-recovery-close-v1-'+LABEL).digest('hex');
  process.env.SESSION_DIR=path.join(outdir,'sessions');
  process.env.CUSTODY_JOURNAL_DIR=path.join(outdir,'custody-journal');
  process.env.TRADE_JOURNAL_DIR=path.join(outdir,'trade-journal');
  process.env.BOT_SESSION_ID=SESSION_ID;
  // IMPORTANT swapConfig evaluates env at import. Reload it after env setup.
  swapConfig.SESSION_ENCRYPTION_KEY=process.env.SESSION_ENCRYPTION_KEY;
  swapConfig.SESSION_DIR=process.env.SESSION_DIR;
  if(swapConfig.DRY_RUN||swapConfig.JITO_ENABLED)throw Error('LIVE_CONFIG_UNSAFE');
  const Wallet=req('./wallet').default;
  const {saveSession}=req('./utility');
  const {closeTokenAccountsAndSendBalance}=req('./addedOptions');
  const {listCustodyJournal}=req('./custodyJournal');
  const bsOwner=Wallet.fromPrivateKey(bs58.encode(ownerKey.secretKey),0);
  const bsChild=Wallet.fromPrivateKey(bs58.encode(childKey.secretKey),1);
  const file=SESSION_ID+'_session.json';
  if(!await saveSession(bsOwner,[bsChild],process.env.SESSION_DIR,'LastSolRecovery',
    new Date().toISOString(),MINT,null,file))throw Error('RECOVERY_BACKUP_FAILED');
  const saved=JSON.parse(fs.readFileSync(path.join(process.env.SESSION_DIR,file),'utf8'));
  if(!saved.admin.privateKey.includes(':')||!saved.wallets[0].privateKey.includes(':'))
    throw Error('RECOVERY_BACKUP_NOT_ENCRYPTED');
  // If any balance/history has changed since the signed simulation,
  // fail closed, no funds move.
  if(await conn.getBalance(pub,'finalized')!==balance)throw Error('BALANCE_CHANGED_AFTER_SIM');
  if((await readCustodyTokenInventory(conn,pub)).length!==0)throw Error('TOKEN_ACCOUNT_CHANGED_AFTER_SIM');
  log('RECOVERY_READY',{encryptedBackup:true,childLamports:balance});
  await closeTokenAccountsAndSendBalance(bsOwner,[bsChild],MINT,conn);
  const custody=listCustodyJournal(SESSION_ID);
  if(custody.length!==1||custody[0].state!=='confirmed')
    throw Error('EXACTLY_ONE_CONFIRMED_CUSTODY_TRANSFER_REQUIRED');
  const signature=custody[0].signature;
  for(let i=0;i<30;i++){
    const status=await conn.getSignatureStatus(signature,{searchTransactionHistory:true});
    if(status.value?.err)throw Error('RECOVERY_ONCHAIN_FAILED '+JSON.stringify(status.value.err));
    if(status.value?.confirmationStatus==='finalized'){
      const finalBal=await conn.getBalance(pub,'finalized');
      const finalTokens=await readCustodyTokenInventory(conn,pub);
      if(finalBal!==0||finalTokens.length!==0)throw Error('FINAL_ZERO_BALANCE_NOT_VERIFIED');
      log('FINAL_SWEEP_PASS',{signature,feeLamports:fee,
        exactTransferLamports:amount,finalChildLamports:0,
        url:'https://solscan.io/tx/'+signature});
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,1200));
  }
  throw Error('FINAL_RECEIPT_UNCERTAIN_DO_NOT_RETRY '+signature);
}
main().catch(e=>{log('STOPPED',{error:scrub(e)});process.exitCode=1});
