// Account-wide PIN policy; platform credentials stay local to the device.
const enc=new TextEncoder(), dec=new TextDecoder();
const bytes=x=>new Uint8Array(x);
const b64=x=>btoa(String.fromCharCode(...bytes(x))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const un64=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(s.length/4)*4,'=')),c=>c.charCodeAt(0));
const random=n=>crypto.getRandomValues(new Uint8Array(n));
const digest=x=>crypto.subtle.digest('SHA-256',x);
const equal=(a,b)=>a.length===b.length&&a.reduce((r,v,i)=>r|(v^b[i]),0)===0;
const pinOK=s=>/^\d{6}$/.test(s);
const rounds=600000;
async function pinHash(pin,salt){
  const key=await crypto.subtle.importKey('raw',enc.encode(pin),'PBKDF2',false,['deriveBits']);
  return b64(await crypto.subtle.deriveBits({name:'PBKDF2',salt:un64(salt),iterations:rounds,hash:'SHA-256'},key,256));
}
async function makePIN(pin){const salt=b64(random(16));return {salt,hash:await pinHash(pin,salt)};}
async function matchPIN(pin,p){return pinOK(pin)&&!!p&&equal(un64(await pinHash(pin,p.salt)),un64(p.hash));}
function checkClient(data,type,challenge){const c=JSON.parse(dec.decode(data));if(c.type!==type||c.challenge!==b64(challenge)||c.origin!==location.origin||c.crossOrigin===true)throw Error('인증 요청이 일치하지 않습니다.');}
async function checkAuthData(data){const a=bytes(data);if(a.length<37||!equal(a.slice(0,32),bytes(await digest(enc.encode(location.hostname))))||(a[32]&5)!==5)throw Error('기기 사용자 인증을 확인하지 못했습니다.');}
// WebAuthn ES256 signatures are ASN.1 DER; Web Crypto uses 64-byte r||s.
function derToRaw(signature){const a=bytes(signature);let i=0;if(a[i++]!==48||a[i++]!==a.length-2)throw Error('서명 형식 오류');const out=new Uint8Array(64);for(let j=0;j<2;j++){if(a[i++]!==2)throw Error('서명 형식 오류');let n=a[i++];if(n<1||n>33||i+n>a.length)throw Error('서명 길이 오류');let v=a.slice(i,i+n);i+=n;if(v.length===33){if(v[0]!==0)throw Error('서명 값 오류');v=v.slice(1);}out.set(v,j*32+32-v.length);}if(i!==a.length)throw Error('서명 형식 오류');return out;}
async function createPasskey(user){
  const challenge=random(32);
  const handle=random(32); // Distinct local registration; do not replace another browser's passkey.
  const c=await navigator.credentials.create({publicKey:{challenge,rp:{name:'My Calendar',id:location.hostname},user:{id:handle,name:user.email||user.uid,displayName:'My Calendar'},pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'required',userVerification:'required'},attestation:'none',timeout:60000}});
  if(!c)throw Error('패스키 등록이 취소되었습니다.');
  checkClient(c.response.clientDataJSON,'webauthn.create',challenge);
  const publicKey=c.response.getPublicKey?.();
  if(!publicKey)throw Error('이 브라우저는 패스키 공개키 기능을 지원하지 않습니다. PIN을 사용해 주세요.');
  if(c.response.getAuthenticatorData)await checkAuthData(c.response.getAuthenticatorData());
  await crypto.subtle.importKey('spki',publicKey,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
  return {id:b64(c.rawId),publicKey:b64(publicKey)};
}
async function usePasskey(p){
  const challenge=random(32);
  const c=await navigator.credentials.get({publicKey:{challenge,rpId:location.hostname,allowCredentials:[{id:un64(p.id),type:'public-key',transports:['internal']}],userVerification:'required',timeout:60000}});
  if(!c||b64(c.rawId)!==p.id)throw Error('등록한 패스키를 확인하지 못했습니다.');
  const r=c.response;checkClient(r.clientDataJSON,'webauthn.get',challenge);await checkAuthData(r.authenticatorData);
  const data=bytes(r.authenticatorData), hash=bytes(await digest(r.clientDataJSON)), joined=new Uint8Array(data.length+hash.length);joined.set(data);joined.set(hash,data.length);
  const key=await crypto.subtle.importKey('spki',un64(p.publicKey),{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
  if(!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,derToRaw(r.signature),joined))throw Error('패스키 서명이 올바르지 않습니다.');
}
// One weekly interval, in the device's local time. Overnight intervals belong to their start day.
export function normalizeWorkHours(v){
  const time=x=>typeof x==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(x);
  const days=[...new Set((Array.isArray(v?.days)?v.days:[]).filter(d=>Number.isInteger(d)&&d>=0&&d<=6))];
  const start=time(v?.start)?v.start:'09:00',end=time(v?.end)?v.end:'18:00';
  return {enabled:!!v?.enabled&&days.length>0&&start!==end,days:days.length?days:[1,2,3,4,5],start,end};
}
export function workHoursState(v,now=new Date()){
  if(!v?.enabled)return {active:false,next:Infinity};
  const minutes=x=>{const [h,m]=x.split(':').map(Number);return h*60+m;};
  const start=minutes(v.start),end=minutes(v.end),t=now.getTime();let active=false,next=Infinity;
  for(let i=-1;i<=8;i++){
    const day=new Date(now.getFullYear(),now.getMonth(),now.getDate()+i);
    if(!v.days.includes(day.getDay()))continue;
    const a=new Date(day);a.setHours(0,start,0,0);const b=new Date(day);b.setHours(0,end+(end<start?1440:0),0,0);
    if(t>=+a&&t<+b)active=true;
    if(+a>t)next=Math.min(next,+a);if(+b>t)next=Math.min(next,+b);
  }
  return {active,next};
}
export function initPrivacyLock({reauthenticate,shared,claimPip=()=>false}){
  const $=id=>document.getElementById(id), lock=$('privacyLockDlg'), settings=$('privacySettingsDlg'), root=document.documentElement;
  let user=null, config=null, locked=false, busy=false, settingsBusy=false, hiddenAt=0, lastActivity=Date.now(), timer=0, cooldownTimer=0, epoch=0, mode='pin';
  let revision=-1, unsubscribe=null, pendingMutation=null, generation=0, pipExempt=false, wasExempt=false, keepUnlocked=false;
  // Initial calendar loading waits for the policy and actual unlock, not just policy retrieval.
  const accessWaiters=new Set();
  const canLoad=uid=>!!user&&user.uid===uid&&revision>=0&&!locked;
  function settleAccess(cancel=false){
    for(const w of accessWaiters){
      if(cancel||canLoad(w.uid)){accessWaiters.delete(w);w.resolve(!cancel);}
    }
  }
  const key=()=>`calendarPrivacy:v1:${user.uid}`;
  const faceKey=()=>`${key()}:face`;
  const attemptsKey=()=>`${key()}:attempts`;
  const readLegacy=()=>{try{const v=JSON.parse(localStorage.getItem(key())||'null');return v?.pin?.hash&&v?.pin?.salt?v:null;}catch{return null;}};
  const readFace=()=>{try{return JSON.parse(localStorage.getItem(faceKey())||'null');}catch{return null;}};
  function saveFace(face){if(face)localStorage.setItem(faceKey(),JSON.stringify(face));else localStorage.removeItem(faceKey());if(config){config={...config};if(face)config.face=face;else delete config.face;}}
  function normalize(v){return v?.enabled&&v.pin?.hash&&v.pin?.salt?{pin:v.pin,delay:[0,1,5,10].includes(v.delay)?v.delay:0,workHours:normalizeWorkHours(v.workHours),...(readFace()?{face:readFace()}:{})}:null;}
  function applyPolicy(v,{initial=false,own=false}={}){
    const rev=Number(v?.revision)||0;if(!initial&&rev<=revision)return;
    revision=rev;config=normalize(v);if(!config){wasExempt=false;keepUnlocked=false;}updateIndicator();
    if(!config){if(locked)unlock();clearTimeout(timer);settleAccess();return;}
    if(pipExempt){clearTimeout(timer);return;}
    if(initial||!own){if(locked){epoch++;busy=false;setMode(config.face&&canFace()?'face':'pin');updateCooldown();}else lockNow();}
    else if(!locked){lastActivity=Date.now();schedule();}
  }
  async function persist(v){
    const u=user,gen=generation,mutation=crypto.randomUUID?.()||b64(random(16));pendingMutation=mutation;
    try{const result=await shared.write(u,revision,v?{enabled:true,pin:v.pin,delay:v.delay,workHours:normalizeWorkHours(v.workHours)}:{enabled:false},mutation);
      if(gen!==generation||user?.uid!==u.uid)throw Error('계정이 변경되었습니다.');
      applyPolicy(result,{own:true});
    }finally{if(pendingMutation===mutation)pendingMutation=null;}
  }
  const getAttempts=()=>{try{return JSON.parse(localStorage.getItem(attemptsKey())||'{}')||{};}catch{return {};}};
  const resetAttempts=()=>{try{localStorage.removeItem(attemptsKey());}catch{}};
  const msg=(s='')=>{$('privacyLockMessage').textContent=s;};
  const settingMsg=(s='')=>{$('privacySettingsMessage').textContent=s;};
  const show=d=>{if(!d.open)d.showModal();};
  const close=d=>{if(d.open)d.close();};
  const visible=(id,yes)=>{$(id).hidden=!yes;};
  const canFace=()=>!!((/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1))&&window.isSecureContext&&window.PublicKeyCredential&&navigator.credentials&&crypto.subtle);
  function updateIndicator(){visible('privacyQuickLock',!!config&&!pipExempt);visible('privacyKeepUnlocked',!!config&&!pipExempt&&!locked);const hold=$('privacyKeepUnlocked');hold.setAttribute('aria-pressed',String(keepUnlocked));const label=keepUnlocked?'잠금 해제 유지 중 · 누르면 유지 해제':'잠금 해제 유지 · 누르면 자동 잠금 일시 중지';hold.title=label;hold.setAttribute('aria-label',label);$('privacySettingsSummary').textContent=config?(config.face?'PIN · 패스키 사용 중':'PIN 사용 중'):'사용 안 함';}
  function renderDots(){const n=$('privacyPIN').value.length;document.querySelectorAll('#privacyDots i').forEach((e,i)=>e.classList.toggle('filled',i<n));}
  function clearPIN(){$('privacyPIN').value='';renderDots();}
  function setMode(next){mode=next;clearPIN();$('privacyRecoveryPassword').value='';visible('privacyPINForm',next==='pin');visible('privacyFacePanel',next==='face');visible('privacyRecoveryForm',next==='recovery');visible('privacyForgot',next!=='recovery');visible('privacyBack',next==='recovery');visible('privacyUseFace',next==='pin'&&!!config?.face&&canFace());msg();}
  function remaining(){return Math.max(0,Math.ceil(((getAttempts().until||0)-Date.now())/1000));}
  function updateCooldown(){clearTimeout(cooldownTimer);if(!locked)return;const s=remaining();$('privacyPIN').disabled=busy||s>0;$('privacyPINSubmit').disabled=busy||s>0;document.querySelectorAll('#privacyKeypad button').forEach(b=>b.disabled=busy||s>0);if(s){msg(`입력 제한 · ${s}초 후 다시 시도해 주세요.`);cooldownTimer=setTimeout(updateCooldown,1000);}else if($('privacyLockMessage').textContent.startsWith('입력 제한'))msg();}
  function lockNow(){if(!user||!config||locked||pipExempt)return;locked=true;keepUnlocked=false;wasExempt=false;updateIndicator();epoch++;busy=false;settingsBusy=false;clearTimeout(timer);close(settings);$('privacySettingsForm').reset();$('privacyRecoveryForm').reset();root.dataset.privacyLocked='true';setMode(config.face&&canFace()?'face':'pin');show(lock);updateCooldown();}
  function unlock(){locked=false;keepUnlocked=false;updateIndicator();epoch++;busy=false;clearTimeout(cooldownTimer);resetAttempts();clearPIN();$('privacyRecoveryPassword').value='';close(lock);delete root.dataset.privacyLocked;lastActivity=Date.now();hiddenAt=document.hidden?Date.now():0;wasExempt=false;schedule();settleAccess();}
  function schedule({returning=false}={}){
    clearTimeout(timer);if(!config||locked||!user||settingsBusy||pipExempt||keepUnlocked)return;
    const now=Date.now(),work=workHoursState(config.workHours,new Date(now));
    if(work.active){wasExempt=true;timer=setTimeout(schedule,Math.max(10,work.next-now+10));return;}
    if(wasExempt){wasExempt=false;lastActivity=now;hiddenAt=document.hidden?now:0;returning=false;}
    const ms=config.delay*60000;
    if(returning&&hiddenAt&&now-hiddenAt>=ms){lockNow();return;}
    const left=document.hidden?ms-(now-(hiddenAt||now)):ms>0?ms-(now-lastActivity):Infinity;
    if(left<=0){lockNow();return;}
    const wait=Math.min(left,work.next-now+10);if(Number.isFinite(wait))timer=setTimeout(schedule,Math.max(10,wait));
  }
  function activity(){if(!locked&&config){lastActivity=Date.now();schedule();}}
  for(const ev of ['pointerdown','keydown','touchstart','wheel'])document.addEventListener(ev,activity,{passive:true,capture:true});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){hiddenAt=Date.now();schedule();}else{schedule({returning:true});hiddenAt=0;lastActivity=Date.now();schedule();}});
  window.addEventListener('pagehide',()=>{if(config&&!locked&&!keepUnlocked)lockNow();});
  window.addEventListener('pageshow',e=>{if(e.persisted&&config&&!keepUnlocked)lockNow();});
  // Any newly opened underlying modal must not cover the lock dialog.
  new MutationObserver(()=>{if(!locked)return;const dialogs=[...document.querySelectorAll('dialog[open]')];if(!lock.open){show(lock);return;}if(dialogs.some(d=>d!==lock&&!d.dataset.privacyUnder)){dialogs.filter(d=>d!==lock).forEach(d=>d.dataset.privacyUnder='1');close(lock);show(lock);}}).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});
  document.addEventListener('close',e=>{if(e.target instanceof HTMLDialogElement)delete e.target.dataset.privacyUnder;},true);
  lock.addEventListener('cancel',e=>e.preventDefault());
  $('privacyQuickLock').onclick=lockNow;
  // Temporary, per-document override; never saved or synced to other devices.
  $('privacyKeepUnlocked').onclick=()=>{
    if(!user||!config||locked||pipExempt||settingsBusy)return;
    keepUnlocked=!keepUnlocked;updateIndicator();
    lastActivity=Date.now();hiddenAt=document.hidden?lastActivity:0;wasExempt=false;
    schedule();
  };
  $('privacySettingsOpen').onclick=()=>{if(!user||locked||pipExempt)return;const dlg=$('settingsDlg');close(dlg);$('privacySettingsForm').reset();settingMsg();renderSettings();show(settings);};
  function renderSettings(){if(!settingsBusy)settings.querySelectorAll('button,input,select').forEach(e=>e.disabled=false);visible('privacyCurrentPINWrap',!!config);visible('privacyDisable',!!config);visible('privacyFaceEnable',!!config&&!config.face&&canFace());visible('privacyFaceRemove',!!config?.face);$('privacyDelay').value=String(config?.delay??0);const w=normalizeWorkHours(config?.workHours);$('privacyWorkEnabled').checked=w.enabled;$('privacyWorkStart').value=w.start;$('privacyWorkEnd').value=w.end;settings.querySelectorAll('[name=privacyWorkDay]').forEach(e=>e.checked=w.days.includes(Number(e.value)));toggleHours();$('privacyPINSettingsTitle').textContent=config?'PIN 변경':'6자리 PIN 설정';$('privacySettingsState').textContent=config?(config.face?'PIN 및 기기 인증 사용 중':'PIN 잠금 사용 중'):'잠금이 꺼져 있습니다.';}
  function toggleHours(){visible('privacyWorkFields',$('privacyWorkEnabled').checked);}
  $('privacyWorkEnabled').onchange=toggleHours;
  function settingBusy(value){settingsBusy=value;settings.querySelectorAll('button,input,select').forEach(e=>e.disabled=value);if(!value){lastActivity=Date.now();schedule({returning:!document.hidden});}}
  settings.addEventListener('cancel',e=>{if(settingsBusy)e.preventDefault();});
  settings.addEventListener('close',()=>{if(!settingsBusy)$('privacySettingsForm').reset();});
  $('privacySettingsClose').onclick=()=>close(settings);
  async function checkCurrent(){if(config&&!await matchPIN($('privacyCurrentPIN').value,config.pin))throw Error('현재 PIN을 정확히 입력해 주세요.');}
  $('privacySettingsForm').onsubmit=async e=>{e.preventDefault();if(!user||locked||settingsBusy)return;const ticket=epoch;settingBusy(true);settingMsg();try{const newPIN=$('privacyNewPIN').value, confirmPIN=$('privacyConfirmPIN').value;await checkCurrent();let next=config?{...config}:{};if(newPIN||confirmPIN||!config){if(!pinOK(newPIN)||newPIN!==confirmPIN)throw Error('동일한 숫자 6자리 PIN을 두 번 입력해 주세요.');next.pin=await makePIN(newPIN);}next.delay=Number($('privacyDelay').value);const workHours={enabled:$('privacyWorkEnabled').checked,days:[...settings.querySelectorAll('[name=privacyWorkDay]:checked')].map(e=>Number(e.value)),start:$('privacyWorkStart').value,end:$('privacyWorkEnd').value};next.workHours=normalizeWorkHours(workHours);if(workHours.enabled&&(!workHours.days.length||!next.workHours.enabled))throw Error('요일을 선택하고 시작·종료 시간을 다르게 설정해 주세요.');if(ticket!==epoch||locked)return;await persist(next);resetAttempts();updateIndicator();$('privacySettingsForm').reset();renderSettings();settingMsg('잠금 설정이 저장되었습니다.');}catch(e){settingMsg(e.message||'설정을 저장하지 못했습니다.');}finally{settingBusy(false);}};
  $('privacyDisable').onclick=async()=>{if(!config||settingsBusy||locked)return;const ticket=epoch;settingBusy(true);try{await checkCurrent();if(ticket!==epoch||locked)return;await persist(null);resetAttempts();updateIndicator();$('privacySettingsForm').reset();renderSettings();settingMsg('모든 기기의 잠금을 해제했습니다.');}catch(e){settingMsg(e.message);}finally{settingBusy(false);}};
  $('privacyFaceEnable').onclick=async()=>{if(!config||settingsBusy||locked)return;const ticket=epoch;settingBusy(true);try{const face=await createPasskey(user);if(ticket!==epoch||locked)return;saveFace(face);updateIndicator();renderSettings();settingMsg('기기 인증이 등록되었습니다.');}catch(e){settingMsg(e.name==='NotAllowedError'?'등록이 취소되었거나 기기 인증을 사용할 수 없습니다.':e.message||'패스키를 등록하지 못했습니다.');}finally{settingBusy(false);}};
  $('privacyFaceRemove').onclick=async()=>{if(!config||settingsBusy||locked)return;const ticket=epoch;settingBusy(true);try{await checkCurrent();if(ticket!==epoch||locked)return;saveFace(null);updateIndicator();renderSettings();settingMsg('패스키 연결을 해제했습니다.');}catch(e){settingMsg(e.message);}finally{settingBusy(false);}};
  $('privacyPIN').oninput=()=>{$('privacyPIN').value=$('privacyPIN').value.replace(/\D/g,'').slice(0,6);renderDots();};
  $('privacyKeypad').onclick=e=>{const b=e.target.closest('button[data-key]');if(!b||busy||remaining())return;const input=$('privacyPIN');input.value=b.dataset.key==='delete'?input.value.slice(0,-1):(input.value+b.dataset.key).slice(0,6);renderDots();};
  $('privacyPINForm').onsubmit=async e=>{e.preventDefault();if(!locked||busy||remaining())return;const pin=$('privacyPIN').value;if(!pinOK(pin)){msg('숫자 6자리를 입력해 주세요.');return;}const ticket=epoch;busy=true;updateCooldown();try{const ok=await matchPIN(pin,config.pin);if(ticket!==epoch||!locked)return;if(ok){unlock();return;}const a=getAttempts(),n=(a.count||0)+1;localStorage.setItem(attemptsKey(),JSON.stringify(n>=5?{count:0,until:Date.now()+60000}:{count:n,until:0}));clearPIN();msg(n>=5?'입력 제한 · 60초 후 다시 시도해 주세요.':`PIN이 일치하지 않습니다. (${n}/5회)`);}catch{msg('PIN 확인 중 오류가 발생했습니다.');}finally{busy=false;updateCooldown();}};
  $('privacyUsePIN').onclick=()=>{if(!busy){setMode('pin');updateCooldown();}};
  $('privacyUseFace').onclick=()=>{if(!busy)setMode('face');};
  $('privacyFaceUnlock').onclick=async()=>{if(!locked||busy||!config?.face)return;const ticket=epoch;busy=true;$('privacyFaceUnlock').disabled=true;msg();try{await usePasskey(config.face);if(ticket===epoch&&locked)unlock();}catch(e){if(ticket===epoch)msg('기기 인증을 완료하지 못했습니다. 다시 시도하거나 PIN을 사용해 주세요.');}finally{busy=false;$('privacyFaceUnlock').disabled=false;}};
  $('privacyForgot').onclick=()=>{if(!busy)setMode('recovery');};
  $('privacyBack').onclick=()=>{if(!busy){setMode(config?.face&&canFace()?'face':'pin');updateCooldown();}};
  $('privacyRecoveryForm').onsubmit=async e=>{e.preventDefault();if(!locked||busy||!user)return;const ticket=epoch;busy=true;$('privacyRecoverySubmit').disabled=true;try{await reauthenticate(user,$('privacyRecoveryPassword').value);if(ticket!==epoch||!locked)return;await persist(null);updateIndicator();if(locked)unlock();alert('모든 기기의 잠금을 초기화했습니다. 설정에서 새 PIN을 등록해 주세요.');}catch{if(ticket===epoch)msg('계정 비밀번호를 확인해 주세요. 인터넷 연결도 필요합니다.');}finally{busy=false;$('privacyRecoverySubmit').disabled=false;$('privacyRecoveryPassword').value='';}};
  window.addEventListener('storage',e=>{if(!user||e.key!==faceKey()||!config)return;const face=readFace();config={...config};if(face)config.face=face;else delete config.face;updateIndicator();if(locked){epoch++;busy=false;setMode(config.face&&canFace()?'face':'pin');updateCooldown();}});
  return {canLoad,waitForAccess(uid){
    if(!user||user.uid!==uid)return Promise.resolve(false);
    if(canLoad(uid))return Promise.resolve(true);
    return new Promise(resolve=>accessWaiters.add({uid,resolve}));
  },canOpenPip(uid){return !!user&&user.uid===uid&&!locked&&!pipExempt&&revision>=0&&!root.dataset.startupLoading;},async setUser(u){
    const gen=++generation;settleAccess(true);epoch++;if(unsubscribe){unsubscribe();unsubscribe=null;}clearTimeout(timer);clearTimeout(cooldownTimer);locked=false;busy=false;settingsBusy=false;pendingMutation=null;revision=-1;close(lock);close(settings);delete root.dataset.privacyLocked;user=u;config=null;wasExempt=false;keepUnlocked=false;pipExempt=!!u&&claimPip(u.uid);updateIndicator();if(!u)return;
    const legacy=readLegacy();
    const initial=await shared.read(u,legacy?{enabled:true,pin:legacy.pin,delay:legacy.delay===30?10:[0,1,5,10].includes(legacy.delay)?legacy.delay:0}:null);
    if(gen!==generation)return;
    // Keep only the locally registered public credential after migration. Never overwrite an existing account policy with a local PIN.
    try{if(legacy?.face&&!readFace())saveFace(legacy.face);localStorage.removeItem(key());}catch{}
    applyPolicy(initial,{initial:true});
    unsubscribe=shared.watch(u,v=>{if(gen!==generation)return;applyPolicy(v,{own:!!pendingMutation&&v.mutation===pendingMutation});});
    settleAccess();
  }};
}
