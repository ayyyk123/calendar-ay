// v2.136 - pure three-way merge. This module does not contact Firebase or mutate input.
// Only non-overlapping modifications are combined automatically. Ambiguous modifications
// are returned for explicit user resolution.
const absent=Symbol('not-present');
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const same=(a,b)=>a===absent||b===absent?a===b:JSON.stringify(a)===JSON.stringify(b);
const duplicate=v=>v===absent?absent:JSON.parse(JSON.stringify(v));
const setFields=new Set(['doneDates','excludedDates','skipDates','paymentDeliveredDates']);
function identityKey(arrays){
  const objects=arrays.flat().filter(x=>x!==absent);
  if(!objects.length)return '';
  if(objects.every(x=>isObj(x)&&typeof x.id==='string'&&x.id))return 'id';
  if(objects.every(x=>isObj(x)&&typeof x.key==='string'&&x.key))return 'key';
  return '';
}
function setMerge(base,local,remote){
  const b=new Set(base),l=new Set(local),r=new Set(remote);
  const result=[];
  for(const value of [...base,...local,...remote]){
    if(result.includes(value))continue;
    const old=b.has(value), left=l.has(value),right=r.has(value);
    if(left===right?left:(left!==old?left:right))result.push(value);
  }
  return result;
}
function humanPath(path){
  return path.replace(/^state\./,'').replace(/\.events\[/g,' · 일정 ').replace(/\.workMemos\./g,' · 업무 ')
    .replace(/\.scenarios\[/g,' · 시간표 ').replace(/\./g,' › ');
}
export function mergeCalendarStates(base,local,remote,resolutions={}){
  const conflicts=[];
  function conflict(path,b,l,r){
    const key=path||'state';
    conflicts.push({key,label:humanPath(key),base:b===absent?undefined:b,local:l===absent?undefined:l,remote:r===absent?undefined:r});
    const choice=resolutions[key];
    return duplicate(choice==='remote'?r:l);
  }
  function walk(b,l,r,path){
    if(same(l,r))return duplicate(l);
    if(same(b,l))return duplicate(r);
    if(same(b,r))return duplicate(l);
    if(b===absent||l===absent||r===absent)return conflict(path,b,l,r);
    if(Array.isArray(b)&&Array.isArray(l)&&Array.isArray(r)){
      const field=path.split('.').pop();
      if(setFields.has(field)&&[b,l,r].every(arr=>arr.every(x=>typeof x==='string')))
        return setMerge(b,l,r);
      const id=identityKey([b,l,r]);
      if(!id)return conflict(path,b,l,r);
      const lookup=a=>new Map(a.map(x=>[x[id],x]));
      const bm=lookup(b), lm=lookup(l),rm=lookup(r);
      if([bm.size,lm.size,rm.size].some((size,i)=>size!==[b,l,r][i].length))return conflict(path,b,l,r);
      const merged=new Map();
      const all=[...new Set([...bm.keys(),...lm.keys(),...rm.keys()])];
      for(const k of all){
        const item=walk(bm.has(k)?bm.get(k):absent,lm.has(k)?lm.get(k):absent,rm.has(k)?rm.get(k):absent,`${path}[${k}]`);
        if(item!==absent)merged.set(k,item);
      }
      const commonBase=b.map(x=>x[id]).filter(k=>lm.has(k)&&rm.has(k));
      const lOrder=l.map(x=>x[id]).filter(k=>commonBase.includes(k));
      const rOrder=r.map(x=>x[id]).filter(k=>commonBase.includes(k));
      const bOrder=commonBase.filter(k=>bm.has(k));
      const lMoved=!same(lOrder,bOrder),rMoved=!same(rOrder,bOrder);
      let order;
      if(lMoved&&rMoved&&!same(lOrder,rOrder)){
        const chosen=conflict(`${path}.__order__`,bOrder,lOrder,rOrder);
        order=Array.isArray(chosen)?chosen:[];
      }else order=lMoved?l.map(x=>x[id]):r.map(x=>x[id]);
      for(const k of [...order,...l.map(x=>x[id]),...r.map(x=>x[id]),...b.map(x=>x[id])]){
        if(merged.has(k)&&!order.includes(k))order.push(k);
      }
      return order.filter((k,i)=>order.indexOf(k)===i&&merged.has(k)).map(k=>merged.get(k));
    }
    if(isObj(b)&&isObj(l)&&isObj(r)){
      const merged={};
      for(const k of new Set([...Object.keys(b),...Object.keys(l),...Object.keys(r)])){
        const val=walk(Object.hasOwn(b,k)?b[k]:absent,Object.hasOwn(l,k)?l[k]:absent,Object.hasOwn(r,k)?r[k]:absent,`${path}.${k}`);
        if(val!==absent)merged[k]=val;
      }
      return merged;
    }
    return conflict(path,b,l,r);
  }
  const result=walk(base,local,remote,'state');
  return {merged:result===absent?{}:result,conflicts};
}
