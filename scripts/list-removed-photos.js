#!/usr/bin/env node
// Lists photos that were removed from the site but whose stored file was never
// confirmed deleted. READ ONLY: it can send only KEYS and LRANGE to the database
// and HEAD requests to the photo links. It has no way to delete or change anything.
//
//   node --env-file=<env file> scripts/list-removed-photos.js
//   (needs UPSTASH_REDIS_REST_URL/TOKEN or KV_REST_API_URL/TOKEN; no photo store credential)
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const PREFIX='hauntfinder:2026:photos:',READ_ONLY=new Set(['KEYS','LRANGE']);
const BLOB_HOST=/^[a-z0-9]+\.public\.blob\.vercel-storage\.com$/;
async function redis(command){
  if(!READ_ONLY.has(command[0]))throw new Error('Refusing a command that is not read only');
  const url=process.env.UPSTASH_REDIS_REST_URL||process.env.KV_REST_API_URL,token=process.env.UPSTASH_REDIS_REST_TOKEN||process.env.KV_REST_API_TOKEN;
  if(!url||!token)throw new Error('Missing UPSTASH_REDIS_REST_URL/TOKEN or KV_REST_API_URL/TOKEN');
  const r=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(command),signal:AbortSignal.timeout(8000)});
  const d=await r.json();if(!r.ok||d.error)throw new Error('Database request failed');return d.result;
}
function listingNames(){
  const src=fs.readFileSync(path.join(__dirname,'../app.js'),'utf8').split('const filters=')[0],ctx={};
  vm.runInNewContext(src+';this.data={listings};',ctx,{timeout:500});
  return new Map(ctx.data.listings.filter(x=>!x.placeholder).map(x=>[x.num,x.name]));
}
const parse=row=>{try{return typeof row==='string'?JSON.parse(row):row}catch{return null}};
async function fileState(url){
  let u;try{u=new URL(url)}catch{return 'no file address'}
  if(u.protocol!=='https:'||!BLOB_HOST.test(u.hostname))return 'not in the photo store';
  try{const r=await fetch(u,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(8000)});return r.status===200?'still reachable':r.status===404?'already gone':'unclear (HTTP '+r.status+')'}catch{return 'unclear (no answer)'}
}
async function findLeftovers(){
  const found=[];let unreadable=0;
  for(const key of await redis(['KEYS',PREFIX+'*'])){
    const num=Number(key.slice(PREFIX.length));
    for(const row of await redis(['LRANGE',key,0,-1])){
      const photo=parse(row);if(!photo){unreadable++;continue}
      if(!['removed','rejected'].includes(photo.status)||photo.fileDeletedAt)continue;
      found.push({num,id:photo.id,status:photo.status,removedAt:photo.removedAt||null,url:photo.url});
    }
  }
  found.sort((a,b)=>a.num-b.num);
  for(let i=0;i<found.length;i+=8)await Promise.all(found.slice(i,i+8).map(async p=>{p.file=await fileState(p.url)}));
  return {found,unreadable};
}
async function main(){
  const {found,unreadable}=await findLeftovers(),names=listingNames();
  for(const p of found)console.log(`#${p.num} ${names.get(p.num)||'(no current listing)'}\n  ${p.status}${p.removedAt?' '+p.removedAt.slice(0,10):''}, file ${p.file}\n  id ${p.id}\n  ${p.url}`);
  const count=(status,file)=>found.filter(p=>p.status===status&&(!file||p.file===file)).length;
  console.log(`\nRemoved photos without a confirmed file delete: ${count('removed')}, still reachable: ${count('removed','still reachable')}`);
  console.log(`Photos rejected in review: ${count('rejected')}, still reachable: ${count('rejected','still reachable')}`);
  if(unreadable)console.log(`Records that could not be read: ${unreadable}`);
  console.log('Nothing was changed or deleted.');
}
if(require.main===module)main().catch(e=>{console.error('ERROR '+e.message);process.exit(1)});
module.exports={findLeftovers,redis};
