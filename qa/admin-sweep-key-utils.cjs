'use strict';
// Key parsing / address derivation for protected GitHub ENV inputs.
// Public addresses may be logged; private material and JSON secret values never are.
const crypto=require('node:crypto');
const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ADMIN_NAMES=['QA_WALLET_BACKUP_JSON'];
const EXPECTED_QA_ADMIN='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
function from58(s) {
 if(typeof s!=='string'||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s))throw Error('INVALID_BASE58');
 let n=0n;for(const c of s)n=n*58n+BigInt(alphabet.indexOf(c));
 let h=n.toString(16);if(h.length%2)h='0'+h;
 const z=(s.match(/^1+/)||[''])[0].length;
 return Buffer.concat([Buffer.alloc(z),n===0n?Buffer.alloc(0):Buffer.from(h,'hex')]);
}
function to58(bytes){
 const b=Buffer.from(bytes);
 if(b.length===0)throw Error('EMPTY_BYTES');
 let n=BigInt('0x'+b.toString('hex'));let s='';
 while(n){s=alphabet[Number(n%58n)]+s;n/=58n}
 let z=0;while(z<b.length&&b[z]===0)z++;
 return '1'.repeat(z)+s;
}
function bytesFrom(raw) {
 if(raw===null||raw===undefined||raw==='')throw Error('MISSING_SECRET');
 let v=raw;
 if(typeof v==='string'){
  v=v.trim();
  if(v.startsWith('[')||v.startsWith('{')||v.startsWith('"')){
   try{v=JSON.parse(v)}catch{throw Error('INVALID_JSON_SECRET')}
  }
 }
 if(v&&typeof v==='object'&&!Array.isArray(v)){
  v=v.secretKey??v.privateKey??v.keypair??v.private_key??v.seed;
  if(v===undefined)throw Error('UNKNOWN_KEY_OBJECT_FORMAT');
 }
 let b;
 if(Array.isArray(v)){
  if(![32,64].includes(v.length)||v.some(x=>!Number.isInteger(x)||x<0||x>255))
   throw Error('INVALID_KEY_BYTE_ARRAY');
  b=Buffer.from(v);
 }else if(typeof v==='string'){
  b=from58(v);
 }else throw Error('UNSUPPORTED_PRIVATE_KEY_FORMAT');
 if(b.length!==32&&b.length!==64)throw Error('PRIVATE_KEY_MUST_BE_32_OR_64_BYTES');
 const der=Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),b.subarray(0,32)]);
 const pub=crypto.createPublicKey(crypto.createPrivateKey({key:der,format:'der',type:'pkcs8'})).export({format:'der',type:'spki'}).subarray(-32);
 if(b.length===64&&!pub.equals(b.subarray(32)))throw Error('INVALID_KEY_PUBLIC_HALF');
 const secret=b.length===64?b:Buffer.concat([b,pub]);
 return {secret,address:to58(pub)};
}
function parseBundle(raw){
 if(!raw)return [];
 let v;try{v=JSON.parse(raw)}catch{throw Error('SWEEP_WALLETS_JSON_BAD_JSON')}
 if(v&&typeof v==='object'&&!Array.isArray(v)&&Array.isArray(v.wallets))v=v.wallets;
 if(Array.isArray(v)){
  if(v.length>90)throw Error('SWEEP_WALLETS_JSON_TOO_MANY');
  return v.map((item,i)=>({name:String(item&&typeof item==='object'&&!Array.isArray(item)?item.name||'bundle-'+i:'bundle-'+i).slice(0,60),value:item&&typeof item==='object'&&!Array.isArray(item)?item.secretKey??item.privateKey??item.keypair??item.key??item:item}));
 }
 if(v&&typeof v==='object'){
  if(Object.keys(v).length>90)throw Error('SWEEP_WALLETS_JSON_TOO_MANY');
  return Object.entries(v).map(([name,value])=>({name:name.slice(0,60),value}));
 }
 throw Error('SWEEP_WALLETS_JSON_MUST_BE_ARRAY_OR_OBJECT');
}
function signerInventory(env=process.env){
 const adminRecords=ADMIN_NAMES.filter(n=>!!env[n]).map(name=>({name,...bytesFrom(env[name])}));
 const aKeys=[...new Set(adminRecords.map(x=>x.address))];
 if(aKeys.length>1)throw Error('MULTIPLE_CONFLICTING_ADMIN_SIGNERS_IN_ENV');
 const admin=adminRecords.length?adminRecords[0]:null;
 if(admin&&admin.address!==EXPECTED_QA_ADMIN)throw Error('QA_ADMIN_SIGNER_UNEXPECTED_PUBLIC_ADDRESS');
 const sources=[];
 for(const [name,raw] of [['SWEEP_FUNDER_KEY',env.SWEEP_FUNDER_KEY]]){
  if(raw)sources.push({name,...bytesFrom(raw)});
 }
 for(const x of parseBundle(env.SWEEP_WALLETS_JSON||'')){
  try{sources.push({name:'SWEEP_WALLETS_JSON/'+x.name,...bytesFrom(x.value)})}
  catch{throw Error('SWEEP_WALLETS_JSON_CONTAINS_INVALID_SOURCE')}
 }
 const uniq=new Map();
 for(const src of sources){
  if(admin&&src.address===admin.address)throw Error('ADMIN_CANNOT_APPEAR_IN_SOURCE_KEY_BUNDLE');
  if(!uniq.has(src.address))uniq.set(src.address,src);
 }
 return {admin,adminNames:adminRecords.map(x=>x.name),sources:[...uniq.values()],deduplicatedSourceCount:sources.length-uniq.size};
}
module.exports={bytesFrom,to58,signerInventory};
