'use strict';
/**
 * One-time mainnet custody validation using the bot's ACTUAL submitCustodyTransfer
 * and custodyJournal modules. The key handoff is X25519 + HKDF + AES256-GCM:
 * no plaintext wallet secrets enter git, CI logs, action inputs or artifacts.
 * The runner retains its ephemeral X25519 private key only in RAM.
 */
const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const sourceAddress='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const receiverAddress='5p5xq2ziGg5LvXowe22WMSL8FC5LsB24xhexGdFqtR7t';
const lamportsToTest=5_000_000;
const repo=process.env.GITHUB_REPOSITORY,token=process.env.GITHUB_TOKEN,runId=process.env.GITHUB_RUN_ID;
if(!repo||!token||!runId)throw Error('QA_REQUIRES_GITHUB_ACTIONS_ENVIRONMENT');
const prefix='.qa/secure-live-run/'+runId;
const nonce=crypto.randomBytes(24).toString('hex');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function github(pathname,method='GET',body){
 const abort=new AbortController(),timeout=setTimeout(()=>abort.abort(),9000);
 try{
  const response=await fetch('https://api.github.com/repos/'+repo+'/contents/'+pathname+
   (method==='GET'?'?ref=main&t='+Date.now():''),{
   method,headers:{accept:'application/vnd.github+json',authorization:'Bearer '+token,
    'x-github-api-version':'2022-11-28','content-type':'application/json'},
   body:body?JSON.stringify(body):undefined,signal:abort.signal
  });
  if(method==='GET'&&response.status===404)return null;
  if(!response.ok)throw Error('GITHUB_'+method+'_'+response.status+'_'+(await response.text()).slice(0,100));
  return response.json();
 }finally{clearTimeout(timeout);}
}
async function publish(file,obj){
 const content=Buffer.from(JSON.stringify(obj,null,2)+'\n').toString('base64');
 for(let i=0;i<4;i++){
  try{
   await github(file,'PUT',{message:'Secure Solana QA receipt '+runId+' '+file.split('/').at(-1),
    content,branch:'main'});
   console.log('QA_AUDIT_WRITTEN '+file);return;
  }catch(e){
   if(await github(file).catch(()=>null)){console.log('QA_AUDIT_ALREADY_WRITTEN '+file);return;}
   if(i===3)throw e;await sleep(550*(i+1));
  }
 }
}
async function receive(request){
 const file=prefix+'/encrypted-signer-payload.json';
 const deadline=Date.now()+180000;
 while(Date.now()<deadline){
  const item=await github(file).catch(()=>null);
  if(item?.content){
   const envelope=JSON.parse(Buffer.from(item.content.replace(/\n/g,''),'base64').toString('utf8'));
   if(envelope.runId!==runId||envelope.nonce!==nonce)throw Error('ENVELOPE_IDENTITY_MISMATCH');
   return envelope;
  }
  await sleep(1100);
 }
 throw Error('QA_SECURE_SIGNER_HANDOFF_TIMEOUT');
}
function decrypt(envelope,privateKey){
 const peer=crypto.createPublicKey({key:Buffer.from(envelope.senderPublicKeyDerBase64,'base64'),format:'der',type:'spki'});
 const shared=crypto.diffieHellman({privateKey,publicKey:peer});
 const key=Buffer.from(crypto.hkdfSync('sha256',shared,Buffer.from(nonce,'hex'),
  Buffer.from('solana-custody-qa-v2'),32));
 const iv=Buffer.from(envelope.ivBase64,'base64');
 const ciphertext=Buffer.from(envelope.ciphertextBase64,'base64');
 if(iv.length!==12||ciphertext.length<17)throw Error('ENVELOPE_FORMAT_INVALID');
 const authTag=ciphertext.subarray(ciphertext.length-16);
 const decipher=crypto.createDecipheriv('aes-256-gcm',key,iv);
 decipher.setAAD(Buffer.from(runId+':'+nonce));
 decipher.setAuthTag(authTag);
 const plaintext=Buffer.concat([decipher.update(ciphertext.subarray(0,-16)),decipher.final()]);
 key.fill(0);shared.fill(0);
 const obj=JSON.parse(plaintext.toString('utf8'));plaintext.fill(0);
 if(!Array.isArray(obj.sourceSecret)||!Array.isArray(obj.receiverSecret)||
  obj.sourceSecret.length!==64||obj.receiverSecret.length!==64 ||
  obj.sourceAddress!==sourceAddress||obj.receiverAddress!==receiverAddress||
  obj.maxTransferLamports!==lamportsToTest)throw Error('ENVELOPE_APPROVAL_INVALID');
 return obj;
}
async function retryRead(fn,label){
 let last;
 for(let i=0;i<5;i++){
  try{return await fn();}
  catch(e){last=e;console.log('QA_READ_RETRY '+label+' '+i+' '+String(e.message).slice(0,100));await sleep(400*(i+1));}
 }
 throw Error('QA_READ_UNAVAILABLE '+label+' '+String(last?.message).slice(0,100));
}
async function run(){
 if(await github(prefix+'/key-request.json'))throw Error('QA_SECURE_RUN_ALREADY_STARTED');
 const {privateKey,publicKey}=crypto.generateKeyPairSync('x25519');
 await publish(prefix+'/key-request.json',{
  runId,nonce,algorithm:'X25519-HKDF-SHA256-AES256GCM',
  runnerPublicKeyDerBase64:publicKey.export({format:'der',type:'spki'}).toString('base64'),
  sourceAddress,receiverAddress,maxTransferLamports:lamportsToTest,
  note:'Never publish unencrypted key material; encrypted ciphertext only.'
 });
 const envelope=await receive({runId,nonce});
 const obj=decrypt(envelope,privateKey);
 // Initialize bot's original TypeScript modules ONLY after encrypted handoff.
 const root=process.cwd();
 process.env.TS_NODE_PROJECT=path.join(root,'bot/src/tsconfig.json');
 process.env.TS_NODE_TRANSPILE_ONLY='true';
 process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal-'+runId);
 process.env.BOT_SESSION_ID='secure-qa-'+runId;
 require(path.join(root,'bot/src/node_modules/ts-node/register'));
 const {Keypair,Connection,Transaction,SystemProgram}=require(path.join(root,'bot/src/node_modules/@solana/web3.js'));
 const {submitCustodyTransfer}=require(path.join(root,'bot/src/custodySettlement.ts'));
 const {listCustodyJournal}=require(path.join(root,'bot/src/custodyJournal.ts'));
 const sourceBytes=Buffer.from(obj.sourceSecret);
 const receiverBytes=Buffer.from(obj.receiverSecret);
 obj.sourceSecret.fill(0);obj.receiverSecret.fill(0);
 const source=Keypair.fromSecretKey(sourceBytes),receiver=Keypair.fromSecretKey(receiverBytes);
 sourceBytes.fill(0);receiverBytes.fill(0);
 if(source.publicKey.toBase58()!==sourceAddress||receiver.publicKey.toBase58()!==receiverAddress)
  throw Error('DECRYPTED_SECRET_DOES_NOT_MATCH_APPROVED_ADDRESSES');
 // Use the production settlement module. It persists signature identity before broadcast.
 const connection=new Connection('https://api.mainnet-beta.solana.com',{commitment:'confirmed'});
 const getBalance=async pub=>retryRead(()=>connection.getBalance(pub,'finalized'),'getBalance');
 const finalized=async signature=>{
  const deadline=Date.now()+105000;
  while(Date.now()<deadline){
   try{
    const item=(await connection.getSignatureStatuses([signature],{searchTransactionHistory:true})).value[0];
    if(item?.err)throw Error('ONCHAIN_TRANSACTION_FAILED '+JSON.stringify(item.err));
    if(item?.confirmationStatus==='finalized')return item.slot;
   }catch(e){if(String(e.message).startsWith('ONCHAIN_TRANSACTION_FAILED'))throw e;}
   await sleep(1200);
  }
  throw Error('UNVERIFIED_FINALITY_DO_NOT_REPEAT_SEND '+signature);
 };
 const amount=lamportsToTest;
 const sourceBefore=await getBalance(source.publicKey),receiverBefore=await getBalance(receiver.publicKey);
 if(sourceBefore<20_000_000||receiverBefore!==0)throw Error('BALANCE_PREFLIGHT_FAILED');
 const one=new Transaction().add(SystemProgram.transfer({
  fromPubkey:source.publicKey,toPubkey:receiver.publicKey,lamports:amount
 }));
 console.log('QA_PRODUCTION_MODULE_SENDING_STAGE_1 amount='+amount);
 const firstSig=await submitCustodyTransfer(connection,one,source,[],{
  sessionId:process.env.BOT_SESSION_ID,pollIntervalMs:1200,timeoutMs:80000
 });
 const firstSlot=await finalized(firstSig);
 const sourceAfterFirst=await getBalance(source.publicKey);
 const receiverAfterFirst=await getBalance(receiver.publicKey);
 if(receiverAfterFirst!==amount||
   sourceBefore-sourceAfterFirst<amount||
   sourceBefore-sourceAfterFirst>amount+50000)
  throw Error('STAGE_1_BALANCE_RECONCILIATION_FAILED');
 const stage1={signature:firstSig,finalizedSlot:firstSlot,
  sourceBefore,sourceAfterFirst,receiverBefore,receiverAfterFirst,at:new Date().toISOString()};
 await publish(prefix+'/stage-1-verified.json',stage1);
 // Read-only fee quote. A single-signature System transfer consumes its fixed
 // network fee. Recompute if the network's returned quote changes.
 const {blockhash}=await retryRead(()=>connection.getLatestBlockhash('finalized'),'getLatestBlockhash');
 const dummy=new Transaction().add(SystemProgram.transfer({
  fromPubkey:receiver.publicKey,toPubkey:source.publicKey,
  lamports:Math.max(1,receiverAfterFirst-5000)
 }));
 dummy.feePayer=receiver.publicKey;dummy.recentBlockhash=blockhash;
 const quoted=await retryRead(()=>connection.getFeeForMessage(dummy.compileMessage(),'finalized'),'getFeeForMessage');
 const fee=quoted.value;
 if(!Number.isSafeInteger(fee)||fee<5000||fee>50000||fee>=receiverAfterFirst)
  throw Error('INVALID_RECOVERY_FEE_QUOTE');
 const returnAmount=receiverAfterFirst-fee;
 const two=new Transaction().add(SystemProgram.transfer({
  fromPubkey:receiver.publicKey,toPubkey:source.publicKey,lamports:returnAmount
 }));
 console.log('QA_PRODUCTION_MODULE_SENDING_RECOVERY amount='+returnAmount);
 const secondSig=await submitCustodyTransfer(connection,two,receiver,[],{
  sessionId:process.env.BOT_SESSION_ID,pollIntervalMs:1200,timeoutMs:80000
 });
 const secondSlot=await finalized(secondSig);
 const sourceFinal=await getBalance(source.publicKey),receiverFinal=await getBalance(receiver.publicKey);
 if(receiverFinal!==0||sourceFinal<=sourceAfterFirst||
    sourceBefore-sourceFinal>100000||sourceBefore-sourceFinal<5000)
  throw Error('STAGE_2_BALANCE_RECONCILIATION_FAILED');
 const journal=listCustodyJournal(process.env.BOT_SESSION_ID);
 if(journal.length!==2||journal.some(e=>e.state!=='confirmed')||
  !journal.some(e=>e.signature===firstSig)||!journal.some(e=>e.signature===secondSig))
  throw Error('PRODUCTION_CUSTODY_JOURNAL_RECONCILIATION_FAILED');
 const audit={result:'PASS',network:'mainnet-beta',testAmountLamports:amount,
  sourceAddress,receiverAddress,sourceBefore,sourceAfterFirst,sourceFinal,
  receiverBefore,receiverAfterFirst,receiverFinal,
  netTransactionFeesLamports:sourceBefore-sourceFinal,
  firstTransaction:{signature:firstSig,slot:firstSlot},
  recoveryTransaction:{signature:secondSig,slot:secondSlot},
  verifiedJournalEntries:journal.map(j=>({signature:j.signature,state:j.state,
   payer:j.payer,transactionSha256:j.transactionSha256})),
  verifiedAt:new Date().toISOString()};
 await publish(prefix+'/final-audit.json',audit);
 console.log('QA_SECURE_LIVE_PRODUCTION_CUSTODY_PASS='+JSON.stringify(audit));
}
run().catch(async e=>{
 const message=String(e?.message||e);
 console.error('QA_SECURE_LIVE_CUSTODY_HALTED '+message);
 try{await publish(prefix+'/failure.json',{error:message,at:new Date().toISOString(),
  note:'Do not retry transfers until checking original signatures and both wallets.'})}
 catch(err){console.error('QA_FAILURE_AUDIT_WRITE_ERROR',err.message)}
 process.exitCode=1;
});
