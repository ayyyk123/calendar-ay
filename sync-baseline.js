// v2.136: persisted last-confirmed cloud ancestor. IndexedDB avoids repeatedly
// duplicating large calendars in localStorage (which has strict iOS quotas).
const DB_NAME='calendar-ay-sync-base';
const STORE='confirmed';
function openDb(){
  return new Promise((resolve,reject)=>{
    if(typeof indexedDB==='undefined')return reject(new Error('IndexedDB unavailable'));
    const request=indexedDB.open(DB_NAME,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(STORE);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
async function requestDb(uid,mode,operation){
  const db=await openDb();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,mode),store=tx.objectStore(STORE);
    let result;
    const request=operation(store,uid);
    request.onsuccess=()=>{result=request.result;};
    request.onerror=()=>reject(request.error);
    tx.oncomplete=()=>{db.close();resolve(result);};
    tx.onerror=()=>{db.close();reject(tx.error);};
    tx.onabort=()=>{db.close();reject(tx.error);};
  });
}
export async function readConfirmedBase(uid){
  try{return await requestDb(uid,'readonly',(s,k)=>s.get(k))||null;}
  catch(e){console.warn('동기화 기준본 조회 불가',e);return null;}
}
export async function storeConfirmedBase(uid,payload){
  try{await requestDb(uid,'readwrite',(s,k)=>s.put(payload,k));return true;}
  catch(e){console.warn('동기화 기준본 저장 불가',e);return false;}
}
