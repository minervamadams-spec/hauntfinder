const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {createHash}=require('node:crypto');
const handler=require('../api/photo-manage');
const photosHandler=require('../api/photos');
const {deletePhotoFile}=require('../lib/photo-files');
// The real @vercel/blob SDK runs here against a local stand-in for the Blob API,
// and Redis is an in-memory map. Nothing leaves this machine.
const KEY='hauntfinder:2026:photos:3',HOST_TOKEN='good-host-token-1234',ADMIN={authorization:'Bearer '+'x'.repeat(32)};
const STORE='https://photostore.public.blob.vercel-storage.com/',LEGACY='https://legacystore.public.blob.vercel-storage.com/';
const ENV={UPSTASH_REDIS_REST_URL:'https://example.upstash.io',UPSTASH_REDIS_REST_TOKEN:'test-token',CRON_SECRET:'x'.repeat(32),PHOTOS_READ_WRITE_TOKEN:'vercel_blob_rw_PhotoStore_secretone',BLOB_READ_WRITE_TOKEN:'vercel_blob_rw_LegacyStore_secrettwo'};
function response(){return {headers:{},statusCode:200,setHeader(k,v){this.headers[k]=v},status(n){this.statusCode=n;return this},json(body){this.body=body;return this}}}
const record=(id,extra={})=>JSON.stringify({id,url:STORE+'host-photos/3/'+id+'.jpg',pathname:'host-photos/3/'+id+'.jpg',status:'approved',uploadedAt:'2026-10-14T00:00:00Z',hostTokenHash:createHash('sha256').update(HOST_TOKEN).digest('hex'),...extra});
async function setup(t,rows){
  const store=new Map([[KEY,rows],['hauntfinder:2026:hostlinks:'+HOST_TOKEN,JSON.stringify({num:3})]]);
  const ctx={store,deletes:[],blobMode:'ok',failSwap:0,swaps:0,beforeSwap:null,onDelete:null,rows:()=>store.get(KEY).map(r=>JSON.parse(r))};
  const server=http.createServer((req,res)=>{let data='';req.on('data',c=>data+=c);req.on('end',()=>{
    ctx.deletes.push({path:req.url,auth:req.headers.authorization,urls:JSON.parse(data).urls});ctx.onDelete?.();
    if(ctx.blobMode==='hang')return;
    res.setHeader('content-type','application/json');
    if(ctx.blobMode==='forbidden'){res.statusCode=403;return res.end(JSON.stringify({error:{code:'forbidden',message:'no'}}))}
    if(ctx.blobMode==='down'){res.statusCode=503;return res.end(JSON.stringify({error:{code:'service_unavailable',message:'down'}}))}
    res.end('null');
  })});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const env={...ENV,VERCEL_BLOB_API_URL:'http://127.0.0.1:'+server.address().port},saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  const originalFetch=global.fetch,originalError=console.error;ctx.logs=[];console.error=(...a)=>ctx.logs.push(a.join(' '));
  global.fetch=async(url,opts)=>{
    if(!String(url).startsWith(ENV.UPSTASH_REDIS_REST_URL))return originalFetch(url,opts);
    const c=JSON.parse(opts.body),ok=result=>({ok:true,json:async()=>({result})});
    if(c[0]==='GET')return ok(store.get(c[1])??null);
    if(c[0]==='LRANGE')return ok([...(store.get(c[1])||[])]);
    if(c[0]==='EVAL'){assert.match(c[1],/row==ARGV\[1\]/);ctx.swaps++;ctx.beforeSwap?.();if(ctx.failSwap===ctx.swaps)return {ok:false,json:async()=>({error:'down'})};const list=store.get(c[3]),i=list.indexOf(c[4]);if(i<0)return ok(0);list[i]=c[5];return ok(1)}
    throw new Error('unexpected redis command '+c[0]);
  };
  t.after(()=>{global.fetch=originalFetch;console.error=originalError;for(const k of Object.keys(env)){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}server.closeAllConnections();server.close()});
  ctx.remove=async(id,{token=HOST_TOKEN,headers={}}={})=>{const res=response();await handler({method:'POST',headers,query:{},body:{listingNum:3,id,token}},res);return res};
  ctx.owned=async(headers={})=>{const res=response();await handler({method:'GET',headers,query:{listingNum:'3',token:HOST_TOKEN}},res);return res.body.photos};
  ctx.publicIds=async()=>{const res=response();await photosHandler({method:'GET',headers:{},query:{num:'3'}},res);return res.body.photos.map(p=>p.id)};
  return ctx;
}
test('host removal hides the photo first, then deletes only its own stored file',async t=>{
  const ctx=await setup(t,[record('a'),record('b')]);
  let statusAtDelete;ctx.onDelete=()=>{statusAtDelete=ctx.rows()[0].status};
  const res=await ctx.remove('a');
  assert.equal(res.statusCode,200);assert.deepEqual(res.body,{removed:true,fileDeleted:true});
  assert.equal(statusAtDelete,'removed','already off the site when the delete is sent');
  assert.equal(ctx.deletes.length,1);assert.match(ctx.deletes[0].path,/\/delete$/);
  assert.deepEqual(ctx.deletes[0].urls,[STORE+'host-photos/3/a.jpg']);assert.equal(ctx.deletes[0].auth,'Bearer '+ENV.PHOTOS_READ_WRITE_TOKEN);
  const [a,b]=ctx.rows();assert.equal(a.status,'removed');assert.ok(a.removedAt&&a.fileDeletedAt);assert.equal(a.fileDeletePending,undefined);
  assert.equal(JSON.stringify(b),record('b'),'the other photo is untouched');
  assert.deepEqual(await ctx.publicIds(),['b']);assert.deepEqual((await ctx.owned()).map(p=>p.id),['b']);
  await ctx.remove('a');assert.equal(ctx.deletes.length,1,'a finished removal is not repeated');
});
test('organizer removal deletes the file too; strangers and unknown ids delete nothing',async t=>{
  const ctx=await setup(t,[record('a',{hostTokenHash:undefined})]);
  assert.equal((await ctx.remove('a',{token:'someone-elses-token-99'})).statusCode,403);
  assert.equal((await ctx.remove('a')).statusCode,403,'a host cannot remove an organizer photo');
  assert.equal((await ctx.remove('zzz',{headers:ADMIN})).statusCode,404);
  assert.equal(ctx.deletes.length,0);assert.equal(ctx.rows()[0].status,'approved');
  assert.equal((await ctx.remove('a',{headers:ADMIN})).statusCode,200);assert.equal(ctx.deletes.length,1);
});
test('a failed file delete is reported, keeps the photo hidden, and can be retried',async t=>{
  const ctx=await setup(t,[record('a')]);ctx.blobMode='forbidden';
  let res=await ctx.remove('a');
  assert.equal(res.statusCode,502);assert.equal(res.body.removed,true);assert.equal(res.body.fileDeleted,false);assert.match(res.body.error,/try again/);
  assert.deepEqual(await ctx.publicIds(),[],'never shown publicly again');
  const [pending]=await ctx.owned();assert.equal(pending.id,'a');assert.equal(pending.fileDeletePending,true,'still listed for the host to retry');
  assert.equal((await ctx.owned(ADMIN))[0].fileDeletePending,true,'and for the organizer');
  assert.ok(ctx.logs.length&&!/secretone|secrettwo|good-host-token/.test(ctx.logs.join()+JSON.stringify(res.body)),'logged without secrets');
  const removedAt=ctx.rows()[0].removedAt;ctx.blobMode='ok';res=await ctx.remove('a');
  assert.equal(res.statusCode,200);assert.ok(ctx.rows()[0].fileDeletedAt);assert.equal(ctx.rows()[0].removedAt,removedAt);assert.deepEqual(await ctx.owned(),[]);
});
test('the file is kept if the photo could not first be taken off the site',async t=>{
  const ctx=await setup(t,[record('a')]);ctx.failSwap=1;
  assert.equal((await ctx.remove('a')).statusCode,503);assert.equal(ctx.deletes.length,0);assert.equal(ctx.rows()[0].status,'approved');
});
test('a lost final record write still reports the deletion and stays retryable',async t=>{
  const ctx=await setup(t,[record('a')]);ctx.failSwap=2;
  assert.equal((await ctx.remove('a')).statusCode,200);assert.equal(ctx.rows()[0].fileDeletePending,true);
  assert.equal((await ctx.remove('a')).statusCode,200);assert.ok(ctx.rows()[0].fileDeletedAt);
});
test('an upload landing during removal is never overwritten',async t=>{
  const ctx=await setup(t,[record('a')]);let n=0;ctx.beforeSwap=()=>ctx.store.get(KEY).unshift(record('new'+(++n)));
  assert.equal((await ctx.remove('a')).statusCode,200);
  assert.deepEqual(ctx.rows().map(r=>[r.id,r.status]),[['new2','approved'],['new1','approved'],['a','removed']]);
});
test('the credential must match the store in the photo URL',async t=>{
  const ctx=await setup(t,[]);
  await deletePhotoFile(LEGACY+'photos/3/old.jpg');assert.equal(ctx.deletes[0].auth,'Bearer '+ENV.BLOB_READ_WRITE_TOKEN,'legacy store uses the legacy credential');
  for(const url of ['https://otherstore.public.blob.vercel-storage.com/x.jpg','https://example.com/x.jpg','http://photostore.public.blob.vercel-storage.com/x.jpg','/assets/x.jpg',undefined])await assert.rejects(deletePhotoFile(url));
  delete process.env.PHOTOS_READ_WRITE_TOKEN;await assert.rejects(deletePhotoFile(STORE+'x.jpg'),/No credential/);
  assert.equal(ctx.deletes.length,1,'no delete is sent when the store does not match');
});
test('a hanging or failing store gives up at the time limit',async t=>{
  const ctx=await setup(t,[]);
  for(const mode of ['hang','down']){ctx.blobMode=mode;const start=Date.now();await assert.rejects(deletePhotoFile(STORE+'x.jpg',{timeoutMs:200}),/timed out/);assert.ok(Date.now()-start<1500,mode)}
});
