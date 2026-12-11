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
 const existing=process.env.PINATA_EXISTING_METADATA_CID || '';
 const uri=existing
  ? 'https://ipfs.io/ipfs/'+existing
  : await uploadPumpMetadata({
     name,symbol,image:png,imageMime:'image/png',
     description:'One-time public metadata upload integration test. Not an investment or tradable token.'
    });
 const cid=uri.split('/').pop();
 if(!cid||!/^[a-zA-Z0-9]{20,}$/.test(cid))
  throw Error('PINATA_UPLOAD_RETURNED_INVALID_CID');
 report.uploadedMetadataUri=uri;
 stage(existing?'PREVIOUSLY_UPLOADED_METADATA_REUSED':'IMAGE_AND_JSON_PROVIDER_UPLOAD_ACCEPTED',{cid,uri});
 // Public IPFS gateways have independent rate limits. A 429 from ipfs.io is
 // not a failed upload. Verify by CID through multiple well-known gateways,
 // then verify the referenced image is reachable via the same gateway.
 const gateways=[
   'https://gateway.pinata.cloud/ipfs/',
   'https://'+cid+'.ipfs.dweb.link/',
   'https://ipfs.io/ipfs/',
 ];
 const problems=[];
 for(const gateway of gateways){
  const endpoint=gateway.includes('.ipfs.dweb.link')?gateway:gateway+cid;
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),12000);
  try{
   const response=await fetch(endpoint,{signal:ctrl.signal,headers:{accept:'application/json'}});
   if(!response.ok){problems.push({gateway:gateway.split('/')[2],http:response.status});continue}
   const json=await response.json();
   if(json.name!==name||json.symbol!==symbol||typeof json.image!=='string')
     throw Error('PUBLIC_METADATA_CONTENT_MISMATCH');
   const imgCid=json.image.match(new RegExp('/ipfs/([a-zA-Z0-9]+)'))?.[1];
   if(!imgCid)throw Error('IMAGE_IS_NOT_PUBLIC_IPFS_CID');
   const imgEndpoint=gateway.includes('.ipfs.dweb.link')
      ?'https://'+imgCid+'.ipfs.dweb.link/'
      :gateway+imgCid;
   const img=await fetch(imgEndpoint,{signal:ctrl.signal});
   if(!img.ok){problems.push({gateway:gateway.split('/')[2],imageHttp:img.status});continue}
   const imageBytes=Buffer.from(await img.arrayBuffer());
   if(imageBytes.length===0)throw Error('EMPTY_PUBLIC_IMAGE');
   report.passed=true;
   stage('REAL_PUBLIC_GATEWAY_METADATA_AND_IMAGE_READBACK_PASS',{
     name:json.name,symbol:json.symbol,image:json.image,readGateway:gateway.split('/')[2],
     imageSizeBytes:imageBytes.length,cid,
   });
   return;
  }catch(e){problems.push({gateway:gateway.split('/')[2],error:String(e?.message||e).slice(0,100)})}
  finally{clearTimeout(timer)}
 }
 throw Error('PUBLIC_GATEWAY_READBACK_NOT_YET_AVAILABLE_'+JSON.stringify(problems));
}
main().catch(e=>{
 stage('STOPPED',{error:String(e?.message||e).replace(/Bearer\s+\S+/gi,'[REDACTED]').slice(0,350)});
 process.exitCode=1;
});
