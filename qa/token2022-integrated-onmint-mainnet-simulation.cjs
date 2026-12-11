'use strict';
/** Production Token-2022 mint builder — signed mainnet simulation, ZERO broadcast.
 * Funded existing QA signer only; no RPC send call is permitted.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,TransactionMessage,VersionedTransaction,PublicKey}=req('@solana/web3.js');
const {TOKEN_2022_PROGRAM_ID,getMint,getAccount,getTokenMetadata,getMetadataPointerState,
 getAssociatedTokenAddressSync,getTransferFeeConfig}=req('@solana/spl-token');
const {buildToken2022MintWithMetadata}=req('./launch/token2022Metadata');
const feeSelection={basisPoints:150,maximumFeeBaseUnits:'10000'};
const EXPECTED_OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const MAINNET='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const fields={name:'Stance Token2022 Builder QA',symbol:'T22BQA',
 uri:'https://raw.githubusercontent.com/stancemarketingllc-del/1/main/qa/fixtures/token2022-integrated-metadata.json'};
const out=process.env.TOKEN2022_INTEGRATION_OUT;
if(!out||!path.isAbsolute(out)||process.env.DRY_RUN!=='true'||
 process.env.JITO_ENABLED!=='false'||!/^https:\/\//.test(process.env.RPC_URL||''))
 throw Error('TOKEN2022_SIGNED_NO_SEND_ENV_REQUIRED');
fs.mkdirSync(out,{recursive:true,mode:0o700});
const report={test:'CURRENT_BOT_TOKEN2022_METADATA_SUPPLY_API',
 noBroadcast:true,passed:false,fields,stages:[]};
function step(name,obj={}){
 report.stages.push({name,...obj});
 fs.writeFileSync(path.join(out,'public-results.json'),JSON.stringify(report,null,2),{mode:0o600});
 console.log('TOKEN2022_INTEGRATED_BUILDER_'+name+' '+JSON.stringify(obj));
}
async function main(){
 const raw=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null');
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(raw)||raw.length!==64)throw Error('QA_SIGNER_UNAVAILABLE');
 const owner=Keypair.fromSecretKey(Uint8Array.from(raw));raw.fill(0);
 if(owner.publicKey.toBase58()!==EXPECTED_OWNER)throw Error('WRONG_QA_OWNER');
 const seed=crypto.createHmac('sha512',owner.secretKey)
  .update('token2022-integrated-metadata-signed-simulation-20261211-v1')
  .digest().subarray(0,32);
 const mint=Keypair.fromSeed(seed);seed.fill(0);
 const conn=new Connection(process.env.RPC_URL,{commitment:'confirmed'});
 // Hard no-send override even if a future source change tries to broadcast.
 for(const method of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])
  conn[method]=()=>{throw Error('BROADCAST_FORBIDDEN')};
 if(await conn.getGenesisHash()!==MAINNET)throw Error('NOT_MAINNET');
 const [ownerBalance,existing]=await Promise.all([
  conn.getBalance(owner.publicKey,'confirmed'),
  conn.getAccountInfo(mint.publicKey,'confirmed'),
 ]);
 if(existing)throw Error('REUSED_TEST_MINT');
 if(ownerBalance<12000000)throw Error('FUNDED_QA_OWNER_INSUFFICIENT_SOL');
 const build=await buildToken2022MintWithMetadata(
  owner,mint,conn,1000,6,fields,feeSelection,
 );
 step('SIGNED_BOT_BUILDER_PASS',{
  mint:mint.publicKey.toBase58(),
  tokenProgram:TOKEN_2022_PROGRAM_ID.toBase58(),
  instructions:build.transaction.instructions.length,
  bytes:build.transaction.serialize().length,
  rentLamports:build.requiredMintRentLamports,
  adminBalanceLamports:ownerBalance,
 });
 const v0=new VersionedTransaction(new TransactionMessage({
  payerKey:owner.publicKey,
  recentBlockhash:build.transaction.recentBlockhash,
  instructions:build.transaction.instructions,
 }).compileToV0Message());
 v0.sign([owner,mint]);
 const ata=build.ownerTokenAccount.toBase58();
 const response=await conn.simulateTransaction(v0,{
  sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed',
  accounts:{addresses:[mint.publicKey.toBase58(),ata],encoding:'base64'}
 });
 if(response.value.err)throw Error('MAINNET_SIMULATION_FAILURE_'+JSON.stringify(response.value.err)+
  '_'+JSON.stringify((response.value.logs||[]).slice(-9)));
 const [mintAccount,ataAccount]=response.value.accounts||[];
 if(mintAccount?.owner!==TOKEN_2022_PROGRAM_ID.toBase58()||
  ataAccount?.owner!==TOKEN_2022_PROGRAM_ID.toBase58())
  throw Error('MINT_OR_ATA_NOT_IN_SIMULATED_STATE');
 function fake(info,address){
  return {getAccountInfo:async(requested)=>{
   if(requested.equals(mint.publicKey))return {
    data:Buffer.from(mintAccount.data[0],'base64'),owner:TOKEN_2022_PROGRAM_ID,
    executable:false,lamports:mintAccount.lamports,rentEpoch:0,
   };
   if(requested.toBase58()===ata)return {
    data:Buffer.from(ataAccount.data[0],'base64'),owner:TOKEN_2022_PROGRAM_ID,
    executable:false,lamports:ataAccount.lamports,rentEpoch:0,
   };
   return null;
  }};
 }
 const fakeConn=fake();
 const mintState=await getMint(fakeConn,mint.publicKey,'confirmed',TOKEN_2022_PROGRAM_ID);
 const ptr=getMetadataPointerState(mintState);
 const fee=getTransferFeeConfig(mintState);
 const metadata=await getTokenMetadata(fakeConn,mint.publicKey,'confirmed',TOKEN_2022_PROGRAM_ID);
 const tokens=await getAccount(fakeConn,build.ownerTokenAccount,'confirmed',TOKEN_2022_PROGRAM_ID);
 if(!ptr?.metadataAddress?.equals(mint.publicKey)||!metadata||
  metadata.name!==fields.name||metadata.symbol!==fields.symbol||metadata.uri!==fields.uri||
  mintState.supply!==1000000000n||tokens.amount!==1000000000n||
  !fee||fee.transferFeeConfigAuthority?.toBase58()!==EXPECTED_OWNER||
  fee.withdrawWithheldAuthority?.toBase58()!==EXPECTED_OWNER)
  throw Error('SIMULATED_ONCHAIN_FIELDS_OR_SUPPLY_MISMATCH');
 report.passed=true;
 step('REAL_SIGNED_MAINNET_SIMULATION_PASS',{
  mint:mint.publicKey.toBase58(),ownerAta:ata,
  supply:mintState.supply.toString(),ataBalance:tokens.amount.toString(),
  metadataPointer:ptr.metadataAddress.toBase58(),name:metadata.name,
  symbol:metadata.symbol,uri:metadata.uri,
  transferFeeExtensionVerified:true,
  transferFeeBasisPoints:fee.newerTransferFee.transferFeeBasisPoints,
  maximumFeeBaseUnits:fee.newerTransferFee.maximumFee.toString(),
  computeUnits:response.value.unitsConsumed,noBroadcast:true,
 });
}
main().catch(e=>{
 step('STOPPED',{error:String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').slice(0,750)});
 process.exitCode=1;
});
