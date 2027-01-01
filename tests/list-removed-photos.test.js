const test=require('node:test');
const assert=require('node:assert/strict');
const {findLeftovers,redis}=require('../scripts/list-removed-photos');
const HOST='https://photostore.public.blob.vercel-storage.com/';
test('lists every removed or rejected photo whose file was not confirmed deleted, using reads only',async t=>{
  const env={UPSTASH_REDIS_REST_URL:'https://example.upstash.io',UPSTASH_REDIS_REST_TOKEN:'test-token'},saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]])),originalFetch=global.fetch,sent=[];
  Object.assign(process.env,env);
  t.after(()=>{global.fetch=originalFetch;for(const k of Object.keys(env)){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}});
  const row=(id,status,extra={})=>JSON.stringify({id,status,url:HOST+id+'.jpg',...extra});
  const lists={'hauntfinder:2026:photos:7':[row('gone','removed'),'not json',...Array.from({length:60},(_,i)=>row('live'+i,'approved')),row('deep','removed',{removedAt:'2026-10-20T00:00:00Z'})],'hauntfinder:2026:photos:3':[row('done','removed',{fileDeletedAt:'2027-01-01T00:00:00Z'}),row('stuck','removed',{fileDeletePending:true}),row('no','rejected'),row('wait','pending'),row('odd','removed',{url:'https://example.com/x.jpg'}),row('none','removed',{url:undefined}),row('err','removed')]};
  global.fetch=async(url,opts)=>{
    if(String(url).startsWith(env.UPSTASH_REDIS_REST_URL)){const c=JSON.parse(opts.body);sent.push(c[0]);return {ok:true,json:async()=>({result:c[0]==='KEYS'?Object.keys(lists):c[3]===-1?lists[c[1]]:lists[c[1]].slice(c[2],c[3]+1)})}}
    assert.equal(opts.method,'HEAD');assert.equal(opts.headers,undefined,'no credential is sent to a photo link');assert.ok(String(url).startsWith(HOST));
    return {status:/gone/.test(url)?404:/err/.test(url)?500:200};
  };
  const {found,unreadable}=await findLeftovers();
  assert.deepEqual(found.map(p=>[p.num,p.id,p.status,p.file]),[[3,'stuck','removed','still reachable'],[3,'no','rejected','still reachable'],[3,'odd','removed','not in the photo store'],[3,'none','removed','no file address'],[3,'err','removed','unclear (HTTP 500)'],[7,'gone','removed','already gone'],[7,'deep','removed','still reachable']]);
  assert.equal(unreadable,1);assert.deepEqual([...new Set(sent)].sort(),['KEYS','LRANGE']);
  const before=sent.length;for(const c of ['DEL','LSET','EVAL','SET'])await assert.rejects(redis([c,'x']),/not read only/);assert.equal(sent.length,before);
});
