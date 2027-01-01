const {del}=require('@vercel/blob');
// Deletes one stored photo file from Vercel Blob. Resolves only when the store
// accepted the delete; every other outcome throws, so a caller can never report
// a file as gone when it may still be reachable.
const DELETE_TIMEOUT_MS=8000;
const BLOB_HOST=/^([a-z0-9]+)\.public\.blob\.vercel-storage\.com$/;
// Vercel reports success when asked to delete a file it cannot find, so the
// token has to belong to the store named in the photo's own URL. Older photos
// may sit in the legacy BLOB_READ_WRITE_TOKEN store.
function tokenFor(url){
  let parsed;try{parsed=new URL(url)}catch{throw new Error('Photo has no stored file URL')}
  const store=parsed.protocol==='https:'&&parsed.hostname.match(BLOB_HOST)?.[1];
  if(!store)throw new Error('Photo is not in a known store');
  const token=[process.env.PHOTOS_READ_WRITE_TOKEN,process.env.BLOB_READ_WRITE_TOKEN].find(t=>String(t||'').split('_')[3]?.toLowerCase()===store);
  if(!token)throw new Error('No credential for the store holding this photo');
  return token;
}
async function deletePhotoFile(url,{timeoutMs=DELETE_TIMEOUT_MS}={}){
  const token=tokenFor(url),controller=new AbortController();let timer;
  // The SDK retries for minutes by default. The race bounds the wait even while
  // it is sleeping between attempts; the abort stops any later attempt.
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('Photo file delete timed out'))},timeoutMs)});
  try{await Promise.race([del(url,{token,abortSignal:controller.signal}),timeout])}finally{clearTimeout(timer)}
}
module.exports={deletePhotoFile};
