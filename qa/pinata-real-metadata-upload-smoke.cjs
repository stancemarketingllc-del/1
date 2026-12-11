'use strict';
/**
 * Actual Pinata public-IPFS image + JSON upload test against source bot.
 * No transactions, tokens, wallets, private keys or Solana RPC calls.
 * Uses PINATA_JWT from GitHub ENV; never prints a token or request header.
 */
const fs=require('fs'),path=require('path');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {uploadPumpMetadata}=req('./launch/pinataMetadata');
const output=process.env.PINATA_SMOKE_RESULTS;
if(!output||!path.isAbsolute(output))throw Error('PUBLIC_RESULTS_PATH_REQUIRED');
const report={test:'REAL_PINATA_PUBLIC_IPFS_IMAGE_AND_JSON',noSolanaTransactions:true,
 stages:[],passed:false};
function stage(name,fields={}){
 report.stages.push({name,...fields});
 fs.writeFileSync(output,JSON.stringify(report,null,2),{mode:0o600});
 console.log('PINATA_REAL_METADATA_'+name+' '+JSON.stringify(fields));
}
const png=Buffer.from(
 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==',
 'base64');
async function main(){
 if(!process.env.PINATA_JWT)
  throw Error('PINATA_JWT_NOT_CONFIGURED_IN_TEST_REPOSITORY_ENV');
 const name='Stance Token Metadata Integration QA';
 const symbol='PMETAQA';
 const uri=await uploadPumpMetadata({
  name,symbol,image:png,imageMime:'image/png',
  description:'One-time public metadata upload integration test. Not an investment or tradable token.'
 });
 const cid=uri.split('/').pop();
 if(!cid||!/^[a-zA-Z0-9]{20,}$/.test(cid))
  throw Error('PINATA_UPLOAD_RETURNED_INVALID_CID');
 report.uploadedMetadataUri=uri;
 stage('IMAGE_AND_JSON_PROVIDER_UPLOAD_ACCEPTED',{cid,uri});
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),15000);
 try{
  const response=await fetch(uri,{signal:controller.signal});
  if(!response.ok)throw Error('PUBLIC_GATEWAY_HTTP_'+response.status);
  const json=await response.json();
  if(json.name!==name||json.symbol!==symbol||typeof json.image!=='string')
   throw Error('PUBLIC_METADATA_CONTENT_MISMATCH');
  report.passed=true;
  stage('REAL_PUBLIC_GATEWAY_METADATA_READBACK_PASS',{name:json.name,symbol:json.symbol,image:json.image});
 }finally{clearTimeout(timer)}
}
main().catch(e=>{
 stage('STOPPED',{error:String(e?.message||e).replace(/Bearer\s+\S+/gi,'[REDACTED]').slice(0,350)});
 process.exitCode=1;
});
