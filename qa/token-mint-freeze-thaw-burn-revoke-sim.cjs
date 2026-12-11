'use strict';
/**
 * MAINNET token authority acceptance: signed simulation ONLY.
 * Creates a brand-new ephemeral SPL mint and ATA in simulation, mints tokens,
 * freezes, thaws, burns part of balance, revokes both authorities.
 * Entire tx is simulated with full signature verification, never broadcast.
 * Protected QA owner is read from GitHub ENV and never printed.
 */
const fs=require('fs'),path=require('path'),{createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,SystemProgram,TransactionMessage,VersionedTransaction}=req('@solana/web3.js');
const {
  MINT_SIZE,TOKEN_PROGRAM_ID,AuthorityType,
  getAssociatedTokenAddressSync,getMinimumBalanceForRentExemptMint,
  createInitializeMintInstruction,createAssociatedTokenAccountInstruction,
  createMintToInstruction,createFreezeAccountInstruction,createThawAccountInstruction,
  createBurnCheckedInstruction,createSetAuthorityInstruction
}=req('@solana/spl-token');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const rpc=process.env.RPC_URL;const out=process.env.AUTHORITY_QA_OUTPUT;
if(!/^https:\/\//.test(rpc||''))throw Error('SECURE_RPC_REQUIRED');
if(process.env.DRY_RUN!=='true'||process.env.JITO_ENABLED!=='false')
  throw Error('SIGNED_SIMULATION_ONLY_NO_BROADCAST');
if(!out||!path.isAbsolute(out))throw Error('OUTPUT_DIRECTORY_REQUIRED');
fs.mkdirSync(out,{recursive:true,mode:0o700});
const report={mode:'SIGNED_MAINNET_NO_BROADCAST',publicOwner:OWNER,
  tests:[],completed:false,transactionsSubmitted:0,feesPaidLamports:0};
const errorText=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC hidden]').slice(0,320);
function emit(name,details){
  report.tests.push({name,...details});
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2),{mode:0o600});
  console.log('TOKEN_AUTHORITY_MAINNET_QA_'+name+' '+JSON.stringify(details||{}));
}
async function run(){
  let bytes;
  try{bytes=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
  catch{throw Error('INVALID_PROTECTED_WALLET_JSON')};
  delete process.env.QA_WALLET_BACKUP_JSON;
  if(!Array.isArray(bytes)||bytes.length!==64||bytes.some(n=>!Number.isInteger(n)||n<0||n>255))
    throw Error('PROTECTED_QA_WALLET_MISSING');
  const admin=Keypair.fromSecretKey(Uint8Array.from(bytes));bytes.fill(0);
  if(admin.publicKey.toBase58()!==OWNER)throw Error('PROTECTED_QA_OWNER_MISMATCH');
  const mint=Keypair.generate(),mintAddr=mint.publicKey.toBase58();
  const conn=new Connection(rpc,{commitment:'finalized'});
  for(const method of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
    conn[method]=()=>{throw Error('BROADCAST_PROHIBITED_SIGNED_SIMULATION')};
  const [genesis,ownerBal,mintRent,ataRent,latest]=await Promise.all([
    conn.getGenesisHash(),conn.getBalance(admin.publicKey,'finalized'),
    getMinimumBalanceForRentExemptMint(conn),
    conn.getMinimumBalanceForRentExemption(165,'finalized'),
    conn.getLatestBlockhashAndContext('finalized')
  ]);
  if(genesis!==GENESIS)throw Error('WRONG_CLUSTER');
  if(ownerBal<mintRent+ataRent+1000000)throw Error('OWNER_NOT_ENOUGH_SOL_FOR_ONLY_SIMULATION');
  const ata=getAssociatedTokenAddressSync(mint.publicKey,admin.publicKey);
  const amount=1_000_000_000n; // 1000.000000
  const burned=100_000_000n; // 100.000000
  const instr=[
    SystemProgram.createAccount({
      fromPubkey:admin.publicKey,newAccountPubkey:mint.publicKey,
      lamports:mintRent,space:MINT_SIZE,programId:TOKEN_PROGRAM_ID
    }),
    createInitializeMintInstruction(mint.publicKey,6,admin.publicKey,admin.publicKey),
    createAssociatedTokenAccountInstruction(admin.publicKey,ata,admin.publicKey,mint.publicKey),
    createMintToInstruction(mint.publicKey,ata,admin.publicKey,amount),
    createFreezeAccountInstruction(ata,mint.publicKey,admin.publicKey),
    createThawAccountInstruction(ata,mint.publicKey,admin.publicKey),
    createBurnCheckedInstruction(ata,mint.publicKey,admin.publicKey,burned,6),
    createSetAuthorityInstruction(mint.publicKey,admin.publicKey,AuthorityType.FreezeAccount,null),
    createSetAuthorityInstruction(mint.publicKey,admin.publicKey,AuthorityType.MintTokens,null)
  ];
  const tx=new VersionedTransaction(new TransactionMessage({
    payerKey:admin.publicKey,recentBlockhash:latest.value.blockhash,
    instructions:instr
  }).compileToV0Message());
  tx.sign([admin,mint]);
  const txbytes=tx.serialize();
  if(txbytes.length>1232)throw Error('TOKEN_AUTHORITY_V0_EXCEEDS_MAINNET_PACKET_SIZE '+txbytes.length);
  if(tx.signatures.length!==tx.message.header.numRequiredSignatures ||
     tx.signatures.some(x=>x.every(v=>v===0)))throw Error('TOKEN_AUTHORITY_UNSIGNED');
  emit('BUILT_SIGNED_NINE_INSTRUCTIONS',{
    mintAddress:mintAddr,ownerTokenAccount:ata.toBase58(),
    tokenProgram:TOKEN_PROGRAM_ID.toBase58(),
    instructionCount:instr.length,txBytes:txbytes.length,mintRentLamports:mintRent,
    tokenAccountRentLamports:ataRent,initialSupplyUnits:amount.toString(),
    burnedUnits:burned.toString(),expectedRemainingUnits:String(amount-burned),
    freezeAuthorityAfter:null,mintAuthorityAfter:null,
    beforeRevocationThawed:true,noBroadcast:true
  });
  const reply=await fetch(rpc,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:22,method:'simulateTransaction',params:[
      Buffer.from(txbytes).toString('base64'),
      {encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,
        commitment:'confirmed'}
    ]}),signal:AbortSignal.timeout(27000)
  });
  if(!reply.ok)throw Error('SIM_RPC_HTTP_'+reply.status);
  const j=await reply.json();
  if(j.error)throw Error('SIGNATURE_SIM_RPC_ERROR_'+JSON.stringify(j.error).slice(0,250));
  const value=j.result?.value;
  if(!value)throw Error('SIM_RESULT_MISSING');
  const logs=value.logs||[];
  const tokenSuccess=logs.filter(x=>
    x.includes('Program '+TOKEN_PROGRAM_ID.toBase58()+' success')).length;
  if(value.err)throw Error('FULL_AUTHORITY_SEQUENCE_SIMULATION_FAILED_'+JSON.stringify(value.err)+
    ' lastLogs='+logs.slice(-7).join(' | ').slice(0,380));
  if(tokenSuccess<7)throw Error('TOKEN_AUTHORITY_PROGRAM_EXECUTION_LOGS_INCOMPLETE '+tokenSuccess);
  emit('ALL_NINE_ONCHAIN_INSTRUCTIONS_SIMULATED_SUCCESSFULLY',{
    mintCreated:true,ataCreated:true,minted:true,
    froze:true,thawed:true,burned:true,
    freezeAuthorityRevoked:true,mintAuthorityRevoked:true,
    tokenProgramSuccessCount:tokenSuccess,unitsConsumed:value.unitsConsumed,
    ownerSolLamports:ownerBal,noBroadcast:true
  });
  report.completed=true;
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2),{mode:0o600});
  console.log('TOKEN_AUTHORITY_NO_SPEND_ACCEPTANCE_PASS');
}
run().catch(e=>{
  emit('STOPPED',{reason:errorText(e),noBroadcast:true});
  process.exitCode=1;
});
