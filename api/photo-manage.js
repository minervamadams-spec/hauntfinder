const {createHash}=require('node:crypto');
const {adminAuthorized}=require('../lib/newsletter');
const {deletePhotoFile}=require('../lib/photo-files');
const PREFIX='hauntfinder:2026:',photosKey=num=>PREFIX+'photos:'+num,linkKey=token=>PREFIX+'hostlinks:'+token;
function storageUrl(){return process.env.UPSTASH_REDIS_REST_URL||process.env.KV_REST_API_URL}
function storageToken(){return process.env.UPSTASH_REDIS_REST_TOKEN||process.env.KV_REST_API_TOKEN}
async function redis(command){const r=await fetch(storageUrl(),{method:'POST',headers:{Authorization:'Bearer '+storageToken(),'Content-Type':'application/json'},body:JSON.stringify(command)});const d=await r.json();if(!r.ok||d.error)throw Error('storage');return d.result}
const parse=x=>{try{return typeof x==='string'?JSON.parse(x):x}catch{return null}};
async function hostOwns(token,num,photo){if(typeof token!=='string'||!/^[\w-]{16,128}$/.test(token)||!photo.hostTokenHash)return false;const row=parse(await redis(['GET',linkKey(token)]));return row&&row.num===num&&createHash('sha256').update(token).digest('hex')===photo.hostTokenHash}
// Swaps one record by its exact stored value, so an upload that shifts the list
// in the meantime can never cause a different photo's record to be overwritten.
const REPLACE_SCRIPT=`for i,row in ipairs(redis.call('LRANGE',KEYS[1],0,-1)) do if row==ARGV[1] then redis.call('LSET',KEYS[1],i-1,ARGV[2]);return 1 end end;return 0`;
async function replaceRecord(key,from,to){if(!await redis(['EVAL',REPLACE_SCRIPT,1,key,from,to]))throw Error('storage')}
// Takes the photo off the site first, then deletes its file. The record keeps
// fileDeletePending until the file is confirmed gone, so a failed delete stays
// visible to the host and organizer and can be retried.
async function removePhoto(key,row){
  const photo=parse(row),pending=JSON.stringify({...photo,status:'removed',removedAt:photo.removedAt||new Date().toISOString(),fileDeletePending:true});
  if(pending!==row)await replaceRecord(key,row,pending);
  try{await deletePhotoFile(photo.url)}catch(error){console.error('Photo file delete failed for photo '+photo.id+': '+error.message);return false}
  const {fileDeletePending,...done}=parse(pending);
  // The file is already gone here. If this write fails the photo only stays listed for a harmless retry.
  try{await replaceRecord(key,pending,JSON.stringify({...done,fileDeletedAt:new Date().toISOString()}))}catch{}
  return true;
}
module.exports=async function(req,res){
  res.setHeader('Cache-Control','no-store');
  if(!['GET','POST'].includes(req.method))return res.status(405).json({error:'Method not allowed.'});
  if(!storageUrl()||!storageToken())return res.status(503).json({error:'Photos are temporarily unavailable.'});
  if(req.method==='GET'){const num=Number(req.query?.listingNum),token=String(req.query?.token||'');if(!Number.isInteger(num))return res.status(400).json({error:'Invalid request.'});try{const rows=await redis(['LRANGE',photosKey(num),0,49]),admin=adminAuthorized(req),photos=[];for(const row of rows||[]){const photo=parse(row);const fileDeletePending=photo?.status==='removed'&&photo.fileDeletePending===true;if(photo?.status!=='approved'&&!fileDeletePending)continue;if(admin||await hostOwns(token,num,photo))photos.push({id:photo.id,url:photo.url,uploadedAt:photo.uploadedAt,...(fileDeletePending?{fileDeletePending}:{})})}return res.status(200).json({photos});}catch{return res.status(503).json({error:'Photos are temporarily unavailable.'})}}
  let body=req.body;try{if(typeof body==='string')body=JSON.parse(body)}catch{return res.status(400).json({error:'Invalid request.'})}
  const num=Number(body?.listingNum),id=String(body?.id||'');if(!Number.isInteger(num)||!id)return res.status(400).json({error:'Invalid request.'});
  try{const key=photosKey(num),rows=await redis(['LRANGE',key,0,49]),index=(rows||[]).findIndex(x=>parse(x)?.id===id);if(index<0)return res.status(404).json({error:'Photo not found.'});const photo=parse(rows[index]);if(!adminAuthorized(req)&&!await hostOwns(body.token,num,photo))return res.status(403).json({error:'Not authorized.'});if(photo.fileDeletedAt)return res.status(200).json({removed:true,fileDeleted:true});if(!await removePhoto(key,rows[index]))return res.status(502).json({removed:true,fileDeleted:false,error:'This photo is off the site, but its file could not be deleted yet. Please try again in a few minutes.'});return res.status(200).json({removed:true,fileDeleted:true});}catch{return res.status(503).json({error:'Photos are temporarily unavailable.'})}
};
