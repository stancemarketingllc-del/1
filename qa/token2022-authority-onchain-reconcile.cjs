'use strict';
// Read-only post-failure reconciliation: NO private keys, NO broadcasts.
const path=require('path'),fs=require('fs'),{createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,PublicKey}=req('@solana/web3.js');
const {TOKEN_2022_PROGRAM_ID,getMint,getAccount,getTransferFeeConfig,getTransferFeeAmount}=req('@solana/spl-token');
const MINT='2VKwx8tvGBYVLj4jzaqhUsPiqzMKkDmgSmDxcvqJ3hrd';
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const RCV='5QEJc1vSShzjfxVNvHYwWc6pytj3NTKVLdF3oCgz5Xwg';
const ADM='BEKxTXEMP961MdKzbfjMQLwJspEo2mdTv2Br5vEUsR6n';
const SIG='3jwNbM5e1o4uNjZTPuoKmDgW2yABNKM1Jt48L3ab14rKxuE6Q4KgNqgfYGPPizRARVb7od6WSe1o1pYGaPZzf5E8';
const rpc=process.env.RPC_URL;
const out=process.env.TOKEN2022_READ_ONLY_OUT;
if(!/^https:\/\//.test(rpc||''))throw Error('RPC_HTTPS_REQUIRED');
if(!out||!path.isAbsolute(out))throw Error('OUTPUT_DIR_REQUIRED');
if(process.env.QA_WALLET_BACKUP_JSON || process.env.ADMIN_WALLET_PRIVATE_KEY)
 throw Error('NO_PRIVATE_KEY_PERMITTED');
fs.mkdirSync(out,{recursive:true,mode:0o700});
const result={readOnly:true,chain:'mainnet',mint:MINT,owner:OWNER,revocationSignature:SIG,stage:'start'};
function show(stage,details){
 result.stage=stage;Object.assign(result,details);
 fs.writeFileSync(path.join(out,'reconcile.json'),JSON.stringify(result,null,2),{mode:0o600});
 console.log('TOKEN2022_RECONCILE_'+stage+' '+JSON.stringify(details));
}
const fmt=p=>p===null?{type:'null',value:null}:p===undefined?{type:'undefined',value:null}:{
 type:typeof p,constructor:p?.constructor?.name??null,
 toBase58:typeof p?.toBase58==='function'?p.toBase58():null,
 string:String(p)
};
async function main(){
 const conn=new Connection(rpc,{commitment:'finalized'});
 for(const method of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
 conn[method]=()=>{throw Error('READ_ONLY_NO_BROADCAST')};
 if((await conn.getGenesisHash())!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
 throw Error('NOT_MAINNET');
 const mint=new PublicKey(MINT),owner=new PublicKey(OWNER);
 const [m,a,b,balance,signatureStatus,parsed]=await Promise.all([
  getMint(conn,mint,'finalized',TOKEN_2022_PROGRAM_ID),
  getAccount(conn,new PublicKey(ADM),'finalized',TOKEN_2022_PROGRAM_ID),
  getAccount(conn,new PublicKey(RCV),'finalized',TOKEN_2022_PROGRAM_ID),
  conn.getBalance(owner,'finalized'),
  conn.getSignatureStatus(SIG,{searchTransactionHistory:true}),
  conn.getParsedAccountInfo(mint,'finalized'),
 ]);
 const fee=getTransferFeeConfig(m);
 const feeb=getTransferFeeAmount(b);
 if(!fee||!feeb)throw Error('TOKEN2022_FEE_EXTENSION_MISSING');
 const data={
  mintProgram:m.tlvData?.length>0?TOKEN_2022_PROGRAM_ID.toBase58():null,
  ownerBalanceLamports:balance,supplyRaw:m.supply.toString(),
  mintAuthority:fmt(m.mintAuthority),freezeAuthority:fmt(m.freezeAuthority),
  feeConfigAuthority:fmt(fee.transferFeeConfigAuthority),
  withdrawWithheldAuthority:fmt(fee.withdrawWithheldAuthority),
  withheldMintAmount:fee.withheldAmount?.toString()??null,
  adminATA:{address:ADM,owner:a.owner.toBase58(),mint:a.mint.toBase58(),
   amount:a.amount.toString(),frozen:a.isFrozen},
  recipientATA:{address:RCV,owner:b.owner.toBase58(),mint:b.mint.toBase58(),
   amount:b.amount.toString(),frozen:b.isFrozen,
   withheldAmount:feeb.withheldAmount.toString()},
  revocationTransaction:{
   confirmationStatus:signatureStatus.value?.confirmationStatus??null,
   err:signatureStatus.value?.err??null,
   slot:signatureStatus.value?.slot??null},
  parsedMintProgram:parsed.value?.data?.parsed?.type||null
 };
 show('ONCHAIN_STATE',data);
 if(data.revocationTransaction.confirmationStatus!=='finalized'||
 data.revocationTransaction.err)throw Error('REVOKE_TRANSACTION_NOT_FINALIZED');
 const revoked=x=>x===null||x===undefined||
  x.toBase58?.()==='11111111111111111111111111111111';
 const allNull=[m.mintAuthority,m.freezeAuthority,
  fee.transferFeeConfigAuthority,fee.withdrawWithheldAuthority].every(revoked);
 show('AUTHORITY_INTERPRETATION',{allRevoked:allNull,
  legacyNullChecks:[m.mintAuthority,m.freezeAuthority,
   fee.transferFeeConfigAuthority,fee.withdrawWithheldAuthority].map(x=>x===null),
  anyDefaultPubkeys:[m.mintAuthority,m.freezeAuthority,
   fee.transferFeeConfigAuthority,fee.withdrawWithheldAuthority].map(x=>x?.toBase58?.()==='11111111111111111111111111111111')});
 if(!allNull)throw Error('SOME_AUTHORITIES_ACTUALLY_REMAIN_ACTIVE');
 if(a.isFrozen||b.isFrozen)throw Error('FROZEN_ACCOUNT_REMAINS');
 if(a.amount!==900010000n||b.amount!==99990000n||
  feeb.withheldAmount!==0n||m.supply!==1000000000n)
  throw Error('BALANCES_CHANGED_FROM_EXPECTED_STOP');
 show('SAFE_TO_PREPARE_RECOVERY',{allAuthoritiesRevoked:true,receiverBurnRaw:b.amount.toString(),
  adminBurnRaw:a.amount.toString(),ownedAccountsFreeToCloseAfterBurn:true});
}
main().catch(e=>{
 show('STOPPED',{error:String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,300)});
 process.exitCode=1;
});
