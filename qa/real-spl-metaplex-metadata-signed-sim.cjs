'use strict';
/**
 * Real mainnet, signed, single-transaction classic SPL mint + Metaplex metadata
 * simulation against the actual bot's builder. No transaction ever broadcast.
 * The real funded QA wallet is used to validate rent/fees and signature checks.
 */
const crypto=require('crypto'), fs=require('fs'),path=require('path');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Keypair,Connection,TransactionMessage,VersionedTransaction}=req('@solana/web3.js');
const {findFungibleMetadataPda,decodeFungibleMetadataAccount,METAPLEX_TOKEN_METADATA_PROGRAM}
 =req('./launch/metaplexMetadata');
const {buildAtomicSplMintWithMetadata}=req('./launch/splMintWithMetadata');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const URI='https://raw.githubusercontent.com/stancemarketingllc-del/1/main/qa/fixtures/legacy-spl-metadata-qa.json';
const fields={name:'Stance Legacy SPL Metadata QA',symbol:'SLSMQA',uri:URI};
const dir=process.env.SPL_METADATA_QA_OUT,rpc=process.env.RPC_URL;
if(!dir||!path.isAbsolute(dir)||!/^https:\/\//.test(rpc||'')||
  process.env.DRY_RUN!=='true'||process.env.JITO_ENABLED!=='false')
 throw Error('MAINNET_READONLY_PREFLIGHT_CONFIGURATION_REQUIRED');
fs.mkdirSync(dir,{recursive:true,mode:0o700});
const output={test:'ATOMIC_CLASSIC_SPL_METAPLEX_V3',mode:'SIGNED_MAINNET_SIMULATION_NO_SEND',
  stages:[],owner:OWNER,fields,passed:false};
function stage(name,obj={}){
 output.stages.push({name,...obj});
 fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify(output,null,2),{mode:0o600});
 console.log('REAL_METAPLEX_SPL_METADATA_'+name+' '+JSON.stringify(obj));
}
async function main(){
 let bytes;
 try{bytes=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
 catch{throw Error('INVALID_QA_KEY_JSON')}
 delete process.env.QA_WALLET_BACKUP_JSON;
 if(!Array.isArray(bytes)||bytes.length!==64||bytes.some(x=>!Number.isInteger(x)||x<0||x>255))
  throw Error('QA_WALLET_SECRET_UNAVAILABLE');
 const owner=Keypair.fromSecretKey(Uint8Array.from(bytes));bytes.fill(0);
 if(owner.publicKey.toBase58()!==OWNER)throw Error('QA_WALLET_OWNER_MISMATCH');
 const seed=crypto.createHmac('sha512',owner.secretKey)
   .update('stance-atomic-metaplex-mainnet-simulation-20261211-v1')
   .digest().subarray(0,32);
 const mint=Keypair.fromSeed(seed);
 seed.fill(0);
 output.mint=mint.publicKey.toBase58();
 const con=new Connection(rpc,{commitment:'confirmed'});
 for(const key of ['sendTransaction','sendRawTransaction','sendEncodedTransaction']){
  con[key]=()=>{throw Error('NO_BROADCAST_ALLOWED_IN_ATOMIC_METAPLEX_PREFLIGHT')};
 }
 if(await con.getGenesisHash()!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
 const [balance,existing]=await Promise.all([
  con.getBalance(owner.publicKey,'confirmed'),
  con.getAccountInfo(mint.publicKey,'confirmed')
 ]);
 if(existing)throw Error('METADATA_SIM_MINT_ALREADY_EXISTS');
 if(balance<18000000)throw Error('QA_OWNER_INSUFFICIENT_BALANCE_FOR_REALISTIC_SIMULATION');
 const metaResponse=await fetch(URI,{signal:AbortSignal.timeout(12000)});
 if(!metaResponse.ok)throw Error('METADATA_JSON_NOT_PUBLIC_'+metaResponse.status);
 const json=await metaResponse.json();
 if(json.name!==fields.name||json.symbol!==fields.symbol||!json.image)
  throw Error('METADATA_JSON_MISMATCH');
 const img=await fetch(json.image,{signal:AbortSignal.timeout(12000)});
 if(!img.ok)throw Error('METADATA_IMAGE_NOT_PUBLIC_'+img.status);
 const tx=await buildAtomicSplMintWithMetadata(owner,mint,con,1_000_000_000,9,fields);
 const pda=findFungibleMetadataPda(mint.publicKey);
 stage('SIGNED_TRANSACTION_BUILT',{mint:output.mint,metadataAccount:pda.toBase58(),
   instructions:tx.instructions.length,signedLength:tx.serialize().length,
   balanceLamports:balance,noBroadcast:true});
 const message=new TransactionMessage({
  payerKey:owner.publicKey,
  recentBlockhash:tx.recentBlockhash,
  instructions:tx.instructions,
 }).compileToV0Message();
 const signed=new VersionedTransaction(message);
 signed.sign([owner,mint]);
 if(signed.serialize().length>1232)throw Error('SIGNED_TX_EXCEEDS_MAINNET_MAX');
 const simulation=await con.simulateTransaction(signed,{
  sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed',
  accounts:{addresses:[output.mint,pda.toBase58()],encoding:'base64'},
 });
 if(simulation.value.err)throw Error('MAINNET_ATOMIC_METADATA_SIMULATION_FAILURE_'+
  JSON.stringify(simulation.value.err)+'_'+JSON.stringify((simulation.value.logs||[]).slice(-8)));
 const log=simulation.value.logs||[];
 if(!log.some(x=>x.includes(METAPLEX_TOKEN_METADATA_PROGRAM.toBase58()+' success')))
  throw Error('METAPLEX_PROGRAM_DID_NOT_EXECUTE_SUCCESSFULLY');
 const simulatedMetadata=simulation.value.accounts?.[1];
 if(!simulatedMetadata||simulatedMetadata.owner!==METAPLEX_TOKEN_METADATA_PROGRAM.toBase58())
  throw Error('METAPLEX_ACCOUNT_NOT_IN_SIMULATED_POST_STATE');
 const data=Buffer.from(simulatedMetadata.data[0],'base64');
 const metadata=decodeFungibleMetadataAccount(data);
 if(!metadata.mint.equals(mint.publicKey)||!metadata.updateAuthority.equals(owner.publicKey)||
   metadata.name!==fields.name||metadata.symbol!==fields.symbol||metadata.uri!==fields.uri)
  throw Error('SIMULATED_ONCHAIN_METADATA_FIELDS_INCORRECT');
 const mintInfo=simulation.value.accounts?.[0];
 if(!mintInfo || mintInfo.owner!=='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
  throw Error('SIMULATED_CLASSIC_SPL_MINT_MISSING');
 output.passed=true;
 stage('ONCHAIN_SIMULATION_PASS',{
  mint:output.mint,pda:pda.toBase58(),
  computeUnits:simulation.value.unitsConsumed,
  simulatedClassicMintOwner:mintInfo.owner,
  simulatedMetadataProgram:simulatedMetadata.owner,
  verifiedName:metadata.name,
  verifiedSymbol:metadata.symbol,
  verifiedURI:metadata.uri,
  verifiedUpdateAuthority:metadata.updateAuthority.toBase58(),
  noBroadcast:true,
 });
}
main().catch(e=>{
 stage('STOPPED',{error:String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[url]').slice(0,850)});
 process.exitCode=1;
});
