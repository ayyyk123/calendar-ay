import { initPrivacyLock } from './privacy-lock.js?v=2.204';
import { createTimetableFeature, defaultTimetable, normalizeTimetable } from './timetable.js?v=2.204';
import { createEventPhotoManager, normalizeEventPhotos } from './event-photos.js?v=2.204';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, setPersistence, browserLocalPersistence, onAuthStateChanged,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut,
  sendPasswordResetEmail, reauthenticateWithCredential, EmailAuthProvider
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore, doc, getDoc, getDocFromServer, setDoc, runTransaction, onSnapshot, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { getStorage, ref as photoStorageRef, getDownloadURL } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js';

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAG1fSeZNxx5I1--zM_bW0iVQu53ggRjDc',
  authDomain: 'calendar-ay.firebaseapp.com',
  projectId: 'calendar-ay',
  storageBucket: 'calendar-ay.firebasestorage.app',
  messagingSenderId: '6362891897',
  appId: '1:6362891897:web:6641890012d605ce4ef6a8'
};

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const pad = n => String(n).padStart(2, '0');
const ds = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const add = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const startWeek = d => { const x=new Date(d.getFullYear(), d.getMonth(), d.getDate()); return add(x, -((x.getDay()+6)%7)); };
const uid = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const esc = s => String(s ?? '').replace(/[&<>'"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[ch]));
const diaryIconHtml = hasDiary => `<span class="diaryGlyph ${hasDiary?'open':'closed'}" aria-hidden="true"></span>`;
const DAY = 86400000;
const dayNum = s => { const [y,m,d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY); };
const diffDays = (a,b) => dayNum(b) - dayNum(a);
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

function hexToHsl(hex){
  const h=String(hex||'#d9d9d9').replace('#','');
  const full=h.length===3?h.split('').map(x=>x+x).join(''):h.padEnd(6,'0').slice(0,6);
  let r=parseInt(full.slice(0,2),16)/255, g=parseInt(full.slice(2,4),16)/255, b=parseInt(full.slice(4,6),16)/255;
  const max=Math.max(r,g,b), min=Math.min(r,g,b); let hue=0, sat=0; const light=(max+min)/2;
  if(max!==min){
    const d=max-min; sat=light>0.5?d/(2-max-min):d/(max+min);
    if(max===r) hue=(g-b)/d+(g<b?6:0); else if(max===g) hue=(b-r)/d+2; else hue=(r-g)/d+4;
    hue/=6;
  }
  return {h:hue*360,s:sat*100,l:light*100};
}
function hslToHex(h,s,l){
  h=((h%360)+360)%360; s=clamp(s,0,100)/100; l=clamp(l,0,100)/100;
  const c=(1-Math.abs(2*l-1))*s, x=c*(1-Math.abs((h/60)%2-1)), m=l-c/2;
  let r=0,g=0,b=0;
  if(h<60){r=c;g=x}else if(h<120){r=x;g=c}else if(h<180){g=c;b=x}else if(h<240){g=x;b=c}else if(h<300){r=x;b=c}else{r=c;b=x}
  const hx=v=>Math.round((v+m)*255).toString(16).padStart(2,'0');
  return `#${hx(r)}${hx(g)}${hx(b)}`;
}
function suggestSubCalendarColor(parentId, editId=''){
  const parent=state.calendars.find(c=>c.id===parentId); if(!parent) return '#d9d9d9';
  const siblings=state.calendars.filter(c=>c.parentId===parentId && c.id!==editId);
  const {h,s,l}=hexToHsl(parent.color);
  const lightDeltas=l>=72?[-10,-18,-26,-34,-14,-22]:l<=38?[14,24,34,18,28,38]:[14,-12,24,-20,32,-28];
  const i=siblings.length, delta=lightDeltas[i%lightDeltas.length];
  const newL=clamp(l+delta,18,92);
  const newS=s<8?0:clamp(s+(i%2===0?3:-4),22,95);
  return hslToHex(h,newS,newL);
}

const app = initializeApp(FIREBASE_CONFIG);
const auth = getAuth(app);
const db = getFirestore(app);
const imageStorage = getStorage(app);
await setPersistence(auth, browserLocalPersistence);

// Each line is a separate goal; keep the shared Firebase field bounded and safe.
function normalizeHeaderGoals(raw){
  const lines=Array.isArray(raw)?raw:(typeof raw==='string'?raw.split(/\r?\n/):[]);
  return lines.map(line=>String(line??'').replace(/\s+/g,' ').trim().slice(0,120)).filter(Boolean).slice(0,10);
}

// Per-goal highlight colors. Text stays in the legacy headerGoals field so older
// calendar versions can still read the goals if the user temporarily downgrades.
const HEADER_GOAL_COLOR_OPTIONS = [
  {key:'yellow', label:'노랑', hex:'#fff2a1'},
  {key:'pink', label:'분홍', hex:'#ffd6e8'},
  {key:'mint', label:'민트', hex:'#c7f4dc'},
  {key:'blue', label:'하늘', hex:'#d5eafa'},
  {key:'lavender', label:'보라', hex:'#e5d9ff'},
  {key:'orange', label:'주황', hex:'#ffdfb9'}
];
const HEADER_GOAL_PALETTE = Object.fromEntries(HEADER_GOAL_COLOR_OPTIONS.map(c=>[c.key,c]));
function normalizeHeaderGoalColors(raw,goalCount){
  return Array.from({length:goalCount},(_,i)=>HEADER_GOAL_PALETTE[raw?.[i]]?raw[i]:'yellow');
}

const defaultState = () => ({
  version: '2.204',
  calendars: [
    {id:'work',name:'아도라블',color:'#bfe8c9',order:1,period:'오전',capacity:5,capacityUnknown:false,capacityByDay:Object.fromEntries([0,1,2,3,4,5,6].map(d=>[d,{hours:d===0||d===6?0:5,unknown:false}])),parentId:''},
    {id:'personal',name:'개인업무',color:'#d9d9d9',order:2,period:'오후',capacity:3,capacityUnknown:false,capacityByDay:Object.fromEntries([0,1,2,3,4,5,6].map(d=>[d,{hours:d===0||d===6?0:3,unknown:false}])),parentId:''},
    {id:'family',name:'가족/개인',color:'#f6e8a6',order:3,period:'저녁',capacity:2,capacityUnknown:false,capacityByDay:Object.fromEntries([0,1,2,3,4,5,6].map(d=>[d,{hours:d===0||d===6?0:2,unknown:false}])),parentId:''}
  ],
  events: [],
  trash: [], // 삭제한 원본의 복구 정보 (Firebase/JSON 백업에 포함)
  timetable: defaultTimetable(),
  fixed: [],
  flexible: [],
  purchases: [],
  diary: {},
  actualWork: {},
  workMemos: {},
  settings: { headerGoals: [], headerGoalColors: [], hiddenCalendars: [], weekdayWidths:[100,100,100,100,100,100,100], weekdayWidthMode:'ratio', weekdayWidthReference:0, fixedPanelsCollapsed: { recurring:false, archivedRecurring:true, manual:false, flexible:false, purchase:false, payment:false }, sidebarCalendarGroupsCollapsed: { recurring:{}, archivedRecurring:{}, manual:{}, flexible:{}, payment:{} }, sidebarSectionOrder:['calendar','fixed','flexible','purchase','payment','dday','diary'], sidebarSectionsCollapsed:{}, laneHeights:{}, laneCollapsed:{}, laneLabelWidth:72, mobileSectionsCollapsed:{}, dayLaneHeights:{}, dayLaneManual:{}, workloadRange:'week', weekViewMode:'detailed', unifiedCalendar:false, unifiedCalendarSplit:false, unifiedCalendarDays:{}, monthShowCommonWithFocus:true, selectedDdayId:'' }
});

let state = defaultState();
// v2.104: D-Day tab is purely a per-window view preference; no Firebase write.
let ddayActiveTab = 'upcoming';
let cursor = new Date();
let view = 'week';
let mobileSelectedDate = '';
let currentUser = null;
// Photo data lives in separate Firestore documents under each authenticated user.
// The calendar state saves only a document path: it never embeds photo bytes.
// Do not rely on Cloud Storage (requires Blaze billing since Feb 2026) for NEW uploads.
async function photoBlobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error('사진을 읽지 못했어요.'));
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(blob);
  });
}
async function savePhotoDocument(path, blob, type) {
  if (!currentUser || !path.startsWith(`users/${currentUser.uid}/calendarPhotos/`)) {
    throw Error('사진 저장 권한을 확인할 수 없어요. 다시 로그인해 주세요.');
  }
  const photoData = await photoBlobToDataUrl(blob);
  if (photoData.length > 730000) throw Error('사진이 너무 커서 저장할 수 없어요. 다른 사진을 선택해 주세요.');
  const photoRef = doc(db, path);
  await setDoc(photoRef, {
    image: photoData, mimeType: type, uploadedAt: serverTimestamp(), bytes: blob.size
  });
  // Do not report success until an actual SERVER read confirms the photo document.
  const saved = await getDocFromServer(photoRef);
  if (!saved.exists() || saved.data()?.image !== photoData) {
    throw Error('사진 서버 저장을 확인하지 못했어요. 다시 시도해 주세요.');
  }
  return true;
}
async function loadPhotoUrl(path) {
  if (!currentUser || !path.startsWith(`users/${currentUser.uid}/`)) {
    throw Error('사진 열기 권한을 확인할 수 없어요.');
  }
  if (path.includes('/calendarPhotos/')) {
    const photoDoc = await getDoc(doc(db, path));
    const photoData = photoDoc.exists() ? photoDoc.data()?.image : '';
    if (!/^data:image\/(?:jpeg|png|webp);base64,/.test(photoData || '')) {
      throw Error('서버에서 사진을 찾을 수 없어요.');
    }
    return photoData;
  }
  // Preserve compatibility with pre-v2.148 photos already stored in Storage.
  return getDownloadURL(photoStorageRef(imageStorage, path));
}
const eventPhotos = createEventPhotoManager({
  currentUser: () => currentUser,
  upload: savePhotoDocument,
  resolveUrl: loadPhotoUrl
});

let unsubscribeDoc = null;
let remoteRef = null;
let syncReady = false;
let applyingRemote = false;
let saveTimer = null;
let selectedFixedFilter = 'all';
let selectedFlexibleFilter = 'all';
let selectedPaymentFilter = 'all';
// v2.143: 구매완료 내역의 펼침 상태는 화면 설정일 뿐 서버 데이터를 변경하지 않습니다.
let purchaseCompletedExpanded = null;
// v2.197: '시간 날 때 업무'의 완료·안함 묶음 펼침 상태(화면 설정일 뿐 서버 데이터가 아닙니다). null이면 자동(진행 중 업무가 없을 때 펼침).
let flexibleClosedExpanded = null;
let selectedDiaryMonth = 'all';
let diaryMainMode = 'calendar';
let lastScheduleView = 'week';
let calendarFocusIds = new Set();
let activeDrag = null;
let activeEventOccurrence = null;
let lastFirebaseSavedAt = null;
let lastLocalSavedAt = null;
let localDirty = false;
let writeInFlight = false;
// v2.101: Firebase server is authoritative. Serialize writes and guard against
// older tabs/devices overwriting a newer confirmed server revision.
let cloudRevision = 0;
let cloudLegacyStamp = '';
let localEditSeq = 0;
let syncWritePromise = null;
let syncConnectionError = false;
let syncConflictHold = false;
let lastSyncErrorDetail = '';
let activeBindId = 0;
let serverRetryTimer = null;
let confirmedBase = null; // last server-confirmed ancestor, stored in IndexedDB
let conflictPending = null; // never overwrite either side without user choice
let reconcilePromise = null;
let queuedRemotePayload = null;
let conflictDownloads = {local:false,remote:false};

let holidayData = {};
const HOLIDAY_URL = 'https://raw.githubusercontent.com/hyunbinseo/holidays-kr/main/public/basic.json';
const HOLIDAY_CACHE_KEY = 'myCalendarHolidayKR:v1';
const HOLIDAY_CACHE_MAX_AGE = 24 * 60 * 60 * 1000;
const SIDEBAR_UI_KEY = 'calendarSidebarUI:v1';
const SIDEBAR_DEFAULT_WIDTH = 260;
const SIDEBAR_MIN_WIDTH = 210;
const SIDEBAR_MAX_WIDTH = 520;
let sidebarUI = { width: SIDEBAR_DEFAULT_WIDTH, collapsed: false };

function loadSidebarUI(){
  try{
    const raw=JSON.parse(localStorage.getItem(SIDEBAR_UI_KEY)||'null');
    if(raw && typeof raw==='object'){
      sidebarUI.width=clamp(Number(raw.width)||SIDEBAR_DEFAULT_WIDTH,SIDEBAR_MIN_WIDTH,SIDEBAR_MAX_WIDTH);
      sidebarUI.collapsed=!!raw.collapsed;
    }
  }catch{}
}
function saveSidebarUI(){
  try{ localStorage.setItem(SIDEBAR_UI_KEY,JSON.stringify(sidebarUI)); }catch{}
}
function isMobileSidebar(){ return window.matchMedia('(max-width: 760px)').matches; }
function applySidebarUI(){
  const layout=$('.layout'), btn=$('#sidebarCollapseBtn');
  if(!layout) return;
  document.documentElement.style.setProperty('--sidebar-w',`${sidebarUI.width}px`);
  const desktopCollapsed=!isMobileSidebar() && sidebarUI.collapsed;
  layout.classList.toggle('sidebarCollapsed',desktopCollapsed);
  if(btn){
    btn.textContent=desktopCollapsed?'›':'‹';
    btn.setAttribute('aria-label',desktopCollapsed?'좌측바 펴기':'좌측바 접기');
    btn.title=desktopCollapsed?'좌측바 펴기':'좌측바 접기';
  }
}
function setSidebarCollapsed(collapsed){
  sidebarUI.collapsed=!!collapsed;
  saveSidebarUI();
  applySidebarUI();
}
function initSidebarResizer(){
  loadSidebarUI();
  applySidebarUI();
  const resizer=$('#sidebarResizer'), collapseBtn=$('#sidebarCollapseBtn');
  if(!resizer || !collapseBtn) return;
  collapseBtn.addEventListener('click',e=>{
    e.stopPropagation();
    if(isMobileSidebar()) return;
    setSidebarCollapsed(!sidebarUI.collapsed);
  });
  resizer.addEventListener('dblclick',e=>{
    if(isMobileSidebar() || e.target.closest('button')) return;
    sidebarUI.width=SIDEBAR_DEFAULT_WIDTH;
    sidebarUI.collapsed=false;
    saveSidebarUI(); applySidebarUI();
  });
  resizer.addEventListener('pointerdown',e=>{
    if(isMobileSidebar() || e.button!==0 || e.target.closest('button') || sidebarUI.collapsed) return;
    e.preventDefault();
    const max=Math.min(SIDEBAR_MAX_WIDTH,Math.max(SIDEBAR_MIN_WIDTH,window.innerWidth*0.55));
    document.body.classList.add('resizingSidebar');
    resizer.setPointerCapture?.(e.pointerId);
    const move=ev=>{
      sidebarUI.width=clamp(ev.clientX,SIDEBAR_MIN_WIDTH,max);
      document.documentElement.style.setProperty('--sidebar-w',`${sidebarUI.width}px`);
    };
    const up=ev=>{
      resizer.removeEventListener('pointermove',move);
      resizer.removeEventListener('pointerup',up);
      resizer.removeEventListener('pointercancel',up);
      document.body.classList.remove('resizingSidebar');
      saveSidebarUI();
      try{resizer.releasePointerCapture?.(ev.pointerId)}catch{}
    };
    resizer.addEventListener('pointermove',move);
    resizer.addEventListener('pointerup',up);
    resizer.addEventListener('pointercancel',up);
  });
  window.addEventListener('resize',applySidebarUI);
}
const FALLBACK_HOLIDAYS = {
  '2026-01-01':['1월 1일'],'2026-02-16':['설날 전날'],'2026-02-17':['설날'],'2026-02-18':['설날 다음 날'],'2026-03-01':['3ㆍ1절'],'2026-03-02':['대체공휴일(3ㆍ1절)'],'2026-05-01':['노동절'],'2026-05-05':['어린이날'],'2026-05-24':['부처님 오신 날'],'2026-05-25':['대체공휴일(부처님 오신 날)'],'2026-06-03':['전국동시지방선거'],'2026-06-06':['현충일'],'2026-07-17':['제헌절'],'2026-08-15':['광복절'],'2026-08-17':['대체공휴일(광복절)'],'2026-09-24':['추석 전날'],'2026-09-25':['추석'],'2026-09-26':['추석 다음 날'],'2026-10-03':['개천절'],'2026-10-05':['대체공휴일(개천절)'],'2026-10-09':['한글날'],'2026-12-25':['기독탄신일'],
  '2027-01-01':['1월 1일'],'2027-02-06':['설날 전날'],'2027-02-07':['설날'],'2027-02-08':['설날 다음 날'],'2027-02-09':['대체공휴일(설날)'],'2027-03-01':['3ㆍ1절'],'2027-05-01':['노동절'],'2027-05-03':['대체공휴일(노동절)'],'2027-05-05':['어린이날'],'2027-05-13':['부처님 오신 날'],'2027-06-06':['현충일'],'2027-07-17':['제헌절'],'2027-07-19':['대체공휴일(제헌절)'],'2027-08-15':['광복절'],'2027-08-16':['대체공휴일(광복절)'],'2027-09-14':['추석 전날'],'2027-09-15':['추석'],'2027-09-16':['추석 다음 날'],'2027-10-03':['개천절'],'2027-10-04':['대체공휴일(개천절)'],'2027-10-09':['한글날'],'2027-10-11':['대체공휴일(한글날)'],'2027-12-25':['기독탄신일'],'2027-12-27':['대체공휴일(기독탄신일)']
};
function flattenHolidayData(raw){
  const out={};
  if(!raw || typeof raw!=='object') return out;
  for(const year of Object.values(raw)) if(year && typeof year==='object') for(const [date,names] of Object.entries(year)) out[date]=Array.isArray(names)?names:[String(names)];
  return out;
}
function fixedHolidayFallback(year){
  const dates={
    [`${year}-01-01`]:['1월 1일'],
    [`${year}-03-01`]:['3ㆍ1절'],
    [`${year}-05-05`]:['어린이날'],
    [`${year}-06-06`]:['현충일'],
    [`${year}-08-15`]:['광복절'],
    [`${year}-10-03`]:['개천절'],
    [`${year}-10-09`]:['한글날'],
    [`${year}-12-25`]:['기독탄신일']
  };
  return dates;
}
function holidaysForDate(date){
  const exact=holidayData[date] || FALLBACK_HOLIDAYS[date];
  if(exact) return exact;
  const year=Number(date.slice(0,4));
  return fixedHolidayFallback(year)[date] || [];
}
function holidayLabel(date){ return holidaysForDate(date).join(' · '); }
function holidayClass(date){ return holidaysForDate(date).length ? 'holiday' : ''; }
async function loadHolidayData(){
  try{
    const cache=JSON.parse(localStorage.getItem(HOLIDAY_CACHE_KEY)||'null');
    if(cache?.data){ holidayData=flattenHolidayData(cache.data); }
    const shouldRefresh=!cache?.savedAt || Date.now()-new Date(cache.savedAt).getTime()>HOLIDAY_CACHE_MAX_AGE;
    if(shouldRefresh){
      const res=await fetch(HOLIDAY_URL,{cache:'no-store'});
      if(!res.ok) throw new Error(`holiday fetch ${res.status}`);
      const data=await res.json();
      holidayData=flattenHolidayData(data);
      localStorage.setItem(HOLIDAY_CACHE_KEY,JSON.stringify({savedAt:new Date().toISOString(),data}));
      render();
    }
  }catch(err){
    console.warn('공휴일 데이터를 불러오지 못해 내장 공휴일 정보를 사용합니다.',err);
    if(!Object.keys(holidayData).length) holidayData={...FALLBACK_HOLIDAYS};
    render();
  }
}


const DEFAULT_SIDEBAR_SECTION_ORDER=['calendar','fixed','flexible','purchase','payment','dday','diary'];
function normalizeSidebarSectionOrder(value){
  const src=Array.isArray(value)?value.map(String):[];
  const valid=src.filter((x,i)=>DEFAULT_SIDEBAR_SECTION_ORDER.includes(x)&&src.indexOf(x)===i);
  for(const id of DEFAULT_SIDEBAR_SECTION_ORDER) if(!valid.includes(id)) valid.push(id);
  return valid;
}
function applySidebarSectionOrder(){
  const sidebar=$('#sidebar'); if(!sidebar) return;
  const order=normalizeSidebarSectionOrder(state.settings?.sidebarSectionOrder);
  state.settings.sidebarSectionOrder=order;
  order.forEach(id=>{ const sec=sidebar.querySelector(`[data-sidebar-section="${id}"]`); if(sec) sidebar.appendChild(sec); });
}
let sidebarSectionDragId='';
function commitSidebarSectionOrder(){
  const sidebar=$('#sidebar'); if(!sidebar) return;
  state.settings.sidebarSectionOrder=[...sidebar.querySelectorAll(':scope > [data-sidebar-section]')].map(x=>x.dataset.sidebarSection);
  save();
}
function bindSidebarSectionReorder(){
  const sidebar=$('#sidebar'); if(!sidebar) return;
  sidebar.querySelectorAll('.sidebarSectionGrip').forEach(grip=>{
    grip.ondragstart=e=>{
      const sec=grip.closest('[data-sidebar-section]'); if(!sec) return;
      sidebarSectionDragId=sec.dataset.sidebarSection;
      sec.classList.add('sidebarSectionDragging');
      e.dataTransfer.effectAllowed='move';
      try{ e.dataTransfer.setData('text/plain',`sidebar-section:${sidebarSectionDragId}`); }catch{}
    };
    grip.ondragend=()=>{
      sidebar.querySelectorAll('.sidebarSectionDragging,.sidebarSectionDrop').forEach(x=>x.classList.remove('sidebarSectionDragging','sidebarSectionDrop'));
      if(sidebarSectionDragId) commitSidebarSectionOrder();
      sidebarSectionDragId='';
    };
  });
  sidebar.querySelectorAll(':scope > [data-sidebar-section]').forEach(sec=>{
    sec.ondragover=e=>{
      if(!sidebarSectionDragId) return;
      const dragged=sidebar.querySelector(`[data-sidebar-section="${sidebarSectionDragId}"]`); if(!dragged || dragged===sec) return;
      e.preventDefault(); e.dataTransfer.dropEffect='move';
      const r=sec.getBoundingClientRect();
      const before=e.clientY<r.top+r.height/2;
      sidebar.insertBefore(dragged,before?sec:sec.nextSibling);
      sec.classList.add('sidebarSectionDrop');
    };
    sec.ondragleave=()=>sec.classList.remove('sidebarSectionDrop');
    sec.ondrop=e=>{ if(!sidebarSectionDragId) return; e.preventDefault(); sec.classList.remove('sidebarSectionDrop'); commitSidebarSectionOrder(); };
  });
}


function sidebarSectionCollapsed(id){
  state.settings.sidebarSectionsCollapsed=state.settings.sidebarSectionsCollapsed||{};
  return !!state.settings.sidebarSectionsCollapsed[id];
}
function bindSidebarSectionCollapse(){
  const sidebar=$('#sidebar'); if(!sidebar) return;
  sidebar.querySelectorAll(':scope > [data-sidebar-section]').forEach(sec=>{
    const id=sec.dataset.sidebarSection, head=sec.querySelector(':scope > .secHead'); if(!id||!head) return;
    head.querySelectorAll('.sidebarSectionToggle').forEach(x=>x.remove());
    const collapsed=sidebarSectionCollapsed(id);
    sec.classList.toggle('sidebarSectionCollapsed',collapsed);
    head.classList.toggle('sectionBandCollapsed',collapsed);
    head.setAttribute('role','button');
    head.setAttribute('tabindex','0');
    head.setAttribute('aria-expanded',collapsed?'false':'true');
    head.title=collapsed?'눌러서 메뉴 펼치기':'눌러서 메뉴 접기';
    const toggle=()=>{
      state.settings.sidebarSectionsCollapsed=state.settings.sidebarSectionsCollapsed||{};
      state.settings.sidebarSectionsCollapsed[id]=!sidebarSectionCollapsed(id);
      save();
    };
    head.onclick=e=>{
      // +, 수정, 드래그 손잡이 등 헤더 안의 실제 기능 버튼은 그대로 동작한다.
      if(e.target.closest('button,input,select,a,.sidebarSectionGrip')) return;
      e.preventDefault(); toggle();
    };
    head.onkeydown=e=>{
      if(e.key!=='Enter'&&e.key!==' ') return;
      if(e.target.closest('button,input,select,a,.sidebarSectionGrip')) return;
      e.preventDefault(); toggle();
    };
  });
}


function normalizeState(raw){
  const d = defaultState();
  const s = raw && typeof raw === 'object' ? raw : {};
  const calendars = Array.isArray(s.calendars) && s.calendars.length ? s.calendars.map((c,i)=>(
    {
      id:c.id||uid(), name:c.name||`캘린더 ${i+1}`, color:c.color||'#d9d9d9',
      order:Number(c.order)||i+1, period:c.period||'종일', capacity:Number(c.capacity)||0,
      capacityUnknown:!!c.capacityUnknown,
      capacityByDay:Object.fromEntries([0,1,2,3,4,5,6].map(d=>{
        const src=c.capacityByDay?.[d]??c.capacityByDay?.[String(d)];
        return [d,{hours:Number(src?.hours ?? c.capacity ?? 0)||0,unknown:src?.unknown!==undefined?!!src.unknown:!!c.capacityUnknown}];
      })),
      parentId:typeof c.parentId==='string'?c.parentId:'',
      paymentTwoStage:!!c.paymentTwoStage
    }
  )) : d.calendars;
  const ids = new Set(calendars.map(c=>c.id));
  calendars.forEach(c=>{ if(!c.parentId || c.parentId===c.id || !ids.has(c.parentId)) c.parentId=''; });
  // 손상된 백업 등에서 부모 순환참조가 들어와도 자동으로 최상위 캘린더로 복구합니다.
  calendars.forEach(c=>{
    const seen=new Set([c.id]); let cur=c;
    while(cur.parentId){
      if(seen.has(cur.parentId)){ c.parentId=''; break; }
      seen.add(cur.parentId);
      cur=calendars.find(x=>x.id===cur.parentId);
      if(!cur) break;
    }
  });
  return {
    version: '2.204',
    calendars,
    timetable: normalizeTimetable(s.timetable),
    trash: Array.isArray(s.trash) ? s.trash.filter(x=>x && x.id && x.type && x.title && x.deletedAt).slice(0,50).map(x=>({...x})) : [],
    events: Array.isArray(s.events) ? s.events.filter(e=>e && e.id && e.title && e.date).map(e=>({
      ...e,
      ...(Array.isArray(e.photoAttachments) && e.photoAttachments.length ? {photoAttachments: normalizeEventPhotos(e.photoAttachments)} : {}),
      endDate:e.endDate||e.date,
      allDay:e.allDay !== false,
      hours:Number(e.hours)||0,
      noDuration:!!e.noDuration,
      kind:e.kind||'event',
      anniversaryCountEnabled:e.kind==='anniversary'&&!!e.anniversaryCountEnabled,
      anniversaryOriginDate:/^\d{4}-\d{2}-\d{2}$/.test(String(e.anniversaryOriginDate||'')) ? String(e.anniversaryOriginDate) : String(e.date),
      important:!!e.important,
      availabilityBlock:!!e.availabilityBlock,
      availabilityTargetCalId:typeof e.availabilityTargetCalId==='string'?e.availabilityTargetCalId:'',
      repeat:e.repeat||'none',
      memoDaily:!!e.memoDaily,
      workMorning:!!e.workMorning,workMorningTime:e.workMorning&&/^([01]\d|2[0-3]):[0-5]\d$/.test(String(e.workMorningTime||''))?e.workMorningTime:'',
      ...(typeof e.memoEnabled==='boolean' ? {memoEnabled:e.memoEnabled} : {}),
      ...( ['off','daily','today','weekly','monthly','notice','extra'].includes(e.memoCategory) ? {memoCategory:e.memoCategory} : {}),
      fixedPlacementMonth:/^\d{4}-\d{2}$/.test(String(e.fixedPlacementMonth||''))?String(e.fixedPlacementMonth):'',
      fixedAssignedDate:/^\d{4}-\d{2}-\d{2}$/.test(String(e.fixedAssignedDate||''))?String(e.fixedAssignedDate):'',
      fixedOriginId:String(e.fixedOriginId||''),
      memoOriginalDate:String(e.memoOriginalDate||''),
      memoOriginalCategory:['daily','weekly','monthly','payment','notice','extra'].includes(e.memoOriginalCategory)?e.memoOriginalCategory:'',
      memoFromDaily:!!e.memoFromDaily,
      memoPrepOrigins:(e.memoPrepOrigins&&typeof e.memoPrepOrigins==='object')?e.memoPrepOrigins:{},
      repeatRule:e.repeatRule||null,
      paymentAmount:Math.max(0,Number(e.paymentAmount)||0),
      paymentMethod:typeof e.paymentMethod==='string'?e.paymentMethod:'',
      paymentDelivered:!!e.paymentDelivered,
      paymentDeliveredDates:Array.isArray(e.paymentDeliveredDates)?[...new Set(e.paymentDeliveredDates.map(String).filter(v=>/^\d{4}-\d{2}-\d{2}$/.test(v)))]:[],
      prepEnabled:!!e.prepEnabled,
      prepDeadline:typeof e.prepDeadline==='string'&&e.prepDeadline?e.prepDeadline:(e.date||''),
      prepMode:e.prepMode==='custom'?'custom':'auto',
      prepAutoEnabled:typeof e.prepAutoEnabled==='boolean'?e.prepAutoEnabled:e.prepMode!=='custom',
      prepDays:Math.max(1,Number(e.prepDays)||5),
      prepWeekdaysOnly:!!e.prepWeekdaysOnly,
      prepIncludeDeadline:!!e.prepIncludeDeadline,
      prepDailyNotes:(e.prepDailyNotes&&typeof e.prepDailyNotes==='object')?Object.fromEntries(Object.entries(e.prepDailyNotes).map(([k,v])=>[String(k),String(v??'')])):{},
      prepDone:(e.prepDone&&typeof e.prepDone==='object')?Object.fromEntries(Object.entries(e.prepDone).filter(([,v])=>!!v).map(([k])=>[String(k),true])):{},
      prepMissed:(e.prepMissed&&typeof e.prepMissed==='object')?Object.fromEntries(Object.entries(e.prepMissed).filter(([,v])=>!!v).map(([k])=>[String(k),true])):{},
      prepMoves:(e.prepMoves&&typeof e.prepMoves==='object')?Object.fromEntries(Object.entries(e.prepMoves).filter(([,v])=>typeof v==='string'&&v).map(([k,v])=>[String(k),String(v)])):{},
      prepTasks:Array.isArray(e.prepTasks)?e.prepTasks.filter(x=>x&&['date','weekly','repeat'].includes(x.type)).map((x,i)=>({
        id:String(x.id||`prep-${i}-${uid()}`), type:x.type, text:String(x.text||'').trim(),
        date:x.type==='date'?String(x.date||''):'',
        startDate:['weekly','repeat'].includes(x.type)?String(x.startDate||''):'',
        weekday:x.type==='weekly'?Math.max(0,Math.min(6,Number(x.weekday)||0)):0,
        startMode:x.type==='repeat'&&x.startMode==='before'?'before':'date',
        beforeDays:x.type==='repeat'?Math.max(0,Math.min(365,Number(x.beforeDays)||0)):0,
        repeatType:x.type==='repeat'&&['daily','weekly','weekdays','weekends'].includes(x.repeatType)?x.repeatType:'daily',
        interval:x.type==='repeat'?Math.max(1,Math.min(99,Number(x.interval)||1)):1,
        weekdays:x.type==='repeat'&&Array.isArray(x.weekdays)?[...new Set(x.weekdays.map(Number).filter(n=>n>=0&&n<=6))]:[],
        endType:x.type==='repeat'&&x.endType==='date'?'date':'deadline',
        endDate:x.type==='repeat'&&x.endType==='date'?String(x.endDate||''):'',
        includeDeadline:x.type==='repeat'?!!x.includeDeadline:false
      })).filter(x=>x.text&&(x.type==='date'?x.date:(x.type==='weekly'?x.startDate:(x.startMode==='before'||x.startDate)))):[],
      excludedDates:Array.isArray(e.excludedDates)?e.excludedDates.map(String):[],
      done:!!e.done,
      doneDates:Array.isArray(e.doneDates)?e.doneDates:[],
      skipDates:Array.isArray(e.skipDates)?[...new Set(e.skipDates.map(String).filter(v=>/^\d{4}-\d{2}-\d{2}$/.test(v)))]:[],
      checklist:Array.isArray(e.checklist)?e.checklist.filter(x=>x&&String(x.text||'').trim()).map((x,i)=>({id:String(x.id||`cl-${i}-${uid()}`),text:String(x.text||'').trim()})):[],
      checklistDoneByDate:(e.checklistDoneByDate&&typeof e.checklistDoneByDate==='object')?Object.fromEntries(Object.entries(e.checklistDoneByDate).map(([k,v])=>[k,Array.isArray(v)?v.map(String):[]])):{},
      orderByDate:(e.orderByDate&&typeof e.orderByDate==='object')?Object.fromEntries(Object.entries(e.orderByDate).map(([k,v])=>[k,Number(v)||0])):{},
      repeatOrder:Number(e.repeatOrder)||0,
      carryoverCount:Math.max(0,Number(e.carryoverCount)||0),
      carryoverFromDate:typeof e.carryoverFromDate==='string'?e.carryoverFromDate:'',
      carryoverRootId:typeof e.carryoverRootId==='string'?e.carryoverRootId:'',
      carryoverParentId:typeof e.carryoverParentId==='string'?e.carryoverParentId:'',
      carryoverHistory:Array.isArray(e.carryoverHistory)?e.carryoverHistory.filter(r=>r&&r.fromDate&&r.toDate).map(r=>({
        fromDate:String(r.fromDate),toDate:String(r.toDate),childId:String(r.childId||''),remainingHours:Number(r.remainingHours)||0
      })):[]
    })) : [],
    fixed: Array.isArray(s.fixed) ? s.fixed.filter(f=>f && f.id && f.name).map(f=>({...f,hours:Number(f.hours)||0,noDuration:!!f.noDuration,important:!!f.important,checklist:Array.isArray(f.checklist)?f.checklist.filter(x=>x&&String(x.text||'').trim()).map((x,i)=>({id:String(x.id||`fcl-${i}-${uid()}`),text:String(x.text||'').trim()})):[]})) : [],
    flexible: Array.isArray(s.flexible) ? s.flexible.filter(f=>f && f.id && f.name).map(f=>({...f,hours:Number(f.hours)||0,noDuration:!!f.noDuration,important:!!f.important,checklist:Array.isArray(f.checklist)?f.checklist.filter(x=>x&&String(x.text||'').trim()).map((x,i)=>({id:String(x.id||`xcl-${i}-${uid()}`),text:String(x.text||'').trim()})):[]})) : [],
    purchases: Array.isArray(s.purchases) ? s.purchases.filter(p=>p && p.id && p.name).map((p,i)=>({id:String(p.id),name:String(p.name),qty:Math.max(1,Number(p.qty)||1),memo:String(p.memo||''),dueDate:typeof p.dueDate==='string'?p.dueDate:'',done:!!p.done,createdAt:String(p.createdAt||''),order:Number.isFinite(Number(p.order))?Number(p.order):i})) : [],
    workMemos: (s.workMemos && typeof s.workMemos==='object') ? Object.fromEntries(Object.entries(s.workMemos).filter(([date,v])=>/^\d{4}-\d{2}-\d{2}$/.test(date)&&v&&typeof v==='object').map(([date,v])=>[date,{
      imports:Array.isArray(v.imports)?v.imports.filter(x=>x&&typeof x.key==='string').map(x=>({key:String(x.key),title:String(x.title||'')})):[],
      custom:Array.isArray(v.custom)?v.custom.filter(x=>x&&x.id&&x.title).map(x=>({id:String(x.id),title:String(x.title),done:!!x.done,originDate:String(x.originDate||''),movedTo:String(x.movedTo||'')})):[],
      movedOut:Array.isArray(v.movedOut)?v.movedOut.filter(x=>x&&x.key&&x.toDate).map(x=>({key:String(x.key),toDate:String(x.toDate),title:String(x.title||''),daily:!!x.daily,group:['daily','weekly','monthly','payment','notice','extra'].includes(x.group)?x.group:(x.daily?'daily':'extra'),eventId:String(x.eventId||'')})) :[],
      freeText:String(v.freeText||''),
      // Per-date work-board placement; does not rewrite event kind or recurrence.
      taskGroup:wmNormalizeTaskGroups(v.taskGroup),
      // v2.135: 날짜와 업무 박스별 사용자 지정 순서. 기존 업무/반복/완료 데이터와 독립적.
      taskOrder:(v.taskOrder && typeof v.taskOrder==='object' && !Array.isArray(v.taskOrder))
        ?Object.fromEntries(['payment','notice','daily','weekly','monthly','extra','combined'].map(group=>[
          group,Array.isArray(v.taskOrder[group])
            ?[...new Set(v.taskOrder[group].filter(key=>typeof key==='string'&&key.length<=260))].slice(0,500)
            :[]
        ])) : {}
    }])) : {},
    diary: s.diary && typeof s.diary === 'object' ? s.diary : {},
    actualWork: (s.actualWork && typeof s.actualWork==='object') ? Object.fromEntries(Object.entries(s.actualWork).map(([date,rows])=>[
      String(date),
      (rows && typeof rows==='object') ? Object.fromEntries(Object.entries(rows).map(([calId,v])=>[String(calId),Math.max(0,Math.min(24,Number(v)||0))])) : {}
    ])) : {},
    settings: {
      hiddenCalendars: Array.isArray(s.settings?.hiddenCalendars) ? s.settings.hiddenCalendars : [],
      weekdayWidths: Array.from({length:7},(_,i)=>Math.max(40,Math.min(700,Number(s.settings?.weekdayWidths?.[i])||100))),
      weekdayWidthMode: s.settings?.weekdayWidthMode==='px'?'px':'ratio',
      weekdayWidthReference: Math.max(0,Number(s.settings?.weekdayWidthReference)||0),
      fixedPanelsCollapsed: {
        recurring: !!s.settings?.fixedPanelsCollapsed?.recurring,
        manual: !!s.settings?.fixedPanelsCollapsed?.manual,
        flexible: !!s.settings?.fixedPanelsCollapsed?.flexible,
        purchase: !!s.settings?.fixedPanelsCollapsed?.purchase,
        payment: !!s.settings?.fixedPanelsCollapsed?.payment,
        archivedRecurring: s.settings?.fixedPanelsCollapsed?.archivedRecurring !== false
      },
      sidebarCalendarGroupsCollapsed: {
        recurring: (s.settings?.sidebarCalendarGroupsCollapsed?.recurring && typeof s.settings.sidebarCalendarGroupsCollapsed.recurring==='object') ? {...s.settings.sidebarCalendarGroupsCollapsed.recurring} : {},
        archivedRecurring: (s.settings?.sidebarCalendarGroupsCollapsed?.archivedRecurring && typeof s.settings.sidebarCalendarGroupsCollapsed.archivedRecurring==='object') ? {...s.settings.sidebarCalendarGroupsCollapsed.archivedRecurring} : {},
        manual: (s.settings?.sidebarCalendarGroupsCollapsed?.manual && typeof s.settings.sidebarCalendarGroupsCollapsed.manual==='object') ? {...s.settings.sidebarCalendarGroupsCollapsed.manual} : {},
        flexible: (s.settings?.sidebarCalendarGroupsCollapsed?.flexible && typeof s.settings.sidebarCalendarGroupsCollapsed.flexible==='object') ? {...s.settings.sidebarCalendarGroupsCollapsed.flexible} : {},
        payment: (s.settings?.sidebarCalendarGroupsCollapsed?.payment && typeof s.settings.sidebarCalendarGroupsCollapsed.payment==='object') ? {...s.settings.sidebarCalendarGroupsCollapsed.payment} : {}
      },
      sidebarSectionOrder: normalizeSidebarSectionOrder(s.settings?.sidebarSectionOrder),
      sidebarSectionsCollapsed: (s.settings?.sidebarSectionsCollapsed && typeof s.settings.sidebarSectionsCollapsed==='object') ? {...s.settings.sidebarSectionsCollapsed} : {},
      mobileSectionsCollapsed: (s.settings?.mobileSectionsCollapsed && typeof s.settings.mobileSectionsCollapsed==='object') ? {...s.settings.mobileSectionsCollapsed} : {},
      dayCalendarGroupsCollapsed: (s.settings?.dayCalendarGroupsCollapsed && typeof s.settings.dayCalendarGroupsCollapsed==='object') ? {...s.settings.dayCalendarGroupsCollapsed} : {},
      laneHeights: (s.settings?.laneHeights && typeof s.settings.laneHeights==='object') ? Object.fromEntries(Object.entries(s.settings.laneHeights).map(([k,v])=>[k,Math.max(LANE_MIN_HEIGHT,Math.min(2400,Number(v)||0))]).filter(([,v])=>v)) : {},
      dayLaneHeights: (s.settings?.dayLaneHeights && typeof s.settings.dayLaneHeights==='object') ? Object.fromEntries(Object.entries(s.settings.dayLaneHeights).map(([k,v])=>[k,Math.max(52,Math.min(640,Number(v)||0))]).filter(([,v])=>v)) : {},
      dayLaneManual: (s.settings?.dayLaneManual && typeof s.settings.dayLaneManual==='object') ? Object.fromEntries(Object.entries(s.settings.dayLaneManual).filter(([,v])=>!!v).map(([k])=>[k,true])) : {},
      laneCollapsed: (s.settings?.laneCollapsed && typeof s.settings.laneCollapsed==='object') ? {...s.settings.laneCollapsed} : {},
      laneLabelWidth: (()=>{ const v=Number(s.settings?.laneLabelWidth); return v>=48?Math.max(48,Math.min(180,v)):72; })(),
      workloadRange: ['week','month','year'].includes(s.settings?.workloadRange) ? s.settings.workloadRange : 'week',
      weekViewMode: s.settings?.weekViewMode==='compact' ? 'compact' : 'detailed',
      unifiedCalendar: !!s.settings?.unifiedCalendar,
      unifiedCalendarSplit: !!s.settings?.unifiedCalendarSplit,
      unifiedCalendarDays: normalizeUnifiedCalendarDays(s.settings?.unifiedCalendarDays),
      monthShowCommonWithFocus: s.settings?.monthShowCommonWithFocus!==false,
      headerGoals: normalizeHeaderGoals(s.settings?.headerGoals),
      headerGoalColors: normalizeHeaderGoalColors(s.settings?.headerGoalColors, normalizeHeaderGoals(s.settings?.headerGoals).length),
      selectedDdayId: typeof s.settings?.selectedDdayId==='string' ? s.settings.selectedDdayId : ''
    }
  };
}

function storageKey(){ return currentUser ? `myCalendarV12:${currentUser.uid}` : 'myCalendarV12:guest'; }
function metaKey(){ return currentUser ? `myCalendarV12Meta:${currentUser.uid}` : 'myCalendarV12Meta:guest'; }
function legacyStorageKey(){ return currentUser ? `myCalendarV11:${currentUser.uid}` : 'myCalendarV11:guest'; }
function fmtDateTime(value){
  if(!value) return '-';
  const d = value instanceof Date ? value : new Date(value);
  if(Number.isNaN(d.getTime())) return '-';
  return `${d.getFullYear()}.${pad(d.getMonth()+1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function cloudClockLabel(d){
  if(!d) return '서버 확인 중';
  return `${pad(d.getMonth()+1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function cloudFullStatus(){return lastFirebaseSavedAt?`Firebase 서버 저장 · ${fmtDateTime(lastFirebaseSavedAt)}`:'Firebase 서버 저장 시각 확인 중';}
function setCloudVersion(raw){
  cloudRevision=Math.max(0,Number(raw?.revision)||0);
  cloudLegacyStamp=timestampStamp(raw?.updatedAt);
  lastFirebaseSavedAt=timestampToDate(raw?.updatedAt)||null;
}
function timestampStamp(ts){
  if(!ts) return '';
  if(typeof ts.seconds==='number') return `${ts.seconds}:${ts.nanoseconds||0}`;
  const dt=timestampToDate(ts);return dt?String(dt.getTime()):'';
}
function putRecoveryCopy(snapshot,reason){
  try{
    const prefix=`myCalendarSafety:${currentUser?.uid||'guest'}:`;
    const oldKeys=Object.keys(localStorage).filter(k=>k.startsWith(prefix)).sort();
    for(const old of oldKeys.slice(0,Math.max(0,oldKeys.length-4)))localStorage.removeItem(old);
    const when=new Date().toISOString();
    const key=`myCalendarSafety:${currentUser?.uid||'guest'}:${Date.now()}:${uid()}`;
    localStorage.setItem(key,JSON.stringify({type:'my-calendar-recovery',reason,createdAt:when,state:snapshot}));
    localStorage.setItem(`myCalendarSafetyLatest:${currentUser?.uid||'guest'}`,key);
    const btn=$('#downloadSafetyCopyBtn');if(btn)btn.hidden=false;
    return true;
  }catch(e){console.warn('기기 이전본 보관 실패',e);return false;}
}
function showSafetyButton(){
  const key=localStorage.getItem(`myCalendarSafetyLatest:${currentUser?.uid||'guest'}`);
  const btn=$('#downloadSafetyCopyBtn');if(btn)btn.hidden=!key;
}
function applyCloudState(raw,{preserveLocal=false}={}){
  const incoming=normalizeState(raw?.state);
  if(preserveLocal && JSON.stringify(incoming)!==JSON.stringify(state)){
    putRecoveryCopy(state,'Firebase 최신본 적용 전에 기기 데이터 보관');
  }
  applyingRemote=true;
  try{
    state=incoming;saveLocal();updateLocalSyncReceipt(true);render();
  }finally{applyingRemote=false;}
  setCloudVersion(raw);
  updateSaveIndicators();
}
function updateSaveIndicators(){
  const fbEl=$('#lastFirebaseSave'), localEl=$('#lastLocalSave');
  if(fbEl)fbEl.textContent=fmtDateTime(lastFirebaseSavedAt);
  if(localEl)localEl.textContent=fmtDateTime(lastLocalSavedAt);
  const badge=$('#saveBadge'),txt=$('#saveBadgeText');
  if(badge){badge.title=cloudFullStatus();badge.setAttribute('aria-label',cloudFullStatus());}
  if(badge && txt && !badge.dataset.busy){
    txt.textContent=lastFirebaseSavedAt?`서버 ${cloudClockLabel(lastFirebaseSavedAt)}`:'서버 확인 중';
    badge.className='saveBadge saved';
  }
}
function setSyncStatus(text,type='normal'){
  const stateEl=$('#syncState');if(stateEl)stateEl.textContent=text;
  const badge=$('#saveBadge'),txt=$('#saveBadgeText');
  if(badge&&txt){
    txt.textContent=type==='saved'?text:(type==='saving'?'저장 중…':type==='loading'?'최신본 확인 중…':type==='offline'?'⚠ 오프라인':type==='error'?'⚠ 동기화 확인 필요':text);
    badge.className=`saveBadge ${type}`;
    badge.dataset.busy=['saving','error','loading','offline'].includes(type)?'1':'';
    badge.title=type==='saved'?cloudFullStatus():(lastSyncErrorDetail?`${text} · ${lastSyncErrorDetail}`:text);
  }
}
$('#saveBadge')?.addEventListener('click',()=>{
  const badge=$('#saveBadge');
  if(!badge?.classList.contains('error')&&!badge?.classList.contains('offline'))return;
  alert(`${lastSyncErrorDetail||'서버 동기화가 완료되지 않았습니다. 기기 데이터는 유지됩니다.'}\n\n연결 상태를 다시 확인하려면 설정 → 동기화 다시 시도를 눌러주세요.`);
});
function readLocalMeta(){
  try{return JSON.parse(localStorage.getItem(metaKey())||'{}')||{};}catch{return {};}
}
function saveLocal(){
  if(!currentUser)return false;
  // The device copy is only a cache. A full iPhone localStorage must never
  // prevent a Firebase save or masquerade as a successfully saved server copy.
  let cached=false;
  try{
    localStorage.setItem(storageKey(),JSON.stringify(state));
    cached=true;
  }catch(e){console.warn('기기 캐시 용량 초과 — 서버 저장은 계속 진행합니다.',e);}
  lastLocalSavedAt=new Date();
  try{
    const previous=readLocalMeta();
    const pending=applyingRemote?false:(localDirty||!!previous.pendingChanges);
    const meta={...previous,lastLocalSavedAt:lastLocalSavedAt.toISOString(),pendingChanges:pending};
    if(pending&&!previous.pendingChanges){
      meta.pendingBaseRevision=cloudRevision||Number(previous.lastConfirmedRevision)||0;
      meta.pendingBaseStamp=cloudLegacyStamp||String(previous.lastConfirmedStamp||'');
    }
    if(!pending){delete meta.pendingBaseRevision;delete meta.pendingBaseStamp;}
    localStorage.setItem(metaKey(),JSON.stringify(meta));
  }catch(e){console.warn('기기 저장 메타데이터 갱신 실패 — 서버 저장은 계속 진행합니다.',e);}
  updateSaveIndicators();
  return cached;
}
function updateLocalSyncReceipt(confirmed){
  if(!currentUser)return;
  try{
    const meta=readLocalMeta();
    meta.pendingChanges=!confirmed;
    if(!confirmed){meta.pendingBaseRevision=cloudRevision||Number(meta.pendingBaseRevision)||Number(meta.lastConfirmedRevision)||0;meta.pendingBaseStamp=cloudLegacyStamp||String(meta.pendingBaseStamp||meta.lastConfirmedStamp||'');}
    else{meta.lastConfirmedRevision=cloudRevision;meta.lastConfirmedStamp=cloudLegacyStamp;delete meta.pendingBaseRevision;delete meta.pendingBaseStamp;}
    localStorage.setItem(metaKey(),JSON.stringify(meta));
  }catch(e){console.warn('기기 동기화 상태 저장 실패',e);}
}
function loadLocal(){
  if(!currentUser) return defaultState();
  try {
    const meta=JSON.parse(localStorage.getItem(metaKey())||'null');
    lastLocalSavedAt=meta?.lastLocalSavedAt?new Date(meta.lastLocalSavedAt):null;
    const current=localStorage.getItem(storageKey());
    const legacy=localStorage.getItem(legacyStorageKey());
    const raw=current || legacy;
    const loaded=normalizeState(JSON.parse(raw || 'null'));
    if(!current && legacy){
      localStorage.setItem(storageKey(),JSON.stringify(loaded));
      lastLocalSavedAt=lastLocalSavedAt||new Date();
      localStorage.setItem(metaKey(),JSON.stringify({lastLocalSavedAt:lastLocalSavedAt.toISOString()}));
    }
    return loaded;
  }
  catch { return defaultState(); }
}
function timestampToDate(ts){
  if(!ts) return null;
  if(typeof ts.toDate==='function') return ts.toDate();
  if(ts.seconds) return new Date(ts.seconds*1000);
  return null;
}
// Save a stable snapshot. A transaction prevents writes based on an outdated
// Firebase document, and a single-flight queue prevents out-of-order saves.
// Keep every write conditional on the exact server revision. A concurrent write
// is reconciled against the last confirmed ancestor, never blindly overwritten.
async function writeRemoteNow(reason='save'){
  if(syncWritePromise)return await syncWritePromise;
  if(!syncReady || !remoteRef || applyingRemote){
    setSyncStatus('기기에 임시 저장 · 서버 연결 대기','offline');
    return false;
  }
  clearTimeout(saveTimer);saveTimer=null;
  const snapshot=JSON.parse(JSON.stringify(state));
  const seq=localEditSeq;
  const expectedRev=cloudRevision,expectedStamp=cloudLegacyStamp;
  const ref=remoteRef,uidAtStart=currentUser?.uid;
  writeInFlight=true;
  setSyncStatus(reason==='restore'?'백업 서버 저장 중…':'서버 저장 중…','saving');
  const promise=(async()=>{
    try{
      const revision=await runTransaction(db,async transaction=>{
        const current=await transaction.get(ref);
        const payload=current.exists()?current.data():null;
        const actualRev=Math.max(0,Number(payload?.revision)||0);
        const actualStamp=timestampStamp(payload?.updatedAt);
        if(actualRev!==expectedRev || (actualRev===0 && actualStamp!==expectedStamp)){
          const err=new Error('서버 데이터가 변경됨');err.code='LATEST_DATA_CONFLICT';throw err;
        }
        const nextRev=actualRev+1;
        transaction.set(ref,{state:snapshot,revision:nextRev,updatedAt:serverTimestamp()});
        return nextRev;
      });
      if(currentUser?.uid!==uidAtStart || remoteRef!==ref)return false;
      cloudRevision=revision;cloudLegacyStamp='';
      lastFirebaseSavedAt=new Date();
      if(seq===localEditSeq){
        localDirty=false;
        updateLocalSyncReceipt(true);
        lastSyncErrorDetail='';
        setSyncStatus(`✓ 서버 ${cloudClockLabel(lastFirebaseSavedAt)}`,'saved');
      }else{
        localDirty=true;
        updateLocalSyncReceipt(false);
        setSyncStatus('추가 수정 저장 중…','saving');
      }
      updateSaveIndicators();
      return true;
    }catch(e){
      console.error('Firebase save failure',e);
      if(currentUser?.uid!==uidAtStart)return false;
      localDirty=true;
      updateLocalSyncReceipt(false);
      if(e.code==='LATEST_DATA_CONFLICT'||e.code==='aborted'){
        lastSyncErrorDetail='다른 기기가 먼저 서버에 저장했습니다. 마지막 서버 저장본을 다시 불러옵니다.';
        setSyncStatus('최신 서버 저장본 불러오는 중…','loading');
        try{
          const fresh=await getDocFromServer(ref);
          if(fresh.exists()&&currentUser?.uid===uidAtStart)await applyServerAuthoritative(fresh.data(),'write-conflict');
        }catch(readError){
          lastSyncErrorDetail=`서버 변경사항 확인 실패 (${readError?.code||readError?.message||'오류'})`;
          setSyncStatus('기기에 저장됨 · 재연결 대기','offline');
          scheduleSyncRetry();
        }
      }else{
        syncConnectionError=true;
        lastSyncErrorDetail=`Firebase 저장 실패 (${e?.code||e?.message||'원인 미확인'})`;
        setSyncStatus('기기에 저장됨 · 서버 재시도 대기','offline');
        scheduleSyncRetry();
      }
      return false;
    }
  })();
  syncWritePromise=promise;
  let success=false;
  try{success=await promise;return success;}
  finally{
    if(syncWritePromise===promise)syncWritePromise=null;
    writeInFlight=false;
    if(localDirty && syncReady && remoteRef===ref && currentUser?.uid===uidAtStart){
      clearTimeout(saveTimer);saveTimer=setTimeout(()=>writeRemoteNow('save'),success?150:650);
    }
  }
}
function queueRemoteSave(){
  localDirty=true;
  localEditSeq++;
  setSyncStatus(syncReady?'저장 대기…':'기기에 저장됨 · 서버 연결 대기',syncReady?'saving':'offline');
  clearTimeout(saveTimer);
  if(syncReady)saveTimer=setTimeout(()=>writeRemoteNow('save'),350);
}
// v2.199 · 방금 저장·수정한 항목 빠른 수정 바(화면 아래 컴팩트 바).
// 저장 직후 최근 1건을 따로 띄워 [수정]으로 바로 편집 창을 엽니다.
// 데이터 저장 구조·Firebase 경로·계산 로직과는 무관한 화면 요소만 추가합니다.
const QUICK_EDIT_VISIBLE_MS=15000, QUICK_EDIT_RESUME_MS=6000, QUICK_EDIT_DELETED_MS=3000;
let quickEditTarget=null, quickEditTimer=0, quickEditPausedFor=null, quickEditDeleted=false;
let quickEditBarEl=null;
const quickEditShortDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(String(value||''))?`${Number(value.slice(5,7))}/${Number(value.slice(8,10))}`:'';
function quickEditResolve(target){
  if(!target) return null;
  const id=String(target.id||'');
  if(target.type==='event'){
    const ev=state.events.find(x=>String(x.id)===id);
    if(!ev) return null;
    const occ=target.occurrence||ev.date||'';
    if(occ && Array.isArray(ev.excludedDates) && ev.excludedDates.includes(occ)) return null;
    return {title:ev.title||'(제목 없음)', dateLabel:quickEditShortDate(occ), fullDate:occ};
  }
  if(target.type==='fixed'){
    const f=(state.fixed||[]).find(x=>String(x.id)===id); if(!f) return null;
    return {title:f.name||'(제목 없음)', dateLabel:'날짜 지정 업무'};
  }
  if(target.type==='flexible'){
    const f=(state.flexible||[]).find(x=>String(x.id)===id); if(!f) return null;
    return {title:f.name||'(제목 없음)', dateLabel:'시간날때 업무'};
  }
  if(target.type==='purchase'){
    const p=(state.purchases||[]).find(x=>String(x.id)===id); if(!p) return null;
    return {title:p.name||'(제목 없음)', dateLabel:'구매 항목'};
  }
  if(target.type==='diary'){
    const d=state.diary?.[target.date]; if(!d||!String(d.text||'').trim()) return null;
    const first=String(d.text).trim().split(/\r?\n/)[0].trim();
    return {title:first, dateLabel:quickEditShortDate(target.date), fullDate:target.date};
  }
  return null;
}
function quickEditBar(){
  if(quickEditBarEl && document.body.contains(quickEditBarEl)) return quickEditBarEl;
  let el=document.getElementById('quickEditBar');
  if(!el){
    el=document.createElement('div');
    el.id='quickEditBar'; el.className='quickEditBar'; el.setAttribute('role','region');
    el.setAttribute('aria-label','방금 저장한 항목 바로 수정'); el.setAttribute('aria-hidden','true');
    el.innerHTML='<span class="quickEditBadge">방금 저장</span><span class="quickEditInfo"><span class="quickEditDate"></span><b class="quickEditTitle"></b></span><button type="button" class="quickEditOpen" title="바로 수정">수정</button><button type="button" class="quickEditClose" aria-label="최근 항목 표시 닫기" title="닫기">✕</button>';
    document.body.appendChild(el);
    const pause=()=>{ if(quickEditDeleted) return; clearTimeout(quickEditTimer); };
    const resume=()=>{ if(quickEditDeleted) return; if(quickEditTarget && !quickEditPausedFor) armQuickEditTimer(QUICK_EDIT_RESUME_MS); };
    el.addEventListener('pointerdown',pause);
    el.addEventListener('pointerenter',pause);
    el.addEventListener('pointerleave',resume);
    el.addEventListener('focusin',pause);
    el.addEventListener('focusout',()=>setTimeout(()=>{ if(quickEditDeleted) return; if(quickEditTarget && !quickEditPausedFor && !el.contains(document.activeElement)) armQuickEditTimer(QUICK_EDIT_RESUME_MS); },0));
    el.querySelector('.quickEditClose').addEventListener('click',e=>{ e.preventDefault(); e.stopPropagation(); hideQuickEditBar(); });
    el.querySelector('.quickEditOpen').addEventListener('click',e=>{
      e.preventDefault(); e.stopPropagation();
      if(!quickEditTarget) return;
      if(!quickEditResolve(quickEditTarget)){ markQuickEditDeleted(); return; }
      clearTimeout(quickEditTimer);
      quickEditPausedFor=quickEditTarget;
      openQuickEditTarget(quickEditTarget);
    });
  }
  quickEditBarEl=el;
  return el;
}
function armQuickEditTimer(ms){
  clearTimeout(quickEditTimer);
  quickEditTimer=setTimeout(()=>{ if(!quickEditPausedFor) hideQuickEditBar(); },ms);
}
function hideQuickEditBar(){
  clearTimeout(quickEditTimer);
  const el=document.getElementById('quickEditBar');
  if(el){ el.classList.remove('show'); el.setAttribute('aria-hidden','true'); }
  document.body.classList.remove('quickEditBarShown');
  quickEditTarget=null; quickEditPausedFor=null; quickEditDeleted=false;
}
function markQuickEditDeleted(){
  if(!quickEditTarget || quickEditDeleted) return;
  quickEditDeleted=true;
  const el=quickEditBar();
  el.classList.add('deleted','show'); el.setAttribute('aria-hidden','false');
  el.querySelector('.quickEditBadge').textContent='삭제됨';
  const d=el.querySelector('.quickEditDate'); d.textContent=''; d.hidden=true;
  const t=el.querySelector('.quickEditTitle'); t.textContent='이미 삭제된 항목이라 수정할 수 없어요'; t.title='';
  const openBtn=el.querySelector('.quickEditOpen'); openBtn.hidden=true;
  document.body.classList.add('quickEditBarShown');
  quickEditPausedFor=null;
  clearTimeout(quickEditTimer);
  quickEditTimer=setTimeout(()=>hideQuickEditBar(),QUICK_EDIT_DELETED_MS);
}
function quickEditValidate(){
  if(!quickEditTarget || quickEditDeleted) return;
  if(quickEditResolve(quickEditTarget)) return;
  markQuickEditDeleted();
}
function showQuickEditBar(target){
  if(!target || !quickEditResolve(target)) return;
  quickEditTarget={...target, id:String(target.id||'')};
  quickEditPausedFor=null; quickEditDeleted=false;
  const el=quickEditBar();
  const info=quickEditResolve(quickEditTarget);
  el.classList.remove('deleted');
  el.querySelector('.quickEditBadge').textContent=quickEditTarget.isNew?'방금 저장':'방금 수정';
  const d=el.querySelector('.quickEditDate'); d.textContent=info.dateLabel||''; d.hidden=!info.dateLabel;
  const t=el.querySelector('.quickEditTitle'); t.textContent=info.title||'(제목 없음)'; t.title=info.title||'';
  const openBtn=el.querySelector('.quickEditOpen'); openBtn.hidden=false;
  el.classList.remove('show'); void el.offsetWidth;
  el.classList.add('show'); el.setAttribute('aria-hidden','false');
  document.body.classList.add('quickEditBarShown');
  armQuickEditTimer(QUICK_EDIT_VISIBLE_MS);
}
function showQuickEditAfterSave(type,id,opts={}){
  if(!id) return;
  showQuickEditBar({type, id, occurrence:opts.occurrence||'', date:opts.date||'', isNew:!!opts.isNew});
}
function openQuickEditTarget(target){
  const info=quickEditResolve(target); if(!info){ markQuickEditDeleted(); return; }
  if(target.type==='event') openEvent(target.occurrence||info.fullDate||'', target.id);
  else if(target.type==='fixed') openFixed(target.id);
  else if(target.type==='flexible') openFlexible(target.id);
  else if(target.type==='purchase') openPurchase(target.id);
  else if(target.type==='diary') openDiary(target.date);
}
['eventDlg','fixedDlg','flexibleDlg','purchaseDlg','diaryDlg'].forEach(id=>{
  const d=document.getElementById(id);
  d?.addEventListener('close',()=>{
    if(quickEditPausedFor && quickEditPausedFor===quickEditTarget){
      quickEditPausedFor=null;
      if(quickEditTarget && !quickEditDeleted && quickEditResolve(quickEditTarget)) armQuickEditTimer(QUICK_EDIT_RESUME_MS);
    }
  });
});
function save({rerender=true}={}){
  // Mark pending before persisting the payload, so a failed/cloud-offline save is recoverable.
  queueRemoteSave();
  saveLocal();
  if(rerender)render();
  else quickEditValidate();
}

// v2.130 · 최근 삭제 내역: 기존 엔티티는 원래 컬렉션에서만 삭제하고
// 복구용 사본은 별도 필드에 보존합니다. 하위 버전의 기존 데이터는 변경하지 않습니다.
const TRASH_KEEP_COUNT=50;
const TRASH_KEEP_BYTES=130000; // Firebase 문서 크기 증가 방지
function trashLog(type, payload, title, date='', detail=''){
  if(!Array.isArray(state.trash))state.trash=[];
  let snap=JSON.parse(JSON.stringify(payload));
  const encoded=new TextEncoder().encode(JSON.stringify(snap)).length;
  const recoverable=encoded <= TRASH_KEEP_BYTES;
  if(!recoverable) snap=null;
  const entry={id:uid(),type,title:String(title||'이름 없는 항목').slice(0,150),date:String(date||''),detail:String(detail||''),deletedAt:new Date().toISOString(),recoverable,snapshot:snap};
  state.trash.unshift(entry);
  // 항목 수 및 JSON 크기를 함께 제한해서 기존 Firebase 저장에 부담을 주지 않습니다.
  while(state.trash.length>TRASH_KEEP_COUNT)state.trash.pop();
  const bytes=()=>new TextEncoder().encode(JSON.stringify(state.trash)).length;
  while(state.trash.length>1 && bytes()>TRASH_KEEP_BYTES)state.trash.pop();
  if(!recoverable)alert('삭제 내역은 기록했지만, 이 항목의 데이터가 너무 커서 휴지통 복구본은 저장할 수 없어요. 복구가 필요하면 이전 JSON 백업을 사용해 주세요.');
  return entry;
}
function trashTypeLabel(type){return ({event:'캘린더 일정',occurrence:'반복 일정 1회',future:'반복 일정 이후',calendar:'캘린더와 포함 항목',fixed:'날짜 지정 업무',flexible:'시간날 때 업무',purchase:'구매 항목',diary:'다이어리',memo:'업무 메모',ttBlock:'시간표 일정',ttScenario:'시간표 경우의 수'})[type]||'삭제 항목';}
function restoreTrashEntry(item){
  if(!item.recoverable || !item.snapshot){alert('이 항목은 복구할 원본이 없어요. 이전 백업 파일을 확인해 주세요.');return false;}
  const x=structuredClone(item.snapshot);
  const conflict=(label)=>{alert(`${label}이 이미 존재해요. 기존 데이터를 덮어쓰지 않았습니다.`);return false;};
  switch(item.type){
    case 'event':
      if(state.events.some(e=>e.id===x.id))return conflict('같은 ID의 일정');
      if(x.mergedPlacementSourceIds?.length){
        // 묶음 배정을 복구할 때 기존 월별 배정도 함께 연결을 복구합니다.
        const sources=x.mergedPlacementSourceIds.map(id=>state.events.find(e=>String(e.id)===String(id)));
        if(sources.some(e=>!e||e.mergedIntoId&&String(e.mergedIntoId)!==String(x.id))){
          alert('연결된 지난달 배정이 없거나 다른 업무와 이미 연결돼 있어 묶음 배정을 복구할 수 없어요. 기존 배정은 건드리지 않았습니다.');
          return false;
        }
        for(const src of sources){
          src.mergedBeforeDone=!!src.done;
          src.mergedIntoId=x.id;
          src.mergedFromDate=src.date;
          src.mergedAtDate=x.date;
          src.done=!!x.done;
          if(x.done)src.mergedCompletedOn=x.date;
          else delete src.mergedCompletedOn;
        }
      }
      state.events.push(x);return true;
    case 'occurrence':{
      const ev=state.events.find(e=>e.id===x.eventId);
      if(!ev){alert('원본 반복 일정이 없어 이 회차를 복구할 수 없어요.');return false;}
      ev.excludedDates=(ev.excludedDates||[]).filter(d=>d!==x.date);
      if(x.wasDone && !(ev.doneDates||[]).includes(x.date))ev.doneDates=[...(ev.doneDates||[]),x.date];
      if(x.wasSkipped && !(ev.skipDates||[]).includes(x.date))ev.skipDates=[...(ev.skipDates||[]),x.date];
      return true;
    }
    case 'future':{
      const ev=state.events.find(e=>e.id===x.eventId);
      if(!ev){alert('원본 반복 일정이 없어 이후 회차를 복구할 수 없어요.');return false;}
      if(!confirm('반복 일정의 종료 규칙을 삭제 전 상태로 복구할까요? 이후에 바꾼 종료 설정은 덮어쓰게 됩니다.'))return false;
      ev.repeatRule=x.repeatRule;return true;
    }
    case 'fixed': case 'flexible': case 'purchase':{
      const arr=item.type==='fixed'?state.fixed:item.type==='flexible'?state.flexible:state.purchases;
      if(arr.some(e=>e.id===x.id))return conflict('같은 ID의 항목');
      arr.push(x);return true;
    }
    case 'diary':
      if(state.diary[x.date]&&!confirm('해당 날짜에 이미 다이어리가 있어요. 삭제 전 내용으로 바꿀까요?'))return false;
      state.diary[x.date]=x.value;return true;
    case 'memo':{
      const day=workMemoDay(x.date);
      if((day.custom||[]).some(a=>a.id===x.row.id))return conflict('같은 ID의 업무 메모');
      day.custom=day.custom||[]; day.custom.push(x.row);return true;
    }
    case 'ttBlock':{
      const sc=state.timetable.scenarios.find(c=>c.id===x.scenarioId);
      if(!sc){alert('시간표 경우의 수가 없어 이 일정을 복구할 수 없어요. 경우의 수를 먼저 복구해 주세요.');return false;}
      sc.days[x.day]=sc.days[x.day]||[];
      if(sc.days[x.day].some(b=>b.id===x.block.id))return conflict('같은 ID의 시간표 일정');
      // Do not silently delete a new block when restoring an older one.
      const overlap=sc.days[x.day].some(b=>b.start<x.block.end && x.block.start<b.end);
      if(overlap){alert('해당 요일과 시간에 이미 다른 일정이 있어요. 겹치는 일정을 먼저 옮긴 뒤 복구해 주세요.');return false;}
      sc.days[x.day].push(x.block);sc.days[x.day].sort((a,b)=>a.start.localeCompare(b.start));return true;
    }
    case 'ttScenario':{
      if(state.timetable.scenarios.some(c=>c.id===x.id))return conflict('같은 ID의 시간표 경우의 수');
      state.timetable.scenarios.push(x);return true;
    }
    case 'calendar':{
      if(state.calendars.some(c=>c.id===x.calendar.id))return conflict('같은 ID의 캘린더');
      const collision=(array,items)=>items.some(e=>array.some(v=>v.id===e.id));
      if(collision(state.events,x.events)||collision(state.fixed,x.fixed)||collision(state.flexible,x.flexible))return conflict('이미 존재하는 하위 일정/업무');
      state.calendars.push(x.calendar);
      state.events.push(...x.events);state.fixed.push(...x.fixed);state.flexible.push(...x.flexible);
      (x.childParents||[]).forEach(c=>{const child=state.calendars.find(v=>v.id===c.id);if(child)child.parentId=c.parentId;});
      state.settings.hiddenCalendars=(state.settings.hiddenCalendars||[]).filter(v=>v!==x.calendar.id);
      return true;
    }
    default: alert('이 항목의 복구 형식은 지원하지 않아요.');return false;
  }
}
function renderTrashDialog(){
  const root=$('#trashList');if(!root)return;
  const list=[...(state.trash||[])].sort((a,b)=>String(b.deletedAt).localeCompare(String(a.deletedAt)));
  $('#trashCount').textContent=list.length?`최근 삭제 ${list.length}건 (저장된 기록)`:'삭제 기록 없음';
  root.innerHTML=list.length?list.map(item=>`<div class="trashItem" data-trash-id="${esc(item.id)}"><div class="trashItemInfo"><b>${esc(item.title)}</b><small>${esc(trashTypeLabel(item.type))}${item.date?' · '+esc(item.date):''}${item.detail?' · '+esc(item.detail):''}</small><small>삭제: ${esc(fmtDateTime(item.deletedAt))}${item.recoverable?'':' · 복구본 없음'}</small></div><div class="trashActions"><button type="button" data-trash-restore="${esc(item.id)}" ${item.recoverable?'':'disabled'}>복구</button><button type="button" data-trash-remove="${esc(item.id)}" class="danger">영구 삭제</button></div></div>`).join(''):'<p class="trashEmpty">아직 보관된 삭제 기록이 없어요.<br>이 버전에서 삭제한 항목부터 기록됩니다. 업데이트 전에 삭제한 내용은 이전 백업을 확인해 주세요.</p>';
}
function openTrashDialog(){renderTrashDialog();openDialog($('#trashDlg'));}
$('#openTrashBtn').onclick=()=>{closeDialog($('#settingsDlg'));openTrashDialog();};
$('#closeTrashBtn').onclick=()=>closeDialog($('#trashDlg'));
$('#trashList').onclick=e=>{
  const restore=e.target.closest('[data-trash-restore]'),remove=e.target.closest('[data-trash-remove]');
  const id=restore?.dataset.trashRestore||remove?.dataset.trashRemove;
  const item=(state.trash||[]).find(v=>v.id===id);
  if(!item)return;
  if(restore){
    if(!confirm(`「${item.title}」을(를) 복구할까요?`))return;
    if(!restoreTrashEntry(item))return;
    state.trash=state.trash.filter(v=>v.id!==id);save();renderTrashDialog();
  }else if(remove){
    if(!confirm(`「${item.title}」의 삭제 기록과 복구용 데이터를 영구 삭제할까요?`))return;
    state.trash=state.trash.filter(v=>v.id!==id);save();renderTrashDialog();
  }
};

function sortedRawCals(list=state.calendars){ return [...list].sort((a,b)=>(a.order-b.order)||a.name.localeCompare(b.name)); }
function cal(id){ return state.calendars.find(x=>x.id===id) || state.calendars[0] || {id:'',name:'미지정',color:'#ddd',order:999,capacity:0,capacityUnknown:false,period:'종일',parentId:''}; }
function directChildren(parentId){ return sortedRawCals(state.calendars.filter(c=>c.parentId===parentId)); }
function calendarDepth(id){
  let depth=0, cur=state.calendars.find(c=>c.id===id), seen=new Set();
  while(cur?.parentId && depth<20 && !seen.has(cur.parentId)){
    seen.add(cur.id); depth++; cur=state.calendars.find(c=>c.id===cur.parentId);
  }
  return depth;
}
function descendants(id){
  const out=[]; const seen=new Set();
  const walk=pid=>{ for(const child of directChildren(pid)){ if(seen.has(child.id)) continue; seen.add(child.id); out.push(child); walk(child.id); } };
  walk(id); return out;
}
function topAncestor(cOrId){
  let cur=typeof cOrId==='string'?state.calendars.find(c=>c.id===cOrId):cOrId;
  if(!cur) return null;
  const seen=new Set([cur.id]);
  while(cur.parentId){
    const p=state.calendars.find(c=>c.id===cur.parentId);
    if(!p || seen.has(p.id)) break;
    seen.add(p.id); cur=p;
  }
  return cur;
}
function topLevelCals(){
  const ids=new Set(state.calendars.map(c=>c.id));
  return sortedRawCals(state.calendars.filter(c=>!c.parentId || !ids.has(c.parentId)));
}
function cals(){
  const out=[], visited=new Set();
  const walk=c=>{ if(!c || visited.has(c.id)) return; visited.add(c.id); out.push(c); directChildren(c.id).forEach(walk); };
  topLevelCals().forEach(walk);
  sortedRawCals().forEach(walk);
  return out;
}
function isCalendarHidden(id){
  return new Set(state.settings.hiddenCalendars||[]).has(id);
}
function visibleCals(){ return cals().filter(c=>!isCalendarHidden(c.id)); }
function sanitizeCalendarFocus(){
  const valid=new Set(state.calendars.map(c=>c.id));
  calendarFocusIds=new Set([...calendarFocusIds].filter(id=>valid.has(id)));
  return calendarFocusIds;
}
function focusedCalendarIds(){
  sanitizeCalendarFocus();
  if(!calendarFocusIds.size) return null;
  const out=new Set();
  for(const id of calendarFocusIds){
    out.add(id);
    descendants(id).forEach(c=>out.add(c.id));
  }
  return out;
}
function displayCals(){
  const visible=visibleCals();
  const focused=focusedCalendarIds();
  return focused?visible.filter(c=>focused.has(c.id)):visible;
}
function focusedCalendarList(){
  sanitizeCalendarFocus();
  return cals().filter(c=>calendarFocusIds.has(c.id));
}
function focusLabel(){
  const xs=focusedCalendarList();
  if(!xs.length) return '';
  if(xs.length===1) return calendarPath(xs[0].id);
  return `${xs.slice(0,2).map(c=>c.name).join(' · ')}${xs.length>2?` 외 ${xs.length-2}개`:''}`;
}
function focusSuffix(){ const label=focusLabel(); return label?` · ${label}만 보기`:''; }
function compactFocusSuffix(){ const label=focusLabel(); return label?` · ${label}`:''; }
function setRangeLabel(fullText, compactText=fullText){
  const el=$('#range'); if(!el) return;
  el.textContent=window.matchMedia('(max-width: 760px)').matches?compactText:fullText;
  el.title=fullText;
}
function calendarPath(id){
  let cur=state.calendars.find(c=>c.id===id); if(!cur) return '미지정';
  const parts=[], seen=new Set();
  while(cur && !seen.has(cur.id)){ parts.unshift(cur.name); seen.add(cur.id); cur=cur.parentId?state.calendars.find(c=>c.id===cur.parentId):null; }
  return parts.join(' › ');
}
function duration(e){ return e?.noDuration ? 0 : (Number(e?.hours)||0); }
function durationLabel(e){ return e?.noDuration ? '소요시간 미체크' : fmtH(Number(e?.hours)||0); }
function availabilityBlockTargetRootId(e){
  const raw=e?.availabilityTargetCalId || e?.calId || '';
  const root=topAncestor(raw);
  return root?.id || raw;
}
function availabilityBlockOnDate(rootId,date){
  if(!rootId || !date) return false;
  const targetRoot=topAncestor(rootId)?.id || rootId;
  for(const e of state.events){
    if(!e?.availabilityBlock || e.kind==='payment' || e.kind==='anniversary') continue;
    if(availabilityBlockTargetRootId(e)!==targetRoot) continue;
    const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
    const starts=generateOccurrenceStarts(e,ds(add(parse(date),-span)),date);
    for(const start of starts){
      const occ=ds(start);
      if((e.excludedDates||[]).includes(occ)) continue;
      const end=add(start,span);
      if(start<=parse(date) && end>=parse(date)) return true;
    }
  }
  return false;
}
function capacityForDate(c,date){
  const root=topAncestor(c)||c;
  if(!root) return {hours:0,unknown:false,blocked:false};
  if(availabilityBlockOnDate(root.id,date)) return {hours:0,unknown:false,blocked:true};
  const dow=parse(date).getDay();
  const src=root?.capacityByDay?.[dow]??root?.capacityByDay?.[String(dow)];
  if(src) return {hours:Number(src.hours)||0,unknown:!!src.unknown,blocked:false};
  return {hours:Number(root?.capacity)||0,unknown:!!root?.capacityUnknown,blocked:false};
}
function capacityForWeek(c,startDate){
  let hours=0,unknownDays=0,blockedDays=0;
  for(let i=0;i<7;i++){
    const info=capacityForDate(c,ds(add(startDate,i)));
    if(info.blocked) blockedDays++;
    else if(info.unknown) unknownDays++;
    else hours+=info.hours;
  }
  return {hours,unknownDays,blockedDays,unknown:unknownDays>0};
}
function capacitySidebarLabel(c){
  if(c?.parentId) return '상위 공유';
  const vals=[0,1,2,3,4,5,6].map(d=>{ const x=c?.capacityByDay?.[d]??c?.capacityByDay?.[String(d)]; return x?`${!!x.unknown?'u':'k'}:${Number(x.hours)||0}`:`${!!c?.capacityUnknown?'u':'k'}:${Number(c?.capacity)||0}`; });
  if(new Set(vals).size===1){ const [flag,val]=vals[0].split(':'); return flag==='u'?'미정':`${val}h`; }
  return '요일별';
}
function workloadDuration(e){ return e?.availabilityBlock || isSkipped(e) ? 0 : duration(e); }
function fmtH(h){
  const value = Math.max(0, Number(h) || 0);
  const rounded = Math.round(value * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(/0+$/,'').replace(/\.$/,'');
  return `${text}h`;
}
function getDurationInputs(prefix=''){
  const h = Number($(`#${prefix}hoursH`)?.value)||0;
  const m = Number($(`#${prefix}hoursM`)?.value)||0;
  return h + clamp(m,0,59)/60;
}
function setDurationInputs(value, prefix=''){
  const total = Math.max(0, Math.round((Number(value)||0)*60));
  const h = Math.floor(total/60), m=total%60;
  $(`#${prefix}hoursH`).value = h;
  $(`#${prefix}hoursM`).value = m;
}
function updateDurationUI(prefix=''){
  const cb=$(`#${prefix}noDuration`); if(!cb) return;
  const off=!!cb.checked;
  const h=$(`#${prefix}hoursH`), m=$(`#${prefix}hoursM`);
  if(h) h.disabled=off; if(m) m.disabled=off;
  const box=cb.closest('.durationField'); if(box) box.classList.toggle('durationUnchecked',off);
}
function daysInMonth(y,m0){ return new Date(y,m0+1,0).getDate(); }
function validLocalDate(y,m0,d){
  const x = new Date(y,m0,d);
  return x.getFullYear()===y && x.getMonth()===m0 && x.getDate()===d ? x : null;
}
function nthWeekday(y,m0,weekday,nth){
  const first = new Date(y,m0,1);
  const offset = (weekday-first.getDay()+7)%7;
  const day = 1 + offset + (nth-1)*7;
  return day<=daysInMonth(y,m0) ? new Date(y,m0,day) : null;
}
function lastWeekday(y,m0,weekday){
  const last = new Date(y,m0+1,0);
  const back = (last.getDay()-weekday+7)%7;
  return new Date(y,m0,last.getDate()-back);
}
function getNthLabel(n){ return ['첫째','둘째','셋째','넷째','다섯째'][n-1]||`${n}번째`; }
function weekdayName(n){ return ['일','월','화','수','목','금','토'][n]+'요일'; }

// Korean lunar calendar conversion based on KASI/KARI standard.
// Conversion data/algorithm derived from usingsky/korean_lunar_calendar (MIT).
const lunarFormatter={calendar:'korean-kasi'};
const KOREAN_LUNAR_BASE_YEAR=1000;
const KOREAN_LUNAR_MAX_YEAR=2050;
const KOREAN_LUNAR_DATA=[0x82c60a57,0x82fec52b,0x82c40d2a,0x82c60d55,0xc30095ad,0x82c4056a,0x82c6096d,0x830054dd,0xc2c404ad,0x82c40a4d,0x83002e4d,0x82c40b26,0xc300ab56,0x82c60ad5,0x82c4035a,0x8300697a,0xc2c6095b,0x82c4049b,0x83004a9b,0x82c40a4b,0xc301caa5,0x82c406aa,0x82c60ad5,0x830092dd,0xc2c402b5,0x82c60957,0x82fe54ae,0x82c60c97,0xc2c4064b,0x82ff254a,0x82c60da9,0x8300a6b6,0xc2c6066d,0x82c4026e,0x8301692e,0x82c4092e,0xc2c40c96,0x83004d95,0x82c40d4a,0x8300cd69,0xc2c40b58,0x82c80d6b,0x8301926b,0x82c4025d,0xc2c4092b,0x83005aab,0x82c40a95,0x82c40b4a,0xc3021eab,0x82c402d5,0x8301b55a,0x82c604bb,0xc2c4025b,0x83007537,0x82c4052b,0x82c40695,0xc3003755,0x82c406aa,0x8303cab5,0x82c40275,0xc2c404b6,0x83008a5e,0x82c40a56,0x82c40d26,0xc3005ea6,0x82c60d55,0x82c405aa,0x83001d6a,0xc2c6096d,0x8300b4af,0x82c4049d,0x82c40a4d,0xc3007d2d,0x82c40aa6,0x82c60b55,0x830045d5,0xc2c4035a,0x82c6095d,0x83011173,0x82c4045b,0xc3009a4f,0x82c4064b,0x82c40aa5,0x83006b69,0xc2c606b5,0x82c402da,0x83002ab6,0x82c60937,0xc2fec497,0x82c60c97,0x82c4064b,0x82fe86aa,0xc2c60da5,0x82c405b4,0x83034a6d,0x82c402ae,0xc2c40e61,0x83002d2e,0x82c40c96,0x83009d4d,0x82c40d4a,0x82c60d65,0x83016595,0x82c6055d,0xc2c4026d,0x83002a5d,0x82c4092b,0x8300aa97,0xc2c40a95,0x82c40b4a,0x83008b5a,0x82c60ad5,0xc2c6055b,0x830042b7,0x82c40457,0x82c4052b,0xc3001d2b,0x82c40695,0x8300972d,0x82c405aa,0xc2c60ab5,0x830054ed,0x82c404b6,0x82c60a57,0xc2ff344e,0x82c40d26,0x8301be92,0x82c60d55,0xc2c405aa,0x830089ba,0x82c6096d,0x82c404ae,0xc3004a9d,0x82c40a4d,0x82c40d25,0x83002f25,0xc2c40b54,0x8303ad69,0x82c402da,0x82c6095d,0xc301649b,0x82c4049b,0x82c40a4b,0x83004b4b,0xc2c406a5,0x8300bb53,0x82c406b4,0x82c60ab6,0xc3018956,0x82c60997,0x82c40497,0x83004697,0xc2c4054b,0x82fec6a5,0x82c60da5,0x82c405ac,0xc303aab5,0x82c4026e,0x82c4092e,0x83006cae,0xc2c40c96,0x82c40d4a,0x83002f4a,0x82c60d55,0xc300b56b,0x82c6055b,0x82c4025d,0x8300793d,0xc2c40927,0x82c40a95,0x83015d15,0x82c40b4a,0xc2c60b55,0x830112d5,0x82c604db,0x82fe925e,0xc2c60a57,0x82c4052b,0x83006aab,0x82c40695,0xc2c406aa,0x83003baa,0x82c60ab5,0x8300b4b7,0xc2c404ae,0x82c60a57,0x82fe752e,0x82c40d26,0xc2c60e93,0x830056d5,0x82c405aa,0x82c609b5,0xc300256d,0x82c404ae,0x8301aa4d,0x82c40a4d,0xc2c40d26,0x83006d65,0x82c40b52,0x82c60d6a,0xc30026da,0x82c6095d,0x8301c49d,0x82c4049b,0xc2c40a4b,0x83008aab,0x82c406a5,0x82c40b54,0xc3004bb4,0x82c60ab6,0x82c6095b,0x83002537,0xc2c40497,0x8300964f,0x82c4054b,0x82c406a5,0xc30176c5,0x82c405ac,0x82c60ab6,0x8301386e,0xc2c4092e,0x8300cc97,0x82c40c96,0x82c40d4a,0xc3008daa,0x82c60b55,0x82c4056a,0x83025adb,0xc2c4025d,0x82c4092e,0x83002d2b,0x82c40a95,0xc3009d4d,0x82c40b2a,0x82c60b55,0x83007575,0xc2c404da,0x82c60a5b,0x83004557,0x82c4052b,0xc301ca93,0x82c40693,0x82c406aa,0x83008ada,0xc2c60ae5,0x82c404b6,0x83004aae,0x82c60a57,0xc2c40527,0x82ff2526,0x82c60e53,0x8300a6cb,0xc2c405aa,0x82c605ad,0x830164ad,0x82c404ae,0xc2c40a4e,0x83004d4d,0x82c40d26,0x8300bd53,0xc2c40b52,0x82c60b6a,0x8301956a,0x82c60557,0xc2c4049d,0x83015a1b,0x82c40a4b,0x82c40aa5,0xc3001ea5,0x82c40b52,0x8300bb5a,0x82c60ab6,0xc2c6095b,0x830064b7,0x82c40497,0x82c4064b,0xc300374b,0x82c406a5,0x8300b6b3,0x82c405ac,0xc2c60ab6,0x830182ad,0x82c4049e,0x82c40a4d,0xc3005d4b,0x82c40b25,0x82c40b52,0x83012e52,0xc2c60b5a,0x8300a95e,0x82c6095b,0x82c4049b,0xc3006a57,0x82c40a4b,0x82c40aa5,0x83004ba5,0xc2c406d4,0x8300cad6,0x82c60ab6,0x82c60937,0x8300849f,0x82c40497,0x82c4064b,0x82fe56ca,0xc2c60da5,0x82c405aa,0x83001d6c,0x82c60a6e,0xc300b92f,0x82c4092e,0x82c40c96,0x83007d55,0xc2c40d4a,0x82c60d55,0x83013555,0x82c4056a,0xc2c60a6d,0x83001a5d,0x82c4092b,0x83008a5b,0xc2c40a95,0x82c40b2a,0x83015b2a,0x82c60ad5,0xc2c404da,0x83001cba,0x82c60a57,0x8300952f,0xc2c40527,0x82c40693,0x830076b3,0x82c406aa,0xc2c60ab5,0x83003575,0x82c404b6,0x8300ca67,0xc2c40a2e,0x82c40d16,0x83008e96,0x82c40d4a,0xc2c60daa,0x830055ea,0x82c6056d,0x82c404ae,0xc301285d,0x82c40a2d,0x8300ad17,0x82c40aa5,0xc2c40b52,0x83007d74,0x82c60ada,0x82c6055d,0xc300353b,0x82c4045b,0x82c40a2b,0x83011a2b,0xc2c40aa5,0x83009b55,0x82c406b2,0x82c60ad6,0xc3015536,0x82c60937,0x82c40457,0x83003a57,0xc2c4052b,0x82feaaa6,0x82c60d95,0x82c405aa,0xc3017aac,0x82c60a6e,0x82c4052e,0x83003cae,0xc2c40a56,0x8300bd2b,0x82c40d2a,0x82c60d55,0xc30095ad,0x82c4056a,0x82c60a6d,0x8300555d,0xc2c4052b,0x82c40a8d,0x83002e55,0x82c40b2a,0xc300ab56,0x82c60ad5,0x82c404da,0x83006a7a,0xc2c60a57,0x82c4051b,0x83014a17,0x82c40653,0xc301c6a9,0x82c405aa,0x82c60ab5,0x830092bd,0xc2c402b6,0x82c60a37,0x82fe552e,0x82c40d16,0x82c60e4b,0x82fe3752,0x82c60daa,0x8301b5b4,0xc2c6056d,0x82c402ae,0x83007a3d,0x82c40a2d,0xc2c40d15,0x83004d95,0x82c40b52,0x8300cb69,0xc2c60ada,0x82c6055d,0x8301925b,0x82c4045b,0xc2c40a2b,0x83005aab,0x82c40a95,0x82c40b52,0xc3001eaa,0x82c60ab6,0x8300c55b,0x82c604b7,0xc2c40457,0x83007537,0x82c4052b,0x82c40695,0xc3014695,0x82c405aa,0x8300cab5,0x82c60a6e,0xc2c404ae,0x83008a5e,0x82c40a56,0x82c40d2a,0xc3006eaa,0x82c60d55,0x82c4056a,0x8301295a,0xc2c6095d,0x8300b4af,0x82c4049b,0x82c40a4d,0xc3007d2d,0x82c40b2a,0x82c60b55,0x830045d5,0xc2c402da,0x82c6095b,0x83011157,0x82c4049b,0xc3009a4f,0x82c4064b,0x82c406a9,0x83006aea,0xc2c606b5,0x82c402b6,0x83002aae,0x82c60937,0xc2ffb496,0x82c40c96,0x82c60e4b,0x82fe76b2,0xc2c60daa,0x82c605ad,0x8300336d,0x82c4026e,0xc2c4092e,0x83002d2d,0x82c40c95,0x83009d4d,0xc2c40b4a,0x82c60b69,0x8301655a,0x82c6055b,0xc2c4025d,0x83002a5b,0x82c4092b,0x8300aa97,0xc2c40695,0x82c4074a,0x83008b5a,0x82c60ab6,0xc2c6053b,0x830042b7,0x82c40257,0x82c4052b,0xc3001d2b,0x82c40695,0x830096ad,0x82c405aa,0xc2c60ab5,0x830054ed,0x82c404ae,0x82c60a57,0xc2ff344e,0x82c40d2a,0x8301bd94,0x82c60b55,0x82c4056a,0x8300797a,0x82c6095d,0x82c404ae,0xc3004a9b,0x82c40a4d,0x82c40d25,0x83011aaa,0xc2c60b55,0x8300956d,0x82c402da,0x82c6095b,0xc30054b7,0x82c40497,0x82c40a4b,0x83004b4b,0xc2c406a9,0x8300cad5,0x82c605b5,0x82c402b6,0xc300895e,0x82c6092f,0x82c40497,0x82fe4696,0xc2c40d4a,0x8300cea5,0x82c60d69,0x82c6056d,0xc301a2b5,0x82c4026e,0x82c4092e,0x83006cad,0xc2c40c95,0x82c40d4a,0x83002f4a,0x82c60b59,0xc300c56d,0x82c6055b,0x82c4025d,0x8300793b,0xc2c4092b,0x82c40a95,0x83015b15,0x82c406ca,0xc2c60ad5,0x830112b6,0x82c604bb,0x8300925f,0xc2c40257,0x82c4052b,0x82fe6aaa,0x82c60e95,0xc2c406aa,0x83003baa,0x82c60ab5,0x8300b4b7,0xc2c404ae,0x82c60a57,0x82fe752d,0x82c40d26,0xc2c60d95,0x830055d5,0x82c4056a,0x82c6096d,0xc300255d,0x82c404ae,0x8300aa4f,0x82c40a4d,0xc2c40d25,0x83006d69,0x82c60b55,0x82c4035a,0xc3002aba,0x82c6095b,0x8301c49b,0x82c40497,0xc2c40a4b,0x83008b2b,0x82c406a5,0x82c406d4,0xc3034ab5,0x82c402b6,0x82c60937,0x8300252f,0xc2c40497,0x82fe964e,0x82c40d4a,0x82c60ea5,0xc30166a9,0x82c6056d,0x82c402b6,0x8301385e,0xc2c4092e,0x8300bc97,0x82c40a95,0x82c40d4a,0xc3008daa,0x82c60b4d,0x82c6056b,0x830042db,0xc2c4025d,0x82c4092d,0x83002d2b,0x82c40a95,0xc3009b4d,0x82c406aa,0x82c60ad5,0x83006575,0xc2c604bb,0x82c4025b,0x83013457,0x82c4052b,0xc2ffba94,0x82c60e95,0x82c406aa,0x83008ada,0xc2c609b5,0x82c404b6,0x83004aae,0x82c60a4f,0xc2c20526,0x83012d26,0x82c60d55,0x8301a5a9,0xc2c4056a,0x82c6096d,0x8301649d,0x82c4049e,0xc2c40a4d,0x83004d4d,0x82c40d25,0x8300bd53,0xc2c40b54,0x82c60b5a,0x8301895a,0x82c6095b,0xc2c4049b,0x83004a97,0x82c40a4b,0x82c40aa5,0xc3001ea5,0x82c406d4,0x8302badb,0x82c402b6,0xc2c60937,0x830064af,0x82c40497,0x82c4064b,0xc2fe374a,0x82c60da5,0x8300b6b5,0x82c6056d,0xc2c402ae,0x8300793e,0x82c4092e,0x82c40c96,0xc3015d15,0x82c40d4a,0x82c60da5,0x83013555,0xc2c4056a,0x83007a7a,0x82c60a5d,0x82c4092d,0xc3006aab,0x82c40a95,0x82c40b4a,0x83004baa,0xc2c60ad5,0x82c4055a,0x830128ba,0x82c60a5b,0xc3007537,0x82c4052b,0x82c40693,0x83015715,0xc2c406aa,0x82c60ad5,0x830035b5,0x82c404b6,0xc3008a5e,0x82c40a4e,0x82c40d26,0x83006ea6,0xc2c40d52,0x82c60daa,0x8301466a,0x82c6056d,0xc2c404ae,0x83003a9d,0x82c40a4d,0x83007d2b,0xc2c40b25,0x82c40d52,0x83015d54,0x82c60b5a,0xc2c6055d,0x8300355b,0x82c4049b,0x83007657,0x82c40a4b,0x82c40aa5,0x83006b65,0x82c406d2,0xc2c60ada,0x830045b6,0x82c60937,0x82c40497,0xc3003697,0x82c4064d,0x82fe76aa,0x82c60da5,0xc2c405aa,0x83005aec,0x82c60aae,0x82c4092e,0xc3003d2e,0x82c40c96,0x83018d45,0x82c40d4a,0xc2c60d55,0x83016595,0x82c4056a,0x82c60a6d,0xc300455d,0x82c4052d,0x82c40a95,0x83013c95,0xc2c40b4a,0x83017b4a,0x82c60ad5,0x82c4055a,0xc3015a3a,0x82c60a5b,0x82c4052b,0x83014a17,0xc2c40693,0x830096ab,0x82c406aa,0x82c60ab5,0xc30064f5,0x82c404b6,0x82c60a57,0x82fe452e,0xc2c40d16,0x82c60e93,0x82fe3752,0x82c60daa,0xc30175aa,0x82c6056d,0x82c404ae,0x83015a1d,0xc2c40a2d,0x82c40d15,0x83004da5,0x82c40b52,0xc3009d6a,0x82c60ada,0x82c6055d,0x8301629b,0xc2c4045b,0x82c40a2b,0x83005b2b,0x82c40a95,0xc2c40b52,0x83012ab2,0x82c60ad6,0x83017556,0xc2c60537,0x82c40457,0x83005657,0x82c4052b,0xc2c40695,0x83003795,0x82c405aa,0x8300aab6,0xc2c60a6d,0x82c404ae,0x83006a6e,0x82c40a56,0xc2c40d2a,0x83005eaa,0x82c60d55,0x82c405aa,0xc3003b6a,0x82c60a6d,0x830074bd,0x82c404ab,0xc2c40a8d,0x83005d55,0x82c40b2a,0x82c60b55,0xc30045d5,0x82c404da,0x82c6095d,0x83002557,0xc2c4049b,0x83006a97,0x82c4064b,0x82c406a9,0x83004baa,0x82c606b5,0x82c402ba,0x83002ab6,0xc2c60937,0x82fe652e,0x82c40d16,0x82c60e4b,0xc2fe56d2,0x82c60da9,0x82c605b5,0x8300336d,0xc2c402ae,0x82c40a2e,0x83002e2d,0x82c40c95,0xc3006d55,0x82c40b52,0x82c60b69,0x830045da,0xc2c6055d,0x82c4025d,0x83003a5b,0x82c40a2b,0xc3017a8b,0x82c40a95,0x82c40b4a,0x83015b2a,0xc2c60ad5,0x82c6055b,0x830042b7,0x82c40257,0xc300952f,0x82c4052b,0x82c40695,0x830066d5,0xc2c405aa,0x82c60ab5,0x8300456d,0x82c404ae,0xc2c60a57,0x82ff3456,0x82c40d2a,0x83017e8a,0xc2c60d55,0x82c405aa,0x83005ada,0x82c6095d,0xc2c404ae,0x83004aab,0x82c40a4d,0x83008d2b,0xc2c40b29,0x82c60b55,0x83007575,0x82c402da,0xc2c6095d,0x830054d7,0x82c4049b,0x82c40a4b,0xc3013a4b,0x82c406a9,0x83008ad9,0x82c606b5,0xc2c402b6,0x83015936,0x82c60937,0x82c40497,0xc2fe4696,0x82c40e4a,0x8300aea6,0x82c60da9,0xc2c605ad,0x830162ad,0x82c402ae,0x82c4092e,0xc3005cad,0x82c40c95,0x82c40d4a,0x83013d4a,0xc2c60b69,0x8300757a,0x82c6055b,0x82c4025d,0xc300595b,0x82c4092b,0x82c40a95,0x83004d95,0xc2c40b4a,0x82c60b55,0x830026d5,0x82c6055b,0xc3006277,0x82c40257,0x82c4052b,0x82fe5aaa,0xc2c60e95,0x82c406aa,0x83003baa,0x82c60ab5,0x830084bd,0x82c404ae,0x82c60a57,0x82fe554d,0xc2c40d26,0x82c60d95,0x83014655,0x82c4056a,0xc2c609ad,0x8300255d,0x82c404ae,0x83006a5b,0xc2c40a4d,0x82c40d25,0x83005da9,0x82c60b55,0xc2c4056a,0x83002ada,0x82c6095d,0x830074bb,0xc2c4049b,0x82c40a4b,0x83005b4b,0x82c406a9,0xc2c40ad4,0x83024bb5,0x82c402b6,0x82c6095b,0xc3002537,0x82c40497,0x82fe6656,0x82c40e4a,0xc2c60ea5,0x830156a9,0x82c605b5,0x82c402b6,0xc30138ae,0x82c4092e,0x83017c8d,0x82c40c95,0xc2c40d4a,0x83016d8a,0x82c60b69,0x82c6056d,0xc301425b,0x82c4025d,0x82c4092d,0x83002d2b,0xc2c40a95,0x83007d55,0x82c40b4a,0x82c60b55,0xc3015555,0x82c604db,0x82c4025b,0x83013857,0xc2c4052b,0x83008a9b,0x82c40695,0x82c406aa,0xc3006aea,0x82c60ab5,0x82c404b6,0x83004aae,0xc2c60a57,0x82c40527,0x82fe3726,0x82c60d95,0xc30076b5,0x82c4056a,0x82c609ad,0x830054dd,0xc2c404ae,0x82c40a4e,0x83004d4d,0x82c40d25,0xc3008d59,0x82c40b54,0x82c60d6a,0x8301695a,0xc2c6095b,0x82c4049b,0x83004a9b,0x82c40a4b,0xc300ab27,0x82c406a5,0x82c406d4,0x83026b75,0xc2c402b6,0x82c6095b,0x830054b7,0x82c40497,0xc2c4064b,0x82fe374a,0x82c60ea5,0x830086d9,0xc2c605ad,0x82c402b6,0x8300596e,0x82c4092e,0xc2c40c96,0x83004e95,0x82c40d4a,0x82c60da5,0xc3002755,0x82c4056c,0x83027abb,0x82c4025d,0xc2c4092d,0x83005cab,0x82c40a95,0x82c40b4a,0xc3013b4a,0x82c60b55,0x8300955d,0x82c404ba,0xc2c60a5b,0x83005557,0x82c4052b,0x82c40a95,0xc3004b95,0x82c406aa,0x82c60ad5,0x830026b5,0xc2c404b6,0x83006a6e,0x82c60a57,0x82c40527,0xc2fe56a6,0x82c60d93,0x82c405aa,0x83003b6a,0xc2c6096d,0x8300b4af,0x82c404ae,0x82c40a4d,0xc3016d0d,0x82c40d25,0x82c40d52,0x83005dd4,0xc2c60b6a,0x82c6096d,0x8300255b,0x82c4049b,0xc3007a57,0x82c40a4b,0x82c40b25,0x83015b25,0xc2c406d4,0x82c60ada,0x830138b6];
const KL_SOLAR_DAYS=[31,28,31,30,31,30,31,31,30,31,30,31,29];
const KL_SOLAR_LUNAR_DAY_DIFF=43;
function klLunarData(year){
  const i=Number(year)-KOREAN_LUNAR_BASE_YEAR;
  return i>=0&&i<KOREAN_LUNAR_DATA.length ? KOREAN_LUNAR_DATA[i]>>>0 : 0;
}
function klLeapMonth(data){ return (data>>>12)&0x0f; }
function klLunarDays(year,month=null,isLeap=false){
  const data=klLunarData(year); if(!data) return 0;
  if(month!=null){
    month=Number(month);
    if(month<1||month>12) return 0;
    if(isLeap && klLeapMonth(data)===month) return ((data>>>16)&1)?30:29;
    return ((data>>>(12-month))&1)?30:29;
  }
  return (data>>>17)&0x01ff;
}
function klSolarLeapYear(year){ const data=klLunarData(year); return !!data && (((data>>>30)&1)>0); }
function klSolarDays(year,month=null){
  if(month==null) return klSolarLeapYear(year)?366:365;
  month=Number(month); if(month<1||month>12) return 0;
  return month===2 && klSolarLeapYear(year) ? 29 : KL_SOLAR_DAYS[month-1];
}
const KL_LUNAR_PREFIX=[0],KL_SOLAR_PREFIX=[0];
for(let y=KOREAN_LUNAR_BASE_YEAR;y<=KOREAN_LUNAR_MAX_YEAR;y++){
  KL_LUNAR_PREFIX.push(KL_LUNAR_PREFIX[KL_LUNAR_PREFIX.length-1]+klLunarDays(y));
  KL_SOLAR_PREFIX.push(KL_SOLAR_PREFIX[KL_SOLAR_PREFIX.length-1]+klSolarDays(y));
}
function klDaysThrough(prefix,year){
  if(year<KOREAN_LUNAR_BASE_YEAR) return 0;
  const idx=Math.min(prefix.length-1,year-KOREAN_LUNAR_BASE_YEAR+1);
  return prefix[idx]||0;
}
function klLunarDaysBeforeMonth(year,month,isLeap){
  let days=0;
  if(year<KOREAN_LUNAR_BASE_YEAR||month<=0) return 0;
  for(let m=1;m<=month;m++) days+=klLunarDays(year,m,false);
  if(isLeap){
    const lm=klLeapMonth(klLunarData(year));
    if(lm>0 && lm<month+1) days+=klLunarDays(year,lm,true);
  }
  return days;
}
function klLunarAbsDays(year,month,day,isLeap){
  let days=klDaysThrough(KL_LUNAR_PREFIX,year-1)+klLunarDaysBeforeMonth(year,month-1,true)+Number(day);
  if(isLeap && klLeapMonth(klLunarData(year))===Number(month)) days+=klLunarDays(year,month,false);
  return days;
}
function klSolarDaysBeforeMonth(year,month){ let d=0; for(let m=1;m<=month;m++) d+=klSolarDays(year,m); return d; }
function klSolarAbsDays(year,month,day){ return klDaysThrough(KL_SOLAR_PREFIX,year-1)+klSolarDaysBeforeMonth(year,month-1)+Number(day)-KL_SOLAR_LUNAR_DAY_DIFF; }
function klValidLunar(year,month,day,isLeap){
  year=Number(year);month=Number(month);day=Number(day);
  if(year<KOREAN_LUNAR_BASE_YEAR||year>KOREAN_LUNAR_MAX_YEAR||month<1||month>12||day<1) return false;
  if(isLeap && klLeapMonth(klLunarData(year))!==month) return false;
  return day<=klLunarDays(year,month,!!isLeap);
}
function klValidSolar(year,month,day){
  year=Number(year);month=Number(month);day=Number(day);
  if(year<KOREAN_LUNAR_BASE_YEAR||year>KOREAN_LUNAR_MAX_YEAR||month<1||month>12||day<1) return false;
  return day<=klSolarDays(year,month);
}
function lunarPartsFromSolar(date){
  if(!(date instanceof Date)||Number.isNaN(date.getTime())) return null;
  const sy=date.getFullYear(),sm=date.getMonth()+1,sd=date.getDate();
  if(!klValidSolar(sy,sm,sd)) return null;
  const abs=klSolarAbsDays(sy,sm,sd);
  let ly=abs>=klLunarAbsDays(sy,1,1,false)?sy:sy-1;
  if(ly<KOREAN_LUNAR_BASE_YEAR) return null;
  let lm=0,ld=0,leap=false;
  for(let m=12;m>=1;m--){
    const start=klLunarAbsDays(ly,m,1,false);
    if(abs>=start){
      lm=m;
      if(klLeapMonth(klLunarData(ly))===m) leap=abs>=klLunarAbsDays(ly,m,1,true);
      ld=abs-klLunarAbsDays(ly,lm,1,leap)+1;
      break;
    }
  }
  return lm&&ld?{year:ly,month:lm,day:ld,leap}:null;
}
function solarDateForLunarYear(lunarYear,month,day,leap=false){
  lunarYear=Number(lunarYear);month=Number(month);day=Number(day);leap=!!leap;
  if(!klValidLunar(lunarYear,month,day,leap)) return null;
  const abs=klLunarAbsDays(lunarYear,month,day,leap);
  let sy=abs<klSolarAbsDays(lunarYear+1,1,1)?lunarYear:lunarYear+1;
  if(sy>KOREAN_LUNAR_MAX_YEAR) return null;
  let sm=0,sd=0;
  for(let m=12;m>=1;m--){
    const start=klSolarAbsDays(sy,m,1);
    if(abs>=start){ sm=m; sd=abs-start+1; break; }
  }
  return sm&&sd?new Date(sy,sm-1,sd):null;
}
function lunarLabel(month,day,leap=false){ return `음력 ${leap?'윤':''}${Number(month)}월 ${Number(day)}일`; }

function defaultRepeatRule(eDate, repeat){
  const d = parse(eDate||ds(new Date()));
  const nth = Math.floor((d.getDate()-1)/7)+1;
  return {
    interval:1,
    weekdays:[d.getDay()],
    monthlyMode:'date',
    monthDay:d.getDate(),
    nth,
    weekday:d.getDay(),
    yearlyCalendar:'solar',
    yearlyMonth:d.getMonth()+1,
    yearlyDay:d.getDate(),
    lunarMonth:(lunarPartsFromSolar(d)?.month)||1,
    lunarDay:(lunarPartsFromSolar(d)?.day)||1,
    lunarLeap:!!lunarPartsFromSolar(d)?.leap,
    endType:'never',
    until:'',
    count:10,
    repeat:repeat||'none'
  };
}
function normalizedRule(e){
  const base = defaultRepeatRule(e.date, e.repeat);
  const r = e.repeatRule || {};
  return {
    ...base,
    ...r,
    interval:Math.max(1,Number(r.interval)||1),
    weekdays:Array.isArray(r.weekdays)&&r.weekdays.length ? r.weekdays.map(Number).filter(n=>n>=0&&n<=6) : base.weekdays,
    count:Math.max(1,Number(r.count)||10)
  };
}
function generateOccurrenceStarts(e, rangeStart, rangeEnd){
  const repeat = e.repeat||'none';
  const rule = normalizedRule(e);
  const base = parse(e.date);
  const out=[];
  const rEnd = parse(rangeEnd);
  const untilDate = rule.endType==='date' && rule.until ? parse(rule.until) : null;
  const countLimit = rule.endType==='count' ? rule.count : Infinity;
  let count=0, guard=0;
  const tryPush = d => {
    if(!d || d<base) return true;
    if(untilDate && d>untilDate) return false;
    count++;
    if(count>countLimit) return false;
    if(d<=rEnd) out.push(new Date(d));
    return d<=rEnd;
  };

  if(repeat==='none') return [base];
  if(repeat==='daily'){
    for(let i=0;guard++<20000;i++){
      const d=add(base,i*rule.interval);
      if(!tryPush(d) || d>rEnd) break;
    }
    return out;
  }
  if(repeat==='weekly'){
    const ws=startWeek(base);
    const weekdays=[...new Set(rule.weekdays)].sort((a,b)=>((a+6)%7)-((b+6)%7));
    for(let block=0;guard++<5000;block++){
      const weekStart=add(ws,block*7*rule.interval);
      if(weekStart>add(rEnd,7)) break;
      for(const wd of weekdays){
        const d=add(weekStart,(wd+6)%7);
        if(d<base) continue;
        const cont=tryPush(d);
        if(!cont) return out;
      }
    }
    return out;
  }
  if(repeat==='monthly'){
    for(let k=0;guard++<3000;k++){
      const md=new Date(base.getFullYear(),base.getMonth()+k*rule.interval,1);
      if(md>add(rEnd,31)) break;
      let d=null;
      if(rule.monthlyMode==='nthWeekday') d=nthWeekday(md.getFullYear(),md.getMonth(),Number(rule.weekday),Number(rule.nth));
      else if(rule.monthlyMode==='lastWeekday') d=lastWeekday(md.getFullYear(),md.getMonth(),Number(rule.weekday));
      else if(rule.monthlyMode==='monthEnd') d=new Date(md.getFullYear(),md.getMonth()+1,0);
      else {
        const wanted=Math.max(1,Number(rule.monthDay)||base.getDate());
        // '설정한 날짜'는 해당 날짜가 실제로 존재하는 달에만 생성합니다.
        // 말일 반복은 monthlyMode === 'monthEnd'인 경우에만 별도로 처리합니다.
        d=validLocalDate(md.getFullYear(),md.getMonth(),wanted);
      }
      if(!d || d<base) continue;
      const cont=tryPush(d);
      if(!cont || d>rEnd) break;
    }
    return out;
  }
  if(repeat==='yearly'){
    if(rule.yearlyCalendar==='lunar'){
      const baseLunar=lunarPartsFromSolar(base);
      const startLunarYear=baseLunar?.year || base.getFullYear();
      for(let k=0;guard++<1200;k++){
        const ly=startLunarYear+k*rule.interval;
        if(ly>rEnd.getFullYear()+1) break;
        const d=solarDateForLunarYear(ly,Number(rule.lunarMonth),Number(rule.lunarDay),!!rule.lunarLeap);
        if(!d || d<base) continue;
        const cont=tryPush(d);
        if(!cont) break;
      }
    }else{
      for(let k=0;guard++<1000;k++){
        const y=base.getFullYear()+k*rule.interval;
        const d=validLocalDate(y,Number(rule.yearlyMonth)-1,Number(rule.yearlyDay));
        if(!d) continue;
        if(d<base) continue;
        const cont=tryPush(d);
        if(!cont || d>rEnd) break;
      }
    }
  }
  return out;
}


function preparationDatesFromValues(deadline,days,weekdaysOnly=false,includeDeadline=false){
  if(!deadline) return [];
  const count=Math.max(1,Math.min(365,Number(days)||1));
  let d=parse(deadline);
  if(!includeDeadline) d=add(d,-1);
  const out=[];
  let guard=0;
  while(out.length<count && guard++<800){
    const dow=d.getDay();
    if(!weekdaysOnly || (dow!==0 && dow!==6)) out.push(ds(d));
    d=add(d,-1);
  }
  return out.reverse();
}
function prepTaskEntriesFromValues(deadline,tasks=[]){
  if(!deadline) return [];
  const deadlineDate=parse(deadline), out=[];
  const dayMs=86400000;
  for(const raw of Array.isArray(tasks)?tasks:[]){
    if(!raw || !String(raw.text||'').trim()) continue;
    const text=String(raw.text||'').trim(), id=String(raw.id||'');
    if(raw.type==='date' && raw.date){
      const date=String(raw.date);
      if(date<=deadline) out.push({date,sourceDate:date,text,ruleId:id,type:'date',ruleLabel:'지정',key:`date:${id}`});
      continue;
    }
    // v1.90 이하의 기존 매주 준비업무 호환
    if(raw.type==='weekly' && raw.startDate){
      const weekday=Math.max(0,Math.min(6,Number(raw.weekday)||0));
      let d=parse(raw.startDate), guard=0;
      while(d.getDay()!==weekday && guard++<8) d=add(d,1);
      while(d<deadlineDate && guard++<500){
        const date=ds(d);
        out.push({date,sourceDate:date,text,ruleId:id,type:'weekly',ruleLabel:`매주 ${weekdayName(weekday)}`,key:`weekly:${id}:${date}`});
        d=add(d,7);
      }
      continue;
    }
    if(raw.type==='repeat'){
      const startMode=raw.startMode==='before'?'before':'date';
      const beforeDays=Math.max(0,Math.min(365,Number(raw.beforeDays)||0));
      const startDate=startMode==='before'?ds(add(deadlineDate,-beforeDays)):String(raw.startDate||'');
      if(!startDate) continue;
      const start=parse(startDate), includeDeadline=!!raw.includeDeadline;
      const endType=raw.endType==='date'?'date':'deadline';
      const requestedEnd=endType==='date'&&raw.endDate?parse(String(raw.endDate)):deadlineDate;
      const effectiveEnd=requestedEnd>deadlineDate?deadlineDate:requestedEnd;
      if(start>deadlineDate || effectiveEnd<start || (endType==='deadline'&&!includeDeadline&&start.getTime()===deadlineDate.getTime())) continue;
      const repeatType=['daily','weekly','weekdays','weekends'].includes(raw.repeatType)?raw.repeatType:'daily';
      const interval=Math.max(1,Math.min(99,Number(raw.interval)||1));
      const weekdays=[...new Set((Array.isArray(raw.weekdays)?raw.weekdays:[]).map(Number).filter(n=>n>=0&&n<=6))];
      const selectedWeekdays=weekdays.length?weekdays:[start.getDay()];
      let d=new Date(start), guard=0;
      const withinEnd=cur=>endType==='date'?cur<=effectiveEnd:(includeDeadline?cur<=deadlineDate:cur<deadlineDate);
      while(withinEnd(d) && guard++<800){
        const diff=Math.round((new Date(d.getFullYear(),d.getMonth(),d.getDate())-new Date(start.getFullYear(),start.getMonth(),start.getDate()))/dayMs);
        let match=false;
        if(repeatType==='daily') match=diff%interval===0;
        else if(repeatType==='weekdays') match=d.getDay()!==0&&d.getDay()!==6;
        else if(repeatType==='weekends') match=d.getDay()===0||d.getDay()===6;
        else if(repeatType==='weekly'){
          const weekIndex=Math.floor(diff/7);
          match=weekIndex%interval===0 && selectedWeekdays.includes(d.getDay());
        }
        if(match){
          const date=ds(d);
          let ruleLabel='';
          if(repeatType==='daily') ruleLabel=interval===1?'매일':`${interval}일마다`;
          else if(repeatType==='weekdays') ruleLabel='평일마다';
          else if(repeatType==='weekends') ruleLabel='주말마다';
          else ruleLabel=`${interval===1?'매주':`${interval}주마다`} ${selectedWeekdays.map(weekdayName).join('·')}`;
          out.push({date,sourceDate:date,text,ruleId:id,type:'repeat',ruleLabel,key:`repeat:${id}:${date}`});
        }
        d=add(d,1);
      }
    }
  }
  return out.sort((a,b)=>a.date.localeCompare(b.date)||a.type.localeCompare(b.type)||a.text.localeCompare(b.text));
}
function basePreparationEntries(e){
  if(!e?.prepEnabled || !e.prepDeadline) return [];
  if((e.repeat||'none')!=='none') return [];
  const manual=prepTaskEntriesFromValues(e.prepDeadline,e.prepTasks||[]);
  const autoEnabled=typeof e.prepAutoEnabled==='boolean'?e.prepAutoEnabled:e.prepMode!=='custom';
  const auto=autoEnabled?preparationDatesFromValues(e.prepDeadline,e.prepDays,e.prepWeekdaysOnly,e.prepIncludeDeadline)
    .map(date=>({date,sourceDate:date,text:String(e?.prepDailyNotes?.[date]||'').trim(),ruleId:date,type:'auto',ruleLabel:'자동',key:`auto:${date}`})):[];
  return [...auto,...manual].sort((a,b)=>a.date.localeCompare(b.date)||a.type.localeCompare(b.type)||a.text.localeCompare(b.text));
}
function preparationEntries(e){
  const moves=(e?.prepMoves&&typeof e.prepMoves==='object')?e.prepMoves:{};
  const movedEntries=basePreparationEntries(e).map(entry=>{
    const moved=typeof moves[entry.key]==='string'&&moves[entry.key]?moves[entry.key]:'';
    return moved?{...entry,date:moved,moved:true}:{...entry,moved:false};
  }).filter(entry=>!e?.prepDeadline || entry.date<=e.prepDeadline);

  // 자동 준비일이 다른 자동 준비일 날짜로 이동되어 겹치면 같은 날 카드가 두 장 생길 수 있다.
  // 자동계산은 날짜당 1개 계획이므로, 충돌 시 그 날짜가 원래 sourceDate인 항목을 우선한다.
  const autoByDate=new Map(), others=[];
  for(const entry of movedEntries){
    if(entry.type!=='auto'){ others.push(entry); continue; }
    const prev=autoByDate.get(entry.date);
    if(!prev || (entry.sourceDate===entry.date && prev.sourceDate!==prev.date)) autoByDate.set(entry.date,entry);
  }
  return [...autoByDate.values(),...others]
    .sort((a,b)=>a.date.localeCompare(b.date)||a.type.localeCompare(b.type)||a.text.localeCompare(b.text));
}
function preparationEntryDone(e,key){ return !!(key && e?.prepDone && e.prepDone[key]); }
function preparationEntryMissed(e,key){ return !!(key && e?.prepMissed && e.prepMissed[key]); }
function preparationProgress(e){
  const entries=preparationEntries(e), total=entries.length;
  const done=entries.filter(x=>preparationEntryDone(e,x.key)).length;
  const missed=entries.filter(x=>preparationEntryMissed(e,x.key)).length;
  return {done,missed,total};
}
// 마감 표시와 준비계획 팝업은 같은 완료 기준을 사용한다.
// 완료 기록은 준비항목별 prepDone에 그대로 두고, 원본의 done 플래그를 임의로 변경하지 않는다.
function preparationComplete(e,progress=preparationProgress(e)){
  // 실제로 완료한 준비업무만 완료로 계산한다. '못함'은 완료로 바꾸지 않는다.
  return progress.total>0 && progress.done===progress.total && progress.missed===0;
}
function preparationClosed(e,progress=preparationProgress(e)){
  // 모든 준비업무가 '완료' 또는 '못함'으로 처리됐으면 마감 자체는 종료된 상태다.
  // 기존 prepDone / prepMissed 기록은 어떤 경우에도 변경하지 않는다.
  return progress.total>0 && preparationEntries(e).every(entry=>preparationEntryDone(e,entry.key)||preparationEntryMissed(e,entry.key));
}
function preparationDates(e){
  return [...new Set(preparationEntries(e).map(x=>x.date))].sort();
}
function preparationDateLabel(date){
  if(!date) return '';
  const d=parse(date);
  return `${d.getMonth()+1}/${d.getDate()} ${weekdayName(d.getDay())}`;
}
function preparationSummary(e){
  const entries=preparationEntries(e), dates=[...new Set(entries.map(x=>x.date))].sort();
  if(!entries.length) return `준비일정 미등록 · 마감 ${e?.prepDeadline||e?.date||''}`;
  const first=dates[0], last=dates[dates.length-1], range=first===last?first:`${first} ~ ${last}`;
  const autoCount=entries.filter(x=>x.type==='auto').length;
  const extraCount=entries.length-autoCount;
  return `준비 ${range} · ${entries.length}건/${dates.length}일${autoCount?` · 자동 ${autoCount}일`:''}${extraCount?` · 추가 ${extraCount}건`:''} · 마감 ${e.prepDeadline}`;
}
function preparationNoteForDate(e,date){
  return preparationEntries(e).filter(x=>x.date===date).map(x=>String(x.text||'').trim()).filter(Boolean).join(' / ');
}
function preparationVirtualEvent(e,entry){
  const date=typeof entry==='string'?entry:entry.date;
  const note=typeof entry==='string'?preparationNoteForDate(e,date):String(entry.text||'').trim();
  const key=typeof entry==='string'?`auto:${entry}`:String(entry.key||'');
  const sourceDate=typeof entry==='string'?entry:String(entry.sourceDate||entry.date||'');
  return {...e,_prepDay:true,_prepDate:date,_renderDate:date,_occurrenceStart:e.date,_occurrenceEnd:e.date,_prepNote:note,_prepKey:key,_prepChecked:preparationEntryDone(e,key),_prepMissed:preparationEntryMissed(e,key),_prepSourceDate:sourceDate,_prepType:typeof entry==='string'?'auto':String(entry.type||''),_prepRuleId:typeof entry==='string'?'':String(entry.ruleId||''),_prepRuleLabel:typeof entry==='string'?'':String(entry.ruleLabel||''),memoOriginalDate:e.memoPrepOrigins?.[key]||''};
}
function isPreparationDeadlineOccurrence(e){
  if(!e?.prepEnabled || e?._prepDay) return false;
  const renderDate=e._renderDate||e._occurrenceStart||e.date;
  return !!renderDate && renderDate===(e.prepDeadline||e.date);
}
function hasPreparationEntryOnDeadline(e){
  if(!e?.prepEnabled || !e.prepDeadline) return false;
  return preparationEntries(e).some(x=>x.date===e.prepDeadline);
}
function isPreparationManagedItem(e){ return !!e?._prepDay || isPreparationDeadlineOccurrence(e); }
// 마감일 당일로 준비업무를 옮겨도 마감 일정은 별개의 카드로 표시한다.
// 준비업무와 마감일은 다른 목적의 일정이므로 중복으로 취급하면 안 된다.
function isPreparationLaneItem(e){ return !!e?._prepDay || isPreparationDeadlineOccurrence(e); }

function purchaseEventCalendarId(){
  return topLevelCals()[0]?.id || state.calendars[0]?.id || '';
}
function purchaseDisplayTitle(p, completed=false){
  const qty=Math.max(1,Number(p?.qty)||1);
  const name=String(p?.name||'구매항목').trim();
  return `${name}${qty>1?` ${qty}개`:''} ${completed?'구입완료':'구매'}`;
}
function purchaseDueVirtualEvent(p){
  const date=String(p?.dueDate||'');
  return {
    id:`purchase-due-${p.id}`,purchaseId:String(p.id),_purchaseDue:true,sourceType:'purchaseDue',
    title:purchaseDisplayTitle(p,false),calId:purchaseEventCalendarId(),date,endDate:date,
    allDay:true,start:'',end:'',hours:0,noDuration:true,kind:'todo',place:'',repeat:'none',repeatRule:null,
    memo:String(p.memo||''),important:false,done:false,doneDates:[],checklist:[],checklistDoneByDate:{},orderByDate:{},
    _occurrenceStart:date,_occurrenceEnd:date,_renderDate:date
  };
}

function buildOccurrenceMap(rangeStart, rangeEnd, options={}){
  const map={};
  for(let d=parse(rangeStart), end=parse(rangeEnd); d<=end; d=add(d,1)) map[ds(d)]=[];
  const hidden = new Set(state.settings.hiddenCalendars||[]);
  const includeHidden=!!options.includeHidden;
  const includePreparations=options.includePreparations!==false;
  const calendarIds=options.calendarIds instanceof Set ? options.calendarIds : null;
  const includeCommon=options.includeCommon!==false;
  const includePurchases=options.includePurchases!==false;
  // 구매목록의 구매기한은 실제 일정 복제본을 만들지 않고 Quick에 가상 일정으로 표시한다.
  // 구매기한 수정 시 자동으로 날짜가 따라가고, 구매완료로 목록에서 제거되면 자동으로 사라진다.
  for(const p of (includePurchases ? (state.purchases||[]) : [])){
    const due=String(p.dueDate||'');
    if(due && due>=rangeStart && due<=rangeEnd && map[due]) map[due].push(purchaseDueVirtualEvent(p));
  }
  for(const e of state.events){
    // 월별 묶음 처리된 지난달 배정 기록은 보존하되 달력/시간 집계에는 중복 표시하지 않습니다.
    if(e.mergedIntoId)continue;
    // 캘린더 필터 중에도 공통 일정(D-Day/기념일, 예약·약속)은 항상 남긴다.
    const alwaysCommon=e.kind==='anniversary'||e.kind==='appointment'||e.sourceType==='purchase';
    if(!includePurchases && e.sourceType==='purchase') continue;
    if(!includeCommon && (e.kind==='anniversary'||e.kind==='appointment')) continue;
    if(calendarIds && !calendarIds.has(e.calId) && !alwaysCommon) continue;
    if(!includeHidden && isCalendarHidden(e.calId) && !alwaysCommon) continue;
    if(includePreparations) for(const prepEntry of preparationEntries(e)){
      const prepDate=prepEntry.date;
      if(prepDate>=rangeStart && prepDate<=rangeEnd && map[prepDate]) map[prepDate].push(preparationVirtualEvent(e,prepEntry));
    }
    const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
    const starts=generateOccurrenceStarts(e, ds(add(parse(rangeStart),-span)), rangeEnd);
    for(const start of starts){
      const occStart=ds(start), occEnd=ds(add(start,span));
      if((e.excludedDates||[]).includes(occStart)) continue;
      for(let d=new Date(Math.max(start,parse(rangeStart))); d<=parse(rangeEnd) && d<=add(start,span); d=add(d,1)){
        const k=ds(d);
        if(map[k]) map[k].push({...e,_occurrenceStart:occStart,_occurrenceEnd:occEnd,_renderDate:k});
      }
    }
  }
  for(const k of Object.keys(map)){
    map[k].sort((a,b)=>{
      const ao=Number(a.orderByDate?.[k]);
      const bo=Number(b.orderByDate?.[k]);
      const ah=Number.isFinite(ao)&&ao!==0, bh=Number.isFinite(bo)&&bo!==0;
      if(ah||bh){
        if(ah&&bh&&ao!==bo) return ao-bo;
        if(ah!==bh) return ah?-1:1;
      }
      const ar=Number(a.repeatOrder), br=Number(b.repeatOrder);
      const arh=Number.isFinite(ar)&&ar!==0, brh=Number.isFinite(br)&&br!==0;
      if(arh||brh){
        if(arh&&brh&&ar!==br) return ar-br;
        if(arh!==brh) return arh?-1:1;
      }
      if(!!a._prepDay!==!!b._prepDay) return a._prepDay?-1:1;
      const calOrder=cal(a.calId).order-cal(b.calId).order;
      if(calOrder) return calOrder;
      return ((a.allDay===b.allDay)?0:(a.allDay?-1:1)) || (a.start||'').localeCompare(b.start||'') || a.title.localeCompare(b.title,'ko');
    });
  }
  return map;
}
// v2.115: '안 함' means not needed, not completed and not pending.
// It is saved by occurrence date; a repeated event's other dates stay untouched.
function isSkipped(e){
  return !!e && Array.isArray(e.skipDates) && e.skipDates.includes(e._occurrenceStart||e.date);
}
function canSkipEvent(e){
  return !!e && e.kind!=='anniversary' && !e.prepEnabled && !e._prepDay && !e._purchaseDue && e.sourceType!=='purchase';
}
function clearSkipped(e,occ){
  if(e && Array.isArray(e.skipDates)) e.skipDates=e.skipDates.filter(x=>x!==(occ||e.date));
}
function isDone(e){
  if(isSkipped(e)) return false;
  if((e.repeat||'none')==='none') return !!e.done;
  return (e.doneDates||[]).includes(e._occurrenceStart||e.date);
}
// v2.142 · 선택한 캘린더의 납부일정에만 2단계 상태를 적용합니다.
// 기존 납부완료(done/doneDates)는 변경하지 않고 전달완료만 추가 저장합니다.
function isTwoStagePayment(e){
  return !!e && e.kind==='payment' && !!state.calendars.find(c=>c.id===e.calId)?.paymentTwoStage;
}
function isPaymentDelivered(e,occ=''){
  if(!e || e.kind!=='payment')return false;
  const key=occ||e._occurrenceStart||e.date;
  const v={...e,_occurrenceStart:key};
  if(isSkipped(v))return false;
  // 전달 여부는 명시적으로 저장한 전달 기록만 사용합니다. 납부와 독립적입니다.
  return (e.repeat||'none')==='none' ? !!e.paymentDelivered : !!e.paymentDeliveredDates?.includes(key);
}
function setPaymentDelivered(e,occ,value){
  const key=occ||e.date;
  if(value)clearSkipped(e,key);
  if((e.repeat||'none')==='none') e.paymentDelivered=!!value;
  else{
    const keys=new Set(e.paymentDeliveredDates||[]);
    value?keys.add(key):keys.delete(key);
    e.paymentDeliveredDates=[...keys].sort();
  }
}
function togglePaymentDelivered(id,occ){
  const e=state.events.find(x=>x.id===id);
  if(!isTwoStagePayment(e))return;
  const key=occ||e.date;
  setPaymentDelivered(e,key,!isPaymentDelivered({...e,_occurrenceStart:key},key));
  save();
}
// v2.178 · 실제 전달완료 회차의 제목에만 동그라미 '전'을 표시한다.
function paymentDeliveryMarkHtml(delivered){
  return delivered?'<span class="paymentDeliveryMark" title="전달완료" role="img" aria-label="전달완료">전</span>':'';
}
function paymentStageHtml(e,occ,scope='board'){
  const delivered=isPaymentDelivered(e,occ),paid=isDone({...e,_occurrenceStart:occ});
  const key=esc(workMemoRef({...e,_occurrenceStart:occ}));
  const deliveryAttr=scope==='sidebar'?'data-payment-stage="delivered"':scope==='popup'?`data-wm-popup-delivery="${key}"`:`data-wm-delivery="${key}"`;
  const paidAttr=scope==='sidebar'?'data-payment-stage="paid"':scope==='popup'?`data-wm-popup-paid="${key}"`:`data-wm-paid="${key}"`;
  return `<span class="paymentStageControls" role="group" aria-label="납부 진행 상태"><label title="전달완료"><input type="checkbox" ${deliveryAttr} ${delivered?'checked':''}><span>전달</span></label><label title="납부완료"><input type="checkbox" ${paidAttr} ${paid?'checked':''}><span>납부</span></label></span>`;
}
function repeatShort(e){
  if((e.repeat||'none')==='none') return '';
  return '↻';
}
function repeatEndText(rule){
  if(rule.endType==='date' && rule.until) return ` · ${rule.until}까지`;
  if(rule.endType==='count') return ` · 총 ${rule.count}회`;
  return '';
}
function monthlyRepeatLabel(e){
  const r=normalizedRule(e);
  const lead=r.interval>1?`${r.interval}개월마다`:'매월';
  let body='';
  if(r.monthlyMode==='monthEnd') body='말일';
  else if(r.monthlyMode==='nthWeekday') body=`${getNthLabel(Number(r.nth))} ${weekdayName(Number(r.weekday))}`;
  else if(r.monthlyMode==='lastWeekday') body=`마지막 ${weekdayName(Number(r.weekday))}`;
  else {
    const day=Math.max(1,Number(r.monthDay)||parse(e.date).getDate());
    body=`${day}일`;
  }
  return `${lead} ${body}${repeatEndText(r)}`;
}
function repeatRuleLabel(e){
  const repeat=e.repeat||'none';
  const r=normalizedRule(e);
  if(repeat==='none') return '반복 없음';
  if(repeat==='daily'){
    const lead=r.interval>1?`${r.interval}일마다`:'매일';
    return `${lead}${repeatEndText(r)}`;
  }
  if(repeat==='weekly'){
    const lead=r.interval>1?`${r.interval}주마다`:'매주';
    const order=[1,2,3,4,5,6,0];
    const days=order.filter(d=>(r.weekdays||[]).includes(d)).map(d=>weekdayName(d).replace('요일','')).join('·') || weekdayName(parse(e.date).getDay()).replace('요일','');
    return `${lead} ${days}요일${repeatEndText(r)}`;
  }
  if(repeat==='monthly') return monthlyRepeatLabel(e);
  if(repeat==='yearly'){
    const lead=r.interval>1?`${r.interval}년마다`:'매년';
    if(r.yearlyCalendar==='lunar') return `${lead} ${lunarLabel(r.lunarMonth,r.lunarDay,r.lunarLeap)}${repeatEndText(r)}`;
    return `${lead} ${r.yearlyMonth}월 ${r.yearlyDay}일${repeatEndText(r)}`;
  }
  return repeat;
}

// Optional anniversary count. Keep the stored event title unchanged; calculate only at render time.
function anniversaryDisplayTitle(e, forDate){
  const original=String(e?.title||'');
  if(e?.kind!=='anniversary'||!e.anniversaryCountEnabled) return original;
  const anchor=String(e.anniversaryOriginDate||e.date||'');
  const date=String(forDate||e._renderDate||e._occurrenceStart||e.date||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(anchor)||!/^\d{4}-\d{2}-\d{2}$/.test(date))return original;
  const years=Number(date.slice(0,4))-Number(anchor.slice(0,4));
  // The original date is the wedding day, not the 0th anniversary.
  return years>=1 ? `${original} (${years}주년)` : original;
}

function kindPrefix(e){
  if(e.kind==='appointment') return '◆ ';
  if(e.kind==='todo') return '☐ ';
  if(e.kind==='habit') return '◇ ';
  if(e.kind==='anniversary') return '♥ ';
  if(e.kind==='payment') return '₩ ';
  return '';
}
function carryoverOutRecord(e){
  const occ=e._occurrenceStart||e.date;
  return (e.carryoverHistory||[]).find(r=>r.fromDate===occ) || null;
}
// An incoming badge requires a real source record pointing to this exact child.
// Old counts alone (e.g. after deleting the source) are not proof of a carryover.
function verifiedCarryoverParent(e){
  if(!e?.id || !e.carryoverParentId || !e.carryoverFromDate || !(Number(e.carryoverCount)>0))return null;
  if((e._occurrenceStart||e.date)!==e.date)return null;
  const matches=parent=>parent&&parent.id!==e.id&&Array.isArray(parent.carryoverHistory)&&parent.carryoverHistory.some(r=>r&&r.childId===e.id&&r.fromDate&&r.toDate);
  const parent=state.events.find(x=>x.id===e.carryoverParentId);
  // A recurring series may have been split; an exact child ID is still required.
  return matches(parent)?parent:state.events.find(matches)||null;
}
function verifiedCarryoverCount(e){
  let current=e, count=0;
  const seen=new Set();
  while(current?.id&&!seen.has(current.id)){
    seen.add(current.id);
    const parent=verifiedCarryoverParent(current);
    if(!parent||seen.has(parent.id))break;
    count++;
    current=parent;
  }
  return count;
}
function verifiedCarryoverOriginDate(e){
  let current=e, origin='';
  const seen=new Set();
  while(current?.id&&!seen.has(current.id)){
    seen.add(current.id);
    const parent=verifiedCarryoverParent(current);
    if(!parent||seen.has(parent.id))break;
    const record=parent.carryoverHistory.find(r=>r.childId===current.id&&r.fromDate&&r.toDate);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(String(record?.fromDate||'')))break;
    origin=record.fromDate;
    current=parent;
  }
  return origin;
}
function carryoverInLabel(e){
  // The badge describes a still-pending continuation, not a date move or completed history.
  if(!e || e._prepDay || e._purchaseDue || isDone(e) || isSkipped(e))return '';
  const origin=verifiedCarryoverOriginDate(e);
  const occurrence=e._occurrenceStart||e.date;
  return origin && origin<occurrence?`${Number(origin.slice(5,7))}/${Number(origin.slice(8,10))} 미완료`:'';
}

// Resolve the current date of the exact carried child; keep legacy history as a fallback.
function carryoverDestinationDate(record){
  if(!record)return '';
  const child=record.childId?state.events.find(x=>x.id===record.childId):null;
  const valid=value=>/^\d{4}-\d{2}-\d{2}$/.test(String(value||''));
  return valid(child?.date)?child.date:valid(record.toDate)?record.toDate:'';
}
function carryoverOutLabel(record){
  const date=carryoverDestinationDate(record);
  return date?`부분완료 · ${Number(date.slice(5,7))}/${Number(date.slice(8,10))} 이월`:'부분완료 · 이월';
}
// Show saved carryover history on the exact occurrence, without changing completion data.
function carryoverBadgeHtml(e){
  if(!e || e._prepDay || e._purchaseDue)return '';
  const out=carryoverOutRecord(e), incoming=carryoverInLabel(e);
  return (out?`<span class="carryBadge carryOut" title="${esc(carryoverDestinationDate(out))}로 이월">${esc(carryoverOutLabel(out))}</span>`:'')+
    (incoming?`<span class="carryBadge carryIn" title="${esc(incoming)}">${esc(incoming)}</span>`:'');
}

const expandedChecklistKeys=new Set();
function checklistExpandKey(e){ return `${e?.id||''}|${e?._occurrenceStart||e?.date||''}`; }
function dayCalCollapseKey(date,calId){ return `${date}|${calId}`; }
function isDayCalCollapsed(date,calId){ return !!state.settings?.dayCalendarGroupsCollapsed?.[dayCalCollapseKey(date,calId)]; }
function toggleDayCalCollapsed(date,calId){
  state.settings.dayCalendarGroupsCollapsed=(state.settings.dayCalendarGroupsCollapsed&&typeof state.settings.dayCalendarGroupsCollapsed==='object')?state.settings.dayCalendarGroupsCollapsed:{};
  const key=dayCalCollapseKey(date,calId);
  if(state.settings.dayCalendarGroupsCollapsed[key]) delete state.settings.dayCalendarGroupsCollapsed[key];
  else state.settings.dayCalendarGroupsCollapsed[key]=true;
  save();
}

function checklistItems(e){ return Array.isArray(e?.checklist)?e.checklist.filter(x=>x&&String(x.text||'').trim()):[]; }
function checklistOccurrenceKey(e){ return e?._occurrenceStart||e?.date||''; }
function checklistDoneSet(e,occ=''){
  const key=occ||checklistOccurrenceKey(e);
  const raw=e?.checklistDoneByDate?.[key];
  return new Set(Array.isArray(raw)?raw.map(String):[]);
}
function checklistProgress(e,occ=''){
  const items=checklistItems(e), done=checklistDoneSet(e,occ);
  const count=items.reduce((n,x)=>n+(done.has(String(x.id))?1:0),0);
  return {total:items.length,done:count,complete:items.length>0&&count===items.length};
}
function setOccurrenceDoneState(e,occ,done){
  if(!e) return;
  const key=occ||e.date;
  if(done) clearSkipped(e,key);
  if((e.repeat||'none')==='none'){
    e.done=!!done;
    if(e.mergedPlacementSourceIds?.length)setMergedManualCompletion(e,done);
  }
  else{
    e.doneDates=Array.isArray(e.doneDates)?e.doneDates:[];
    const set=new Set(e.doneDates);
    done?set.add(key):set.delete(key);
    e.doneDates=[...set].sort();
  }
}
function syncDoneFromChecklist(e,occ=''){
  const p=checklistProgress(e,occ);
  if(!p.total) return;
  setOccurrenceDoneState(e,occ||e.date,p.complete);
}
function checklistHtml(e,compact=false){
  const items=checklistItems(e); if(!items.length) return '';
  const occ=checklistOccurrenceKey(e), done=checklistDoneSet(e,occ), p=checklistProgress(e,occ);
  if(compact) return `<div class="checklistCompact" title="세부 체크리스트 ${p.done}/${p.total}">☑ ${p.done}/${p.total}</div>`;
  return `<div class="subtaskList">${items.map(x=>{
    const checked=done.has(String(x.id));
    return `<div class="subtaskRow ${checked?'done':''}"><button type="button" class="subtaskCheck" data-action="subtask" data-subtask-id="${esc(x.id)}" title="${checked?'체크 해제':'완료 체크'}">${checked?'☑':'☐'}</button><span title="${esc(x.text)}">${esc(x.text)}</span></div>`;
  }).join('')}</div>`;
}
// v2.200 · 메모가 있는 일정/업무 표시(읽기 전용). 데이터·저장 로직과 무관합니다.
// 일정·업무의 메모 필드는 `memo`이고, 공백만 있는 메모는 표시하지 않습니다.
const EVENT_MEMO_MAX=120;
const EVENT_MEMO_ICON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M6.5 3h7.2L19 8.3V19a2 2 0 0 1-2 2H6.5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M13.5 3v5.5H19"/><path d="M8.3 13h7.4M8.3 16.7h4.8"/></svg>';
function eventMemoRaw(e){
  // 준비일 행은 원본 일정의 memo를 그대로 물려받으므로 자기 메모가 따로 없습니다.
  if(!e || e._prepDay) return '';
  return String(e.memo ?? '').trim();
}
function eventMemoPreview(text,max=EVENT_MEMO_MAX){
  const clean=String(text||'').replace(/\s+/g,' ').trim();
  const chars=Array.from(clean);
  return chars.length>max?chars.slice(0,max).join('')+'…':clean;
}
function eventHasMemo(e){ return eventMemoRaw(e).length>0; }
function eventMemoMarkHtml(e){
  const text=eventMemoRaw(e);
  if(!text) return '';
  const preview=eventMemoPreview(text);
  return `<span class="memoMark" title="메모: ${esc(preview)}" aria-label="메모 있음">${EVENT_MEMO_ICON}</span>`;
}
function eventItemHtml(e, compact=false){
  const c=cal(e.calId), purchaseDue=!!e._purchaseDue, purchaseLinked=purchaseDue||e.sourceType==='purchase', prepDay=!!e._prepDay, prepDeadlineDay=prepDay && (e._renderDate||e._prepDate||e.date)===(e.prepDeadline||e.date), deadlineItem=isPreparationDeadlineOccurrence(e);
  const deadlineProgress=deadlineItem?preparationProgress(e):null;
  const deadlineComplete=!!deadlineProgress && preparationComplete(e,deadlineProgress);
  const deadlineClosed=!!deadlineProgress && preparationClosed(e,deadlineProgress);
  // 준비업무별 완료 키는 이동한 날짜가 아니라 원래 회차 키를 사용한다.
  // 팝업과 달력 모두 동일한 키로 판정한다. 마감 자체는 모두 처리되면 종료 표시만 한다.
  const done=prepDay?preparationEntryDone(e,e._prepKey)
    :deadlineItem && deadlineProgress.total>0?deadlineClosed:isDone(e);
  const missed=prepDay?preparationEntryMissed(e,e._prepKey):false, skipped=!prepDay&&isSkipped(e), checkable=e.kind!=='anniversary' && !prepDay;
  const recurring=(e.repeat||'none')!=='none';
  const payment=e.kind==='payment';
  const paymentTwoStage=payment&&isTwoStagePayment(e);
  const paymentDelivered=paymentTwoStage&&isPaymentDelivered(e,e._occurrenceStart||e.date);
  const checklist=prepDay?[]:checklistItems(e), checklistState=prepDay?{done:0,total:0}:checklistProgress(e);
  const durationPrefix=(!prepDay && !payment && !e.noDuration && duration(e)>0)?`(${fmtH(duration(e))}) `:'';
  const timePrefix=isMorningWork(e)?morningWorkPrefix(e):(!prepDay && !e.allDay && e.start)?`${e.start}${e.end?`–${e.end}`:''} `:'';
  const inLabel=prepDay?'':carryoverInLabel(e), outRecord=prepDay?null:carryoverOutRecord(e);
  const renderDate=e._renderDate||e._occurrenceStart||e.date;
  const drag=(deadlineItem||purchaseDue)?'false':'true';
  const prepNote=prepDay?String(e._prepNote||'').trim():'';
  // v2.11: 준비일정 구역에서는 원본 일정명/`준비` 접두어를 반복하지 않는다.
  // 일반 준비일은 그날 해야 할 업무만, 마감 관련 카드만 `준비마감`/`마감`을 표시한다.
  const prepTaskTitle=prepNote||'할 일 미입력';
  const basePrepTitle=prepDeadlineDay?`준비마감 · ${prepTaskTitle}`:prepTaskTitle;
  const prepDisplayTitle=done?`✓ ${basePrepTitle}`:basePrepTitle;
  const shownTitle=prepDay
    ? prepDisplayTitle
    : (deadlineItem?`마감 · ${e.title}`:anniversaryDisplayTitle(e,renderDate))+(e.memoOriginalDate&&e.memoOriginalDate!==renderDate?` (${Number(e.memoOriginalDate.slice(5,7))}/${Number(e.memoOriginalDate.slice(8,10))})`:'');
  const combinedLabel=manualMergeLabel(e);
  const detail=[];
  if(prepDay){ detail.push(preparationSummary(e)); if(prepNote) detail.push(prepNote); }
  else if(!e.allDay && e.start) detail.push(e.start + (e.end?`–${e.end}`:''));
  if(!prepDay && payment){
    if(Number(e.paymentAmount)>0) detail.push(`₩${Number(e.paymentAmount).toLocaleString('ko-KR')}`);
    if(e.paymentMethod) detail.push(e.paymentMethod);
  }else if(!prepDay && e.noDuration) detail.push('소요시간 미체크');
  else if(!prepDay && duration(e)) detail.push(fmtH(duration(e)));
  if(!prepDay && e.place) detail.push(e.place);
  if(!prepDay && recurring) detail.push(repeatRuleLabel(e));
  if(!prepDay && checklist.length) detail.push(`체크리스트 ${checklistState.done}/${checklistState.total}`);
  if(inLabel) detail.push(inLabel);
  if(outRecord) detail.push(`${carryoverDestinationDate(outRecord)}로 이월`);
  if(deadlineItem) detail.unshift(preparationSummary(e));
  const memoText=eventMemoRaw(e), memoPreview=memoText?eventMemoPreview(memoText):'';
  const memoMark=eventMemoMarkHtml(e);
  const tooltip=[shownTitle,skipped?'안 함으로 기록됨':'',...detail,memoPreview?`메모: ${memoPreview}`:''].filter(Boolean).join(' · ');
  const dragHandle=deadlineItem?'':`<span class="dragHandle" title="${prepDay?'드래그: 준비일정을 다른 날짜로 이동':'드래그: 같은 날짜에서는 순서 변경 · 다른 날짜에서는 이동'}" aria-hidden="true">⋮⋮</span>`;
  const mainCheck=prepDay?`<button type="button" class="todoCheck prepCheck" data-action="prep-toggle" title="${done?'완료 해제':'완료 처리'}">${done?'☑':'☐'}</button>`:'';
  const checklistKey=checklistExpandKey(e), expanded=!prepDay&&expandedChecklistKeys.has(checklistKey);
  const checklistButton=checklist.length?`<button type="button" class="checklistToggle ${expanded?'on':''}" data-action="checklist-toggle" title="세부 체크리스트 ${checklistState.done}/${checklistState.total}">☷ ${checklistState.done}/${checklistState.total}</button>`:'';
  const repeatBadge=!prepDay&&recurring?`<span class="repeatMark" title="${esc(repeatRuleLabel(e))}">↻</span>`:'';
  const carryBadge=carryoverBadgeHtml(e);
  const amountInline=!prepDay&&payment&&Number(e.paymentAmount)>0?`<span class="inlineMeta">₩${Number(e.paymentAmount).toLocaleString('ko-KR')}</span>`:'';
  return `<div class="item ${done?'done':''} ${paymentTwoStage?'paymentTwoStage':''} ${paymentDelivered?'paymentDelivered':''} ${skipped?'skipped':''} ${missed?'prepMissedItem':''} kind-${esc(e.kind||'event')} ${recurring&&!prepDay?'recurringItem':''} ${payment&&!prepDay?'paymentItem':''} ${e.fixedId?'manualPlacedItem':''} ${e.flexibleId?'flexiblePlacedItem':''} ${inLabel?'carriedIn':''} ${outRecord?'carriedOut':''} ${prepDay?'prepDayItem':''} ${prepDeadlineDay?'prepDeadlineDayItem':''} ${deadlineItem?'prepDeadlineItem':''} ${deadlineItem&&deadlineComplete?'prepDeadlineComplete':''} ${deadlineItem&&deadlineClosed&&!deadlineComplete?'prepDeadlineClosed':''}" draggable="${drag}" data-eid="${esc(e.id)}" data-occurrence="${esc(e._occurrenceStart||e.date)}" data-render-date="${esc(renderDate)}" data-cal-id="${esc(e.calId)}" data-lane="${payment?'payment':'work'}" data-prep-day="${prepDay?'1':''}" data-prep-completed="${prepDay?(done?'yes':'no'):''}" data-prep-key="${prepDay?esc(e._prepKey||''):''}" data-prep-source-date="${prepDay?esc(e._prepSourceDate||''):''}" data-prep-type="${prepDay?esc(e._prepType||''):''}" data-prep-rule-id="${prepDay?esc(e._prepRuleId||''):''}" data-prep-event="${e.prepEnabled?'1':''}" data-purchase-due="${purchaseDue?'1':''}" data-purchase-id="${purchaseDue?esc(e.purchaseId||''):''}" style="--item-color:${esc(c.color)};border-left-color:${esc(c.color)};${prepDay&&done?'background:#f1f3f5!important;box-shadow:none!important;opacity:.66!important;border-color:#d8dfe5!important;':''}">
    <div class="itemRow">${dragHandle}${!prepDay&&e.important?`<button type="button" class="importanceBtn on" data-action="importance" aria-label="중요 표시 해제" title="중요 표시 해제">★</button>`:''}${mainCheck}${missed?`<span class="prepMissedMark" title="못함">✕</span>`:''}<div class="itemTitle" title="${esc(tooltip)}">${paymentDeliveryMarkHtml(paymentDelivered)}${esc(timePrefix)}<span class="durationPrefix">${esc(isMorningWork(e)?'':durationPrefix)}</span>${!prepDay&&payment?'₩ ':(!checkable&&!prepDay?kindPrefix(e):'')}${esc(shownTitle)}</div>${memoMark}${combinedLabel?`<span class="manualMergeBadge" title="이번 배정으로 함께 처리할 월">${esc(combinedLabel)}</span>`:''}${skipped?'<span class="skipBadge" title="안 함 · 기록은 유지됨">안 함</span>':''}${amountInline}${repeatBadge}${checklistButton}</div>
    ${carryBadge?`<div class="carryStatusLine">${carryBadge}</div>`:''}
    ${expanded?checklistHtml(e,false):''}
  </div>`;
}
function appointmentLaneHtml(es, compact=false){
  const items=(es||[]).filter(e=>e.kind==='appointment'&&!isPreparationManagedItem(e));
  if(!items.length) return '';
  return `<div class="appointmentLane ${compact?'compactAppointmentLane':''}"><div class="appointmentLaneHead"><span>예약 · 약속</span><small>${items.length}건</small></div><div class="appointmentLaneItems">${items.map(e=>eventItemHtml(e,compact)).join('')}</div></div>`;
}
function calendarGroupedItemsHtml(items, compact=false){
  const xs=items||[];
  if(!xs.length) return '';
  const purchaseItems=xs.filter(e=>e._purchaseDue||e.sourceType==='purchase');
  const normalItems=xs.filter(e=>!e._purchaseDue&&e.sourceType!=='purchase');
  const order=new Map(cals().map((c,i)=>[c.id,i]));
  const groups=new Map();
  for(const e of normalItems){ if(!groups.has(e.calId)) groups.set(e.calId,[]); groups.get(e.calId).push(e); }
  const purchaseHtml=purchaseItems.length?`<div class="quickCalGroup purchaseQuickGroup" data-quick-cal="purchase"><div class="quickCalLabel purchaseQuickLabel">구매목록</div>${purchaseItems.map(e=>eventItemHtml(e,compact)).join('')}</div>`:'';
  const normalHtml=[...groups.entries()].sort((a,b)=>(order.get(a[0])??9999)-(order.get(b[0])??9999)).map(([calId,events])=>{
    const c=cal(calId);
    return `<div class="quickCalGroup" data-quick-cal="${esc(calId)}"><div class="quickCalLabel" style="--quick-cal-color:${esc(c.color)}">${esc(c.name)}</div>${events.map(e=>eventItemHtml(e,compact)).join('')}</div>`;
  }).join('');
  return purchaseHtml+normalHtml;
}
function isAdorableGroupedTask(e){return !!e && !e._purchaseDue && !e._prepDay && !e.prepEnabled && !['anniversary','appointment','payment'].includes(e.kind) && isAdorableCalendar(e.calId) && workMemoGroup(e)!=='off';}
function isQuickLaneItem(e){return e?.kind==='todo' && !isAdorableGroupedTask(e);}
function isMorningWork(e){return isAdorableGroupedTask(e)&&!!e.workMorning;}
function morningWorkPrefix(e){return isMorningWork(e)?`☀ ${e.workMorningTime?e.workMorningTime+' ':''}`:'';}
function quickLaneHtml(es, compact=false, force=false){
  const quick=(es||[]).filter(e=>isQuickLaneItem(e)&&!isPreparationManagedItem(e));
  if(!quick.length && !force) return '';
  return `<div class="quickLane ${compact?'compactQuickLane':''} ${!quick.length?'emptyLane':''}"><div class="quickLaneHead"><span>Quick</span><small>${quick.filter(e=>!isMemoDaily(e)).length+(quick.some(isMemoDaily)?1:0)}건</small></div><div class="quickLaneItems">${calendarGroupedItemsHtml(quick,compact)}</div></div>`;
}
function anniversaryLaneHtml(es, compact=false){
  const items=(es||[]).filter(e=>e.kind==='anniversary'&&!isPreparationManagedItem(e));
  if(!items.length) return '';
  return `<div class="anniversaryLane ${compact?'compactAnniversaryLane':''}"><div class="anniversaryLaneHead"><span>♥ D-Day · 기념일</span><small>${items.length}건</small></div><div class="anniversaryLaneItems">${items.map(e=>eventItemHtml(e,compact)).join('')}</div></div>`;
}
function commonTopLaneHtml(es, compact=false, force=false){
  const anniversaries=(es||[]).filter(e=>e.kind==='anniversary'&&!isPreparationManagedItem(e));
  const appointments=(es||[]).filter(e=>e.kind==='appointment'&&!isPreparationManagedItem(e));
  const count=anniversaries.length+appointments.length;
  if(!count && !force) return '';
  const anniversaryRows=anniversaries.map(e=>eventItemHtml(e,compact)).join('');
  const appointmentRows=appointments.map(e=>eventItemHtml(e,compact)).join('');
  return `<div class="commonTopLane ${compact?'compactCommonTopLane':''} ${!count?'emptyLane':''}"><div class="commonTopLaneHead"><span>공통 일정</span><small>${count}건</small></div><div class="commonTopLaneItems">${anniversaryRows}${appointmentRows}</div></div>`;
}
function nonQuickItemsHtml(es, compact=false){
  return (es||[]).filter(e=>!isQuickLaneItem(e) && e.kind!=='appointment' && e.kind!=='anniversary').map(e=>eventItemHtml(e,compact)).join('');
}
// v2.185: only payments outside the two company trees remain in the shared
// (personal) calendar payment lane. The sidebar's all-payment list is unchanged.
function isGoldenPigCalendar(calId){
  const root=topAncestor(calId);
  if(!root)return false;
  const normalize=value=>String(value||'').toLowerCase()
    .replace(/주식회사|㈜|\(주\)/g,'').replace(/[^a-z0-9가-힣]/g,'');
  return ['골든피그','goldenpig'].includes(normalize(root.name))
    || ['골든피그','goldenpig'].includes(normalize(root.id));
}
function companyPaymentRoot(e){
  if(!e||e.kind!=='payment'||isPreparationManagedItem(e))return null;
  return isAdorableCalendar(e.calId)||isGoldenPigCalendar(e.calId)?topAncestor(e.calId):null;
}
function isCompanyPayment(e){return !!companyPaymentRoot(e);}
function isSharedPaymentLaneItem(e){
  return e?.kind==='payment'&&!isPreparationManagedItem(e)&&!isCompanyPayment(e);
}
function isCalendarLaneItem(e){
  return !isPreparationManagedItem(e)&&!['appointment','anniversary'].includes(e.kind)
    &&(e.kind!=='payment'||isCompanyPayment(e))&&!isQuickLaneItem(e);
}
function companyPaymentFirst(events){
  // Stable partition: keep manual ordering within the payment and normal blocks.
  return [...(events||[])].sort((a,b)=>Number(isCompanyPayment(b))-Number(isCompanyPayment(a)));
}
function paymentLaneHtml(es, compact=false, force=false){
  const payments=(es||[]).filter(isSharedPaymentLaneItem);
  if(!payments.length && !force) return '';
  return `<div class="paymentLane ${compact?'compactPaymentLane':''} ${!payments.length?'emptyLane':''}"><div class="paymentLaneHead"><span>₩ 납부</span><small>${payments.length}건</small></div><div class="paymentLaneItems">${payments.map(e=>eventItemHtml(e,compact)).join('')}</div></div>`;
}
function prepLaneHtml(es, compact=false, force=false){
  const items=(es||[]).filter(e=>isPreparationLaneItem(e));
  if(!items.length && !force) return '';
  return `<div class="prepLane ${compact?'compactPrepLane':''} ${!items.length?'emptyLane':''}"><div class="prepLaneHead"><span>준비일정</span><small>${items.length}건</small></div><div class="prepLaneItems">${items.map(e=>eventItemHtml(e,compact)).join('')}</div></div>`;
}
function capacityText(sum, cap, unknown=false){
  if(unknown) return `<span class="capacityUnknown">${fmtH(sum)} / 미정</span>`;
  const n=Number(cap)||0;
  if(!n) return `<span>${fmtH(sum)}</span>`;
  return `<span class="${sum>n?'over':'ok'}">${fmtH(sum)} / ${fmtH(n)}</span>`;
}
function dayCalHeadHtml(date,c,sum,cap,unknown,label=''){
  const collapsed=isDayCalCollapsed(date,c.id);
  return `<button type="button" class="dayCalToggle" data-daycal-toggle="1" data-date="${esc(date)}" data-cal-id="${esc(c.id)}" aria-expanded="${collapsed?'false':'true'}" title="${esc(c.name)} 접기/펴기"><span class="dayCalHeadLabel">${label}${esc(c.name)} · ${esc(c.period)}</span><span class="dayCalHeadRight">${capacityText(sum,cap,unknown)} <b>${collapsed?'▸':'▾'}</b></span></button>`;
}
function daySubCalHeadHtml(date,c,label='↳ '){
  const collapsed=isDayCalCollapsed(date,c.id);
  return `<button type="button" class="dayCalToggle" data-daycal-toggle="1" data-date="${esc(date)}" data-cal-id="${esc(c.id)}" aria-expanded="${collapsed?'false':'true'}" title="${esc(c.name)} 접기/펴기 · 가용시간은 상위 캘린더와 공유"><span class="dayCalHeadLabel">${label}${esc(c.name)}</span><span class="dayCalHeadRight sharedCapacityText">상위 공유 <b>${collapsed?'▸':'▾'}</b></span></button>`;
}
function groupHtml(date, es){
  const filtering=calendarFocusIds.size>0;
  const commonTopHtml=commonTopLaneHtml(es,false,true);
  const prepHtml=prepLaneHtml(es,false,!filtering);
  const quickHtml=quickLaneHtml(es,false,!filtering);
  const paymentHtml=paymentLaneHtml(es,false,!filtering);
  const appointmentEvents=(es||[]).filter(e=>e.kind==='appointment'&&!isPreparationManagedItem(e));
  const quickEvents=(es||[]).filter(e=>isQuickLaneItem(e)&&!isPreparationManagedItem(e));
  const workEvents=(es||[]).filter(isCalendarLaneItem);
  let html='';
  const visible=displayCals(), visibleIds=new Set(visible.map(c=>c.id));
  let total=appointmentEvents.reduce((sum,e)=>sum+workloadDuration(e),0) + quickEvents.reduce((sum,e)=>sum+workloadDuration(e),0), totalCapacity=0, hasUnknownCapacity=false, blockedRootCount=0;
  for(const root of topLevelCals()){
    const members=[root,...descendants(root.id)].filter(c=>visibleIds.has(c.id));
    if(!members.length) continue;
    const memberIds=new Set(members.map(c=>c.id));
    const groupEvents=companyPaymentFirst(workEvents.filter(e=>memberIds.has(e.calId)));
    if(!groupEvents.length) continue;
    const rootSum=groupEvents.filter(e=>!isPreparationManagedItem(e)&&e.kind!=='payment').reduce((sum,e)=>sum+workloadDuration(e),0);
    total+=rootSum;
    const rootCapInfo=capacityForDate(root,date);
    if(rootCapInfo.blocked) blockedRootCount++;
    if(rootCapInfo.unknown) hasUnknownCapacity=true; else totalCapacity+=rootCapInfo.hours;
    const singleChildOnly=!visibleIds.has(root.id)&&members.length===1;
    const displayCal=singleChildOnly?members[0]:root;
    const rootCollapsed=isDayCalCollapsed(date,displayCal.id);
    const blockedTitle=rootCapInfo.blocked?' · 가용시간 차단 일정 있음':'';
    html += `<div class="group calendarTreeGroup ${rootCollapsed?'collapsed':''}" style="--group-color:${esc(displayCal.color)}"><div class="groupHead" style="background:${esc(displayCal.color)}55" title="${esc(displayCal.name)}${blockedTitle}">${dayCalHeadHtml(date,displayCal,rootSum,rootCapInfo.hours,rootCapInfo.unknown)}</div><div class="dayCalGroupBody">`;
    const companyPayments=groupEvents.filter(isCompanyPayment);
    const otherEvents=groupEvents.filter(e=>!isCompanyPayment(e));
    if(companyPayments.length)html+=laneOrderedItemsHtml(companyPayments,displayCal.id);
    if(singleChildOnly){
      html += nonQuickItemsHtml(otherEvents,false);
    }else{
      const direct=otherEvents.filter(e=>e.calId===root.id);
      if(direct.length) html += nonQuickItemsHtml(direct,false);
      for(const child of members.filter(c=>c.id!==root.id)){
        const xs=otherEvents.filter(e=>e.calId===child.id); if(!xs.length) continue;
        const depth=Math.max(1,calendarDepth(child.id));
        const childCollapsed=isDayCalCollapsed(date,child.id);
        html += `<div class="subCalGroup ${childCollapsed?'collapsed':''}" style="--sub-depth:${depth}"><div class="subCalHead" style="border-left-color:${esc(child.color)};background:color-mix(in srgb, ${esc(child.color)} 14%, white)">${daySubCalHeadHtml(date,child,'↳ ')}</div><div class="dayCalGroupBody">${nonQuickItemsHtml(xs,false)}</div></div>`;
      }
    }
    html += `</div></div>`;
  }
  const overallOver=!hasUnknownCapacity && totalCapacity>0 && total>totalCapacity;
  let capacitySummary=hasUnknownCapacity
    ? `${totalCapacity?` · 확인된 가용 ${fmtH(totalCapacity)}`:''} · 일부 가용시간 미정`
    : (totalCapacity?` / 캘린더 가용 ${fmtH(totalCapacity)}`:'');
  if(blockedRootCount) capacitySummary += ` · 가용차단 ${blockedRootCount}개`;
  return commonTopHtml + prepHtml + quickHtml + paymentHtml + html + `<div class="dayTotal ${overallOver?'overallOver':''}">총 계획 ${fmtH(total)}${capacitySummary}</div>`;
}

function calendarOptionsHtml(){
  return cals().map(c=>{
    const depth=calendarDepth(c.id), prefix=depth?`${'　'.repeat(Math.max(0,depth-1))}↳ `:'';
    return `<option value="${esc(c.id)}">${prefix}${esc(c.name)}</option>`;
  }).join('');
}
function syncSelects(){
  const opts=calendarOptionsHtml();
  $('#cal').innerHTML=opts; $('#fcal').innerHTML=opts;
  const rootOpts=topLevelCals().map(c=>`<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  if($('#availabilityTarget')) $('#availabilityTarget').innerHTML=rootOpts;
  if($('#flexcal')) $('#flexcal').innerHTML=opts;
  // v1.60: 좌측 목록은 이미 캘린더별 그룹으로 나뉘므로 중복되는 '전체 캘린더' 필터는 제거.
  selectedFixedFilter='all';
  selectedFlexibleFilter='all';
  selectedPaymentFilter='all';
}
// v2.106: 캘린더 목록에서 직접 순서 변경. 상위/하위 관계는 변경하지 않습니다.
// 같은 상위 아래의 캘린더만 재배열하며, 상위 항목을 옮길 때 하위 목록은 함께 이동합니다.
function calendarSiblings(parentId=''){
  return sortedRawCals(state.calendars.filter(c=>(c.parentId||'')===(parentId||'')));
}
function reorderCalendarSibling(sourceId, targetId, placeBefore){
  const source=state.calendars.find(c=>c.id===sourceId);
  const target=state.calendars.find(c=>c.id===targetId);
  if(!source||!target||source.id===target.id||(source.parentId||'')!==(target.parentId||'')) return false;
  const siblings=calendarSiblings(source.parentId||'');
  const oldIds=siblings.map(c=>c.id);
  const nextIds=oldIds.filter(id=>id!==sourceId);
  const at=nextIds.indexOf(targetId);
  if(at<0) return false;
  nextIds.splice(at+(placeBefore?0:1),0,sourceId);
  if(oldIds.every((id,i)=>id===nextIds[i])) return false;
  // 기존 저장 포맷 order를 그대로 사용해 다른 화면/기기에서도 같은 순서로 정렬되게 합니다.
  nextIds.forEach((id,i)=>{ const c=state.calendars.find(x=>x.id===id); if(c) c.order=i+1; });
  return true;
}
function bindCalendarListReorder(){
  const list=$('#calList'); if(!list) return;
  let drag=null;
  const clearMarks=()=>list.querySelectorAll('.calDragSource,.calDropBefore,.calDropAfter').forEach(row=>row.classList.remove('calDragSource','calDropBefore','calDropAfter'));
  const targetAt=(x,y)=>{
    if(!drag) return null;
    const row=document.elementFromPoint(x,y)?.closest('#calList .calRow');
    if(!row) return null;
    let target=state.calendars.find(c=>c.id===row.dataset.cid);
    if(!target) return null;
    // 상위 캘린더를 하위 캘린더 위에 놓아도 그 상위 그룹을 기준으로 이동합니다.
    if(!drag.parentId && target.parentId) target=topAncestor(target);
    if(!target || target.id===drag.id || (target.parentId||'')!==drag.parentId) return null;
    const targetRow=[...list.querySelectorAll('.calRow')].find(r=>r.dataset.cid===target.id);
    if(!targetRow) return null;
    const rect=targetRow.getBoundingClientRect();
    return {id:target.id, row:targetRow, before:y<rect.top+rect.height/2};
  };
  const redrawMarks=()=>{
    clearMarks();
    if(!drag?.started) return;
    drag.row.classList.add('calDragSource');
    if(drag.target)drag.target.row.classList.add(drag.target.before?'calDropBefore':'calDropAfter');
  };
  list.querySelectorAll('.calDragGrip').forEach(grip=>{
    grip.onpointerdown=e=>{
      if(e.isPrimary===false || (e.pointerType==='mouse'&&e.button!==0))return;
      const row=grip.closest('.calRow'), source=state.calendars.find(c=>c.id===row?.dataset.cid);
      if(!row||!source)return;
      e.preventDefault();
      drag={id:source.id,parentId:source.parentId||'',row,pointerId:e.pointerId,x:e.clientX,y:e.clientY,started:false,target:null,grip};
      try{grip.setPointerCapture(e.pointerId);}catch{}
    };
    grip.onpointermove=e=>{
      if(!drag||drag.grip!==grip||e.pointerId!==drag.pointerId)return;
      if(!drag.started && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<5)return;
      drag.started=true;
      // 사이드바가 길어도 가장자리에서 스크롤을 내려 대상 행을 찾을 수 있습니다.
      const side=$('#sidebar'), bounds=side?.getBoundingClientRect();
      if(side&&bounds){
        if(e.clientY>bounds.bottom-25)side.scrollTop+=14;
        else if(e.clientY<bounds.top+25)side.scrollTop-=14;
      }
      drag.target=targetAt(e.clientX,e.clientY);
      redrawMarks();
    };
    const finish=e=>{
      if(!drag||drag.grip!==grip||e.pointerId!==drag.pointerId)return;
      const current=drag;
      try{if(grip.hasPointerCapture(e.pointerId))grip.releasePointerCapture(e.pointerId);}catch{}
      clearMarks();drag=null;
      if(e.type!=='pointerup'||!current.started||!current.target)return;
      if(reorderCalendarSibling(current.id,current.target.id,current.target.before)) save();
    };
    grip.onpointerup=finish;
    grip.onpointercancel=finish;
    // 키보드도 위/아래 화살표로 같은 수준의 순서를 변경할 수 있습니다.
    grip.onkeydown=e=>{
      if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return;
      e.preventDefault();
      const id=grip.closest('.calRow')?.dataset.cid, source=state.calendars.find(c=>c.id===id);
      if(!source)return;
      const siblings=calendarSiblings(source.parentId||'');
      const index=siblings.findIndex(c=>c.id===id), step=e.key==='ArrowUp'?-1:1;
      if(index<0||index+step<0||index+step>=siblings.length)return;
      const target=siblings[index+step];
      if(reorderCalendarSibling(id,target.id,step<0)){
        save();
        const newGrip=[...list.querySelectorAll('.calRow')].find(r=>r.dataset.cid===id)?.querySelector('.calDragGrip');
        newGrip?.focus();
      }
    };
  });
}
function renderSide(){
  applySidebarSectionOrder();
  bindSidebarSectionReorder();
  bindSidebarSectionCollapse();
  syncSelects();
  const hidden=new Set(state.settings.hiddenCalendars||[]);
  sanitizeCalendarFocus();
  $('#calList').classList.toggle('hasCalendarSelection',calendarFocusIds.size>0);
  $('#calList').innerHTML=cals().map(c=>{
    const depth=calendarDepth(c.id), focused=calendarFocusIds.has(c.id);
    return `<div class="calRow ${depth?'subCalendarRow':''} ${focused?'calendarFocused':''}" data-cid="${esc(c.id)}" style="--cal-depth:${depth}"><button type="button" class="calDragGrip" title="${esc(c.name)} 순서 바꾸기 · 끌어서 이동 (키보드 ↑↓ 가능)" aria-label="${esc(c.name)} 순서 변경" aria-roledescription="순서 변경 손잡이">⠿</button><input class="calVisible" type="checkbox" ${isCalendarHidden(c.id)?'':'checked'} title="표시/숨김"><i class="dot" style="background:${esc(c.color)}"></i><button type="button" class="calNameBtn" aria-pressed="${focused?'true':'false'}" title="${esc(c.name)} 필터 선택/해제 · 여러 캘린더 동시 선택 가능">${esc(c.name)}</button><small>${esc(c.period)}</small><button type="button" class="calEdit" title="캘린더 수정" aria-label="${esc(c.name)} 수정">✎</button></div>`;
  }).join('');
  $$('.calRow').forEach(row=>{
    row.querySelector('.calVisible').onclick=e=>{
      e.stopPropagation();
      const id=row.dataset.cid, set=new Set(state.settings.hiddenCalendars||[]);
      // 표시 체크는 각 캘린더별로 독립 동작합니다.
      // 상위 캘린더를 꺼도 부속캘린더 체크박스는 개별적으로 다시 켤 수 있습니다.
      if(e.target.checked) set.delete(id); else set.add(id);
      state.settings.hiddenCalendars=[...set];
      save();
    };
    row.querySelector('.calNameBtn').onclick=e=>{
      e.stopPropagation();
      const id=row.dataset.cid;
      // 이름 클릭은 필터를 토글한다. 다른 캘린더를 이어서 눌러 여러 개를 동시에 선택할 수 있다.
      if(calendarFocusIds.has(id)) calendarFocusIds.delete(id);
      else calendarFocusIds.add(id);
      // 선택한 캘린더(및 부속)가 숨김 상태라면 즉시 보이도록 복구한다.
      const showIds=[id,...descendants(id).map(c=>c.id)];
      const set=new Set(state.settings.hiddenCalendars||[]);
      const before=set.size;
      showIds.forEach(x=>set.delete(x));
      state.settings.hiddenCalendars=[...set];
      if(set.size!==before) save({rerender:false});
      render();
      // 다중 선택을 이어서 할 수 있도록 사이드바를 자동으로 닫지 않는다.
    };
    row.querySelector('.calEdit').onclick=e=>{ e.stopPropagation(); openCal(row.dataset.cid); };
  });
  bindCalendarListReorder();
  state.settings.fixedPanelsCollapsed=state.settings.fixedPanelsCollapsed||{};
  state.settings.fixedPanelsCollapsed.flexible=false;
  state.settings.fixedPanelsCollapsed.purchase=false;
  state.settings.fixedPanelsCollapsed.payment=false;
  renderFixed(); renderFlexible(); renderPurchases(); renderPayments(); renderDdays(); renderDiaryArchive();
}
function currentMonthRange(){
  const start=new Date(cursor.getFullYear(),cursor.getMonth(),1);
  const end=new Date(cursor.getFullYear(),cursor.getMonth()+1,0);
  return {start,end,startKey:ds(start),endKey:ds(end)};
}
function occurrenceSortKey(e){
  const {startKey,endKey}=currentMonthRange();
  const inMonth=generateOccurrenceStarts(e,startKey,endKey)
    .map(ds)
    .filter(k=>k>=startKey && k<=endKey && !(e.excludedDates||[]).includes(k))
    .sort();
  if(inMonth.length) return inMonth[0];
  return nextOccurrenceFor(e,startKey,740) || '9999-12-31';
}
// v2.148: 날짜 지정 배치의 기준 월은 업무가 *처음 배정된 월*입니다.
// 이월/날짜 이동 후 e.date는 달라질 수 있으므로 월간 진행 상황 판정에 사용하지 않습니다.
function manualOriginalPlacementDate(e){
  if(!e)return '';
  const validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||''));
  if(validDate(e.fixedAssignedDate))return e.fixedAssignedDate;
  if(validDate(e.memoOriginalDate))return e.memoOriginalDate;
  // 기존 v2.146 이전의 업무 이동 이력도 가능한 범위에서 복원합니다.
  if(e.id){
    const sources=[];
    for(const [date,note] of Object.entries(state.workMemos||{})){
      if(!validDate(date))continue;
      if((note?.movedOut||[]).some(x=>String(x.eventId||'')===String(e.id)||String(x.key||'').startsWith(`ev|${e.id}|`)))sources.push(date);
    }
    if(sources.length)return sources.sort()[0];
  }
  if(validDate(e.carryoverFromDate))return e.carryoverFromDate;
  return validDate(e.date)?e.date:'';
}
function manualPlacementMonth(e){
  if(/^\d{4}-\d{2}$/.test(String(e?.fixedPlacementMonth||'')))return e.fixedPlacementMonth;
  const origin=manualOriginalPlacementDate(e);
  return origin?origin.slice(0,7):'';
}
function manualPlacementSourceId(e){
  if(e?.fixedId)return String(e.fixedId);
  if(e?.fixedOriginId)return String(e.fixedOriginId);
  // 과거 이월 항목에서는 원본 일정에서 배치 원본을 찾습니다.
  const parentId=e?.carryoverParentId||e?.carryoverRootId;
  if(parentId){
    const parent=state.events.find(x=>String(x.id)===String(parentId));
    return String(parent?.fixedId||parent?.fixedOriginId||'');
  }
  return '';
}
function manualPlacementEvents(id){
  return state.events.filter(e=>manualPlacementSourceId(e)===String(id)&&typeof e.date==='string');
}
// v2.151: 달력에는 하나로 보이지만 처리 기준 월별 원본 배정은 별도로 보존합니다.
function manualMergeMonths(e){
  if(!e || !manualPlacementSourceId(e))return [];
  const months=[manualPlacementMonth(e),...(Array.isArray(e.mergedPlacementMonths)?e.mergedPlacementMonths:[])];
  for(const srcId of (e.mergedPlacementSourceIds||[])){
    const src=state.events.find(x=>String(x.id)===String(srcId));
    if(src)months.push(manualPlacementMonth(src));
  }
  return [...new Set(months.filter(m=>/^\d{4}-\d{2}$/.test(m)))].sort();
}
function manualMergeLabel(e){
  const months=manualMergeMonths(e);
  if(months.length<2)return '';
  const yearSet=new Set(months.map(x=>x.slice(0,4)));
  return months.map(x=>yearSet.size>1?`${x.slice(0,4)}년 ${Number(x.slice(5))}월분`:`${Number(x.slice(5))}월분`).join(' + ');
}
// v2.181: short inline badge for the work list; retain full month data and tooltip.
function manualMergeWorkBadgeHtml(e){
  const months=manualMergeMonths(e);
  if(months.length<2)return '';
  const multiYear=new Set(months.map(x=>x.slice(0,4))).size>1;
  const short=months.map(x=>multiYear?`${x.slice(0,4)}.${Number(x.slice(5))}월`:`${Number(x.slice(5))}월`).join('+');
  return ` <span class="manualMergeWorkBadge" title="${esc(manualMergeLabel(e)+' · 함께 처리')}">${esc(short)}</span>`;
}
function pendingPreviousManualPlacements(fixedId,targetDate){
  const targetMonth=String(targetDate).slice(0,7);
  return manualPlacementEvents(fixedId).filter(e=>
    !e.mergedIntoId && manualPlacementMonth(e) && manualPlacementMonth(e)<targetMonth &&
    !isDone({...e,_occurrenceStart:e.date}) && !isSkipped({...e,_occurrenceStart:e.date})
  ).sort((a,b)=>manualPlacementMonth(a).localeCompare(manualPlacementMonth(b))||String(a.date).localeCompare(String(b.date)));
}
function promptManualMerge(f,targetDate,candidates){
  if(!candidates.length)return Promise.resolve([]);
  const dlg=document.getElementById('manualMergeDlg');
  if(!dlg)return Promise.resolve(null); // fail closed, never silently merge
  document.getElementById('manualMergeName').textContent=f.name;
  document.getElementById('manualMergeTarget').textContent=targetDate;
  const grouped=new Map();
  for(const ev of candidates){
    const month=manualPlacementMonth(ev);
    if(!grouped.has(month))grouped.set(month,[]);
    grouped.get(month).push(ev);
  }
  document.getElementById('manualMergeCandidates').innerHTML=[...grouped].map(([month,evs])=>
    `<label class="manualMergeChoice"><input type="checkbox" data-merge-month="${esc(month)}" checked><span><b>${esc(month)}분 (미완료)</b><small>기존 배정: ${esc(evs.map(e=>e.date).join(', '))}</small></span></label>`
  ).join('');
  return new Promise(resolve=>{
    let finished=false;
    const finish=value=>{
      if(finished)return;finished=true;
      dlg.oncancel=null;dlg.onclose=null;
      if(dlg.open)dlg.close();
      resolve(value);
    };
    document.getElementById('manualMergeConfirm').onclick=()=>{
      const selected=new Set([...dlg.querySelectorAll('[data-merge-month]:checked')].map(x=>x.dataset.mergeMonth));
      finish(candidates.filter(ev=>selected.has(manualPlacementMonth(ev))));
    };
    document.getElementById('manualMergeOnlyCurrent').onclick=()=>finish([]);
    document.getElementById('manualMergeCancel').onclick=()=>finish(null);
    dlg.oncancel=ev=>{ev.preventDefault();finish(null);};
    dlg.onclose=()=>{if(!finished){finished=true;resolve(null);}};
    dlg.showModal();
  });
}
// v2.151: 업무 화면의 지난달 미완료 배정을 한 화면에서 재배치합니다.
// '함께'는 이번 달 배정(이미 배치한 경우 그 일정)을 선택일로 옮겨 병합하고,
// '따로'는 지난달 배정만 이동합니다. 어느 경우에도 원본 업무/기준월은 보존합니다.
function workMemoAvailableMonthMerge(row,boardDate){
  if(!row || row.kind!=='monthly' || row.done || row.skipped || !workMemoDateValid(boardDate))return null;
  const event=row.e, sourceId=manualPlacementSourceId(event);
  if(!event || !event.fixedId || !sourceId || event.mergedIntoId)return null;
  const targetMonth=boardDate.slice(0,7);
  if(!(manualPlacementMonth(event)<targetMonth))return null;
  const source=state.fixed.find(x=>String(x.id)===sourceId);
  if(!source || Array.isArray(event.mergedPlacementSourceIds)&&event.mergedPlacementSourceIds.length)return null;
  const pending=pendingPreviousManualPlacements(sourceId,boardDate);
  if(!pending.some(x=>String(x.id)===String(event.id)))return null;
  // 이번 달이 배치 완료된 상태라도 재배치할 수 있어야 합니다.
  const current=manualPlacementEvents(sourceId)
    .filter(x=>!x.mergedIntoId && manualPlacementMonth(x)===targetMonth)
    .sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  return {source,targetMonth,pending,current};
}
function workMemoMoveManualPlacement(event,targetDate){
  if(!event || !workMemoDateValid(targetDate))return false;
  const oldDate=event.date;
  if(oldDate===targetDate)return true;
  // 원래 배정 기준월은 이동한 달로 바뀌지 않습니다.
  event.fixedPlacementMonth=manualPlacementMonth(event);
  event.fixedAssignedDate=manualOriginalPlacementDate(event)||oldDate;
  event.manualReassignmentHistory=Array.isArray(event.manualReassignmentHistory)?event.manualReassignmentHistory:[];
  event.manualReassignmentHistory.push({from:oldDate,to:targetDate,at:new Date().toISOString()});
  const span=Math.max(0,diffDays(oldDate,event.endDate||oldDate));
  event.date=targetDate;
  event.endDate=ds(add(parse(targetDate),span));
  // 체크리스트의 완료일은 변경된 날짜와 일치해야 합니다.
  if(event.checklistDoneByDate?.[oldDate]){
    event.checklistDoneByDate[targetDate]=event.checklistDoneByDate[oldDate];
    delete event.checklistDoneByDate[oldDate];
  }
  if(event.mergedPlacementSourceIds?.length){
    for(const id of event.mergedPlacementSourceIds){
      const source=state.events.find(x=>String(x.id)===String(id)&&String(x.mergedIntoId||'')===String(event.id));
      if(source){
        source.mergedAtDate=targetDate;
        if(source.mergedCompletedOn)source.mergedCompletedOn=targetDate;
      }
    }
  }
  return true;
}
function openWorkMemoMonthMerge(row,boardDate){
  const available=workMemoAvailableMonthMerge(row,boardDate);
  if(!available){alert('재배치할 지난달 미완료 업무가 없거나 상태가 변경됐어.');return;}
  const dlg=document.getElementById('workMemoMonthMergeDlg');
  if(!dlg){alert('재배치 창을 열 수 없습니다.');return;}
  const {source,targetMonth}=available;
  const dateInput=dlg.querySelector('#workMemoMonthMergeDate');
  const nameLabel=dlg.querySelector('#workMemoMonthMergeName');
  const previousLabel=dlg.querySelector('#workMemoMonthMergePrevious');
  const currentLabel=dlg.querySelector('#workMemoMonthMergeCurrent');
  const currentSelector=dlg.querySelector('#workMemoMonthMergeCurrentSelect');
  const currentSelectRow=dlg.querySelector('#workMemoMonthMergeCurrentSelectRow');
  const hint=dlg.querySelector('#workMemoMonthMergeModeHint');
  const actions=[...dlg.querySelectorAll('input[name="workMemoMonthMergeMode"]')];
  const confirmBtn=dlg.querySelector('#workMemoMonthMergeConfirm');
  nameLabel.textContent=source.name;
  previousLabel.textContent=`${Number(manualPlacementMonth(row.e).slice(5))}월분 · 미완료 · 기존 배정 ${row.e.date}`;
  // 이전 배정 날짜나 오늘로 자동 배정하지 않고 반드시 사용자가 날짜를 직접 선택하게 합니다.
  dateInput.value='';
  const current=available.current;
  const status=ev=>isDone(ev)?'완료':isSkipped(ev)?'안 함':'미완료';
  if(current.length===0){
    currentLabel.textContent='배치 전';
    currentSelectRow.hidden=true;
    currentSelector.innerHTML='';
  }else if(current.length===1){
    currentLabel.textContent=`배치됨 · ${current[0].date} (${status(current[0])})`;
    currentSelectRow.hidden=true;
    currentSelector.innerHTML=`<option value="${esc(current[0].id)}">${esc(current[0].date)}</option>`;
  }else{
    currentLabel.textContent=`${current.length}건 배치됨 · 이동할 이번 달 업무를 선택하세요`;
    currentSelectRow.hidden=false;
    currentSelector.innerHTML=current.map(ev=>`<option value="${esc(ev.id)}">${esc(ev.date)} · ${status(ev)}</option>`).join('');
  }
  const together=actions.find(x=>x.value==='together');
  if(together)together.checked=true;
  const syncMode=()=>{
    const mode=actions.find(x=>x.checked)?.value||'together';
    hint.textContent=mode==='together'
      ? current.length?'지난달분과 이번 달 배정 건을 선택 날짜에 한 건으로 표시합니다.':'이번 달분을 새로 배치하고 지난달분과 한 건으로 묶습니다.'
      : '지난달 미완료 업무만 옮깁니다. 이번 달 업무의 배정 상태와 날짜는 그대로 유지합니다.';
    confirmBtn.textContent=mode==='together'?'함께 재배치':'따로 재배치';
  };
  actions.forEach(x=>x.onchange=syncMode);
  syncMode();
  const close=()=>{if(dlg.open)dlg.close();};
  dlg.querySelector('#workMemoMonthMergeCancel').onclick=close;
  dlg.querySelector('#workMemoMonthMergeConfirm').onclick=()=>{
    const chosenDate=dateInput.value;
    if(!workMemoDateValid(chosenDate)||ds(parse(chosenDate))!==chosenDate){alert('재배치할 날짜를 선택해 줘.');dateInput.focus();return;}
    const latest=workMemoAvailableMonthMerge(row,boardDate);
    if(!latest){alert('업무 상태가 변경됐어. 목록을 다시 확인해 줘.');close();renderWorkMemoPanel();return;}
    const past=latest.pending.find(x=>String(x.id)===String(row.e.id));
    if(!past){alert('지난달 업무를 찾을 수 없어.');close();renderWorkMemoPanel();return;}
    const mode=actions.find(x=>x.checked)?.value||'together';
    if(mode==='separate'){
      if(!workMemoMoveManualPlacement(past,chosenDate))return;
      close();save();return;
    }
    const currentEvents=latest.current;
    let target=currentEvents.length?currentEvents.find(x=>String(x.id)===String(currentSelector.value)):null;
    if(currentEvents.length && !target){alert('이번 달에 배치된 업무를 선택해 줘.');return;}
    if(target && (isDone(target)||isSkipped(target))){
      alert('이번 달 업무가 완료 또는 안 함 상태입니다. 먼저 해당 상태를 해제한 뒤 함께 재배치해 주세요. (따로 날짜 배치는 가능합니다.)');return;
    }
    // 같은 기준월의 새 업무를 중복 생성하지 않고 기존 것을 이동합니다.
    if(!target){
      const f=latest.source;
      target={id:uid(),title:f.name,calId:f.calId,date:chosenDate,endDate:chosenDate,allDay:true,start:'',end:'',hours:f.hours,noDuration:!!f.noDuration,kind:'event',place:'',repeat:'none',repeatRule:null,memo:f.memo||'',fixedId:f.id,fixedPlacementMonth:targetMonth,fixedAssignedDate:chosenDate,important:!!f.important,done:false,doneDates:[],checklist:structuredClone(f.checklist||[]),checklistDoneByDate:{},orderByDate:{}};
      state.events.push(target);
    }else{
      if(!workMemoMoveManualPlacement(target,chosenDate))return;
    }
    // 지난달 원본은 이력으로 보존하고 달력에는 이번 달 배정 한 건만 노출합니다.
    attachManualMerge(target,[past]);
    close();save();
  };
  dlg.oncancel=null;
  dlg.showModal();
}
function attachManualMerge(primary,candidates){
  if(!candidates.length)return;
  const ids=[];
  for(const src of candidates){
    if(src.mergedIntoId||isDone(src)||isSkipped(src))continue;
    src.mergedIntoId=primary.id;
    src.mergedFromDate=src.date;
    src.mergedAtDate=primary.date;
    src.mergedBeforeDone=!!src.done;
    ids.push(src.id);
  }
  if(ids.length){
    primary.mergedPlacementSourceIds=[...new Set([...(primary.mergedPlacementSourceIds||[]),...ids])];
    primary.mergedPlacementMonths=manualMergeMonths(primary);
  }
}
function unmergeManualChildren(primary){
  if(!primary?.mergedPlacementSourceIds?.length)return;
  for(const id of primary.mergedPlacementSourceIds){
    const src=state.events.find(e=>String(e.id)===String(id) && String(e.mergedIntoId||'')===String(primary.id));
    if(!src)continue;
    src.done=!!src.mergedBeforeDone;
    delete src.mergedIntoId;delete src.mergedFromDate;delete src.mergedAtDate;
    delete src.mergedCompletedOn;delete src.mergedBeforeDone;
  }
}
function setMergedManualCompletion(primary,done){
  if(!Array.isArray(primary?.mergedPlacementSourceIds))return;
  for(const id of primary.mergedPlacementSourceIds){
    const src=state.events.find(e=>String(e.id)===String(id)&&String(e.mergedIntoId||'')===String(primary.id));
    if(!src)continue;
    src.done=!!done;
    if(done)src.mergedCompletedOn=primary.date;
    else delete src.mergedCompletedOn;
  }
}
function manualPreviousPlacementNotice(id,month){
  const past=manualPlacementEvents(id).filter(e=>manualPlacementMonth(e)<month && e.date.startsWith(month));
  if(!past.length)return '';
  return past.sort((a,b)=>String(a.date).localeCompare(String(b.date))).map(e=>{
    const origin=manualPlacementMonth(e);
    const done=isDone(e),skip=isSkipped(e);
    const status=skip?'안 함':done?'완료':'미완료';
    const combined=!!e.mergedIntoId;
    const actualDate=combined?(state.events.find(x=>String(x.id)===String(e.mergedIntoId))?.date||e.mergedAtDate||e.date):e.date;
    return `<span class="manualPreviousAssignment" title="${esc(`${origin} 배치 · ${actualDate} ${combined?'함께 처리':'현재 배정'} · ${status}`)}">지난달 배치건 (${esc(origin.slice(5))}월 → ${esc(actualDate.slice(5).replace('-','/'))}${combined?' · 합쳐 처리':''} · ${status})</span>`;
  }).join('');
}
function manualPlacementSortKey(x){
  const month=`${cursor.getFullYear()}-${pad(cursor.getMonth()+1)}`;
  const dates=manualPlacementEvents(x.id).filter(e=>manualPlacementMonth(e)===month).map(e=>e.date).filter(Boolean).sort();
  return dates[0] || '9999-12-31';
}
// v2.58: 일정 한 회차를 다른 날짜로 옮기면 기존 회차가 excludedDates에
// 기록되고 새 단일 일정이 detachedFromRepeatId로 연결된다. 월별 집계는
// 실제 이동 후 날짜의 완료 기록도 포함해야 한다. 과거 저장 데이터도 재집계한다.
function recurringMonthProgress(e){
  const {startKey,endKey}=currentMonthRange();
  const starts=generateOccurrenceStarts(e,startKey,endKey).filter(d=>{
    const k=ds(d);
    return k>=startKey && k<=endKey && !(e.excludedDates||[]).includes(k);
  });
  const doneSet=new Set(e.doneDates||[]),skippedSet=new Set(e.skipDates||[]);
  let skipped=starts.filter(d=>skippedSet.has(ds(d))).length;
  let total=starts.length-skipped;
  let done=starts.reduce((n,d)=>n+(!skippedSet.has(ds(d))&&doneSet.has(ds(d))?1:0),0);
  // 이동된 회차는 반복 원본에 더 이상 속하지 않지만 원본 업무의 실적이다.
  // 이동된 날짜를 기준으로 집계하며, 완료/미완료 모두 반영한다.
  const moved=state.events.filter(x=>
    x.id!==e.id && String(x.detachedFromRepeatId||'')===String(e.id) &&
    (x.repeat||'none')==='none' &&
    typeof x.date==='string' && x.date>=startKey && x.date<=endKey
  );
  total+=moved.filter(x=>!isSkipped(x)).length;
  skipped+=moved.filter(isSkipped).length;
  done+=moved.filter(x=>isDone(x)).length;
  if(!total){
    // 원래 생성되어야 했던 월 회차가 사용자의 삭제로 제외된 경우만 '삭제됨'.
    // 날짜 이동은 detachedFromRepeatId 연결을 확인해 삭제로 오인하지 않는다.
    const scheduled=generateOccurrenceStarts(e,startKey,endKey).map(ds).filter(k=>k>=startKey&&k<=endKey);
    const excluded=new Set(e.excludedDates||[]);
    const movedOrigins=new Set(state.events.filter(x=>String(x.detachedFromRepeatId||'')===String(e.id)).map(x=>x.detachedOccurrence||x.detachedOriginalDate||x.originalOccurrenceDate||x.originalDate||x.movedFromDate).filter(Boolean));
    const removed=scheduled.filter(k=>excluded.has(k)&&!movedOrigins.has(k));
    if(removed.length) return {total:0,done:0,label:`이번 달 삭제됨 (${removed.length}건)`,complete:false};
    return {total:0,done:0,label:skipped?`이번 달 안 함 ${skipped}건`:'이번 달 해당 없음',complete:false};
  }
  const skippedLabel=skipped?` · 안 함 ${skipped}`:'';
  if(done===total) return {total,done,label:`✓ 이번 달 완료 ${done}/${total}${skippedLabel}`,complete:true};
  return {total,done,label:`이번 달 ${done}/${total} 완료${skippedLabel}`,complete:false};
}
function manualMonthProgress(placed,month=''){
  const period=/^\d{4}-\d{2}$/.test(month)?`${Number(month.slice(5))}월`:'이번 달';
  if(!placed.length) return {label:`${period} 미배치`,complete:false};
  const active=placed.filter(e=>!isSkipped(e));
  const done=active.filter(e=>isDone(e)).length, skipped=placed.length-active.length;
  if(!active.length) return {label:`${period} 안 함 ${skipped}건`,complete:false};
  const suffix=skipped?` · 안 함 ${skipped}`:'';
  if(done===active.length) return {label:`✓ ${period} 완료${active.length>1?` ${done}/${active.length}`:''}${suffix}`,complete:true};
  return {label:active.length>1?`${period} ${done}/${active.length} 완료${suffix}`:`${period} 미완료${suffix}`,complete:false};
}

// v2.77: restore last archive collapse choice even when an older Firebase snapshot arrives.
function archivedRecurringLocalKey(){
  return `calendar-archive-collapsed-v274:${currentUser?.uid||'local'}`;
}
function readArchivedRecurringLocalState(){
  try{
    const v=localStorage.getItem(archivedRecurringLocalKey());
    return v==='true'?true:v==='false'?false:null;
  }catch(_){return null;}
}
function writeArchivedRecurringLocalState(value){
  try{localStorage.setItem(archivedRecurringLocalKey(),String(!!value));}catch(_){}
}

function sidebarCalendarCollapseMap(section){
  state.settings.sidebarCalendarGroupsCollapsed=state.settings.sidebarCalendarGroupsCollapsed||{recurring:{},archivedRecurring:{},manual:{},flexible:{},payment:{}};
  state.settings.sidebarCalendarGroupsCollapsed[section]=state.settings.sidebarCalendarGroupsCollapsed[section]||{};
  return state.settings.sidebarCalendarGroupsCollapsed[section];
}
function sidebarCalendarGroupHtml(section,c,bodyHtml,count){
  const collapsed=!!sidebarCalendarCollapseMap(section)[c.id];
  const path=calendarPath(c.id);
  const manualCalendarButton=section==='manual'
    ? `<button type="button" class="manualCalPreviewBtn" data-manual-preview-cal="${esc(c.id)}" title="${esc(path)}의 날짜 지정 배치만 달력으로 보기" aria-label="${esc(path)} 배치 달력 보기">▦</button>` : '';
  return `<div class="sidebarCalGroup ${collapsed?'collapsed':''}" style="--group-color:${esc(c.color)}">
    <div class="sidebarCalGroupToolbar">
      <button type="button" class="sidebarCalGroupHead" data-sidebar-cal-toggle="${esc(section)}" data-cal-id="${esc(c.id)}" aria-expanded="${collapsed?'false':'true'}" title="${esc(path)} 접기/펴기">
        <span class="sidebarCalGroupTitle"><i class="dot" style="background:${esc(c.color)}"></i><span>${esc(path)}</span></span>
        <span class="sidebarCalGroupMeta">${count}건 ${collapsed?'▸':'▾'}</span>
      </button>
      ${manualCalendarButton}
    </div>
    <div class="sidebarCalGroupBody">${bodyHtml}</div>
  </div>`;
}
function bindSidebarCalendarGroupToggles(scope=document){
  scope.querySelectorAll('[data-sidebar-cal-toggle]').forEach(btn=>btn.onclick=()=>{
    const section=btn.dataset.sidebarCalToggle, calId=btn.dataset.calId;
    const map=sidebarCalendarCollapseMap(section);
    map[calId]=!map[calId];
    save();
  });
}
function groupedCalendarHtml(section,items,rowBuilder,emptyText){
  if(!items.length) return `<div class="empty compactEmpty">${esc(emptyText)}</div>`;
  const byCal=new Map();
  for(const item of items){
    const id=item.calId||'';
    if(!byCal.has(id)) byCal.set(id,[]);
    byCal.get(id).push(item);
  }
  const groups=[];
  for(const c of cals()){
    const xs=byCal.get(c.id); if(!xs?.length) continue;
    groups.push(sidebarCalendarGroupHtml(section,c,xs.map(rowBuilder).join(''),xs.length));
    byCal.delete(c.id);
  }
  // 삭제된 캘린더를 가리키는 오래된 데이터가 있어도 목록에서 유실되지 않도록 처리합니다.
  for(const [id,xs] of byCal){
    const c=cal(id);
    groups.push(sidebarCalendarGroupHtml(section,c,xs.map(rowBuilder).join(''),xs.length));
  }
  return groups.join('');
}

// v2.61: 특정 반복업무 한 건만 보여주는 월별 배치 미리보기.
let recurringPreviewId=null;
let manualPreviewMode=false;
let manualPreviewCalId='';
let recurringPreviewCursor=null;
function openRecurringPreview(id){
  if(!state.events.some(e=>String(e.id)===String(id)))return;
  manualPreviewMode=false;
  recurringPreviewId=id;
  recurringPreviewCursor=new Date(cursor.getFullYear(),cursor.getMonth(),1);
  renderRecurringPreview();
  openDialog($('#recurringPreviewDlg'));
}
function manualPreviewCalendars(){
  const ids=new Set((state.fixed||[]).map(f=>String(f.calId||'')));
  return cals().filter(c=>ids.has(String(c.id)));
}
function openManualPlacementPreview(calId=''){
  manualPreviewMode=true;
  recurringPreviewId=null;
  const available=manualPreviewCalendars();
  // When opened from the global header, show the first calendar, not a mixed list.
  manualPreviewCalId=available.some(c=>String(c.id)===String(calId))?String(calId):(available[0]?.id||'');
  recurringPreviewCursor=new Date(cursor.getFullYear(),cursor.getMonth(),1);
  renderRecurringPreview();
  openDialog($('#recurringPreviewDlg'));
}
function renderManualPlacementPreview(){
  const box=$('#recurringPreviewContent');if(!box)return;
  const date=recurringPreviewCursor||new Date(),y=date.getFullYear(),m=date.getMonth();
  const first=new Date(y,m,1),s=startWeek(first),last=new Date(y,m+1,0);
  const weeks=Math.ceil(((first.getDay()+6)%7+last.getDate())/7);
  const begin=ds(s),end=ds(add(s,weeks*7-1));
  const available=manualPreviewCalendars();
  if(!available.some(c=>String(c.id)===String(manualPreviewCalId)))manualPreviewCalId=available[0]?.id||'';
  const chosen=available.find(c=>String(c.id)===String(manualPreviewCalId));
  // Only source templates in the selected calendar are considered. This works even
  // when an individual placed occurrence has been moved to another date.
  const relevantFixedIds=new Set((state.fixed||[])
    .filter(f=>String(f.calId||'')===String(manualPreviewCalId))
    .map(f=>String(f.id)));
  const byDay=new Map();
  state.events.filter(e=>!e.mergedIntoId && e.fixedId && relevantFixedIds.has(String(e.fixedId)) &&
    typeof e.date==='string' && e.date>=begin && e.date<=end)
    .forEach(e=>{const list=byDay.get(e.date)||[];list.push(e);byDay.set(e.date,list);});
  const days=Array.from({length:weeks*7},(_,i)=>{
    const d=add(s,i),k=ds(d),other=d.getMonth()!==m;
    const entries=byDay.get(k)||[];
    return `<div class="recurringPreviewDay ${other?'other':''}" style="min-height:78px;overflow:hidden"><span class="previewDayNumber">${d.getDate()}</span>${entries.map(e=>`<div class="manualPreviewItem" style="border-left-color:${esc(cal(e.calId).color)}" title="${esc(e.title)}">${isDone(e)?'✓ ':''}${esc(e.title)}</div>`).join('')}</div>`;
  }).join('');
  $('#recurringPreviewTitle').textContent=`날짜 지정 배치 · ${chosen?calendarPath(chosen.id):'캘린더 선택'}`;
  $('#recurringPreviewMonth').textContent=`${y}년 ${m+1}월`;
  const options=available.map(c=>`<option value="${esc(c.id)}" ${String(c.id)===String(manualPreviewCalId)?'selected':''}>${esc(calendarPath(c.id))}</option>`).join('');
  box.innerHTML=`<label class="manualPreviewFilter">캘린더별 보기 <select id="manualPreviewCalSelect" aria-label="날짜 지정 배치 캘린더 선택">${options}</select></label><div class="recurringPreviewWeekdays">${['월','화','수','목','금','토','일'].map(x=>`<span>${x}</span>`).join('')}</div><div class="recurringPreviewGrid">${days}</div><p class="recurringPreviewNote">${chosen?esc(calendarPath(chosen.id))+'의 ':''}날짜 지정 배치 일정만 표시합니다. 다른 캘린더의 일정은 표시하지 않습니다.</p>`;
  box.querySelector('#manualPreviewCalSelect')?.addEventListener('change',ev=>{
    manualPreviewCalId=ev.target.value;
    renderManualPlacementPreview();
  });
}
function recurringPreviewEntries(e,start,end){
  const byDate=new Map();
  const addEntry=(date,status)=>{
    if(!date||date<start||date>end)return;
    const prior=byDate.get(date);
    const rank={deleted:0,planned:1,skipped:2,failed:3,done:4};
    if(!prior||rank[status]>rank[prior])byDate.set(date,status);
  };
  const excluded=new Set(e.excludedDates||[]),done=new Set(e.doneDates||[]);
  for(const d of generateOccurrenceStarts(e,start,end)){
    const k=ds(d);
    const moved=state.events.some(x=>String(x.detachedFromRepeatId||'')===String(e.id)&&x.detachedOccurrence===k);
    if(!moved)addEntry(k,excluded.has(k)?'deleted':isSkipped({...e,_occurrenceStart:k})?'skipped':done.has(k)?'done':'planned');
  }
  for(const x of state.events){
    if(String(x.detachedFromRepeatId||'')!==String(e.id))continue;
    addEntry(x.date,isSkipped(x)?'skipped':x.failed||x.notDone?'failed':isDone(x)?'done':'planned');
  }
  return byDate;
}
function renderRecurringPreview(){
  if(manualPreviewMode){renderManualPlacementPreview();return;}
  const e=state.events.find(x=>String(x.id)===String(recurringPreviewId));
  const box=$('#recurringPreviewContent');if(!box||!e)return;
  const date=recurringPreviewCursor||new Date();
  const y=date.getFullYear(),m=date.getMonth(),first=new Date(y,m,1);
  const s=startWeek(first),last=new Date(y,m+1,0),weekCount=Math.ceil(((first.getDay()+6)%7+last.getDate())/7);
  const begin=ds(s),end=ds(add(s,weekCount*7-1));
  const items=recurringPreviewEntries(e,begin,end);
  const names=['월','화','수','목','금','토','일'];
  const cells=Array.from({length:weekCount*7},(_,i)=>{
    const d=add(s,i),k=ds(d),st=items.get(k),other=d.getMonth()!==m;
    return `<div class="recurringPreviewDay ${other?'other':''} ${st?'status-'+st:''}" title="${k}${st?' · '+({done:'완료',planned:'예정',skipped:'안 함',failed:'못함',deleted:'삭제된 회차'}[st]):''}"><span class="previewDayNumber">${d.getDate()}</span>${st?`<span class="previewDayMarker">${{done:'✓ 완료',planned:'● 배치',skipped:'− 안 함',failed:'✕ 못함',deleted:'— 삭제'}[st]}</span>`:''}</div>`;
  }).join('');
  $('#recurringPreviewTitle').textContent=e.title;
  $('#recurringPreviewMonth').textContent=`${y}년 ${m+1}월`;
  box.innerHTML=`<div class="recurringPreviewWeekdays">${names.map(x=>`<span>${x}</span>`).join('')}</div><div class="recurringPreviewGrid">${cells}</div><div class="recurringPreviewLegend"><span>● 예정</span><span>✓ 완료</span><span>− 안 함</span><span>✕ 못함</span><span>— 삭제</span></div><p class="recurringPreviewNote">선택한 반복업무만 표시합니다. 날짜를 옮긴 회차도 이동 후 날짜에 표시돼요.</p>`;
}
$('#recurringPreviewPrev').onclick=()=>{recurringPreviewCursor=new Date(recurringPreviewCursor.getFullYear(),recurringPreviewCursor.getMonth()-1,1);renderRecurringPreview();};
$('#recurringPreviewNext').onclick=()=>{recurringPreviewCursor=new Date(recurringPreviewCursor.getFullYear(),recurringPreviewCursor.getMonth()+1,1);renderRecurringPreview();};
$('#recurringPreviewClose').onclick=()=>closeDialog($('#recurringPreviewDlg'));

// v2.61 — 종료된 반복일정은 삭제하지 않고 별도 목록으로 분류한다.
function isArchivedRecurring260(e){
  if((e.repeat||'none')==='none') return false;
  const rule=normalizedRule(e), today=ds(new Date());
  if(rule.endType==='date' && rule.until) return rule.until < today;
  if(rule.endType==='count'){
    const dates=generateOccurrenceStarts(e,e.date,today);
    const limit=Math.max(1,Number(rule.count)||10);
    return dates.length>=limit && ds(dates[limit-1])<today;
  }
  return false;
}

function renderFixed(){
  const f=selectedFixedFilter||'all';
  const month=`${cursor.getFullYear()}-${pad(cursor.getMonth()+1)}`;
  const allowed=f==='all'?null:new Set([f,...descendants(f).map(c=>c.id)]);
  const recurring=state.events.filter(e=>(e.repeat||'none')!=='none' && e.kind!=='payment' && e.kind!=='anniversary' && (!allowed||allowed.has(e.calId)))
    .sort((a,b)=>occurrenceSortKey(a).localeCompare(occurrenceSortKey(b)) || String(a.title||'').localeCompare(String(b.title||''),'ko'));
  const archivedRecurring=recurring.filter(isArchivedRecurring260);
  const activeRecurring=recurring.filter(e=>!isArchivedRecurring260(e));
  const manual=state.fixed.filter(x=>!allowed||allowed.has(x.calId))
    .sort((a,b)=>manualPlacementSortKey(a).localeCompare(manualPlacementSortKey(b)) || String(a.name||'').localeCompare(String(b.name||''),'ko'));
  const collapsed=state.settings.fixedPanelsCollapsed||{recurring:false,manual:false};

  const recurringRowBuilder=e=>{
    const c=cal(e.calId), rule=repeatRuleLabel(e);
    const kindLabel={event:'일정',appointment:'예약,약속',todo:'Quick',habit:'습관/루틴',anniversary:'기념일/D-Day',payment:'납부일정'}[e.kind]||'일정';
    const progress=e.kind==='anniversary'?{label:'완료체크 대상 아님',complete:false}:recurringMonthProgress(e);
    return `<div class="fixed recurringFixed ${progress.complete?'monthComplete':'monthPending'}" data-eid="${esc(e.id)}" style="border-left-color:${esc(c.color)}" title="${esc(`${calendarPath(c.id)} · ${rule} · ${durationLabel(e)} · ${progress.label}`)}"><button type="button" class="recurringInspectBtn" title="이 반복업무만 월 달력에서 보기"><b>${e.important?'★ ':''}${esc(e.title)}</b><small>${esc(kindLabel)} · ${esc(rule)} · ${esc(durationLabel(e))}</small><span class="monthProgress ${progress.complete?'complete':''}">${esc(progress.label)}</span></button><button type="button" class="recurringEditBtn" title="반복업무 수정" aria-label="${esc(e.title)} 수정">✎</button></div>`;
  };
  const recurringRows=groupedCalendarHtml('recurring',activeRecurring,recurringRowBuilder,'진행 중인 자동반복 일정이 없습니다.');
  const archiveRows=groupedCalendarHtml('archivedRecurring',archivedRecurring,recurringRowBuilder,'종료된 자동반복 일정이 없습니다.');
  const localArchivedCollapsed=readArchivedRecurringLocalState();
  if(localArchivedCollapsed!==null) collapsed.archivedRecurring=localArchivedCollapsed;
  if(typeof collapsed.archivedRecurring!=='boolean') collapsed.archivedRecurring=true;

  const manualRows=groupedCalendarHtml('manual',manual,x=>{
    const c=cal(x.calId);
    const placed=manualPlacementEvents(x.id)
      .filter(e=>manualPlacementMonth(e)===month)
      .sort((a,b)=>String(a.date).localeCompare(String(b.date)));
    const pastNotice=manualPreviousPlacementNotice(x.id,month);
    const used=placed.length>0;
    let placedLabel='';
    if(used){
      const d=parse(placed[0].date);
      const dayNames=['일','월','화','수','목','금','토'];
      placedLabel=`${d.getMonth()+1}/${d.getDate()}(${dayNames[d.getDay()]})`;
      if(placed.length>1) placedLabel+=` 외 ${placed.length-1}건`;
    }
    const usedText=used?` · 배치완료 ${placedLabel}`:'';
    const progress=manualMonthProgress(placed,month);
    const tip=used?`배치완료: ${placedLabel}에 배치됨 · ${progress.label}. 달력에서 해당 배치 일정을 삭제하면 다시 활성화됩니다.`:'원하는 날짜로 드래그하세요.';
    return `<div class="fixed manualFixed ${used?'used disabledFixed':''} ${progress.complete?'monthComplete':'monthPending'}" draggable="${used?'false':'true'}" aria-disabled="${used?'true':'false'}" data-used="${used?'1':'0'}" data-fid="${esc(x.id)}" style="border-left-color:${esc(c.color)}" title="${esc(tip)}"><b>${used?'✓ 배치완료 · ':''}${x.important?'★ ':''}${esc(x.name)}</b><small>${esc(durationLabel(x))}${x.checklist?.length?` · 체크 ${x.checklist.length}개`:''}${esc(usedText)}</small><span class="monthProgress ${progress.complete?'complete':''}">${esc(progress.label)}</span>${pastNotice}</div>`;
  },'날짜 지정 업무를 등록하세요.');

  $('#fixedList').innerHTML=`
    <div class="fixedGroup">
      <button type="button" class="fixedGroupHead" data-fixed-toggle="recurring" aria-expanded="${collapsed.recurring?'false':'true'}"><span>자동반복 <em>달력에 자동 배치</em></span><span class="fixedGroupMeta">${activeRecurring.length}건 ${collapsed.recurring?'▸':'▾'}</span></button>
      <div class="fixedGroupBody ${collapsed.recurring?'collapsed':''}" data-fixed-panel="recurring">${recurringRows}</div>
    </div>
    ${archivedRecurring.length?`<div class="fixedGroup archivedRecurringGroup">
      <button type="button" class="fixedGroupHead" data-fixed-toggle="archivedRecurring" aria-expanded="${collapsed.archivedRecurring?'false':'true'}"><span>종료된 반복일정 <em>과거 기록 유지</em></span><span class="fixedGroupMeta">${archivedRecurring.length}건 ${collapsed.archivedRecurring?'▸':'▾'}</span></button>
      <div class="fixedGroupBody ${collapsed.archivedRecurring?'collapsed':''}" data-fixed-panel="archivedRecurring">${archiveRows}</div>
    </div>`:''}
    <div class="fixedGroup">
      <button type="button" class="fixedGroupHead" data-fixed-toggle="manual" aria-expanded="${collapsed.manual?'false':'true'}"><span>날짜 지정 배치 <em>드래그해서 넣기</em></span><span class="fixedGroupMeta">${manual.length}건 ${collapsed.manual?'▸':'▾'}</span></button>
      <div class="fixedGroupBody ${collapsed.manual?'collapsed':''}" data-fixed-panel="manual">${manualRows}</div>
    </div>`;

  $$('.recurringFixed').forEach(x=>{
    x.querySelector('.recurringInspectBtn')?.addEventListener('click',()=>openRecurringPreview(x.dataset.eid));
    x.querySelector('.recurringEditBtn')?.addEventListener('click',ev=>{ev.stopPropagation();openEvent(null,x.dataset.eid,{seriesFromSidebar:true});});
  });
  $$('.manualFixed').forEach(x=>{
    // 클릭/키보드로 세부내용을 볼 수 있고, 드래그는 기존대로 유지합니다.
    x.tabIndex=0;
    x.setAttribute('role','button');
    x.setAttribute('aria-label',`${state.fixed.find(f=>f.id===x.dataset.fid)?.name||'업무'} 상세 및 날짜 배정 관리`);
    if(x.dataset.used!=='1'){
      x.ondragstart=e=>{
        activeDrag={type:'fixed',id:x.dataset.fid};
        x.classList.add('dragging');
        e.dataTransfer.effectAllowed='copy';
        try{ e.dataTransfer.setData('application/x-calendar-fixed',x.dataset.fid); }catch(_e){}
        e.dataTransfer.setData('text/plain',`calendar-fixed:${x.dataset.fid}`);
      };
      x.ondragend=()=>{ activeDrag=null; x.dataset.dragUntil=String(Date.now()+450); x.classList.remove('dragging'); $$('.dropReady').forEach(el=>el.classList.remove('dropReady')); };
    }
    const open=()=>{if(Date.now()<Number(x.dataset.dragUntil||0))return;openFixed(x.dataset.fid);};
    x.addEventListener('click',open);
    x.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}});
  });
  $('#fixedList').querySelectorAll('[data-manual-preview-cal]').forEach(btn=>{
    btn.addEventListener('click',ev=>{
      ev.stopPropagation();
      openManualPlacementPreview(btn.dataset.manualPreviewCal);
    });
  });
  $$('[data-fixed-toggle]').forEach(btn=>btn.onclick=()=>{
    const key=btn.dataset.fixedToggle;
    state.settings.fixedPanelsCollapsed=state.settings.fixedPanelsCollapsed||{};
    state.settings.fixedPanelsCollapsed[key]=!state.settings.fixedPanelsCollapsed[key];
    if(key==='archivedRecurring') writeArchivedRecurringLocalState(state.settings.fixedPanelsCollapsed[key]);
    save();
  });
  bindSidebarCalendarGroupToggles($('#fixedList'));
}

function flexHistoryDates(item){
  return [...new Set(state.events
    .filter(e=>e.flexibleId===item.id && isDone(e))
    .map(e=>e.date)
    .filter(Boolean))]
    .sort();
}
function shortDateKo(date){
  const d=parse(date), names=['일','월','화','수','목','금','토'];
  return `${d.getMonth()+1}/${d.getDate()}(${names[d.getDay()]})`;
}
// v2.197 · '시간 날 때 업무' 진행 상태.
// 날짜에 배치된 일정(state.events의 flexibleId 일정)이 완료되면 그 업무도 완료로 보고,
// 진행 목록에서 빼서 아래 '완료·안함' 묶음에 남깁니다(기록 보존, 되돌리기 가능).
// 배치 없이 목록에서 바로 '안함'을 누른 경우는 업무 원본(state.flexible)에 skipped/skippedAt만 남깁니다(삭제 아님).
function flexPlacedEvents(itemId){
  return (state.events||[]).filter(e=>e && String(e.flexibleId||'')===String(itemId) && (e.repeat||'none')==='none');
}
function flexibleItemStatus(item){
  const placed=flexPlacedEvents(item.id);
  const skipped=placed.filter(e=>isSkipped(e));
  const active=placed.filter(e=>!isSkipped(e));
  const done=active.filter(e=>isDone(e));
  const pending=active.filter(e=>!isDone(e));
  if(placed.length && active.length && done.length===active.length) return {key:'done',placed,active,done,pending,skipped};
  if(placed.length && !active.length) return {key:'skipped',placed,active,done,pending,skipped};
  if(!placed.length && item.skipped) return {key:'skipped',placed,active,done,pending,skipped};
  return {key:'pending',placed,active,done,pending,skipped};
}
function flexibleSkipDates(item,status){
  const dates=[...new Set((status?.skipped||[]).map(e=>e.date).filter(Boolean))].sort();
  if(dates.length) return dates;
  if(item.skippedDate) return [item.skippedDate];
  if(item.skippedAt){const d=new Date(item.skippedAt); if(!isNaN(d)) return [ds(d)];}
  return [];
}
function flexibleClosedSortKey({item,status}){
  const dates=status.key==='done'?flexHistoryDates(item):flexibleSkipDates(item,status);
  return dates[dates.length-1]||item.skippedDate||String(item.skippedAt||'').slice(0,10)||'';
}
// 목록의 '안함' 버튼: 배치된 일정이 있으면 그 일정들을 기존 '안 함' 저장 방식(skipDates)으로 기록하고,
// 배치가 없으면 업무 원본에 skipped를 남깁니다. 어느 쪽도 삭제하지 않습니다.
function flexibleSetSkipped(itemId,skipped=true){
  const item=(state.flexible||[]).find(x=>String(x.id)===String(itemId));
  if(!item) return false;
  const placed=flexPlacedEvents(item.id);
  if(skipped){
    if(placed.length){
      let changed=false;
      for(const e of placed) if(!isSkipped(e)){ toggleSkip(e.id,e.date); changed=true; }
      if(!changed) save();
    }else{
      item.skipped=true; item.skippedAt=new Date().toISOString(); item.skippedDate=ds(new Date());
      save();
    }
  }else{
    let changed=false;
    if(item.skipped){ delete item.skipped; delete item.skippedAt; delete item.skippedDate; changed=true; }
    for(const e of placed) if(isSkipped(e)){ toggleSkip(e.id,e.date); changed=true; }
    if(changed&&!placed.some(e=>isSkipped(e))) save();
  }
  return true;
}
// '완료·안함' 묶음의 '되돌리기': 완료는 완료 취소(달력·업무 목록의 완료 체크 해제와 같은 동작),
// 안함은 안함 해제(배치 일정의 skipDates 제거 / 원본의 skipped 제거)로 진행 목록에 다시 넣습니다.
function flexibleRestoreItem(itemId){
  const item=(state.flexible||[]).find(x=>String(x.id)===String(itemId));
  if(!item) return false;
  const status=flexibleItemStatus(item);
  if(status.key==='done'){
    for(const e of status.done) toggleDone(e.id,e.date);
    return true;
  }
  if(status.key==='skipped'){
    let toggled=false;
    if(item.skipped){ delete item.skipped; delete item.skippedAt; delete item.skippedDate; }
    for(const e of status.placed) if(isSkipped(e)){ toggleSkip(e.id,e.date); toggled=true; }
    if(!toggled) save();
    return true;
  }
  return false;
}
function renderFlexible(){
  const box=$('#flexibleList'); if(!box) return;
  const f=selectedFlexibleFilter||'all';
  const allowed=f==='all'?null:new Set([f,...descendants(f).map(c=>c.id)]);
  const items=(state.flexible||[]).filter(x=>!allowed||allowed.has(x.calId));
  const collapsed=!!state.settings?.fixedPanelsCollapsed?.flexible;
  const withStatus=items.map(x=>({item:x,status:flexibleItemStatus(x)}));
  const activeItems=withStatus.filter(o=>o.status.key==='pending').map(o=>o.item);
  const closedItems=withStatus.filter(o=>o.status.key!=='pending').sort((a,b)=>flexibleClosedSortKey(b).localeCompare(flexibleClosedSortKey(a)));
  const rows=groupedCalendarHtml('flexible',activeItems,x=>{
    const c=cal(x.calId), dates=flexHistoryDates(x), st=flexibleItemStatus(x);
    const history=dates.length?dates.map(shortDateKo).join(' · '):'';
    const placedDates=[...new Set(st.pending.map(e=>e.date).filter(Boolean))].sort();
    const placedText=placedDates.length?`배치 ${placedDates.map(shortDateKo).join(' · ')}`:'';
    const meta=[placedText,history?`완료 ${history}`:''].filter(Boolean).join(' · ');
    const label=meta||'아직 완료기록 없음';
    const tip=meta?`${meta} · 드래그해서 원하는 날짜에 배치 · 안함은 삭제하지 않고 '완료·안함'에 남겨요`:'원하는 날짜로 드래그하세요. 완료 체크한 날짜가 여기에 누적됩니다.';
    return `<div class="fixed flexibleFixed" data-flexid="${esc(x.id)}" draggable="true" style="border-left-color:${esc(c.color)}" title="${esc(tip)}"><div class="flexRowMain"><b>${x.important?'★ ':''}${esc(x.name)}</b><small>${esc(durationLabel(x))}${x.checklist?.length?` · 체크 ${x.checklist.length}개`:''}</small><span class="flexHistory">${esc(label)}</span></div><button type="button" class="flexSkipAction" data-flex-skip="${esc(x.id)}" title="안 해도 될 것 같으면 안함으로 기록 · 삭제되지 않아요" aria-label="${esc(x.name)} 안 함으로 기록">안함</button></div>`;
  },'시간날때 할 업무를 등록하세요.');
  const closedRows=closedItems.map(({item:x,status:st})=>{
    const c=cal(x.calId);
    const doneDates=flexHistoryDates(x);
    const skipDates=flexibleSkipDates(x,st);
    const stateLabel=st.key==='done'
      ? `완료 ${doneDates.length?doneDates.map(shortDateKo).join(' · '):''}`.trim()
      : `안 함 ${skipDates.length?skipDates.map(shortDateKo).join(' · '):''}`.trim();
    const tip=st.key==='done'?'완료한 시간날때 업무 · 되돌리기를 누르면 완료를 취소하고 목록에 다시 나타납니다.':'안 함으로 기록한 시간날때 업무 · 되돌리기를 누르면 다시 목록에 나타납니다.';
    return `<div class="fixed flexibleFixed flexibleClosedRow ${st.key==='done'?'done':'skipped'}" data-flexid="${esc(x.id)}" draggable="false" style="border-left-color:${esc(c.color)}" title="${esc(tip)}"><div class="flexRowMain"><b>${x.important?'★ ':''}${esc(x.name)}</b><small>${esc(durationLabel(x))}${x.checklist?.length?` · 체크 ${x.checklist.length}개`:''}</small><span class="flexHistory">${esc(stateLabel||(st.key==='done'?'완료':'안 함'))}</span></div><button type="button" class="flexRestoreAction" data-flex-restore="${esc(x.id)}" title="${st.key==='done'?'완료 취소 · 다시 목록으로':'안 함 취소 · 다시 목록으로'}" aria-label="${esc(x.name)} ${st.key==='done'?'완료 취소':'안 함 취소'} 후 목록으로">되돌리기</button></div>`;
  }).join('');
  const closedOpen=flexibleClosedExpanded===null?activeItems.length===0:flexibleClosedExpanded;
  const closedHtml=closedItems.length?`<div class="flexibleClosedSection"><button type="button" id="flexibleClosedToggle" class="flexibleClosedToggle" aria-expanded="${closedOpen?'true':'false'}" aria-controls="flexibleClosedList"><span>완료·안함 <small>${closedItems.length}건</small></span><span aria-hidden="true">${closedOpen?'▾':'▸'}</span></button><div id="flexibleClosedList" class="flexibleClosedList"${closedOpen?'':' hidden'}>${closedRows}</div></div>`:'';
  box.innerHTML=`<div class="flexiblePanel ${collapsed?'collapsed':''}">${rows}${closedHtml}</div>`;
  box.classList.toggle('collapsed',collapsed);
  const toggle=$('#toggleFlexible'); if(toggle){ toggle.textContent=collapsed?'▸':'▾'; toggle.title=collapsed?'시간날때 업무 펴기':'시간날때 업무 접기'; }
  $$('#flexibleList .flexibleFixed').forEach(x=>{
    const closed=x.classList.contains('flexibleClosedRow');
    x.tabIndex=0;
    x.setAttribute('role','button');
    x.setAttribute('aria-label',`${(state.flexible||[]).find(f=>f.id===x.dataset.flexid)?.name||'업무'} 상세 및 날짜 배정 관리`);
    if(!closed){
      x.querySelectorAll('button').forEach(btn=>btn.addEventListener('pointerdown',()=>{x.dataset.btnDown='1';}));
      x.addEventListener('pointerdown',e=>{if(!e.target.closest('button')) delete x.dataset.btnDown;});
      x.addEventListener('pointerup',()=>{delete x.dataset.btnDown;});
      x.ondragstart=e=>{
        if(x.dataset.btnDown==='1'){ delete x.dataset.btnDown; e.preventDefault(); return; }
        activeDrag={type:'flexible',id:x.dataset.flexid}; x.classList.add('dragging'); e.dataTransfer.effectAllowed='copy';
        try{e.dataTransfer.setData('application/x-calendar-flexible',x.dataset.flexid)}catch(_e){}
        e.dataTransfer.setData('text/plain',`calendar-flexible:${x.dataset.flexid}`);
      };
      x.ondragend=()=>{ delete x.dataset.btnDown; activeDrag=null; x.dataset.dragUntil=String(Date.now()+450); x.classList.remove('dragging'); $$('.dropReady').forEach(el=>el.classList.remove('dropReady')); };
    }
    const open=()=>{if(Date.now()<Number(x.dataset.dragUntil||0))return;openFlexible(x.dataset.flexid);};
    x.addEventListener('click',open);
    x.addEventListener('keydown',e=>{if(e.target!==x)return; if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}});
  });
  $$('#flexibleList [data-flex-skip]').forEach(btn=>btn.addEventListener('click',ev=>{ev.stopPropagation(); flexibleSetSkipped(btn.dataset.flexSkip,true);}));
  $$('#flexibleList [data-flex-restore]').forEach(btn=>btn.addEventListener('click',ev=>{ev.stopPropagation(); flexibleRestoreItem(btn.dataset.flexRestore);}));
  $('#flexibleClosedToggle')?.addEventListener('click',ev=>{ev.stopPropagation(); flexibleClosedExpanded=!closedOpen; renderFlexible();});
  bindSidebarCalendarGroupToggles(box);
}

// v2.161: 전달만 완료된 실제 납부 회차를 전체 기간에서 조회합니다.
// 기존 데이터에 별도 사본을 추가하지 않고 원본 ID와 회차 날짜를 사용합니다.
// v2.182: work-board pending payments are scoped to the Adorable calendar tree.
let paymentPendingScope='all';
function workPaymentPendingEnabled(){
  return state.calendars.some(c=>c.paymentTwoStage&&isAdorableCalendar(c.id));
}
function pendingDeliveredPayments(scope='all'){
  const rows=[];
  for(const e of state.events){
    if(!isTwoStagePayment(e)||(scope==='work'&&!isAdorableCalendar(e.calId)))continue;
    const repeating=(e.repeat||'none')!=='none';
    const candidates=repeating?[...new Set(e.paymentDeliveredDates||[])]:e.paymentDelivered?[e.date]:[];
    const excluded=new Set(e.excludedDates||[]);
    const keys=candidates.filter(k=>typeof k==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(k)&&!excluded.has(k)&&isPaymentDelivered(e,k)&&!isDone({...e,_occurrenceStart:k})).sort();
    if(!keys.length)continue;
    // 변경/종료된 반복 규칙의 유효하지 않은 과거 체크 기록은 표시하지 않습니다.
    const valid=repeating?new Set(generateOccurrenceStarts(e,keys[0],keys[keys.length-1]).map(ds)):null;
    for(const occ of keys)if(!valid||valid.has(occ))rows.push({e,occ});
  }
  return rows.sort((a,b)=>a.occ.localeCompare(b.occ)||String(a.e.title||'').localeCompare(String(b.e.title||''),'ko')||String(a.e.id).localeCompare(String(b.e.id)));
}
function renderPaymentPending(){
  const allRows=pendingDeliveredPayments();
  const workEnabled=workPaymentPendingEnabled();
  const workRows=workEnabled?allRows.filter(({e})=>isAdorableCalendar(e.calId)):[];
  const workButton=$('#wmPaymentPendingOpen');
  if(workButton)workButton.hidden=!workEnabled;
  $$('[data-payment-pending-count]').forEach(x=>{
    const count=x.closest('#wmPaymentPendingOpen')?workRows.length:allRows.length;
    x.textContent=String(count);x.classList.toggle('hasPending',count>0);
  });
  const dlg=$('#paymentPendingDlg'); if(!dlg?.open)return;
  if(paymentPendingScope==='work'&&!workEnabled){closeDialog(dlg);return;}
  const rows=paymentPendingScope==='work'?workRows:allRows;
  $('#paymentPendingScopeLabel').textContent=paymentPendingScope==='work'?'전체 기간 · 아도라블 및 하위 캘린더':'전체 기간 · 모든 캘린더';
  const sum=rows.reduce((n,{e})=>n+(Number(e.paymentAmount)>0?Number(e.paymentAmount):0),0);
  const unknown=rows.filter(({e})=>!(Number(e.paymentAmount)>0)).length;
  $('#paymentPendingSummary').textContent=`${rows.length}건 · ${sum.toLocaleString('ko-KR')}원${unknown?` (금액 미입력 ${unknown}건 제외)`:''}`;
  const container=$('#paymentPendingRows'), top=container.scrollTop;
  container.innerHTML=rows.map(({e,occ})=>{
    const c=cal(e.calId), amount=Number(e.paymentAmount)>0?`${Number(e.paymentAmount).toLocaleString('ko-KR')}원`:'금액 미입력';
    return `<div class="paymentPendingRow" data-payment-id="${esc(e.id)}" data-payment-occ="${esc(occ)}"><div class="paymentPendingInfo"><small>${esc(occ)} · ${esc(c.name)}</small><span>${paymentDeliveryMarkHtml(true)}${e.important?'★ ':''}${esc(e.title)}</span><small>${esc(amount)}${e.paymentMethod?' · '+esc(e.paymentMethod):''}</small></div><label class="paymentPendingAction"><input type="checkbox" data-payment-pending-complete aria-label="${esc(occ+' '+e.title+' 납부완료')}">납부완료</label></div>`;
  }).join('')||'<div class="paymentPendingEmpty">전달완료 후 납부대기 중인 내역이 없습니다.</div>';
  container.scrollTop=top;
}
function openPaymentPending(scope='all'){
  if(document.documentElement.dataset.privacyLocked==='true'||document.documentElement.dataset.startupLoading)return;
  if(scope==='work'&&!workPaymentPendingEnabled())return;
  paymentPendingScope=scope==='work'?'work':'all';
  openDialog($('#paymentPendingDlg'));
  renderPaymentPending();
}
function completePendingPayment(id,occ){
  // Revalidate against live state: a concurrent completion must never be toggled off.
  if(!pendingDeliveredPayments(paymentPendingScope).some(x=>x.e.id===id&&x.occ===occ)){renderPaymentPending();return false;}
  toggleDone(id,occ);
  return true;
}
$('#paymentPendingOpen').onclick=()=>openPaymentPending('all');
$('#wmPaymentPendingOpen').onclick=()=>openPaymentPending('work');
$('#paymentPendingClose').onclick=()=>closeDialog($('#paymentPendingDlg'));
$('#paymentPendingDone').onclick=()=>closeDialog($('#paymentPendingDlg'));
$('#paymentPendingRows').addEventListener('change',ev=>{
  if(!ev.target.matches('[data-payment-pending-complete]')||!ev.target.checked)return;
  if(document.documentElement.dataset.privacyLocked==='true'||document.documentElement.dataset.startupLoading)return;
  const row=ev.target.closest('[data-payment-id]'); if(!row)return;
  completePendingPayment(row.dataset.paymentId,row.dataset.paymentOcc);
});

function renderPayments(){
  const box=$('#paymentList'); if(!box) return;
  const {startKey,endKey}=currentMonthRange();
  const pf=selectedPaymentFilter||'all';
  const allowed=pf==='all'?null:new Set([pf,...descendants(pf).map(c=>c.id)]);
  const payments=state.events.filter(e=>e.kind==='payment' && (!allowed||allowed.has(e.calId)));
  const collapsed=!!state.settings?.fixedPanelsCollapsed?.payment;
  const archivedPayments=payments.filter(isArchivedRecurring260);
  const activePayments=payments.filter(e=>!isArchivedRecurring260(e));
  const archiveRows=[];
  const byCal=new Map();
  const push=(calId,sortKey,html)=>{ if(!byCal.has(calId)) byCal.set(calId,[]); byCal.get(calId).push({sortKey,html}); };
  for(const e of payments){
    const isArchived=archivedPayments.includes(e);
    const starts=generateOccurrenceStarts(e,startKey,endKey)
      .map(ds)
      .filter(k=>k>=startKey && k<=endKey && !(e.excludedDates||[]).includes(k))
      .sort();
    if(starts.length){
      const doneSet=new Set(e.doneDates||[]);
      for(const occ of starts){
        const done=(e.repeat||'none')==='none'?!!e.done:doneSet.has(occ);
        const twoStage=isTwoStagePayment(e),delivered=twoStage&&isPaymentDelivered(e,occ);
        const c=cal(e.calId);
        const amount=Number(e.paymentAmount)>0?`₩${Number(e.paymentAmount).toLocaleString('ko-KR')}`:'금액 미입력';
        const method=e.paymentMethod?` · ${esc(e.paymentMethod)}`:'';
        (isArchived ? (sortKey,html)=>archiveRows.push({sortKey,html}) : (sortKey,html)=>push(e.calId,sortKey,html))(occ,`<div class="paymentRow ${done?'paid':''} ${twoStage?'paymentTwoStage':''} ${delivered?'paymentDelivered':''}" data-eid="${esc(e.id)}" data-occ="${esc(occ)}" style="--payment-calendar-color:${esc(c.color)};border-left-color:${esc(c.color)}">${twoStage?paymentStageHtml(e,occ,'sidebar'):`<button type="button" class="paymentCheck" title="${done?'납부완료 취소':'납부완료 체크'}">${done?'☑':'☐'}</button>`}<button type="button" class="paymentOpen"><b>${paymentDeliveryMarkHtml(delivered)}${e.important?'★ ':''}${esc(e.title)}</b><small>${esc(occ)} · ${amount}${method}${(e.repeat||'none')!=='none'?` · ${esc(repeatRuleLabel(e))}`:''}</small></button></div>`);
      }
    }else{
      // 이동된 반복 납부 회차가 이번 달에 있으면 원본의 제외 회차를
      // 별도의 '이번 달 삭제됨' 행으로 중복 표시하지 않는다.
      const movedThisMonth=state.events.some(x=>
        String(x.detachedFromRepeatId||'')===String(e.id) &&
        (x.repeat||'none')==='none' && x.kind==='payment' &&
        String(x.date||'')>=startKey && String(x.date||'')<=endKey
      );
      if(movedThisMonth) continue;
      // 현재 표시 중인 월에 예정 회차도 삭제 기록도 없으면 목록에 표시하지 않는다.
      // 미래 납부일을 '이번 달 해당 없음'으로 미리 나열하지 않는다.
      const deletedThisMonth=(e.excludedDates||[]).some(d=>d>=startKey && d<=endKey);
      if(!isArchived && !deletedThisMonth) continue;
      const next=nextOccurrenceFor(e,ds(new Date()),740);
      const c=cal(e.calId);
      (isArchived ? (sortKey,html)=>archiveRows.push({sortKey,html}) : (sortKey,html)=>push(e.calId,sortKey,html))(next||'9999-12-31',`<div class="paymentRow paymentNoMonth" data-eid="${esc(e.id)}" data-occ="${esc(next||e.date)}" style="border-left-color:${esc(c.color)}"><span class="paymentCheck muted">·</span><button type="button" class="paymentOpen"><b>${e.important?'★ ':''}${esc(e.title)}</b><small>${(e.excludedDates||[]).some(d=>d>=startKey&&d<=endKey)?'이번 달 삭제됨':'이번 달 해당 없음'}${next?` · 다음 ${esc(next)}`:''} · ${esc(repeatRuleLabel(e))}</small></button></div>`);
    }
  }
  const groups=[];
  for(const c of cals()){
    const rows=byCal.get(c.id); if(!rows?.length) continue;
    rows.sort((a,b)=>a.sortKey.localeCompare(b.sortKey));
    groups.push(sidebarCalendarGroupHtml('payment',c,rows.map(r=>r.html).join(''),rows.length));
    byCal.delete(c.id);
  }
  for(const [id,rows] of byCal){ rows.sort((a,b)=>a.sortKey.localeCompare(b.sortKey)); groups.push(sidebarCalendarGroupHtml('payment',cal(id),rows.map(r=>r.html).join(''),rows.length)); }
  const html=groups.join('')||'<div class="empty compactEmpty">등록된 납부일정이 없습니다.</div>';
  box.innerHTML=`<div class="paymentPanel ${collapsed?'collapsed':''}">${html}</div><details class="archivedPaymentPanel" style="margin-top:8px;border:1px solid #d6dce5;padding:7px"><summary style="cursor:pointer;font-weight:600">종료된 납부일정 (${archivedPayments.length})</summary><div style="margin-top:6px">${archiveRows.sort((a,b)=>a.sortKey.localeCompare(b.sortKey)).map(r=>r.html).join('')||'종료된 납부일정 없음'}</div></details>`;
  box.classList.toggle('collapsed',collapsed);
  const toggle=$('#togglePayment'); if(toggle){ toggle.textContent=collapsed?'▸':'▾'; toggle.title=collapsed?'납부일정 펼치기':'납부일정 접기'; }
  $$('.paymentRow').forEach(row=>{
    row.querySelector('.paymentCheck')?.addEventListener('click',ev=>{ ev.stopPropagation(); if(row.classList.contains('paymentNoMonth')) return; toggleDone(row.dataset.eid,row.dataset.occ); });
    row.querySelectorAll('[data-payment-stage]').forEach(ch=>ch.addEventListener('change',ev=>{ev.stopPropagation();if(ch.dataset.paymentStage==='delivered')togglePaymentDelivered(row.dataset.eid,row.dataset.occ);else toggleDone(row.dataset.eid,row.dataset.occ);}));
    row.querySelector('.paymentOpen')?.addEventListener('click',()=>openEvent(row.dataset.occ,row.dataset.eid));
  });
  bindSidebarCalendarGroupToggles(box);
}

function renderPurchases(){
  const box=$('#purchaseList'); if(!box) return;
  const collapsed=!!state.settings?.fixedPanelsCollapsed?.purchase;
  const toggle=$('#togglePurchase'); if(toggle){ toggle.textContent=collapsed?'▸':'▾'; toggle.title=collapsed?'구매목록 펼치기':'구매목록 접기'; }
  if(collapsed){ box.innerHTML=''; return; }
  const rows=[...(state.purchases||[])].sort((a,b)=>(Number(a.order)||0)-(Number(b.order)||0) || String(a.createdAt||'').localeCompare(String(b.createdAt||'')) || a.name.localeCompare(b.name,'ko'));
  // 구매완료 이력은 기존 구매완료 시 생성한 캘린더 기록을 조회합니다.
  // 구매목록이나 Firebase 데이터에 별도의 복사본을 추가하지 않습니다.
  const completed=[...(state.events||[])]
    .filter(e=>e && e.sourceType==='purchase' && e.id && e.date)
    .sort((a,b)=>String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id)));
  const completedOpen=purchaseCompletedExpanded===null ? rows.length===0 : purchaseCompletedExpanded;
  const plannedHtml=rows.map(p=>`<div class="purchaseRow" data-pid="${esc(p.id)}"><span class="purchaseDragHandle" draggable="true" title="드래그해서 순서 변경" aria-label="순서 변경">⋮⋮</span><button type="button" class="purchaseCheck" title="구매완료 처리">☐</button><button type="button" class="purchaseOpen" title="구매항목 수정"><span>${esc(p.name)}</span><small>${p.qty>1?`${p.qty}개 · `:''}${p.dueDate?`~ ${esc(p.dueDate.slice(5).replace('-','/'))}`:'기한 없음'}</small></button></div>`).join('') || '<div class="empty purchasePendingEmpty">구매 예정 항목이 없습니다.</div>';
  const completedHtml=completed.map(e=>{
    const name=String(e.title||'').replace(/\s+구입완료\s*$/,'').trim();
    const date=String(e.date||'').replace(/^(\d{4})-(\d{2})-(\d{2})$/,'$1.$2.$3');
    return `<button type="button" class="purchaseCompletedRow" data-purchase-event="${esc(e.id)}" title="구매완료 기록 보기"><span class="purchaseCompletedMark" aria-hidden="true">✓</span><span class="purchaseCompletedName">${esc(name||'구매항목')}</span><small>${esc(date)}</small></button>`;
  }).join('') || '<div class="empty purchaseCompletedEmpty">구매완료 내역이 없습니다.</div>';
  box.innerHTML=`${plannedHtml}<div class="purchaseCompletedSection"><button id="purchaseCompletedToggle" class="purchaseCompletedToggle" type="button" aria-expanded="${completedOpen}" aria-controls="purchaseCompletedList"><span>✓ 구매완료 <small>${completed.length}건</small></span><span aria-hidden="true">${completedOpen?'▾':'▸'}</span></button><div id="purchaseCompletedList" class="purchaseCompletedList" ${completedOpen?'':'hidden'}>${completedHtml}</div></div>`;
  $('#purchaseCompletedToggle')?.addEventListener('click',()=>{purchaseCompletedExpanded=!completedOpen;renderPurchases();});
  box.querySelectorAll('.purchaseCompletedRow').forEach(row=>row.addEventListener('click',()=>openPurchaseCompletedRecord(row.dataset.purchaseEvent)));
  let dragId='';
  const applyOrder=(sourceId,targetId,after=false)=>{
    if(!sourceId || !targetId || sourceId===targetId) return;
    const ordered=[...(state.purchases||[])].sort((a,b)=>(Number(a.order)||0)-(Number(b.order)||0) || String(a.createdAt||'').localeCompare(String(b.createdAt||'')) || a.name.localeCompare(b.name,'ko'));
    const from=ordered.findIndex(x=>x.id===sourceId), targetObj=ordered.find(x=>x.id===targetId);
    if(from<0 || !targetObj) return;
    const [moved]=ordered.splice(from,1);
    let to=ordered.findIndex(x=>x.id===targetId);
    if(to<0) to=ordered.length;
    if(after) to+=1;
    ordered.splice(Math.min(to,ordered.length),0,moved);
    ordered.forEach((p,i)=>p.order=i);
    state.purchases=ordered;
    save();
  };
  $$('.purchaseRow').forEach(row=>{
    row.querySelector('.purchaseCheck')?.addEventListener('click',()=>openPurchaseComplete(row.dataset.pid));
    row.querySelector('.purchaseOpen')?.addEventListener('click',()=>openPurchase(row.dataset.pid));
    const handle=row.querySelector('.purchaseDragHandle');
    handle?.addEventListener('dragstart',e=>{
      dragId=row.dataset.pid||'';
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed='move';
      try{e.dataTransfer.setData('text/plain',`purchase:${dragId}`);}catch{}
    });
    handle?.addEventListener('dragend',()=>{ dragId=''; row.classList.remove('dragging'); $$('.purchaseRow').forEach(x=>x.classList.remove('purchaseDropBefore','purchaseDropAfter')); });
    row.addEventListener('dragover',e=>{
      if(!dragId || dragId===row.dataset.pid) return;
      e.preventDefault(); e.dataTransfer.dropEffect='move';
      const r=row.getBoundingClientRect(), after=e.clientY>r.top+r.height/2;
      row.classList.toggle('purchaseDropBefore',!after); row.classList.toggle('purchaseDropAfter',after);
    });
    row.addEventListener('dragleave',()=>row.classList.remove('purchaseDropBefore','purchaseDropAfter'));
    row.addEventListener('drop',e=>{
      if(!dragId || dragId===row.dataset.pid) return;
      e.preventDefault();
      const r=row.getBoundingClientRect(), after=e.clientY>r.top+r.height/2;
      const source=dragId; dragId='';
      $$('.purchaseRow').forEach(x=>x.classList.remove('purchaseDropBefore','purchaseDropAfter'));
      applyOrder(source,row.dataset.pid,after);
    });
  });
}
function openPurchase(id=''){
  const p=(state.purchases||[]).find(x=>x.id===id);
  $('#purchaseTitle').textContent=p?'구매항목 수정':'구매항목 추가';
  $('#purchaseId').value=p?.id||''; $('#purchaseName').value=p?.name||''; $('#purchaseQty').value=p?.qty||1; $('#purchaseDueDate').value=p?.dueDate||''; $('#purchaseMemo').value=p?.memo||'';
  $('#deletePurchase').style.visibility=p?'visible':'hidden'; openDialog($('#purchaseDlg'));
}
// 과거 구매완료 기록도 기존 events에서 조회하므로 이미 구매한 항목이 다시 나타납니다.
function openPurchaseCompletedRecord(eventId){
  const record=(state.events||[]).find(e=>e.id===eventId && e.sourceType==='purchase');
  if(!record)return;
  const title=String(record.title||'').replace(/\s+구입완료\s*$/,'').trim();
  $('#purchaseHistoryName').textContent=title||'구매항목';
  $('#purchaseHistoryDate').textContent=String(record.date||'-');
  $('#purchaseHistoryMemo').textContent=String(record.memo||'').trim()||'메모 없음';
  openDialog($('#purchaseHistoryDlg'));
}
function actualWorkValue(date,rootId){
  const row=state.actualWork?.[date];
  if(!row || !Object.prototype.hasOwnProperty.call(row,rootId)) return null;
  const n=Number(row[rootId]);
  return Number.isFinite(n)?Math.max(0,n):null;
}
function setActualWorkValue(date,rootId,value){
  state.actualWork=state.actualWork||{};
  const raw=String(value??'').trim();
  if(raw===''){
    if(state.actualWork[date]){
      delete state.actualWork[date][rootId];
      if(!Object.keys(state.actualWork[date]).length) delete state.actualWork[date];
    }
    save(); return;
  }
  const n=Math.max(0,Math.min(24,Number(raw)||0));
  state.actualWork[date]=state.actualWork[date]||{};
  state.actualWork[date][rootId]=Math.round(n*100)/100;
  save();
}
function workloadRootMembers(root){ return [root,...descendants(root.id)]; }
function plannedHoursForRootDate(root,date,map){
  const ids=new Set(workloadRootMembers(root).map(c=>c.id));
  return (map[date]||[]).filter(e=>ids.has(e.calId)&&!isPreparationManagedItem(e)&&!['payment','anniversary'].includes(e.kind)).reduce((a,e)=>a+workloadDuration(e),0);
}
function workloadChildBreakdown(root,date,map){
  const out=[];
  for(const c of workloadRootMembers(root)){
    const sum=(map[date]||[]).filter(e=>e.calId===c.id&&!isPreparationManagedItem(e)&&!['payment','anniversary'].includes(e.kind)).reduce((a,e)=>a+workloadDuration(e),0);
    if(sum>0) out.push({c,sum});
  }
  return out;
}
function workloadPeriodBounds(mode){
  if(mode==='month') return {start:new Date(cursor.getFullYear(),cursor.getMonth(),1),end:new Date(cursor.getFullYear(),cursor.getMonth()+1,0)};
  if(mode==='year') return {start:new Date(cursor.getFullYear(),0,1),end:new Date(cursor.getFullYear(),11,31)};
  const start=startWeek(cursor); return {start,end:add(start,6)};
}
function workloadPeriodLabel(mode,start,end){
  if(mode==='month') return `${start.getFullYear()}년 ${start.getMonth()+1}월`;
  if(mode==='year') return `${start.getFullYear()}년`;
  return `${start.getMonth()+1}.${start.getDate()}–${end.getMonth()+1}.${end.getDate()}`;
}
function workloadSummaryForRoot(root,start,end,map){
  let planned=0,actual=0,recordedPlanned=0,recordedCount=0,missingCount=0;
  const todayKey=ds(new Date());
  for(let d=new Date(start); d<=end; d=add(d,1)){
    const date=ds(d), p=plannedHoursForRootDate(root,date,map), a=actualWorkValue(date,root.id);
    planned+=p;
    if(a!==null){ actual+=a; recordedPlanned+=p; recordedCount++; }
    else if(p>0 && date<=todayKey) missingCount++;
  }
  return {planned,actual,recordedPlanned,recordedCount,missingCount,diff:actual-recordedPlanned};
}
function diffHoursHtml(diff){
  const n=Math.round((Number(diff)||0)*100)/100;
  const cls=n>0?'workDiffPlus':n<0?'workDiffMinus':'workDiffZero';
  const sign=n>0?'+':n<0?'-':'';
  return `<span class="${cls}">${sign}${fmtH(Math.abs(n))}</span>`;
}
function renderLoad(){
  const mode=['week','month','year'].includes(state.settings?.workloadRange)?state.settings.workloadRange:'week';
  const {start,end}=workloadPeriodBounds(mode), startS=ds(start), endS=ds(end);
  const map=buildOccurrenceMap(startS,endS,{includePreparations:false});
  const roots=topLevelCals();
  const periodLabel=workloadPeriodLabel(mode,start,end);
  const modeButtons=`<div class="workloadTabs"><button type="button" data-workload-range="week" class="${mode==='week'?'on':''}">주</button><button type="button" data-workload-range="month" class="${mode==='month'?'on':''}">월</button><button type="button" data-workload-range="year" class="${mode==='year'?'on':''}">연</button></div>`;
  let html=`${modeButtons}<div class="workloadPeriodTitle">${esc(periodLabel)}</div>`;
  if(mode==='week'){
    let weekPlanned=0, weekActual=0, weekRecordedPlanned=0, weekMissing=0;
    const todayKey=ds(new Date());
    for(let i=0;i<7;i++){
      const d=add(start,i), date=ds(d), dow=['일','월','화','수','목','금','토'][d.getDay()];
      let dayPlanned=0, dayActual=0, dayRecordedPlanned=0, dayRecorded=0, dayMissing=0;
      const rows=[];
      for(const root of roots){
        const planned=plannedHoursForRootDate(root,date,map), actual=actualWorkValue(date,root.id), cap=capacityForDate(root,date);
        const details=workloadChildBreakdown(root,date,map);
        dayPlanned+=planned;
        if(actual!==null){ dayActual+=actual; dayRecordedPlanned+=planned; dayRecorded++; }
        else if(planned>0 && date<=todayKey) dayMissing++;
        const capText=cap.blocked?'가용 0h · 차단':cap.unknown?'가용 미정':`가용 ${fmtH(cap.hours)}`;
        const diff=actual===null?'':` · 차이 ${diffHoursHtml(actual-planned)}`;
        const childText=details.length?`<div class="workloadBreakdown">${details.map(({c,sum})=>`<span style="--work-cal:${esc(c.color)}"><i></i>${esc(c.name)} ${fmtH(sum)}</span>`).join('')}</div>`:'';
        rows.push(`<div class="workloadCalRow" style="--work-cal:${esc(root.color)}"><div class="workloadCalTop"><span class="workloadCalName"><i></i><b>${esc(root.name)}</b></span><span class="workloadPlan">배치 ${fmtH(planned)}</span></div><div class="workloadCalMeta"><span>${capText}</span><label>실제 <input class="actualWorkInput" type="number" min="0" max="24" step="0.25" inputmode="decimal" data-work-date="${date}" data-work-root="${esc(root.id)}" value="${actual===null?'':String(actual)}" placeholder="미입력"> h</label>${diff}</div>${childText}</div>`);
      }
      weekPlanned+=dayPlanned; weekActual+=dayActual; weekRecordedPlanned+=dayRecordedPlanned; weekMissing+=dayMissing;
      const dayDiff=dayRecorded?` · 기록분 차이 ${diffHoursHtml(dayActual-dayRecordedPlanned)}`:'';
      html+=`<div class="workloadDay"><div class="workloadDayHead"><b>${dow} ${d.getMonth()+1}/${d.getDate()}</b><span>배치 ${fmtH(dayPlanned)} · 실제 ${fmtH(dayActual)}${dayDiff}${dayMissing?` · 미입력 ${dayMissing}`:''}</span></div>${rows.join('')}</div>`;
    }
    html+=`<div class="workloadGrand"><b>주 합계</b><div><span>배치 <strong>${fmtH(weekPlanned)}</strong></span><span>실제 <strong>${fmtH(weekActual)}</strong></span><span>기록분 차이 ${diffHoursHtml(weekActual-weekRecordedPlanned)}</span>${weekMissing?`<span class="workMissing">미입력 ${weekMissing}건</span>`:''}</div></div>`;
  }else{
    let totalPlanned=0,totalActual=0,totalRecordedPlanned=0,totalMissing=0;
    const rows=[];
    for(const root of roots){
      const x=workloadSummaryForRoot(root,start,end,map);
      totalPlanned+=x.planned; totalActual+=x.actual; totalRecordedPlanned+=x.recordedPlanned; totalMissing+=x.missingCount;
      rows.push(`<div class="workloadAggregateRow" style="--work-cal:${esc(root.color)}"><div class="workloadAggName"><i></i><b>${esc(root.name)}</b></div><div class="workloadAggNums"><span>배치 <strong>${fmtH(x.planned)}</strong></span><span>실제 <strong>${fmtH(x.actual)}</strong></span><span>기록분 차이 ${diffHoursHtml(x.diff)}</span>${x.missingCount?`<span class="workMissing">미입력 ${x.missingCount}건</span>`:''}</div></div>`);
    }
    html+=rows.join('')||'<div class="empty">등록된 캘린더가 없습니다.</div>';
    html+=`<div class="workloadGrand"><b>${mode==='month'?'월':'연'} 합계</b><div><span>배치 <strong>${fmtH(totalPlanned)}</strong></span><span>실제 <strong>${fmtH(totalActual)}</strong></span><span>기록분 차이 ${diffHoursHtml(totalActual-totalRecordedPlanned)}</span>${totalMissing?`<span class="workMissing">미입력 ${totalMissing}건</span>`:''}</div></div>`;
    html+=`<p class="workloadHint">실제시간은 주 보기에서 날짜·상위캘린더별로 입력합니다. 부속캘린더의 배치시간은 상위캘린더에 합산됩니다.</p>`;
  }
  $('#weekLoad').innerHTML=html;
  $$('#weekLoad [data-workload-range]').forEach(btn=>btn.onclick=()=>{ state.settings.workloadRange=btn.dataset.workloadRange; save(); });
  $$('#weekLoad .actualWorkInput').forEach(inp=>{
    inp.addEventListener('change',()=>setActualWorkValue(inp.dataset.workDate,inp.dataset.workRoot,inp.value));
    inp.addEventListener('keydown',e=>{ if(e.key==='Enter'){ e.preventDefault(); inp.blur(); } });
  });
}

function nextOccurrenceFor(e, from=ds(new Date()), horizonDays=740){
  const ends=ds(add(parse(from),horizonDays));
  const starts=generateOccurrenceStarts(e,from,ends).filter(d=>ds(d)>=from);
  return starts.length?ds(starts[0]):null;
}
function selectedDdayInfo(){
  const id=String(state.settings?.selectedDdayId||'');
  if(!id) return null;
  const e=state.events.find(x=>x.id===id && x.kind==='anniversary');
  if(!e) return null;
  const today=ds(new Date());
  const target=(e.repeat||'none')==='none' ? e.date : nextOccurrenceFor(e,today,740);
  return target ? {e,target} : null;
}
function selectedDdayOffset(date){
  const info=selectedDdayInfo();
  if(!info || !date) return '';
  const diff=diffDays(date,info.target);
  return diff===0?'D-Day':diff>0?`D-${diff}`:`D+${Math.abs(diff)}`;
}
function selectedDdayMarkerHtml(date, extraClass=''){
  const info=selectedDdayInfo();
  if(!info) return '';
  const label=selectedDdayOffset(date);
  return `<span class="selectedDdayMarker ${esc(extraClass)}" title="${esc(info.e.title)} · ${esc(info.target)} 기준">${esc(label)}</span>`;
}
// Separate elapsed anniversaries from upcoming ones without modifying their records.
// A repeating anniversary is upcoming when it has a next occurrence; an expired
// repeating anniversary is kept in the elapsed tab at its last occurrence.
function ddayDisplayEntries(today=ds(new Date())){
  return state.events.filter(e=>e.kind==='anniversary').map(e=>{
    let target=String(e.date||'');
    if((e.repeat||'none')!=='none'){
      const next=nextOccurrenceFor(e,today,3653);
      if(next) target=next;
      else if(target<today){
        const past=generateOccurrenceStarts(e,e.date,today).map(ds).filter(d=>d<today);
        target=past.length ? past[past.length-1] : target;
      }
    }
    if(!/^\d{4}-\d{2}-\d{2}$/.test(target)) return null;
    return {e,target,diff:diffDays(today,target)};
  }).filter(Boolean);
}
function renderDdays(){
  const today=ds(new Date());
  const selectedId=String(state.settings?.selectedDdayId||'');
  const entries=ddayDisplayEntries(today);
  const upcoming=entries.filter(x=>x.diff>=0).sort((a,b)=>(a.diff-b.diff)||a.e.title.localeCompare(b.e.title,'ko'));
  const elapsed=entries.filter(x=>x.diff<0).sort((a,b)=>(b.diff-a.diff)||a.e.title.localeCompare(b.e.title,'ko'));
  const active=ddayActiveTab==='elapsed'?'elapsed':'upcoming';
  const rows=active==='elapsed'?elapsed:upcoming;
  const tabs=`<div class="ddayTabs" role="group" aria-label="D-Day 목록 구분"><button type="button" class="ddayTab ${active==='upcoming'?'on':''}" data-dday-tab="upcoming" aria-pressed="${active==='upcoming'}" aria-label="다가올 D-Day ${upcoming.length}건">다가올 <span>${upcoming.length}</span></button><button type="button" class="ddayTab ${active==='elapsed'?'on':''}" data-dday-tab="elapsed" aria-pressed="${active==='elapsed'}" aria-label="지난 D-Day ${elapsed.length}건">지난 <span>${elapsed.length}</span></button></div>`;
  const list=rows.map(({e,target,diff})=>{
    const selected=e.id===selectedId;
    const ddayText=diff===0?'D-Day':diff>0?`D-${diff}`:`D+${Math.abs(diff)}`;
    return `<div class="ddayRow ${selected?'selectedDday':''}" data-eid="${esc(e.id)}" role="button" tabindex="0" title="클릭: 달력 D-Day 기준 ${selected?'해제':'선택'}"><div class="ddayInfo">${esc(anniversaryDisplayTitle(e,target))}<small>${target}</small>${selected?'<em class="ddaySelectedTag">기준</em>':''}</div><div class="ddayActions"><b>${ddayText}</b><button type="button" class="ddayEditBtn" data-dday-edit="${esc(e.id)}" title="D-Day 수정" aria-label="D-Day 수정">✎</button></div></div>`;
  }).join('')||`<div class="empty">${active==='elapsed'?'지난 D-Day가 없습니다.':'다가올 D-Day가 없습니다.'}</div>`;
  $('#ddayList').innerHTML=tabs+`<div class="ddayEntries">${list}</div>`;
  $$('#ddayList [data-dday-tab]').forEach(btn=>btn.onclick=()=>{
    if(ddayActiveTab===btn.dataset.ddayTab) return;
    ddayActiveTab=btn.dataset.ddayTab;
    renderDdays(); // Viewing a tab does not alter or save the calendar.
  });
  $$('#ddayList .ddayRow').forEach(x=>{
    const toggle=()=>{
      const id=x.dataset.eid||'';
      state.settings.selectedDdayId=state.settings.selectedDdayId===id?'':id;
      save();
    };
    x.onclick=e=>{ if(e.target.closest('.ddayEditBtn')) return; toggle(); };
    x.onkeydown=e=>{ if((e.key==='Enter'||e.key===' ') && !e.target.closest('.ddayEditBtn')){ e.preventDefault(); toggle(); } };
  });
  $$('#ddayList .ddayEditBtn').forEach(btn=>btn.onclick=e=>{ e.preventDefault(); e.stopPropagation(); openEvent(null,btn.dataset.ddayEdit); });
}

function diaryEntries(){
  return Object.entries(state.diary||{})
    .filter(([date,d])=>/^\d{4}-\d{2}-\d{2}$/.test(date) && String(d?.text||'').trim())
    .map(([date,d])=>({date,text:String(d.text||'').trim(),updatedAt:String(d.updatedAt||'')}))
    .sort((a,b)=>b.date.localeCompare(a.date));
}
function diaryPreview(text,max=90){
  const preview=String(text||'').replace(/\s+/g,' ').trim();
  return preview.length>max?preview.slice(0,max)+'…':preview;
}
function renderDiaryArchive(){
  const filter=$('#diaryMonthFilter'), box=$('#diaryArchiveList');
  if(!filter || !box) return;
  const entries=diaryEntries();

  const monthCounts=new Map();
  entries.forEach(x=>{ const m=x.date.slice(0,7); monthCounts.set(m,(monthCounts.get(m)||0)+1); });
  const months=[...monthCounts.keys()].sort((a,b)=>b.localeCompare(a));
  if(selectedDiaryMonth!=='all' && !monthCounts.has(selectedDiaryMonth)) selectedDiaryMonth='all';
  filter.innerHTML=`<option value="all">전체 (${entries.length})</option>`+months.map(m=>{
    const [y,mo]=m.split('-');
    return `<option value="${esc(m)}">${Number(y)}년 ${Number(mo)}월 (${monthCounts.get(m)})</option>`;
  }).join('');
  filter.value=selectedDiaryMonth;
  filter.onchange=()=>{ selectedDiaryMonth=filter.value||'all'; renderDiaryArchive(); };

  const visible=selectedDiaryMonth==='all'?entries:entries.filter(x=>x.date.startsWith(selectedDiaryMonth+'-'));
  box.innerHTML=visible.map(x=>{
    const d=parse(x.date);
    return `<button type="button" class="diaryArchiveRow" data-diary-archive="${esc(x.date)}" title="${esc(x.text)}"><b class="diaryArchiveDate">${d.getMonth()+1}.${d.getDate()}</b><small class="diaryArchivePreview">${esc(diaryPreview(x.text,54))}</small></button>`;
  }).join('') || `<div class="empty compactEmpty">${selectedDiaryMonth==='all'?'작성된 다이어리가 없습니다.':'이 달에 작성된 다이어리가 없습니다.'}</div>`;
  box.querySelectorAll('[data-diary-archive]').forEach(row=>{
    row.onclick=()=>openDiary(row.dataset.diaryArchive);
  });
  const openMain=$('#diaryOpenMain');
  if(openMain){
    openMain.onclick=e=>{
      e.preventDefault(); e.stopPropagation();
      if(selectedDiaryMonth!=='all'){
        const [y,m]=selectedDiaryMonth.split('-').map(Number);
        cursor=new Date(y,m-1,1);
      }else if(entries.length){
        const d=parse(entries[0].date); cursor=new Date(d.getFullYear(),d.getMonth(),1);
      }
      view='diary'; render();
    };
  }
}

function diaryMonthInfo(){
  const y=cursor.getFullYear(), m=cursor.getMonth(), first=new Date(y,m,1), s=startWeek(first);
  const monthDays=new Date(y,m+1,0).getDate(), mondayOffset=(first.getDay()+6)%7;
  const weekCount=Math.ceil((mondayOffset+monthDays)/7), total=weekCount*7;
  return {y,m,s,weekCount,total};
}
function bindDiaryMainActions(){
  $$('[data-diary-main-mode]').forEach(b=>b.onclick=()=>{ diaryMainMode=b.dataset.diaryMainMode; renderDiaryMain(); });
  $$('[data-diary-main-date]').forEach(x=>x.onclick=()=>openDiary(x.dataset.diaryMainDate));
}
function renderDiaryMain(){
  const {y,m,s,weekCount,total}=diaryMonthInfo();
  const entries=diaryEntries(), byDate=new Map(entries.map(x=>[x.date,x]));
  const monthPrefix=`${y}-${pad(m+1)}`;
  const monthEntries=entries.filter(x=>x.date.startsWith(monthPrefix+'-'));
  setRangeLabel(`다이어리 · ${y}년 ${m+1}월`,`다이어리 ${m+1}월`);
  $('#main').className='diaryMainView';
  const toolbar=`<div class="diaryMainToolbar"><div class="diaryMainHeading"><b>다이어리</b><small>${y}년 ${m+1}월 · ${monthEntries.length}일 작성</small></div><div class="diaryMainActions"><button type="button" data-diary-main-mode="calendar" class="${diaryMainMode==='calendar'?'on':''}">달력형</button><button type="button" data-diary-main-mode="list" class="${diaryMainMode==='list'?'on':''}">목록형</button></div></div>`;
  if(diaryMainMode==='list'){
    const rows=monthEntries.map(x=>{
      const d=parse(x.date), dow=['일','월','화','수','목','금','토'][d.getDay()];
      return `<button type="button" class="diaryWideListRow" data-diary-main-date="${esc(x.date)}" title="${esc(x.text)}"><span class="diaryWideDate"><b>${d.getMonth()+1}.${d.getDate()}</b><small>${dow}요일</small></span><span class="diaryWidePreview">${esc(diaryPreview(x.text,180))}</span><span class="diaryWideOpen">${diaryIconHtml(true)}</span></button>`;
    }).join('');
    $('#main').innerHTML=toolbar+`<div class="diaryWideList">${rows||'<div class="diaryMainEmpty">이 달에 작성된 다이어리가 없습니다.</div>'}</div>`;
  }else{
    const heads=['월','화','수','목','금','토','일'].map((x,i)=>`<div class="diaryCalendarWeekday ${i===5?'saturday':i===6?'sunday':''}">${x}</div>`).join('');
    const cells=[...Array(total)].map((_,i)=>{
      const d=add(s,i), key=ds(d), item=byDate.get(key), has=!!item, dow=d.getDay();
      const classes=[d.getMonth()!==m?'other':'',key===ds(new Date())?'today':'',dow===0?'sunday':'',dow===6?'saturday':'',has?'hasDiary':''].filter(Boolean).join(' ');
      return `<div class="diaryCalendarCell ${classes}" data-diary-main-date="${key}" title="${has?esc(item.text):'다이어리 작성'}"><div class="diaryCalendarCellHead"><b>${d.getDate()}</b><span class="diaryCalendarGlyph">${diaryIconHtml(has)}</span></div><div class="diaryCalendarCellPreview">${has?esc(diaryPreview(item.text,64)):'<span class="diaryEmptyHint">미작성</span>'}</div></div>`;
    }).join('');
    $('#main').style.setProperty('--diary-weeks',String(weekCount));
    $('#main').innerHTML=toolbar+`<div class="diaryCalendarGrid">${heads}${cells}</div>`;
  }
  bindDiaryMainActions();
}

function readDragPayload(dt){
  if(activeDrag) return activeDrag;
  try{
    const fixed=dt.getData('application/x-calendar-fixed'); if(fixed) return {type:'fixed',id:fixed};
    const flexible=dt.getData('application/x-calendar-flexible'); if(flexible) return {type:'flexible',id:flexible};
    const event=dt.getData('application/x-calendar-event'); if(event){ try{ const p=JSON.parse(event); if(p?.id) return {type:'event',id:p.id,occurrence:p.occurrence||'',day:p.day||'',calId:p.calId||'',lane:p.lane||''}; }catch(_e){ return {type:'event',id:event}; } }
    const plain=dt.getData('text/plain')||'';
    if(plain.startsWith('calendar-fixed:')) return {type:'fixed',id:plain.slice('calendar-fixed:'.length)};
    if(plain.startsWith('calendar-flexible:')) return {type:'flexible',id:plain.slice('calendar-flexible:'.length)};
    if(plain.startsWith('calendar-event:')){
      const parts=plain.slice('calendar-event:'.length).split(':');
      return {type:'event',id:parts[0]||'',occurrence:parts[1]||'',day:parts[2]||''};
    }
  }catch(_e){}
  return null;
}
function occurrenceKey(e){ return `${e.id}|${e._occurrenceStart||e.date}`; }
function eventOrderGroupKey(e){
  if(!e) return '';
  if(e.kind==='anniversary' || e.kind==='appointment') return 'common';
  if(isQuickLaneItem(e)) return 'quick';
  if(e.kind==='payment') return companyPaymentRoot(e)?`payment:${companyPaymentRoot(e).id}`:'payment';
  const root=topAncestor(e.calId);
  return `cal:${root?.id||e.calId||''}`;
}
let pendingRepeatOrder=null;
function reorderDropBefore(payload,targetItem){
  if(!payload?.id || !payload.day || !targetItem) return null;
  const day=targetItem.dataset.renderDate||'';
  if(!day || day!==payload.day) return null;
  const src=state.events.find(x=>x.id===payload.id), target=state.events.find(x=>x.id===targetItem.dataset.eid);
  if(!src||!target) return null;
  const sourceGroup=eventOrderGroupKey(src), targetGroup=eventOrderGroupKey(target);
  if(!sourceGroup || sourceGroup!==targetGroup) return null;

  // v1.67: 계산된 데이터 순서가 아니라 사용자가 현재 보고 있는 DOM 순서를 우선한다.
  // 위에 보이는 카드를 아래 카드로 끌면 무조건 '대상 뒤', 아래 카드를 위로 끌면 '대상 앞'.
  const occ=payload.occurrence||src.date;
  const candidates=[...document.querySelectorAll('.item')].filter(el=>
    el.dataset.eid===payload.id &&
    (el.dataset.occurrence||'')===String(occ) &&
    (el.dataset.renderDate||'')===day
  );
  const sourceItem=candidates.find(el=>el!==targetItem) || candidates[0];
  if(sourceItem && sourceItem!==targetItem){
    const pos=sourceItem.compareDocumentPosition(targetItem);
    if(pos & Node.DOCUMENT_POSITION_FOLLOWING) return false; // source가 위 -> target 뒤
    if(pos & Node.DOCUMENT_POSITION_PRECEDING) return true;  // source가 아래 -> target 앞
  }

  // DOM 판정이 불가능한 경우에만 데이터 순서로 보정한다.
  const map=buildOccurrenceMap(day,day,{calendarIds:focusedCalendarIds(),includePreparations:false});
  const list=[]; const seen=new Set();
  for(const e of (map[day]||[])){
    if(eventOrderGroupKey(e)!==sourceGroup) continue;
    const k=occurrenceKey(e); if(seen.has(k)) continue; seen.add(k); list.push(e);
  }
  const sourceKey=`${payload.id}|${occ}`;
  const targetKey=`${targetItem.dataset.eid}|${targetItem.dataset.occurrence||target.date}`;
  const from=list.findIndex(e=>occurrenceKey(e)===sourceKey), to=list.findIndex(e=>occurrenceKey(e)===targetKey);
  if(from<0||to<0||from===to) return null;
  return from>to;
}
function buildReorderContext(payload,targetItem,before=true){
  if(!payload?.id || !payload.day) return null;
  const day=targetItem.dataset.renderDate||'';
  if(!day || day!==payload.day) return null;
  const src=state.events.find(x=>x.id===payload.id), target=state.events.find(x=>x.id===targetItem.dataset.eid);
  if(!src||!target||src.id===target.id&&String(payload.occurrence||'')===String(targetItem.dataset.occurrence||'')) return null;
  const sourceGroup=eventOrderGroupKey(src), targetGroup=eventOrderGroupKey(target);
  if(!sourceGroup || sourceGroup!==targetGroup) return null;
  const map=buildOccurrenceMap(day,day,{calendarIds:focusedCalendarIds(),includePreparations:false});
  const list=[]; const seen=new Set();
  for(const e of (map[day]||[])){
    if(eventOrderGroupKey(e)!==sourceGroup) continue;
    const k=occurrenceKey(e); if(seen.has(k)) continue; seen.add(k); list.push(e);
  }
  const sourceKey=`${payload.id}|${payload.occurrence||src.date}`;
  const targetKey=`${targetItem.dataset.eid}|${targetItem.dataset.occurrence||target.date}`;
  const from=list.findIndex(e=>occurrenceKey(e)===sourceKey), to=list.findIndex(e=>occurrenceKey(e)===targetKey);
  if(from<0||to<0) return null;
  const [moved]=list.splice(from,1);
  let insertAt=list.findIndex(e=>occurrenceKey(e)===targetKey);
  if(insertAt<0) insertAt=list.length;
  if(!before) insertAt++;
  list.splice(Math.min(insertAt,list.length),0,moved);
  return {day,src,target,sourceGroup,list};
}
function buildReorderToEndContext(payload,day){
  if(!payload?.id || !day || payload.day!==day) return null;
  const src=state.events.find(x=>x.id===payload.id); if(!src) return null;
  const sourceGroup=eventOrderGroupKey(src); if(!sourceGroup) return null;
  const map=buildOccurrenceMap(day,day,{calendarIds:focusedCalendarIds(),includePreparations:false});
  const list=[]; const seen=new Set();
  for(const e of (map[day]||[])){
    if(eventOrderGroupKey(e)!==sourceGroup) continue;
    const k=occurrenceKey(e); if(seen.has(k)) continue; seen.add(k); list.push(e);
  }
  const sourceKey=`${payload.id}|${payload.occurrence||src.date}`;
  const from=list.findIndex(e=>occurrenceKey(e)===sourceKey);
  if(from<0 || from===list.length-1) return null;
  const [moved]=list.splice(from,1); list.push(moved);
  return {day,src,target:null,sourceGroup,list};
}
function commitReorderContext(ctx){
  if(!ctx) return false;
  if((ctx.src.repeat||'none')!=='none'){
    pendingRepeatOrder=ctx;
    $('#repeatOrderInfo').textContent=`${ctx.day} 순서 변경을 이 날짜에만 적용할지, 다른 반복 날짜에도 적용할지 선택하세요.`;
    openDialog($('#repeatOrderDlg'));
    return true;
  }
  return applyReorderContext(ctx,'day');
}
function applyReorderContext(ctx,scope='day'){
  if(!ctx) return false;
  ctx.list.forEach((occ,i)=>{
    const base=state.events.find(x=>x.id===occ.id); if(!base) return;
    base.orderByDate=(base.orderByDate&&typeof base.orderByDate==='object')?base.orderByDate:{};
    base.orderByDate[ctx.day]=(i+1)*10;
    if(scope==='series') base.repeatOrder=(i+1)*10;
  });
  save();
  return true;
}
function reorderOccurrenceInDay(payload,targetItem,before=true){
  return commitReorderContext(buildReorderContext(payload,targetItem,before));
}
$('#orderOccurrenceOnly').onclick=()=>{
  if(pendingRepeatOrder) applyReorderContext(pendingRepeatOrder,'day');
  pendingRepeatOrder=null; closeDialog($('#repeatOrderDlg'));
};
$('#orderSeries').onclick=()=>{
  if(pendingRepeatOrder) applyReorderContext(pendingRepeatOrder,'series');
  pendingRepeatOrder=null; closeDialog($('#repeatOrderDlg'));
};
$('#cancelRepeatOrder').onclick=()=>{ pendingRepeatOrder=null; closeDialog($('#repeatOrderDlg')); render(); };


let eventPopoverState={id:'',occ:''};

let activePrepPlanId='';
let activePrepPlanDate='';
function openPreparationPlan(id,focusDate=''){
  const e=state.events.find(x=>x.id===id && x.prepEnabled); if(!e) return;
  if(activePrepPlanId!==id) activePrepPlanDate='';
  activePrepPlanId=id;
  if(focusDate) activePrepPlanDate=String(focusDate);
  const entries=preparationEntries(e);
  $('#prepPlanTitle').textContent=e.title;
  const prepProgress=preparationProgress(e);
  const prepComplete=preparationComplete(e,prepProgress);
  const prepClosed=preparationClosed(e,prepProgress);
  const prepDlg=$('#prepPlanDlg'), completeBadge=$('#prepPlanCompleteBadge');
  prepDlg?.classList.toggle('complete',prepClosed);
  if(completeBadge){completeBadge.classList.toggle('hidden',!prepClosed);completeBadge.textContent=prepComplete?'✓ 완료':'마감 처리';}
  $('#prepPlanSummary').textContent=`${preparationSummary(e)}${prepProgress.total?` · 완료 ${prepProgress.done}/${prepProgress.total}`:''}`;
  const memo=$('#prepPlanGeneralMemo');
  memo.textContent=''; memo.classList.add('hidden');
  const rows=entries.map(entry=>{
    const note=String(entry.text||'').trim(), done=preparationEntryDone(e,entry.key), missed=preparationEntryMissed(e,entry.key);
    const rule=entry.ruleLabel&&entry.type!=='auto'?`<small class="prepPlanRule">${esc(entry.ruleLabel)}${entry.moved?' · 이동':''}</small>`:(entry.moved?`<small class="prepPlanRule">이동</small>`:'');
    const focused=activePrepPlanDate&&entry.date===activePrepPlanDate;
    return `<div class="prepPlanRow ${done?'done':''} ${missed?'missed':''} ${focused?'focused':''}"><div class="prepPlanStatus"><button type="button" class="prepPlanCheck" data-prep-plan-check="${esc(entry.key)}" title="${done?'완료 해제':missed?'못함 해제 후 완료 선택 가능':'완료 처리'}" ${missed?'disabled aria-disabled="true"':''}>${done?'☑':'☐'}</button><button type="button" class="prepPlanMissed ${missed?'on':''}" data-prep-plan-missed="${esc(entry.key)}" title="${missed?'못함 해제':done?'완료 해제 후 못함 선택 가능':'못함 처리'}" ${done?'disabled aria-disabled="true"':''}>${missed?'☑':'☐'}</button></div><div class="prepPlanDate">${esc(preparationDateLabel(entry.date))}${focused?'<span class="prepPlanSelectedBadge">선택한 날짜</span>':''}<small>${esc(entry.date)}</small>${rule}</div><div class="prepPlanText ${note?'':'muted'}">${esc(note||'계획 미입력')}</div></div>`;
  });
  if(!rows.length) rows.push(`<div class="prepPlanRow"><span class="prepPlanCheckSpacer"></span><div class="prepPlanDate">준비일정</div><div class="prepPlanText muted">등록된 준비 일정이 없습니다.</div></div>`);
  const deadline=e.prepDeadline||e.date, deadlineFocused=activePrepPlanDate&&deadline===activePrepPlanDate;
  const deadlineMemo=String(e.memo||'').trim();
  rows.push(`<div class="prepPlanRow deadline ${prepClosed?'done completeDeadline':''} ${deadlineFocused?'focused':''}"><span class="prepPlanCheckSpacer">${prepComplete?'✓':''}</span><div class="prepPlanDate">마감일<small>${esc(deadline)}</small></div><div class="prepPlanText"><b>${esc(e.title)}</b>${e.place?`<br>${esc(e.place)}`:''}${deadlineMemo?`<div class="prepDeadlineMemo"><span>메모</span>${esc(deadlineMemo)}</div>`:''}</div></div>`);
  $('#prepPlanList').innerHTML=rows.join('');
  $('#prepPlanList').onclick=ev=>{
    const doneBtn=ev.target.closest('[data-prep-plan-check]');
    if(doneBtn){ ev.preventDefault(); ev.stopPropagation(); if(doneBtn.disabled) return; togglePreparationDone(e.id,doneBtn.dataset.prepPlanCheck||''); return; }
    const missedBtn=ev.target.closest('[data-prep-plan-missed]');
    if(missedBtn){ ev.preventDefault(); ev.stopPropagation(); if(missedBtn.disabled) return; togglePreparationMissed(e.id,missedBtn.dataset.prepPlanMissed||''); }
  };
  openDialog($('#prepPlanDlg'));
  // 선택한 날짜가 목록 아래에 있어도 팝업 안에서 바로 보이도록 이동한다.
  if(activePrepPlanDate){
    requestAnimationFrame(()=>{
      const dlg=$('#prepPlanDlg');
      const form=dlg?.querySelector('form');
      const target=dlg?.querySelector('.prepPlanRow.focused');
      if(!dlg?.open || !form || !target) return;
      const containerRect=form.getBoundingClientRect();
      const targetRect=target.getBoundingClientRect();
      const position=form.scrollTop+targetRect.top-containerRect.top;
      form.scrollTop=Math.max(0,position-Math.max(16,(form.clientHeight-target.offsetHeight)/2));
    });
  }
}
$('#closePrepPlan').onclick=()=>closeDialog($('#prepPlanDlg'));
$('#closePrepPlanBottom').onclick=()=>closeDialog($('#prepPlanDlg'));
$('#editPrepPlan').onclick=()=>{ const id=activePrepPlanId; closeDialog($('#prepPlanDlg')); if(id) openEvent(null,id); };

function closeEventPopover(){
  const p=$('#eventPopover'); if(p) p.classList.add('hidden');
  eventPopoverState={id:'',occ:''};
}
function eventKindLabel(e){
  return {event:'일정',appointment:'예약 · 약속',todo:'Quick',habit:'습관/루틴',anniversary:'D-Day · 기념일',payment:'납부일정'}[e?.kind]||'일정';
}
function positionEventPopover(anchor){
  const pop=$('#eventPopover'); if(!pop||!anchor) return;
  pop.classList.remove('hidden');
  const ar=anchor.getBoundingClientRect(), pr=pop.getBoundingClientRect();
  const pad=8;
  let left=Math.min(window.innerWidth-pr.width-pad,Math.max(pad,ar.left));
  let top=ar.bottom+6;
  if(top+pr.height>window.innerHeight-pad) top=Math.max(pad,ar.top-pr.height-6);
  pop.style.left=`${left}px`; pop.style.top=`${top}px`;
}
function openEventPopover(anchor,id,occ){
  const base=state.events.find(x=>x.id===id); if(!base) return;
  const occurrence=occ||base.date;
  const e={...base,_occurrenceStart:occurrence,_renderDate:anchor?.dataset?.renderDate||occurrence};
  eventPopoverState={id,occ:occurrence};
  $('#eventPopoverTitle').textContent=anniversaryDisplayTitle(e,occurrence);
  $('#eventPopoverKind').textContent=eventKindLabel(base);
  const meta=[];
  meta.push(occurrence);
  if(!base.allDay && base.start) meta.push(base.start+(base.end?`–${base.end}`:''));
  if(base.kind==='payment'){
    if(Number(base.paymentAmount)>0) meta.push(`₩${Number(base.paymentAmount).toLocaleString('ko-KR')}`);
    if(base.paymentMethod) meta.push(base.paymentMethod);
  }else if(base.noDuration) meta.push('소요시간 미체크');
  else if(duration(base)>0) meta.push(fmtH(duration(base)));
  meta.push(base.sourceType==='purchase'?'구매목록':calendarPath(base.calId));
  if((base.repeat||'none')!=='none') meta.push(repeatRuleLabel(base));
  $('#eventPopoverMeta').textContent=meta.filter(Boolean).join(' · ');
  const details=$('#eventPopoverDetails');
  const placeRow=$('#eventPopoverPlace'), memoRow=$('#eventPopoverMemo');
  const placeText=String(base.place||'').trim(), memoText=String(base.memo||'').trim();
  if(placeRow){ placeRow.classList.toggle('hidden',!placeText); const span=placeRow.querySelector('span'); if(span) span.textContent=placeText; }
  if(memoRow){ memoRow.classList.toggle('hidden',!memoText); const span=memoRow.querySelector('span'); if(span) span.textContent=memoText; }
  const photosRow=$('#eventPopoverPhotos');
  const photoCount=normalizeEventPhotos(base.photoAttachments).length;
  if(photosRow){
    photosRow.classList.toggle('hidden',!photoCount);
    const button=$('#eventPopoverPhotosOpen');
    if(button) button.textContent=`사진 ${photoCount}장 보기`;
  }
  if(details) details.classList.toggle('hidden',!(placeText||memoText||photoCount));
  const planBtn=$('#eventPopoverPlan'); if(planBtn) planBtn.classList.toggle('hidden',!base.prepEnabled);
  const doneWrap=$('#eventPopoverDoneWrap'), done=$('#eventPopoverDone'), doneText=$('#eventPopoverDoneText');
  const canComplete=true;
  doneWrap.classList.toggle('hidden',false);
  done.checked=!!isDone(e); doneText.textContent=base.kind==='payment'?'납부완료':'완료';
  done.disabled=false;
  const delivery=$('#eventPopoverDeliveryWrap');
  if(delivery){delivery.classList.toggle('hidden',!isTwoStagePayment(base));$('#eventPopoverDelivery').checked=isPaymentDelivered(e,occurrence);}
  const skipBtn=$('#eventPopoverSkip');
  skipBtn?.classList.toggle('hidden',!canSkipEvent(base));
  refreshSkipButton(skipBtn,isSkipped(e));
  positionEventPopover(anchor);
}
$('#eventPopoverClose').onclick=closeEventPopover;
$('#eventPopoverSkip').onclick=()=>{
  const {id,occ}=eventPopoverState;
  if(!id)return;
  closeEventPopover();toggleSkip(id,occ);
};
$('#eventPopoverPhotosOpen').onclick=()=>{
  const {id,occ}=eventPopoverState;if(!id)return;
  closeEventPopover();openEvent(occ,id);
  requestAnimationFrame(()=>$('#eventPhotoSection')?.scrollIntoView({block:'nearest',behavior:'smooth'}));
};
$('#eventPopoverEdit').onclick=()=>{
  const {id,occ}=eventPopoverState; if(!id) return;
  closeEventPopover(); openEvent(occ,id);
};
$('#eventPopoverPlan').onclick=()=>{ const {id,occ}=eventPopoverState; if(!id) return; closeEventPopover(); openPreparationPlan(id,occ||''); };
$('#eventPopoverDelivery').onchange=()=>{
  const {id,occ}=eventPopoverState;const ev=state.events.find(x=>x.id===id);
  if(!isTwoStagePayment(ev))return;
  togglePaymentDelivered(id,occ||ev.date);closeEventPopover();
};
$('#eventPopoverDone').onchange=()=>{
  const {id,occ}=eventPopoverState; if(!id) return;
  const ev=state.events.find(x=>x.id===id); if(!ev) return;
  const current=isDone({...ev,_occurrenceStart:occ||ev.date});
  const want=!!$('#eventPopoverDone').checked;
  if(current!==want) toggleDone(id,occ||ev.date);
  closeEventPopover();
};
document.addEventListener('pointerdown',e=>{
  const pop=$('#eventPopover'); if(!pop || pop.classList.contains('hidden')) return;
  if(pop.contains(e.target) || e.target.closest?.('.item')) return;
  closeEventPopover();
});
window.addEventListener('resize',closeEventPopover);
window.addEventListener('resize',scheduleMultiWeekCellFit,{passive:true});
let weekdayResizeRefresh=0;
window.addEventListener('resize',()=>{ clearTimeout(weekdayResizeRefresh); weekdayResizeRefresh=setTimeout(()=>{ applyWeekdayWidths(); scheduleMultiWeekCellFit(); },60); },{passive:true});
const mobileBreakpoint=window.matchMedia('(max-width: 760px)');
mobileBreakpoint.addEventListener?.('change',()=>render());
document.addEventListener('scroll',e=>{ if(!$('#eventPopover')?.classList.contains('hidden') && !$('#eventPopover')?.contains(e.target)) closeEventPopover(); },true);

let multiWeekDragScrollFrame=0;
let multiWeekDragScrollSpeed=0;
function stopMultiWeekDragScroll(){
  multiWeekDragScrollSpeed=0;
  if(multiWeekDragScrollFrame){ cancelAnimationFrame(multiWeekDragScrollFrame); multiWeekDragScrollFrame=0; }
}
function runMultiWeekDragScroll(){
  if(!multiWeekDragScrollSpeed){ multiWeekDragScrollFrame=0; return; }
  const main=$('#main');
  if(!main || !main.classList.contains('multiLaneView')){ stopMultiWeekDragScroll(); return; }
  const before=main.scrollTop;
  main.scrollTop+=multiWeekDragScrollSpeed;
  // 끝까지 도달했으면 불필요한 반복을 멈춥니다.
  if(main.scrollTop===before) multiWeekDragScrollSpeed=0;
  multiWeekDragScrollFrame=multiWeekDragScrollSpeed?requestAnimationFrame(runMultiWeekDragScroll):0;
}
function updateMultiWeekDragScroll(clientY){
  const main=$('#main');
  if(!main || !main.classList.contains('multiLaneView')) return stopMultiWeekDragScroll();
  const rect=main.getBoundingClientRect();
  const edge=Math.max(72,Math.min(150,rect.height*.22));
  let speed=0;
  if(clientY<rect.top+edge){
    const ratio=Math.max(0,Math.min(1,(rect.top+edge-clientY)/edge));
    speed=-(4+Math.round(18*ratio));
  }else if(clientY>rect.bottom-edge){
    const ratio=Math.max(0,Math.min(1,(clientY-(rect.bottom-edge))/edge));
    speed=4+Math.round(18*ratio);
  }
  multiWeekDragScrollSpeed=speed;
  if(speed && !multiWeekDragScrollFrame) multiWeekDragScrollFrame=requestAnimationFrame(runMultiWeekDragScroll);
  if(!speed) stopMultiWeekDragScroll();
}
function bindMultiWeekDragAssist(){
  const main=$('#main'); if(!main || !main.classList.contains('multiLaneView')) return;
  // 2주/3주 화면은 세로로 길기 때문에 카드를 잡은 채 화면 가장자리로 가면 자동 스크롤합니다.
  main.ondragover=e=>{
    const payload=activeDrag||readDragPayload(e.dataTransfer);
    if(payload?.type==='event') updateMultiWeekDragScroll(e.clientY);
  };
  main.ondragleave=e=>{
    const r=main.getBoundingClientRect();
    if(e.clientY<r.top-8 || e.clientY>r.bottom+8 || e.clientX<r.left-8 || e.clientX>r.right+8) stopMultiWeekDragScroll();
  };
  main.ondrop=()=>stopMultiWeekDragScroll();
}

function bindItems(){
  $$('.item').forEach(item=>{
    item.onclick=e=>{
      const id=item.dataset.eid, occ=item.dataset.occurrence;
      if(item.dataset.purchaseDue==='1' && item.dataset.purchaseId){
        e.preventDefault(); e.stopPropagation();
        if($('#dayListDlg')?.open) closeDialog($('#dayListDlg'));
        openPurchase(item.dataset.purchaseId);
        return;
      }
      const sub=e.target.closest('[data-action="subtask"]');
      if(sub){ e.stopPropagation(); toggleSubtask(id,occ,sub.dataset.subtaskId); return; }
      if(e.target.closest('[data-action="importance"]')){ e.stopPropagation(); toggleImportant(id); return; }
      if(e.target.closest('[data-action="prep-toggle"]')){ e.stopPropagation(); togglePreparationDone(id,item.dataset.prepKey||''); return; }
      if(e.target.closest('[data-action="toggle"]')){ e.stopPropagation(); if($('#dayListDlg')?.open) closeDialog($('#dayListDlg')); toggleDone(id,occ); return; }
      if(e.target.closest('[data-action="checklist-toggle"]')){
        e.stopPropagation();
        const base=state.events.find(x=>x.id===id); if(!base) return;
        const key=`${id}|${occ||base.date}`;
        expandedChecklistKeys.has(key)?expandedChecklistKeys.delete(key):expandedChecklistKeys.add(key);
        render();
        return;
      }
      e.stopPropagation();
      if($('#dayListDlg')?.open) closeDialog($('#dayListDlg'));
      const baseEvent=state.events.find(x=>x.id===id);
      if(baseEvent?.prepEnabled){ openPreparationPlan(id,item.dataset.renderDate||occ||''); return; }
      openEventPopover(item,id,occ);
    };
    if(item.draggable){
      item.ondragstart=e=>{
        const payload={type:'event',id:item.dataset.eid,occurrence:item.dataset.occurrence,day:item.dataset.renderDate||'',calId:item.dataset.calId||'',lane:item.dataset.lane||'',prepKey:item.dataset.prepKey||'',prepSourceDate:item.dataset.prepSourceDate||'',prepType:item.dataset.prepType||'',prepRuleId:item.dataset.prepRuleId||''};
        activeDrag=payload;
        item.classList.add('dragging');
        document.body.classList.add('calendarEventDragging');
        e.dataTransfer.effectAllowed='move';
        try{ e.dataTransfer.setData('application/x-calendar-event',JSON.stringify(payload)); }catch(_e){}
        e.dataTransfer.setData('text/plain',`calendar-event:${payload.id}:${payload.occurrence||''}:${payload.day||''}`);
      };
      item.ondragover=e=>{
        const payload=activeDrag||readDragPayload(e.dataTransfer);
        if(payload?.prepKey) return;
        const sameDay=payload?.type==='event' && payload.day && payload.day===item.dataset.renderDate;
        const srcEvent=payload?.id?state.events.find(x=>x.id===payload.id):null;
        const targetEvent=state.events.find(x=>x.id===item.dataset.eid);
        const sameGroup=sameDay && !!srcEvent && !!targetEvent && eventOrderGroupKey(srcEvent)===eventOrderGroupKey(targetEvent);
        if(!sameGroup) return;
        e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect='move';
        const before=reorderDropBefore(payload,item);
        if(before===null) return;
        item.classList.toggle('orderDropBefore',before); item.classList.toggle('orderDropAfter',!before);
      };
      item.ondragleave=()=>item.classList.remove('orderDropBefore','orderDropAfter');
      item.ondrop=e=>{
        const payload=activeDrag||readDragPayload(e.dataTransfer);
        if(payload?.prepKey) return;
        const sameDay=payload?.type==='event' && payload.day && payload.day===item.dataset.renderDate;
        const srcEvent=payload?.id?state.events.find(x=>x.id===payload.id):null;
        const targetEvent=state.events.find(x=>x.id===item.dataset.eid);
        const sameGroup=sameDay && !!srcEvent && !!targetEvent && eventOrderGroupKey(srcEvent)===eventOrderGroupKey(targetEvent);
        item.classList.remove('orderDropBefore','orderDropAfter');
        if(!sameGroup) return;
        e.preventDefault(); e.stopPropagation();
        const before=reorderDropBefore(payload,item);
        if(before===null) return;
        reorderOccurrenceInDay(payload,item,before); activeDrag=null;
      };
      item.ondragend=()=>{ activeDrag=null; stopMultiWeekDragScroll(); document.body.classList.remove('calendarEventDragging'); item.classList.remove('dragging','orderDropBefore','orderDropAfter'); $$('.dropReady').forEach(el=>el.classList.remove('dropReady')); $$('.orderDropBefore,.orderDropAfter').forEach(el=>el.classList.remove('orderDropBefore','orderDropAfter')); };
    }
  });
  $$('[data-dropdate]').forEach(x=>{
    x.ondragenter=e=>{ e.preventDefault(); x.classList.add('dropReady'); };
    x.ondragover=e=>{
      e.preventDefault();
      const payload=activeDrag||readDragPayload(e.dataTransfer);
      if(payload?.type==='event') updateMultiWeekDragScroll(e.clientY);
      e.dataTransfer.dropEffect=(payload?.type==='fixed'||payload?.type==='flexible')?'copy':'move';
      x.classList.add('dropReady');
    };
    x.ondragleave=e=>{ if(!x.contains(e.relatedTarget)) x.classList.remove('dropReady'); };
    x.ondrop=async e=>{
      e.preventDefault(); e.stopPropagation(); x.classList.remove('dropReady');
      const payload=activeDrag||readDragPayload(e.dataTransfer); activeDrag=null; stopMultiWeekDragScroll(); document.body.classList.remove('calendarEventDragging');
      if(!payload) return;
      if(payload.type==='memoTask'){
        const row=workMemoTasks(payload.sourceDate).find(r=>r.key===payload.key&&r.kind===payload.kind);
        if(row)workMemoMoveRow(row,x.dataset.dropdate);
        return;
      }
      if(payload.type==='fixed'){
        const f=state.fixed.find(z=>z.id===payload.id);
        if(f){
          const targetDate=x.dataset.dropdate;
          const past=pendingPreviousManualPlacements(f.id,targetDate);
          const mergeCandidates=await promptManualMerge(f,targetDate,past);
          if(mergeCandidates===null)return; // 사용자가 취소한 배정은 생성하지 않습니다.
          // 사용자가 팝업을 열어둔 사이 다른 기기 데이터가 적용된 경우에도 중복 배정을 방지합니다.
          if(manualPlacementEvents(f.id).some(e=>!e.mergedIntoId&&manualPlacementMonth(e)===targetDate.slice(0,7))){
            alert('이 달의 업무가 이미 배정되어 있어요. 목록을 다시 확인해 주세요.');return;
          }
          const placed={id:uid(),title:f.name,calId:f.calId,date:targetDate,endDate:targetDate,allDay:true,start:'',end:'',hours:f.hours,noDuration:!!f.noDuration,kind:'event',place:'',repeat:'none',repeatRule:null,memo:f.memo||'',fixedId:f.id,fixedPlacementMonth:targetDate.slice(0,7),fixedAssignedDate:targetDate,important:!!f.important,done:false,doneDates:[],checklist:structuredClone(f.checklist||[]),checklistDoneByDate:{},orderByDate:{}};
          state.events.push(placed);
          attachManualMerge(placed,mergeCandidates);
          save();
        }
        return;
      }
      if(payload.type==='flexible'){
        const f=(state.flexible||[]).find(z=>z.id===payload.id);
        if(f){
          state.events.push({id:uid(),title:f.name,calId:f.calId,date:x.dataset.dropdate,endDate:x.dataset.dropdate,allDay:true,start:'',end:'',hours:f.hours,noDuration:!!f.noDuration,kind:'event',place:'',repeat:'none',repeatRule:null,memo:f.memo||'',flexibleId:f.id,important:!!f.important,done:false,doneDates:[],checklist:structuredClone(f.checklist||[]),checklistDoneByDate:{},orderByDate:{}});
          save();
        }
        return;
      }
      if(payload.type==='event' && payload.id){
        const dropDay=x.dataset.dropdate;
        if(payload.prepKey){ movePreparationEntry(payload.id,payload.prepKey,dropDay,payload.prepSourceDate||'',payload.prepType||'',payload.prepRuleId||''); return; }
        // 같은 날짜의 빈 공간/카드 아래쪽에 놓으면 해당 구역의 맨 아래로 보낸다.
        // 카드 자체에 놓은 경우에는 위의 item.ondrop이 먼저 처리한다.
        if(payload.day && payload.day===dropDay){
          const ctx=buildReorderToEndContext(payload,dropDay);
          if(ctx){ commitReorderContext(ctx); return; }
          return;
        }
        moveEventToDate(payload.id,dropDay,payload.occurrence||'',payload.day||'');
      }
    };
  });
  $$('[data-daycal-toggle]').forEach(b=>b.onclick=e=>{
    e.preventDefault(); e.stopPropagation();
    toggleDayCalCollapsed(b.dataset.date,b.dataset.calId);
  });
  $$('[data-more-date]').forEach(b=>b.onclick=e=>{e.stopPropagation();openDayList(b.dataset.moreDate);});
  $$('.diaryBtn').forEach(b=>b.onclick=e=>{e.stopPropagation();openDiary(b.dataset.diarydate);});
}
let pendingRepeatMove=null;
function shiftedDateString(date,delta){ return ds(add(parse(date),delta)); }
function shiftedDateArray(arr,delta,predicate=()=>true){
  return (Array.isArray(arr)?arr:[]).filter(predicate).map(d=>shiftedDateString(String(d),delta));
}
function shiftedDateMap(obj,delta,predicate=()=>true){
  const out={};
  for(const [k,v] of Object.entries((obj&&typeof obj==='object')?obj:{})) if(predicate(k)) out[shiftedDateString(k,delta)]=structuredClone(v);
  return out;
}
function shiftRepeatRuleForAnchor(e,oldAnchor,newAnchor){
  const r=normalizedRule(e), delta=diffDays(oldAnchor,newAnchor), nd=parse(newAnchor);
  if(r.endType==='date' && r.until) r.until=shiftedDateString(r.until,delta);
  if(e.repeat==='weekly'){
    r.weekdays=[...new Set((r.weekdays||[]).map(w=>(Number(w)+delta%7+7)%7))].sort((a,b)=>((a+6)%7)-((b+6)%7));
  }else if(e.repeat==='monthly'){
    if(r.monthlyMode==='date') r.monthDay=nd.getDate();
    else if(r.monthlyMode==='monthEnd'){
      const isMonthEnd=nd.getDate()===daysInMonth(nd.getFullYear(),nd.getMonth());
      if(!isMonthEnd){ r.monthlyMode='date'; r.monthDay=nd.getDate(); }
    }else if(r.monthlyMode==='nthWeekday'){
      r.weekday=nd.getDay(); r.nth=Math.floor((nd.getDate()-1)/7)+1;
    }else if(r.monthlyMode==='lastWeekday'){
      const last=lastWeekday(nd.getFullYear(),nd.getMonth(),nd.getDay());
      if(ds(last)===newAnchor) r.weekday=nd.getDay();
      else { r.monthlyMode='date'; r.monthDay=nd.getDate(); }
    }
  }else if(e.repeat==='yearly'){
    if(r.yearlyCalendar==='lunar'){
      const lp=lunarPartsFromSolar(nd);
      if(lp){ r.lunarMonth=lp.month; r.lunarDay=lp.day; r.lunarLeap=!!lp.leap; }
    }else{
      r.yearlyMonth=nd.getMonth()+1; r.yearlyDay=nd.getDate();
    }
  }
  return r;
}
function moveRecurringOccurrenceOnly(e,newDate,occ){
  const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
  e.excludedDates=Array.isArray(e.excludedDates)?e.excludedDates:[];
  if(!e.excludedDates.includes(occ)) e.excludedDates.push(occ);
  const wasDone=(e.doneDates||[]).includes(occ);
  const wasSkipped=(e.skipDates||[]).includes(occ);
  const wasDelivered=isPaymentDelivered(e,occ);
  const movedChecklistDone=Array.isArray(e.checklistDoneByDate?.[occ])?[...e.checklistDoneByDate[occ]]:[];
  // Preserve the original work-board group when splitting a recurring occurrence.
  // Without this, a monthly payment moved one day earlier becomes repeat='none'
  // and is incorrectly rendered as an extra task.
  const sourceGroup=workMemoGroup(e);
  const detached={...structuredClone(e),id:uid(),date:newDate,endDate:ds(add(parse(newDate),span)),repeat:'none',repeatRule:null,excludedDates:[],done:wasDone,doneDates:[],paymentDelivered:wasDelivered,paymentDeliveredDates:[],skipDates:wasSkipped?[newDate]:[],checklistDoneByDate:movedChecklistDone.length?{[newDate]:movedChecklistDone}:{},orderByDate:{},repeatOrder:0,fixedId:null,detachedFromRepeatId:e.id,detachedOccurrence:occ,
    memoCategory:sourceGroup,memoEnabled:sourceGroup!=='off'};
  if(e.checklistDoneByDate?.[occ]) delete e.checklistDoneByDate[occ];
  clearSkipped(e,occ);
  e.doneDates=(e.doneDates||[]).filter(d=>d!==occ);
  e.paymentDeliveredDates=(e.paymentDeliveredDates||[]).filter(d=>d!==occ);
  detached.carryoverHistory=[];
  state.events.push(detached);
}
function moveRecurringFuture(e,newDate,occ){
  const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
  const delta=diffDays(occ,newDate);
  const oldRule=normalizedRule(e);
  const future={...structuredClone(e),id:uid(),date:newDate,endDate:ds(add(parse(newDate),span))};
  future.repeatRule=shiftRepeatRuleForAnchor(e,occ,newDate);
  // 종료 횟수형은 이미 지나간 발생 횟수를 제외한 남은 횟수만 새 시리즈로 넘깁니다.
  if(oldRule.endType==='count'){
    const prevEnd=ds(add(parse(occ),-1));
    const beforeCount=generateOccurrenceStarts(e,e.date,prevEnd).length;
    future.repeatRule.endType='count';
    future.repeatRule.count=Math.max(1,Number(oldRule.count||1)-beforeCount);
  }
  future.excludedDates=shiftedDateArray(e.excludedDates,delta,d=>String(d)>=occ);
  future.doneDates=shiftedDateArray(e.doneDates,delta,d=>String(d)>=occ);
  future.paymentDeliveredDates=shiftedDateArray(e.paymentDeliveredDates,delta,d=>String(d)>=occ);
  future.skipDates=shiftedDateArray(e.skipDates,delta,d=>String(d)>=occ);
  future.checklistDoneByDate=shiftedDateMap(e.checklistDoneByDate,delta,d=>String(d)>=occ);
  future.orderByDate=shiftedDateMap(e.orderByDate,delta,d=>String(d)>=occ);
  future.detachedFromRepeatId=''; future.detachedOccurrence='';

  if(occ<=e.date){
    future.id=e.id;
    Object.keys(e).forEach(k=>delete e[k]); Object.assign(e,future);
  }else{
    const pastRule=normalizedRule(e);
    pastRule.endType='date'; pastRule.until=ds(add(parse(occ),-1));
    e.repeatRule=pastRule;
    e.excludedDates=(e.excludedDates||[]).filter(d=>String(d)<occ);
    e.doneDates=(e.doneDates||[]).filter(d=>String(d)<occ);
    e.paymentDeliveredDates=(e.paymentDeliveredDates||[]).filter(d=>String(d)<occ);
    e.skipDates=(e.skipDates||[]).filter(d=>String(d)<occ);
    e.checklistDoneByDate=Object.fromEntries(Object.entries(e.checklistDoneByDate||{}).filter(([k])=>k<occ));
    e.orderByDate=Object.fromEntries(Object.entries(e.orderByDate||{}).filter(([k])=>k<occ));
    state.events.push(future);
  }
}
function moveRecurringWholeSeries(e,newDate,occ){
  const delta=diffDays(occ,newDate);
  const shiftedRule=shiftRepeatRuleForAnchor(e,occ,newDate);
  const oldDate=e.date, oldEnd=e.endDate||e.date;
  e.date=shiftedDateString(oldDate,delta);
  e.endDate=shiftedDateString(oldEnd,delta);
  e.repeatRule=shiftedRule;
  e.excludedDates=shiftedDateArray(e.excludedDates,delta);
  e.doneDates=shiftedDateArray(e.doneDates,delta);
  e.paymentDeliveredDates=shiftedDateArray(e.paymentDeliveredDates,delta);
  e.skipDates=shiftedDateArray(e.skipDates,delta);
  e.checklistDoneByDate=shiftedDateMap(e.checklistDoneByDate,delta);
  e.orderByDate=shiftedDateMap(e.orderByDate,delta);
  if(e.carryoverHistory?.length){
    e.carryoverHistory=e.carryoverHistory.map(r=>({...r,fromDate:shiftedDateString(r.fromDate,delta),toDate:shiftedDateString(r.toDate,delta)}));
  }
}
function finishRepeatMove(){ pendingRepeatMove=null; closeDialog($('#repeatMoveDlg')); save(); }
let pendingPrepMissed=null;
function togglePreparationDone(id,key){
  const e=state.events.find(x=>x.id===id && x.prepEnabled); if(!e || !key) return;
  e.prepDone=(e.prepDone&&typeof e.prepDone==='object')?e.prepDone:{};
  e.prepMissed=(e.prepMissed&&typeof e.prepMissed==='object')?e.prepMissed:{};
  if(e.prepDone[key]) delete e.prepDone[key];
  else{ e.prepDone[key]=true; delete e.prepMissed[key]; }
  save({rerender:false});
  if($('#prepPlanDlg')?.open && activePrepPlanId===id) openPreparationPlan(id,activePrepPlanDate);
  // 팝업이 열린 동안에도 바깥 달력의 마감 카드 상태를 즉시 새로 그린다.
  render();
}
function togglePreparationMissed(id,key){
  const e=state.events.find(x=>x.id===id && x.prepEnabled); if(!e || !key) return;
  e.prepMissed=(e.prepMissed&&typeof e.prepMissed==='object')?e.prepMissed:{};
  e.prepDone=(e.prepDone&&typeof e.prepDone==='object')?e.prepDone:{};
  const entry=preparationEntries(e).find(x=>x.key===key);
  if(e.prepMissed[key]){
    delete e.prepMissed[key];
    save({rerender:false});
    if($('#prepPlanDlg')?.open && activePrepPlanId===id) openPreparationPlan(id,activePrepPlanDate);
    render();
    return;
  }
  e.prepMissed[key]=true;
  delete e.prepDone[key];
  pendingPrepMissed={id,key,date:entry?.date||'',text:String(entry?.text||'').trim()};
  save({rerender:false});
  if($('#prepPlanDlg')?.open && activePrepPlanId===id) openPreparationPlan(id,activePrepPlanDate);
  render();
  const label=[entry?.date,entry?.text].filter(Boolean).join(' · ');
  $('#prepMissedInfo').textContent=label?`${label} — 못함으로 기록했습니다.`:'못함으로 기록했습니다.';
  openDialog($('#prepMissedDlg'));
}
$('#prepMissedKeep').onclick=()=>{ pendingPrepMissed=null; closeDialog($('#prepMissedDlg')); render(); };
$('#prepMissedEditFuture').onclick=()=>{
  const p=pendingPrepMissed; pendingPrepMissed=null;
  closeDialog($('#prepMissedDlg')); closeDialog($('#prepPlanDlg'));
  if(!p?.id){ render(); return; }
  openEvent(null,p.id,{prepFocusDate:p.date||''});
};
function movePreparationEntry(id,key,newDate,sourceDate='',type='',ruleId=''){
  const e=state.events.find(x=>x.id===id && x.prepEnabled); if(!e || !key || !newDate) return;
  const current=preparationEntries(e).find(x=>x.key===key);
  if(current?.date===newDate) return;
  if(e.prepDeadline && newDate>e.prepDeadline){ alert('준비일정은 마감일 이후로 옮길 수 없습니다.'); return; }
  const entryType=type||current?.type||'';
  const rid=ruleId||current?.ruleId||'';
  if(entryType==='date' && rid){
    const task=(e.prepTasks||[]).find(x=>String(x.id)===String(rid));
    if(task){ task.date=newDate; }
    if(e.prepMoves) delete e.prepMoves[key];
  }else{
    const original=sourceDate||current?.sourceDate||'';
    e.prepMoves=(e.prepMoves&&typeof e.prepMoves==='object')?e.prepMoves:{};
    if(original && newDate===original) delete e.prepMoves[key]; else e.prepMoves[key]=newDate;
  }
  save();
}

function moveEventToDate(id,newDate,occurrence='',sourceDay=''){
  const e=state.events.find(x=>x.id===id); if(!e) return;
  if(sourceDay && sourceDay===newDate) return;
  const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
  if((e.repeat||'none')==='none'){
    const oldDate=e.date;
    if(e.fixedId){ e.fixedPlacementMonth=manualPlacementMonth(e); e.fixedAssignedDate=manualOriginalPlacementDate(e)||oldDate; }
    e.date=newDate; e.endDate=ds(add(parse(newDate),span));
    if(e.mergedPlacementSourceIds?.length){
      for(const id of e.mergedPlacementSourceIds){
        const src=state.events.find(x=>String(x.id)===String(id)&&String(x.mergedIntoId||'')===String(e.id));
        if(src){src.mergedAtDate=newDate;if(src.mergedCompletedOn)src.mergedCompletedOn=newDate;}
      }
    }
    if(e.orderByDate){ delete e.orderByDate[oldDate]; delete e.orderByDate[newDate]; }
    if(e.checklistDoneByDate?.[oldDate]){ e.checklistDoneByDate[newDate]=e.checklistDoneByDate[oldDate]; delete e.checklistDoneByDate[oldDate]; }
    if((e.skipDates||[]).includes(oldDate)){clearSkipped(e,oldDate);e.skipDates.push(newDate);}
    save(); return;
  }
  const occ=occurrence||e.date;
  pendingRepeatMove={id:e.id,newDate,occ,sourceDay};
  const delta=diffDays(occ,newDate);
  const dir=delta>0?`${delta}일 뒤로`:delta<0?`${Math.abs(delta)}일 앞으로`:'같은 날짜로';
  $('#repeatMoveInfo').textContent=`${occ} 일정을 ${newDate}(으)로 ${dir} 이동합니다. 적용 범위를 선택하세요.`;
  openDialog($('#repeatMoveDlg'));
}
$('#moveOccurrenceOnly').onclick=()=>{
  const p=pendingRepeatMove, e=p&&state.events.find(x=>x.id===p.id); if(!p||!e) return;
  moveRecurringOccurrenceOnly(e,p.newDate,p.occ); finishRepeatMove();
};
$('#moveFutureSeries').onclick=()=>{
  const p=pendingRepeatMove, e=p&&state.events.find(x=>x.id===p.id); if(!p||!e) return;
  moveRecurringFuture(e,p.newDate,p.occ); finishRepeatMove();
};
$('#moveWholeSeries').onclick=()=>{
  const p=pendingRepeatMove, e=p&&state.events.find(x=>x.id===p.id); if(!p||!e) return;
  moveRecurringWholeSeries(e,p.newDate,p.occ); finishRepeatMove();
};
$('#cancelRepeatMove').onclick=()=>{ pendingRepeatMove=null; closeDialog($('#repeatMoveDlg')); render(); };

function toggleImportant(id){
  const e=state.events.find(x=>x.id===id); if(!e) return;
  e.important=!e.important;
  save();
}
function toggleSubtask(id,occ,subtaskId){
  const e=state.events.find(x=>x.id===id); if(!e) return;
  const items=checklistItems(e); if(!items.some(x=>String(x.id)===String(subtaskId))) return;
  const key=occ||e.date;
  e.checklistDoneByDate=(e.checklistDoneByDate&&typeof e.checklistDoneByDate==='object')?e.checklistDoneByDate:{};
  const set=new Set(Array.isArray(e.checklistDoneByDate[key])?e.checklistDoneByDate[key].map(String):[]);
  set.has(String(subtaskId))?set.delete(String(subtaskId)):set.add(String(subtaskId));
  if(set.size) e.checklistDoneByDate[key]=[...set]; else delete e.checklistDoneByDate[key];
  syncDoneFromChecklist(e,key);
  save();
}
function toggleDone(id,occ){
  const e=state.events.find(x=>x.id===id); if(!e) return;
  const list=checklistItems(e);
  if(e.kind!=='payment' && list.length){
    const key=occ||e.date, currentlyDone=isDone({...e,_occurrenceStart:key});
    e.checklistDoneByDate=(e.checklistDoneByDate&&typeof e.checklistDoneByDate==='object')?e.checklistDoneByDate:{};
    if(currentlyDone) delete e.checklistDoneByDate[key];
    else e.checklistDoneByDate[key]=list.map(x=>String(x.id));
    setOccurrenceDoneState(e,key,!currentlyDone);
    save();
    return;
  }
  const key=occ||e.date;
  const next=!isDone({...e,_occurrenceStart:key});
  // 납부 체크는 전달 기록을 변경하지 않습니다.
  setOccurrenceDoneState(e,key,next);
  save();
}
function toggleSkip(id,occ){
  const e=state.events.find(x=>x.id===id);
  if(!canSkipEvent(e)) return;
  const key=occ||e.date;
  e.skipDates=Array.isArray(e.skipDates)?e.skipDates:[];
  const currentlySkipped=e.skipDates.includes(key);
  if(currentlySkipped){
    clearSkipped(e,key);
    if(e.mergedPlacementSourceIds?.length){
      for(const id of e.mergedPlacementSourceIds){
        const src=state.events.find(x=>String(x.id)===String(id)&&String(x.mergedIntoId||'')===String(e.id));
        if(src)clearSkipped(src,src.date);
      }
    }
  }else{
    // The user did not finish this task. A saved checklist or done flag must not count as completed.
    setOccurrenceDoneState(e,key,false);
    if(isTwoStagePayment(e))setPaymentDelivered(e,key,false);
    if(e.checklistDoneByDate?.[key]) delete e.checklistDoneByDate[key];
    e.skipDates=[...new Set([...e.skipDates,key])].sort();
    if(e.mergedPlacementSourceIds?.length){
      for(const id of e.mergedPlacementSourceIds){
        const src=state.events.find(x=>String(x.id)===String(id)&&String(x.mergedIntoId||'')===String(e.id));
        if(src){src.done=false;src.skipDates=[...new Set([...(src.skipDates||[]),src.date])];}
      }
    }
  }
  save();
}
function refreshSkipButton(button,skipped){
  if(!button) return;
  button.classList.toggle('active',skipped);
  button.setAttribute('aria-pressed',String(skipped));
  // v2.190: × 아이콘은 창 닫기 버튼으로 오해되어 '안함' 글자를 항상 표시합니다. (클릭 동작·저장 로직 동일)
  button.textContent='안함';
  button.setAttribute('aria-label',skipped?'미완료로 되돌리기':'안 함으로 기록');
  button.title=skipped?'안 함 상태 해제 · 미완료로 되돌리기':'안 함으로 기록 · 일정은 삭제되지 않습니다';
}

const LANE_MIN_HEIGHT=40;
const LANE_HEIGHT_DEFAULTS={common:72,prep:84,quick:64,payment:64,calendar:112};
function laneHeight(key,type='calendar'){
  state.settings.laneHeights=state.settings.laneHeights||{};
  const stored=Number(state.settings.laneHeights[key]);
  return stored?Math.max(LANE_MIN_HEIGHT,Math.min(2400,stored)):(LANE_HEIGHT_DEFAULTS[type]||112);
}
function laneIsCollapsed(key){
  state.settings.laneCollapsed=state.settings.laneCollapsed||{};
  return !!state.settings.laneCollapsed[key];
}
function laneCalendarMembers(root,visibleIds){
  return [root,...descendants(root.id)].filter(c=>visibleIds.has(c.id));
}
function laneCellCommonHtml(es){
  const xs=(es||[]).filter(e=>!isPreparationManagedItem(e)&&(e.kind==='anniversary'||e.kind==='appointment'));
  return xs.map(e=>eventItemHtml(e,false)).join('');
}
function laneCellPrepHtml(es){ return (es||[]).filter(e=>isPreparationLaneItem(e)).map(e=>eventItemHtml(e,false)).join(''); }
function laneCellQuickHtml(es){ const xs=(es||[]).filter(e=>!isPreparationManagedItem(e)&&isQuickLaneItem(e)); return calendarGroupedItemsHtml(xs,false); }
function laneCellPaymentHtml(es){ return (es||[]).filter(isSharedPaymentLaneItem).map(e=>eventItemHtml(e,false)).join(''); }
function laneOrderedItemsHtml(events,rootId){
  let previousSubCalId='';
  return (events||[]).map(e=>{
    const c=cal(e.calId), isSub=e.calId!==rootId;
    const showSubTag=isSub && e.calId!==previousSubCalId;
    previousSubCalId=isSub?e.calId:'';
    return `<div class="laneOrderedItem ${isSub?'laneOrderedSubItem':'laneOrderedRootItem'} ${isSub&&!showSubTag?'sameSubCalendarContinuation':''}" data-lane-cal-id="${esc(e.calId)}" title="${esc(calendarPath(e.calId))}">${showSubTag?`<span class="laneInlineCalTag" style="--tag-color:${esc(c.color)}">↳ ${esc(c.name)}</span>`:''}${eventItemHtml(e,false)}</div>`;
  }).join('');
}
function rootLaneCellHtml(date,root,es,visibleIds){
  const members=laneCalendarMembers(root,visibleIds), memberIds=new Set(members.map(c=>c.id));
  const normal=companyPaymentFirst((es||[]).filter(e=>memberIds.has(e.calId)&&isCalendarLaneItem(e)));
  const allForLoad=(es||[]).filter(e=>memberIds.has(e.calId) && !isPreparationManagedItem(e) && !['anniversary','payment'].includes(e.kind));
  const sum=allForLoad.reduce((a,e)=>a+workloadDuration(e),0), cap=capacityForDate(root,date);
  let body='';
  body=laneOrderedItemsHtml(normal,root.id);
  const capText=cap.unknown?`${fmtH(sum)} / 미정`:`${fmtH(sum)} / ${fmtH(cap.hours)}`;
  const cls=cap.unknown?'unknown':(Number(cap.hours)>0&&sum>Number(cap.hours)?'over':'ok');
  return `<div class="laneCellLoad ${cls}" title="${esc(root.name)} 가용시간">${capText}${cap.blocked?' · 차단':''}</div>${body}`;
}
function daySummaryHtml(date,es){
  const visible=displayCals(), visibleIds=new Set(visible.map(c=>c.id));
  let total=0,totalCap=0,unknown=false,blocked=0;
  for(const root of topLevelCals()){
    const members=laneCalendarMembers(root,visibleIds); if(!members.length) continue;
    const ids=new Set(members.map(c=>c.id));
    total+=(es||[]).filter(e=>ids.has(e.calId)&&!isPreparationManagedItem(e)&&!['anniversary','payment'].includes(e.kind)).reduce((a,e)=>a+workloadDuration(e),0);
    const ci=capacityForDate(root,date); if(ci.blocked) blocked++; if(ci.unknown) unknown=true; else totalCap+=Number(ci.hours)||0;
  }
  const txt=unknown?`총 ${fmtH(total)} · 일부 미정`:(totalCap?`총 ${fmtH(total)} / ${fmtH(totalCap)}`:`총 ${fmtH(total)}`);
  return `<span class="${!unknown&&totalCap&&total>totalCap?'over':'ok'}">${txt}${blocked?` · 차단 ${blocked}`:''}</span>`;
}
function laneLabelWidth(){
  state.settings=state.settings||{};
  const raw=Number(state.settings.laneLabelWidth);
  // v2.16: 세로 라벨 시절의 22~30px 저장값은 가로 이름에 너무 좁으므로
  // 한 번에 읽기 좋은 기본 폭으로 승계한다. 이후에는 사용자가 직접 너비를 조절한다.
  return raw>=48 ? Math.max(48,Math.min(180,raw)) : 72;
}
function laneVerticalTitleHtml(text){
  // 이름 영역 너비를 직접 조절할 수 있으므로 구역명은 한 줄 가로 표기로 단순화한다.
  return esc(String(text||''));
}
function scheduleLaneHtml(key,title,days,map,cellBuilder,{type='calendar',color='#d9d9d9',subtitle=''}={}){
  const collapsed=laneIsCollapsed(key), h=laneHeight(key,type);
  const cells=days.map(d=>{ const date=ds(d); return `<div class="scheduleLaneCell" data-dropdate="${date}">${cellBuilder(date,map[date]||[])}</div>`; }).join('');
  return `<section class="scheduleLane ${collapsed?'collapsed':''}" data-lane-key="${esc(key)}" style="--lane-h:${h}px;--lane-color:${esc(color)}">
    <aside class="scheduleLaneSide" style="--lane-color:${esc(color)}">
      <button type="button" class="scheduleLaneToggle" data-lane-toggle="${esc(key)}" title="구역 접기/펴기">
        <span class="scheduleLaneDot" style="background:${esc(color)}"></span>
        <span class="scheduleLaneName"><b aria-label="${esc(title)}">${laneVerticalTitleHtml(title)}</b>${subtitle?`<small>${esc(subtitle)}</small>`:''}</span>
      </button>
    </aside>
    <div class="scheduleLaneGrid">${cells}</div>
    <div class="laneHeightResizer" data-lane-resize="${esc(key)}" title="마우스로 드래그해 구역 높이 조절 · 더블클릭 기본높이"></div>
  </section>`;
}
function scheduleDateHeader(days){
  // 날짜 헤더 전체도 드롭 영역으로 사용합니다. 요일 헤더 경계는 PC에서 열 너비 조절 손잡이로 사용합니다.
  return `<div class="scheduleDateGrid"><div class="scheduleDateCorner"></div>${days.map((d,i)=>{const key=ds(d),hasDiary=!!state.diary[key]?.text,h=holidayLabel(key),dow=d.getDay(),dmark=selectedDdayMarkerHtml(key),dayClass=[key===ds(new Date())?'today':'',holidayClass(key),dow===0?'sunday':'',dow===6?'saturday':'',dmark?'ddayTracked':''].filter(Boolean).join(' ');return `<div class="scheduleDateHead ${dayClass}" data-weekday-index="${i}" data-dropdate="${key}" data-date-drop-head="1" title="${key} · 일정을 여기에 놓아 이동"><div class="dayTopLine compactDateTop"><span class="dateHeadLeft">${dmark}</span><span class="dateHeadCenter"><span class="dateNum">${d.getDate()}</span><span class="weekdayLabel">${['일','월','화','수','목','금','토'][dow]}</span></span><span class="dateHeadRight">${h?`<span class="holidayName" title="${esc(h)}">${esc(h)}</span>`:''}<button type="button" class="diaryBtn ${hasDiary?'hasDiary':''}" data-diarydate="${key}" title="${hasDiary?'다이어리 보기 · 작성됨':'다이어리 작성 · 미작성'}" aria-label="${hasDiary?'다이어리 작성됨':'다이어리 미작성'}">${diaryIconHtml(hasDiary)}</button></span></div><span class="weekdayWidthHandle" data-weekday-resize="${i}" title="좌우로 드래그해 이 요일만 너비 조절 · 더블클릭하면 전체 기본 너비로 초기화"></span></div>`}).join('')}</div>`;
}
function scheduleWeekBoard(days,map){
  const visible=displayCals(),visibleIds=new Set(visible.map(c=>c.id));
  const filtering=calendarFocusIds.size>0;
  const allEvents=Object.values(map).flat();
  const hasPrep=allEvents.some(e=>isPreparationLaneItem(e));
  const hasQuick=allEvents.some(e=>!isPreparationManagedItem(e)&&isQuickLaneItem(e));
  const hasPayment=allEvents.some(isSharedPaymentLaneItem);
  let html=`<div class="scheduleBoard"><div class="laneLabelWidthResizer" data-lane-label-resize="1" title="좌우로 드래그해 캘린더 이름 영역 너비 조절 · 더블클릭 기본너비"></div>${scheduleDateHeader(days)}`;
  // 공통 일정은 캘린더 필터와 무관하게 항상 유지한다.
  html+=scheduleLaneHtml('common','공통일정',days,map,(date,es)=>laneCellCommonHtml(es),{type:'common',color:'#d9b5cc'});
  if(!filtering||hasPrep) html+=scheduleLaneHtml('prep','준비일정',days,map,(date,es)=>laneCellPrepHtml(es),{type:'prep',color:'#b8c8ef'});
  if(!filtering||hasQuick) html+=scheduleLaneHtml('quick','Quick',days,map,(date,es)=>laneCellQuickHtml(es),{type:'quick',color:'#cfd5dc'});
  if(!filtering||hasPayment) html+=scheduleLaneHtml('payment','납부',days,map,(date,es)=>laneCellPaymentHtml(es),{type:'payment',color:'#e6d399'});
  for(const root of topLevelCals()){
    const members=laneCalendarMembers(root,visibleIds); if(!members.length) continue;
    const subNames=members.filter(c=>c.id!==root.id).map(c=>c.name);
    const singleChildOnly=!visibleIds.has(root.id)&&members.length===1;
    const laneTitle=singleChildOnly?members[0].name:root.name;
    const laneTargetId=singleChildOnly?members[0].id:root.id;
    html+=scheduleLaneHtml(`cal:${laneTargetId}`,laneTitle,days,map,(date,es)=>rootLaneCellHtml(date,root,es,visibleIds),{type:'calendar',color:singleChildOnly?members[0].color:root.color,subtitle:filtering?'':(subNames.length?`부속 ${subNames.length}`:root.period)});
  }
  html+=`<div class="scheduleSummaryGrid"><div class="scheduleSummaryLabel">합계</div>${days.map(d=>{const date=ds(d);return `<div class="scheduleSummaryCell">${daySummaryHtml(date,map[date]||[])}</div>`}).join('')}</div></div>`;
  return html;
}
function openEventForSection(date,key){
  const laneKey=String(key||'');
  if(laneKey==='common') return openEvent(date,null,{preset:'common'});
  if(laneKey==='prep'){ alert('준비일정은 연결할 마감 일정의 수정 화면에서 추가해 주세요.'); return; }
  if(laneKey==='quick') return openEvent(date,null,{preset:'quick'});
  if(laneKey==='payment') return openEvent(date,null,{preset:'payment'});
  if(laneKey.startsWith('cal:')){
    const calId=laneKey.slice(4);
    return openEvent(date,null,{preset:'event',calId});
  }
  return openEvent(date);
}
function isBlankSectionDoubleClickTarget(target){
  return !target?.closest?.('.item,button,input,select,textarea,a,.dragHandle,.laneHeightResizer,.dayLaneHeightResizer');
}
function naturalStackHeight(el){
  if(!el) return 0;
  const cs=getComputedStyle(el);
  let total=(parseFloat(cs.paddingTop)||0)+(parseFloat(cs.paddingBottom)||0);
  const children=[...el.children].filter(ch=>{
    const st=getComputedStyle(ch);
    return st.display!=='none' && st.position!=='absolute' && st.position!=='fixed';
  });
  for(const ch of children){
    const st=getComputedStyle(ch);
    total+=ch.getBoundingClientRect().height+(parseFloat(st.marginTop)||0)+(parseFloat(st.marginBottom)||0);
  }
  return Math.ceil(total);
}
function measureLaneCellContentHeight(cell){
  if(!cell) return 0;
  // 현재 레인 높이(scrollHeight)를 출발점으로 쓰면 빈 칸도 그 높이만큼 필요하다고
  // 오판해서 자동맞춤 최소높이가 사실상 고정된다. 직접 자식의 자연 높이와 실제
  // 렌더된 마지막 요소 위치만 측정해 '내용 자체'가 필요한 높이만 계산한다.
  const cs=getComputedStyle(cell);
  const padBottom=parseFloat(cs.paddingBottom)||0;
  const rect=cell.getBoundingClientRect();
  let need=naturalStackHeight(cell);
  const rendered=[...cell.querySelectorAll('.quickCalLabel,.laneCellLoad,.laneInlineCalTag,.item')].filter(el=>{
    const st=getComputedStyle(el);
    return st.display!=='none' && st.visibility!=='hidden' && st.position!=='absolute' && st.position!=='fixed';
  });
  for(const el of rendered){
    const er=el.getBoundingClientRect();
    const st=getComputedStyle(el);
    const mb=parseFloat(st.marginBottom)||0;
    need=Math.max(need, er.bottom-rect.top+mb+padBottom);
  }
  return Math.ceil(need);
}
function measureLaneSideNaturalHeight(side){
  const toggle=side?.querySelector('.scheduleLaneToggle'); if(!toggle) return 0;
  const cs=getComputedStyle(toggle);
  let total=(parseFloat(cs.paddingTop)||0)+(parseFloat(cs.paddingBottom)||0);
  const gap=parseFloat(cs.rowGap||cs.gap)||0;
  const pieces=[];
  const dot=toggle.querySelector('.scheduleLaneDot');
  if(dot) pieces.push(Math.ceil(dot.getBoundingClientRect().height||0));
  const chars=[...toggle.querySelectorAll('.laneTitleChar')].filter(ch=>getComputedStyle(ch).display!=='none');
  if(chars.length) pieces.push(Math.ceil(chars.reduce((a,ch)=>a+Math.max(ch.getBoundingClientRect().height,ch.scrollHeight||0),0)));
  else{
    const name=toggle.querySelector('.scheduleLaneName');
    if(name) pieces.push(Math.ceil(Math.max(name.scrollHeight||0,name.getBoundingClientRect().height||0)));
  }
  const arrow=toggle.querySelector('.scheduleLaneArrow');
  if(arrow) pieces.push(Math.ceil(arrow.getBoundingClientRect().height||0));
  if(pieces.length) total+=pieces.reduce((a,b)=>a+b,0)+gap*Math.max(0,pieces.length-1);
  return Math.ceil(total);
}
function fitAllScheduleLaneHeights(){
  if(isMobileSchedule()) return;
  const lanes=$$('.scheduleLane').filter(lane=>!lane.classList.contains('collapsed'));
  if(!lanes.length) return;
  state.settings.laneHeights=state.settings.laneHeights||{};
  lanes.forEach(lane=>{
    const key=lane.dataset.laneKey||'';
    const cells=[...lane.querySelectorAll('.scheduleLaneCell')];
    const side=lane.querySelector('.scheduleLaneSide');
    const grid=lane.querySelector('.scheduleLaneGrid');
    if(!grid||!cells.length) return;
    // v2.63: 측정할 때 기존 고정높이 및 내부 스크롤의 영향을 완전히 제거한다.
    // 스크롤된 칸의 getBoundingClientRect() 좌표만으로 계산하면 실제 내용이 잘린다.
    const elements=[grid,...cells];
    const saved=elements.map(el=>({el,style:el.getAttribute('style')}));
    const sideTransition=side?.style.transition||'';
    try{
      grid.style.setProperty('transition','none','important');
      grid.style.setProperty('height','auto','important');
      grid.style.setProperty('min-height','0px','important');
      cells.forEach(cell=>{
        cell.scrollTop=0;
        cell.style.setProperty('height','auto','important');
        cell.style.setProperty('min-height','0px','important');
        cell.style.setProperty('overflow-y','visible','important');
      });
      void grid.offsetHeight;
      const need=Math.max(0,...cells.map(cell=>{
        const cs=getComputedStyle(cell);
        const border=(parseFloat(cs.borderTopWidth)||0)+(parseFloat(cs.borderBottomWidth)||0);
        return measureLaneCellContentHeight(cell)+border;
      }));
      // 여유 높이를 추가해 소수점 반올림, 글꼴 렌더링에 따른 스크롤을 막는다.
      const h=Math.max(LANE_MIN_HEIGHT,Math.min(2400,Math.ceil(need+4)));
      state.settings.laneHeights[key]=h;
    }finally{
      saved.forEach(({el,style})=>{
        if(style===null) el.removeAttribute('style');
        else el.setAttribute('style',style);
      });
      lane.style.setProperty('--lane-h',`${state.settings.laneHeights[key]||LANE_MIN_HEIGHT}px`);
      if(side){
        if(sideTransition) side.style.transition=sideTransition;
        else side.style.removeProperty('transition');
      }
    }
  });
  // 실제 크기로 한 번 더 검사해 숨은 내용이 남은 칸은 추가 보정한다.
  void document.body.offsetHeight;
  lanes.forEach(lane=>{
    const grid=lane.querySelector('.scheduleLaneGrid');
    if(!grid) return;
    const key=lane.dataset.laneKey||'';
    const excess=Math.max(0,...[...lane.querySelectorAll('.scheduleLaneCell')].map(cell=>cell.scrollHeight-cell.clientHeight));
    if(excess>1){
      const h=Math.min(2400,(state.settings.laneHeights[key]||LANE_MIN_HEIGHT)+Math.ceil(excess)+8);
      state.settings.laneHeights[key]=h;
      lane.style.setProperty('--lane-h',`${h}px`);
    }
  });
  save({rerender:false});
}
function runScheduleAutoFitAfterLayout(){
  const run=()=>fitAllScheduleLaneHeights();
  requestAnimationFrame(()=>requestAnimationFrame(()=>{ run(); setTimeout(run,90); setTimeout(run,220); }));
}


function bindScheduleLanes(){
  const main=$('#main');
  if(main) main.style.setProperty('--lane-label-w-user',`${laneLabelWidth()}px`);
  $('[data-auto-fit-lanes]')?.addEventListener('click',e=>{ e.preventDefault(); e.stopPropagation(); fitAllScheduleLaneHeights(); });
  $$('.scheduleLaneCell').forEach(cell=>{
    cell.ondblclick=e=>{
      if(!isBlankSectionDoubleClickTarget(e.target)) return;
      e.preventDefault(); e.stopPropagation();
      const date=cell.dataset.dropdate||ds(cursor);
      const key=cell.closest('.scheduleLane')?.dataset.laneKey||'';
      openEventForSection(date,key);
    };
  });
  $$('[data-lane-label-resize]').forEach(handle=>{
    handle.ondblclick=e=>{ e.preventDefault(); e.stopPropagation(); state.settings.laneLabelWidth=72; if(main) main.style.setProperty('--lane-label-w-user','72px'); save(); };
    handle.onpointerdown=e=>{
      if(window.matchMedia('(max-width:760px)').matches) return;
      e.preventDefault(); e.stopPropagation();
      const startX=e.clientX, startW=laneLabelWidth();
      handle.setPointerCapture?.(e.pointerId); document.body.classList.add('resizingLaneLabel');
      const move=ev=>{ const w=Math.max(48,Math.min(180,startW+(ev.clientX-startX))); if(main) main.style.setProperty('--lane-label-w-user',`${Math.round(w)}px`); };
      const up=ev=>{ document.removeEventListener('pointermove',move); document.removeEventListener('pointerup',up); document.body.classList.remove('resizingLaneLabel'); const raw=parseFloat(getComputedStyle(main).getPropertyValue('--lane-label-w-user'))||startW; state.settings.laneLabelWidth=Math.max(48,Math.min(180,Math.round(raw))); save(); };
      document.addEventListener('pointermove',move); document.addEventListener('pointerup',up,{once:true});
    };
  });
  $$('[data-lane-toggle]').forEach(btn=>btn.onclick=e=>{
    e.stopPropagation(); const key=btn.dataset.laneToggle; state.settings.laneCollapsed=state.settings.laneCollapsed||{}; state.settings.laneCollapsed[key]=!state.settings.laneCollapsed[key]; save();
  });
  $$('[data-lane-resize]').forEach(handle=>{
    handle.ondblclick=e=>{ e.preventDefault(); const key=handle.dataset.laneResize; const type=key==='common'?'common':key==='prep'?'prep':key==='quick'?'quick':key==='payment'?'payment':'calendar'; state.settings.laneHeights=state.settings.laneHeights||{}; fitAllScheduleLaneHeights(); };
    handle.onpointerdown=e=>{
      if(window.matchMedia('(max-width:760px)').matches) return;
      e.preventDefault(); e.stopPropagation();
      const lane=handle.closest('.scheduleLane'), key=handle.dataset.laneResize; if(!lane) return;
      const grid=lane.querySelector('.scheduleLaneGrid');
      const startY=e.clientY,startH=Math.max(LANE_MIN_HEIGHT,Math.round(grid?.getBoundingClientRect().height||laneHeight(key)));
      handle.setPointerCapture?.(e.pointerId); document.body.classList.add('resizingLane');
      const move=ev=>{ const h=Math.max(LANE_MIN_HEIGHT,Math.min(480,startH+(ev.clientY-startY))); lane.style.setProperty('--lane-h',`${Math.round(h)}px`); };
      const up=ev=>{ document.removeEventListener('pointermove',move); document.removeEventListener('pointerup',up); document.body.classList.remove('resizingLane'); const grid=lane.querySelector('.scheduleLaneGrid'); const h=Math.max(LANE_MIN_HEIGHT,Math.min(480,Math.round(grid?.getBoundingClientRect().height||startH))); state.settings.laneHeights=state.settings.laneHeights||{}; state.settings.laneHeights[key]=h; save(); };
      document.addEventListener('pointermove',move); document.addEventListener('pointerup',up,{once:true});
    };
  });
}

// v2.196 · 짧은 안내 토스트(화면 아래 2.6초). 일정 데이터·저장과 무관한 화면 요소만 만듭니다.
let appToastTimer=0;
function showAppToast(message){
  if(!message) return;
  let el=$('#appToast');
  if(!el){
    el=document.createElement('div');
    el.id='appToast';el.className='appToast';
    el.setAttribute('role','status');el.setAttribute('aria-live','polite');
    document.body.appendChild(el);
  }
  el.textContent=message;
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
  clearTimeout(appToastTimer);
  appToastTimer=setTimeout(()=>el.classList.remove('show'),2600);
}
// v2.196 · 모바일 '있는 구역 펴기' — 일정이 1건 이상 있는 구역만 모두 펼치고
// 0건(빈) 구역은 기존처럼 접힌 상태를 유지합니다. 이미 다 펼쳐져 있어도 안내 토스트는 띄웁니다.
function mobileNonEmptyExpandMessage(nonEmptyCount,emptyCollapsedCount,label){
  const fold=emptyCollapsedCount?` (0건 ${emptyCollapsedCount}개 접힘)`:'';
  return nonEmptyCount?`${label} 있는 구역 ${nonEmptyCount}개 모두 펼쳤어요${fold}`:`${label} 있는 구역이 없어요${fold}`;
}
// v2.201 · '있는 구역 펴기' 상태 아이콘 — 꺼짐(접힘·일부만 펴짐)은 구겨진 종이,
// 있는 구역이 전부 펴지면 줄 없는 깨끗한 펴진 종이 + 연파랑/파란색으로 바뀝니다.
// 버튼 모양·aria-pressed만 바꾸며 일정·업무 데이터와 저장 로직은 건드리지 않습니다.
// v2.203 · 펼칠 구역이 0개인 날은 줄 없는 빈 종이('empty')를 흐린 회색 비활성으로 보여 줍니다.
function expandPaperIcon(on){
  const attrs='class="expandPaperGlyph" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
  return (on===true || on==='empty')
    ? `<svg ${attrs}><rect x="5" y="3.5" width="14" height="17" rx="2"/></svg>`
    : `<svg ${attrs}><path d="M5 10l3-5 5 1 4-2 3 5-1 5 1 4-5 2-4-1-4 1-2-4 1-6z"/><path d="M8 5l3 6-4 5"/><path d="M13 6l-2 5 5 3"/></svg>`;
}
function setExpandPaperButtonState(btn,on,isEmpty=false){
  if(!btn) return;
  const empty=!!isEmpty;
  const want=empty?'empty':(on?'1':'0');
  if(btn.dataset.paperState!==want){
    btn.dataset.paperState=want;
    const glyph=expandPaperIcon(empty?'empty':!!on);
    const current=btn.querySelector('svg.expandPaperGlyph');
    if(current) current.outerHTML=glyph;
    else btn.insertAdjacentHTML('afterbegin',glyph);
  }
  btn.classList.toggle('is-on',!empty&&!!on);
  btn.classList.toggle('is-empty',empty);
  btn.setAttribute('aria-pressed',(!empty&&on)?'true':'false');
  // v2.203 · 펼칠 구역이 0개인 날은 버튼을 비활성으로 두어 눌러도 아무 일이 없게 합니다.
  btn.disabled=empty;
  if(empty) btn.setAttribute('aria-disabled','true');
  else btn.removeAttribute('aria-disabled');
}
function mobileNonEmptyExpandState(root=document){
  const sections=[...(root||document).querySelectorAll('.mobileAgendaSection')];
  const nonEmpty=sections.filter(s=>s.dataset.mobileSectionEmpty!=='1');
  const collapsed=nonEmpty.filter(s=>s.classList.contains('collapsed')).length;
  return {nonEmpty:nonEmpty.length,collapsed,on:nonEmpty.length>0&&collapsed===0};
}
function syncMobileNonEmptyExpandBtn(root=document){
  const scope=(root&&root.querySelectorAll)?root:document;
  const btn=scope.querySelector('.mobileSelectedDayHead .mobileNonEmptyExpandBtn');
  if(!btn) return;
  const st=mobileNonEmptyExpandState(scope);
  const empty=st.nonEmpty===0;
  setExpandPaperButtonState(btn,st.on,empty);
  const nextTitle=empty?'펼칠 일정이 없어요':(st.on?'있는 구역 펴짐':'있는 구역 펴기');
  btn.title=nextTitle;btn.setAttribute('aria-label',nextTitle);
}
function expandMobileNonEmptySections(){
  const sections=$$('.mobileAgendaSection');
  if(!sections.length) return;
  const nonEmpty=sections.filter(s=>s.dataset.mobileSectionEmpty!=='1');
  // v2.203 · 펼칠 구역이 0개인 날은 비활성 버튼이라 아무 일도 하지 않습니다.
  if(!nonEmpty.length){ syncMobileNonEmptyExpandBtn(document); return; }
  const emptyCollapsed=sections.filter(s=>s.dataset.mobileSectionEmpty==='1'&&mobileSectionIsCollapsed(s.dataset.mobileSection,true));
  state.settings.mobileSectionsCollapsed=state.settings.mobileSectionsCollapsed||{};
  let changed=false;
  for(const s of nonEmpty){
    const key=s.dataset.mobileSection;
    if(key&&mobileSectionIsCollapsed(key,false)){ state.settings.mobileSectionsCollapsed[key]=false; changed=true; }
  }
  if(changed) save();
  syncMobileNonEmptyExpandBtn(document);
  showAppToast(mobileNonEmptyExpandMessage(nonEmpty.length,emptyCollapsed.length,'일정'));
}
function isMobileSchedule(){ return window.matchMedia('(max-width:760px)').matches; }
// v2.194 · 모바일 일정 구역 접기/펴기.
// 일정이 없어 '일정 없음'만 표시되는 구역(isEmpty)은 기본으로 접습니다.
// 사용자가 헤더를 눌러 펼친 빈 구역은 화면을 보는 동안(같은 날짜·같은 key)만 기억하고
// 저장하지 않으므로 state.settings·저장 방식·Firebase 구조는 그대로입니다.
const mobileEmptySectionsOpen = new Set();
function mobileSectionFoldKey(key,date=mobileSelectedDate){ return `${date||''}|${key}`; }
function mobileSectionIsCollapsed(key,isEmpty=false){
  if(isEmpty) return !mobileEmptySectionsOpen.has(mobileSectionFoldKey(key));
  state.settings.mobileSectionsCollapsed=state.settings.mobileSectionsCollapsed||{};
  return !!state.settings.mobileSectionsCollapsed[key];
}
function mobileDayWorkStats(date,es){
  const visible=displayCals(), visibleIds=new Set(visible.map(c=>c.id));
  let total=0,totalCap=0,unknown=false,blocked=0;
  for(const root of topLevelCals()){
    const members=laneCalendarMembers(root,visibleIds); if(!members.length) continue;
    const ids=new Set(members.map(c=>c.id));
    total+=(es||[]).filter(e=>ids.has(e.calId)&&!isPreparationManagedItem(e)&&!['anniversary','payment'].includes(e.kind)).reduce((a,e)=>a+workloadDuration(e),0);
    const ci=capacityForDate(root,date); if(ci.blocked) blocked++; if(ci.unknown) unknown=true; else totalCap+=Number(ci.hours)||0;
  }
  return {total,totalCap,unknown,blocked};
}
function mobileDayDotsHtml(es){
  const colors=[];
  for(const e of (es||[])){
    const color=cal(e.calId).color||'#bbb';
    if(!colors.includes(color)) colors.push(color);
    if(colors.length>=4) break;
  }
  return colors.map(c=>`<i style="background:${esc(c)}"></i>`).join('');
}
function mobileWeekStripHtml(days,map){
  return `<div class="mobileWeekStripWrap"><div class="mobileWeekStrip" style="--mobile-day-count:${days.length}">${days.map(d=>{
    const key=ds(d), es=map[key]||[], st=mobileDayWorkStats(key,es), dow=d.getDay(), h=holidayLabel(key), hasDiary=!!state.diary[key]?.text, dmark=selectedDdayMarkerHtml(key,'mobileDdayOffset');
    const cls=[key===mobileSelectedDate?'selected':'',key===ds(new Date())?'today':'',dow===0?'sunday':'',dow===6?'saturday':'',h?'holiday':'',hasDiary?'hasDiary':'',dmark?'ddayTracked':''].filter(Boolean).join(' ');
    return `<button type="button" class="mobileDayTab ${cls}" data-mobile-date="${key}" title="${esc([h,hasDiary?'다이어리 작성됨':'다이어리 미작성'].filter(Boolean).join(' · '))}"><b>${d.getDate()}</b><span class="mobileDayDow">${['일','월','화','수','목','금','토'][dow]}</span>${dmark}<small>${fmtH(st.total)}</small><span class="mobileDiaryState" aria-hidden="true">${diaryIconHtml(hasDiary)}</span><span class="mobileDayDots">${mobileDayDotsHtml(es)}</span></button>`;
  }).join('')}</div></div>`;
}
function mobileSectionHtml(key,title,color,body,meta=''){
  const isEmpty=!body;
  const collapsed=mobileSectionIsCollapsed(key,isEmpty);
  return `<section class="mobileAgendaSection ${collapsed?'collapsed':''}" data-mobile-section="${esc(key)}" data-mobile-section-empty="${isEmpty?'1':'0'}" style="--section-color:${esc(color)}"><button type="button" class="mobileAgendaHead" data-mobile-section-toggle="${esc(key)}" aria-expanded="${collapsed?'false':'true'}"><span><i></i><b>${esc(title)}</b></span>${meta?`<small>${esc(meta)}</small>`:''}<em>${collapsed?'▸':'▾'}</em></button><div class="mobileAgendaBody">${body||'<div class="mobileAgendaEmpty">일정 없음</div>'}</div></section>`;
}
function mobileCommonBodyHtml(es){
  const dday=(es||[]).filter(e=>e.kind==='anniversary');
  const appt=(es||[]).filter(e=>e.kind==='appointment');
  let html='';
  if(dday.length) html+=`<div class="mobileSubLabel">D-Day · 기념일</div>${dday.map(e=>eventItemHtml(e,false)).join('')}`;
  if(appt.length) html+=`<div class="mobileSubLabel">예약 · 약속</div>${appt.map(e=>eventItemHtml(e,false)).join('')}`;
  return html;
}
function mobileRootSectionHtml(date,root,es,visibleIds){
  const members=laneCalendarMembers(root,visibleIds), ids=new Set(members.map(c=>c.id));
  const normal=companyPaymentFirst((es||[]).filter(e=>ids.has(e.calId)&&isCalendarLaneItem(e)));
  const allForLoad=(es||[]).filter(e=>ids.has(e.calId)&&!isPreparationManagedItem(e)&&!['anniversary','payment'].includes(e.kind));
  const sum=allForLoad.reduce((a,e)=>a+workloadDuration(e),0), cap=capacityForDate(root,date);
  const meta=cap.unknown?`${fmtH(sum)} / 미정`:`${fmtH(sum)} / ${fmtH(cap.hours)}${cap.blocked?' · 차단':''}`;
  const singleChildOnly=!visibleIds.has(root.id)&&members.length===1;
  const displayCal=singleChildOnly?members[0]:root;
  const body=normal.map(e=>{
    const c=cal(e.calId), isSub=!singleChildOnly&&e.calId!==root.id;
    return `<div class="mobileCalendarEvent ${isSub?'sub':''}"${isSub?` data-sub-cal-id="${esc(e.calId)}"`:''}>${isSub?`<span class="mobileCalTag" style="--tag-color:${esc(c.color)}">↳ ${esc(c.name)}</span>`:''}${eventItemHtml(e,false)}</div>`;
  }).join('');
  return mobileSectionHtml(`cal:${displayCal.id}`,displayCal.name,displayCal.color,body,meta);
}
// Keep one visible label per consecutive sub-calendar run, based on the final
// display order (after work summaries and morning tasks have been rearranged).
function refreshMobileCalendarTags(root){
  if(!root?.classList.contains('mobileScheduleView'))return;
  for(const body of root.querySelectorAll('.mobileAgendaBody')){
    let previousSubCalId='';
    for(const row of body.children){
      const subCalId=row.matches('.mobileCalendarEvent')?(row.dataset.subCalId||''):'';
      const tag=row.querySelector(':scope > .mobileCalTag');
      if(tag)tag.hidden=!!subCalId&&subCalId===previousSubCalId;
      previousSubCalId=subCalId;
    }
  }
}
function renderMobileSchedule(days,map){
  const keys=days.map(ds);
  const today=ds(new Date());
  if(!mobileSelectedDate || !keys.includes(mobileSelectedDate)){
    mobileSelectedDate=keys.includes(today)?today:keys[Math.min(keys.length-1,Math.max(0,diffDays(ds(days[0]),ds(cursor))))];
  }
  const selected=mobileSelectedDate, d=parse(selected), es=map[selected]||[], h=holidayLabel(selected), hasDiary=!!state.diary[selected]?.text;
  const visible=displayCals(), visibleIds=new Set(visible.map(c=>c.id));
  const common=es.filter(e=>!isPreparationManagedItem(e)&&(e.kind==='anniversary'||e.kind==='appointment'));
  const prep=es.filter(e=>isPreparationLaneItem(e));
  const quick=es.filter(e=>!isPreparationManagedItem(e)&&isQuickLaneItem(e));
  const payments=es.filter(isSharedPaymentLaneItem);
  const stats=mobileDayWorkStats(selected,es);
  const dayMeta=stats.unknown?`${fmtH(stats.total)} · 일부 미정`:(stats.totalCap?`${fmtH(stats.total)} / ${fmtH(stats.totalCap)}`:fmtH(stats.total));
  let sections='';
  sections+=mobileSectionHtml('common','공통 일정','#d9b5cc',mobileCommonBodyHtml(common),`${common.length}건`);
  if(!calendarFocusIds.size||prep.length) sections+=mobileSectionHtml('prep','준비일정','#b8c8ef',prep.map(e=>eventItemHtml(e,false)).join(''),`${prep.length}건`);
  if(!calendarFocusIds.size||quick.length) sections+=mobileSectionHtml('quick','Quick','#cfd5dc',calendarGroupedItemsHtml(quick,false),`${quick.length}건`);
  if(!calendarFocusIds.size||payments.length) sections+=mobileSectionHtml('payment','납부','#e6d399',payments.map(e=>eventItemHtml(e,false)).join(''),`${payments.length}건`);
  for(const root of topLevelCals()) if(laneCalendarMembers(root,visibleIds).length) sections+=mobileRootSectionHtml(selected,root,es,visibleIds);
  const dow=d.getDay();
  $('#main').className='mobileScheduleView';
  $('#main').innerHTML=`${mobileWeekStripHtml(days,map)}<div class="mobileSelectedDayHead"><div><b>${d.getMonth()+1}월 ${d.getDate()}일 ${['일','월','화','수','목','금','토'][dow]}요일</b>${h?`<small class="${holidayClass(selected)}">${esc(h)}</small>`:''}${selectedDdayMarkerHtml(selected,'mobileSelectedDday')}</div><span class="mobileDayTotal">${esc(dayMeta)}</span><button type="button" class="mobileDiaryBtn ${hasDiary?'hasDiary':''}" data-diarydate="${selected}" title="${hasDiary?'다이어리 보기 · 작성됨':'다이어리 작성 · 미작성'}" aria-label="${hasDiary?'다이어리 작성됨':'다이어리 미작성'}">${diaryIconHtml(hasDiary)}</button><button type="button" class="mobileNonEmptyExpandBtn" data-mobile-expand-nonempty title="있는 구역 펴기" aria-label="있는 구역 펴기" aria-pressed="false">${expandPaperIcon(false)}</button><button type="button" class="mobileAddEvent" data-mobile-add="${selected}" aria-label="일정 추가">＋</button></div><div class="mobileAgenda" data-mobile-day-detail="1">${sections}</div>`;
  syncMobileNonEmptyExpandBtn($('#main'));
  bindItems();
  $$('.mobileDayTab').forEach(btn=>btn.onclick=()=>{ mobileSelectedDate=btn.dataset.mobileDate; render(); });
  $$('.mobileAgendaHead').forEach(btn=>btn.onclick=()=>{
    const key=btn.dataset.mobileSectionToggle;
    const section=btn.closest('.mobileAgendaSection');
    if(section?.dataset.mobileSectionEmpty==='1'){
      const foldKey=mobileSectionFoldKey(key);
      if(mobileEmptySectionsOpen.has(foldKey)) mobileEmptySectionsOpen.delete(foldKey); else mobileEmptySectionsOpen.add(foldKey);
      const collapsed=mobileSectionIsCollapsed(key,true);
      section.classList.toggle('collapsed',collapsed);
      btn.setAttribute('aria-expanded',String(!collapsed));
      const glyph=btn.querySelector('em'); if(glyph) glyph.textContent=collapsed?'▸':'▾';
      syncMobileNonEmptyExpandBtn($('#main'));
      return;
    }
    state.settings.mobileSectionsCollapsed=state.settings.mobileSectionsCollapsed||{};
    state.settings.mobileSectionsCollapsed[key]=!mobileSectionIsCollapsed(key,false);
    save();
    syncMobileNonEmptyExpandBtn($('#main'));
  });
  $('.mobileNonEmptyExpandBtn')?.addEventListener('click',expandMobileNonEmptySections);
  $('.mobileAddEvent')?.addEventListener('click',()=>openEvent(selected));
  $('.mobileDiaryBtn')?.addEventListener('click',()=>openDiary(selected));
  const detail=$('[data-mobile-day-detail]');
  if(detail){
    let sx=0,sy=0;
    detail.addEventListener('touchstart',e=>{ const t=e.touches?.[0]; if(t){sx=t.clientX;sy=t.clientY;} },{passive:true});
    detail.addEventListener('touchend',e=>{ const t=e.changedTouches?.[0]; if(!t) return; const dx=t.clientX-sx,dy=t.clientY-sy; if(Math.abs(dx)<65||Math.abs(dx)<=Math.abs(dy)*1.35) return; const i=keys.indexOf(mobileSelectedDate), ni=dx<0?i+1:i-1; if(ni>=0&&ni<keys.length){ mobileSelectedDate=keys[ni]; render(); } },{passive:true});
  }
  requestAnimationFrame(()=>{ const active=$('.mobileDayTab.selected'); active?.scrollIntoView({block:'nearest',inline:'center'}); });
}

function normalizedWeekdayWidths(){
  const raw=Array.isArray(state.settings?.weekdayWidths)?state.settings.weekdayWidths:[];
  const max=state.settings?.weekdayWidthMode==='px'?700:400;
  return Array.from({length:7},(_,i)=>Math.max(40,Math.min(max,Number(raw[i])||100)));
}
function weekdayGridTemplate(forceFit=false){
  const widths=normalizedWeekdayWidths();
  // v2.49: Keep individually customized weekday proportions but ALWAYS
  // distribute them across the available seven-day width. Pixel widths
  // smaller than the viewport previously left a blank strip after Sunday.
  return widths.map(v=>`minmax(0,${Math.max(1,v)}fr)`).join(' ');
}
function weekdayWidthShouldFit(main){
  // Weekday column weights still honor saved user adjustments.
  return true;
}
function applyWeekdayWidths(){
  const main=$('#main'); if(!main) return;
  if(window.matchMedia('(max-width:760px)').matches){
    main.style.removeProperty('--weekday-cols');
    main.style.removeProperty('--weekday-total');
    main.style.removeProperty('--weekday-board-total');
    main.classList.remove('weekdayFitMode','weekdayFixedMode');
    return;
  }
  main.classList.add('weekdayFitMode');
  main.classList.remove('weekdayFixedMode');
  main.style.setProperty('--weekday-cols',weekdayGridTemplate(true));
  main.style.setProperty('--weekday-total','100%');
  main.style.setProperty('--weekday-board-total','100%');
}

function bindWeekdayWidthResizers(){
  if(window.matchMedia('(max-width:760px)').matches) return;
  const main=$('#main'); if(!main) return;
  applyWeekdayWidths();
  const handles=[...main.querySelectorAll('[data-weekday-resize]')];
  handles.forEach(handle=>{
    handle.onpointerdown=e=>{
      if(e.button!==0) return;
      e.preventDefault(); e.stopPropagation();
      const idx=Number(handle.dataset.weekdayResize);
      if(!(idx>=0&&idx<7)) return;
      const heads=[...main.querySelectorAll('[data-weekday-index]')]
        .filter((el,pos,arr)=>arr.findIndex(x=>x.dataset.weekdayIndex===el.dataset.weekdayIndex)===pos)
        .sort((a,b)=>Number(a.dataset.weekdayIndex)-Number(b.dataset.weekdayIndex));
      if(heads.length<7) return;
      const widths=heads.map(h=>Math.max(56,h.getBoundingClientRect().width));
      const startX=e.clientX, min=56, max=700;
      // v2.26: 첫 드래그 순간 현재 보이는 7개 너비를 px로 고정한 뒤,
      // 선택한 요일 하나만 변경한다. 다른 요일은 절대 같이 줄어들지 않는다.
      state.settings.weekdayWidthMode='px';
      state.settings.weekdayWidths=widths.slice();
      state.settings.weekdayWidthReference=Math.max(0,main.clientWidth||0);
      document.body.classList.add('resizingWeekdayWidth');
      try{ handle.setPointerCapture(e.pointerId); }catch{}
      const move=ev=>{
        const dx=ev.clientX-startX;
        const next=widths.slice();
        next[idx]=Math.max(min,Math.min(max,widths[idx]+dx));
        state.settings.weekdayWidths=next;
        applyWeekdayWidths();
        if(main.classList.contains('multiCompactView')) scheduleMultiWeekCellFit();
      };
      const end=ev=>{
        handle.removeEventListener('pointermove',move); handle.removeEventListener('pointerup',end); handle.removeEventListener('pointercancel',end);
        document.body.classList.remove('resizingWeekdayWidth');
        try{ handle.releasePointerCapture(ev.pointerId); }catch{}
        save({rerender:false});
      };
      handle.addEventListener('pointermove',move);
      handle.addEventListener('pointerup',end);
      handle.addEventListener('pointercancel',end);
    };
    handle.ondblclick=e=>{
      e.preventDefault(); e.stopPropagation();
      state.settings.weekdayWidths=[100,100,100,100,100,100,100];
      state.settings.weekdayWidthMode='ratio';
      state.settings.weekdayWidthReference=0;
      applyWeekdayWidths();
      if(main.classList.contains('multiCompactView')) scheduleMultiWeekCellFit();
      save({rerender:false});
    };
  });
}

// v2.184: calendar unified display has its own day-specific order/period data.
// Neither the original calendar group nor the event's time, date, recurrence or
// classified order is changed by arranging a card within the same date.
const UNIFIED_PERIODS=[['morning','오전'],['afternoon','오후'],['evening','저녁'],['unassigned','미배정']];
function normalizeUnifiedCalendarDays(raw){
  const out={};
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return out;
  for(const [date,layout] of Object.entries(raw)){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!layout||typeof layout!=='object')continue;
    const validKey=k=>typeof k==='string'&&k.length>0&&k.length<=500;
    const order=Array.isArray(layout.order)?[...new Set(layout.order.filter(validKey))]:[];
    const sections=Object.fromEntries(Object.entries(layout.sections||{}).filter(([k,v])=>validKey(k)&&['morning','afternoon','evening','unassigned'].includes(v)));
    if(order.length||Object.keys(sections).length)out[date]={order,sections};
  }
  return out;
}
// v2.204: 통합 보기는 '주' 버튼을 한 번 더 눌러 들어가는 주 전용 보기입니다.
// (일·월 등 다른 보기에서는 항상 기본 보기로 돌아옵니다.)
function isUnifiedCalendarView(){
  return view==='week'&&!!state.settings.unifiedCalendar;
}
function updateUnifiedCalendarControls(){
  const enabled=isUnifiedCalendarView();
  const split=$('#unifiedCalendarSplit');
  if(!split)return;
  split.hidden=!enabled;
  const divided=!!state.settings.unifiedCalendarSplit;
  split.classList.toggle('active',divided);
  split.title=divided?'오전·오후·저녁 구역 해제':'오전·오후·저녁 구역 나누기';
  split.setAttribute('aria-label',split.title);
  split.setAttribute('aria-pressed',String(divided));
}
$('#unifiedCalendarSplit').onclick=()=>{
  if(!isUnifiedCalendarView())return;
  state.settings.unifiedCalendarSplit=!state.settings.unifiedCalendarSplit;
  save();
};
function unifiedCalendarInitialItems(es){
  // Same initial section sequence as detailed calendar; all source cards stay
  // in a single date list, including virtual preparation and purchase cards.
  const rank=e=>isPreparationManagedItem(e)?1:(
    e.kind==='anniversary'||e.kind==='appointment'?0:
    isQuickLaneItem(e)?2:e.kind==='payment'?3:4);
  return [...(es||[])].sort((a,b)=>rank(a)-rank(b));
}
function unifiedCalendarKey(card){
  if(card.classList.contains('wmGroupSummary'))return JSON.stringify(['summary',card.dataset.workGroup]);
  const d=card.dataset;
  return JSON.stringify(['event',d.eid||'',d.occurrence||'',d.prepKey||'',d.purchaseId||'']);
}
function unifiedCalendarDay(date){
  return state.settings.unifiedCalendarDays?.[date]||{order:[],sections:{}};
}
function unifiedCalendarDefaultPeriod(card,date){
  if(card.classList.contains('wmGroupSummary')||card.dataset.prepDay==='1'||card.dataset.purchaseDue==='1')return 'unassigned';
  const event=state.events.find(e=>String(e.id)===card.dataset.eid);
  if(!event)return 'unassigned';
  if(event.workMorning)return 'morning';
  if(event.allDay||!/^([01]\d|2[0-3]):[0-5]\d$/.test(event.start||'')||card.dataset.occurrence!==date)return 'unassigned';
  const hour=Number(event.start.slice(0,2));
  return hour<12?'morning':hour<18?'afternoon':'evening';
}
function unifiedCalendarPeriod(card,date,layout=unifiedCalendarDay(date)){
  return layout.sections?.[unifiedCalendarKey(card)]||unifiedCalendarDefaultPeriod(card,date);
}
function unifiedCalendarSorted(cards,layout){
  const rank=new Map(layout.order.map((key,i)=>[key,i]));
  return [...cards].sort((a,b)=>(rank.get(unifiedCalendarKey(a))??Infinity)-(rank.get(unifiedCalendarKey(b))??Infinity));
}
function unifiedCalendarDateHead(d,index,count,map){
  const date=ds(d),dow=d.getDay(),holiday=holidayLabel(date),today=date===ds(new Date()),hasDiary=!!state.diary[date]?.text;
  const marker=selectedDdayMarkerHtml(date,'unifiedDdayOffset');
  const css=[today?'today':'',dow===0?'sunday':'',dow===6?'saturday':'',holidayClass(date)].filter(Boolean).join(' ');
  return `<div class="unifiedDateHead ${css}" style="--unified-col:${index+1}" data-weekday-index="${index}" data-unified-head-date="${date}"><div class="unifiedDateLine"><b>${d.getMonth()+1}/${d.getDate()} <small>${['일','월','화','수','목','금','토'][dow]}</small></b>${marker}<button class="diaryBtn ${hasDiary?'hasDiary':''}" type="button" data-diarydate="${date}" title="${hasDiary?'다이어리 보기':'다이어리 작성'}" aria-label="다이어리">${diaryIconHtml(hasDiary)}</button><button class="unifiedAddEvent" data-unified-add="${date}" type="button" title="일정 추가" aria-label="일정 추가">＋</button></div>${holiday?`<small class="holidayName">${esc(holiday)}</small>`:''}<div class="unifiedDateLoad">${daySummaryHtml(date,map[date]||[])}</div>${count>1?`<span class="weekdayWidthHandle" data-weekday-resize="${index}" title="요일 너비 조절"></span>`:''}</div>`;
}
function renderUnifiedCalendar(){
  const week=view==='week',mobile=isMobileSchedule();
  const start=week?startWeek(cursor):cursor;
  const days=week?Array.from({length:7},(_,i)=>add(start,i)):[cursor];
  const last=days[days.length-1],map=buildOccurrenceMap(ds(start),ds(last),{calendarIds:focusedCalendarIds()});
  if(week)setRangeLabel(`${start.getFullYear()}. ${start.getMonth()+1}. ${start.getDate()} - ${last.getFullYear()}. ${last.getMonth()+1}. ${last.getDate()}${focusSuffix()}`,`${start.getMonth()+1}/${start.getDate()}–${last.getMonth()+1}/${last.getDate()}${compactFocusSuffix()}`);
  else setRangeLabel(`${ds(cursor)}${focusSuffix()}`,`${ds(cursor).slice(5).replace('-','/')}${compactFocusSuffix()}`);
  const keys=days.map(ds);
  if(mobile&&week&&!keys.includes(mobileSelectedDate)){
    const today=ds(new Date());
    mobileSelectedDate=keys.includes(today)?today:(keys.includes(ds(cursor))?ds(cursor):keys[0]);
  }
  const shown=mobile&&week?days.filter(d=>ds(d)===mobileSelectedDate):days;
  const main=$('#main');
  main.className=`unifiedCalendarView ${shown.length===7?'unifiedWeekView':'unifiedSingleView'}`;
  main.innerHTML=(mobile&&week?mobileWeekStripHtml(days,map):'')+`<div class="unifiedCalendarGrid" style="--unified-count:${shown.length}">${shown.map((d,i)=>{
    const date=ds(d);
    return `<div class="unifiedDayColumn" data-unified-date="${date}" style="--unified-col:${i+1}">${unifiedCalendarDateHead(d,i,shown.length,map)}<div class="unifiedDayList" data-dropdate="${date}">${unifiedCalendarInitialItems(map[date]).map(e=>eventItemHtml(e,false)).join('')}</div></div>`;
  }).join('')}</div>`;
  main.querySelectorAll('[data-mobile-date]').forEach(btn=>btn.onclick=()=>{
    mobileSelectedDate=btn.dataset.mobileDate;render();
  });
  main.querySelectorAll('[data-unified-add]').forEach(btn=>btn.onclick=()=>openEvent(btn.dataset.unifiedAdd));
}
function unifiedCalendarCards(column){
  return [...column.querySelectorAll('.unifiedDayList > .item,.unifiedDayList > .wmGroupSummary')];
}
// Keep existing keys from temporarily hidden/filtered calendars in the layout.
function unifiedMergeVisibleOrder(saved,visible,reordered){
  const set=new Set(visible),missing=reordered.slice(),result=[];
  for(const key of saved){
    if(set.has(key)){if(missing.length)result.push(missing.shift());}
    else result.push(key);
  }
  return [...new Set([...result,...missing])];
}
function unifiedReorderKeys(visible,source,target,before){
  if(!visible.includes(source)||source===target||target&&!visible.includes(target))return null;
  const next=visible.filter(k=>k!==source);
  const index=target?next.indexOf(target):next.length;
  next.splice(target?index+(before?0:1):index,0,source);
  return next;
}
function unifiedCommitArrangement(column,source,target='',before=false,period=''){
  const date=column.dataset.unifiedDate;
  if(!workMemoDateValid(date))return false;
  const cards=unifiedCalendarCards(column),visible=cards.map(unifiedCalendarKey);
  const layout=unifiedCalendarDay(date),sourceCard=cards.find(card=>unifiedCalendarKey(card)===source);
  if(!sourceCard||source===target)return false;
  if(period&&!UNIFIED_PERIODS.some(([id])=>id===period))return false;
  const next=unifiedReorderKeys(visible,source,target,before);
  if(!next)return false;
  const oldPeriod=unifiedCalendarPeriod(sourceCard,date,layout);
  if(next.every((k,i)=>k===visible[i])&&(!period||period===oldPeriod))return false;
  state.settings.unifiedCalendarDays=state.settings.unifiedCalendarDays||{};
  const sections={...layout.sections};
  if(period)sections[source]=period;
  state.settings.unifiedCalendarDays[date]={order:unifiedMergeVisibleOrder(layout.order,visible,next),sections};
  save();return true;
}
function unifiedMoveToPeriod(column,card,period){
  const source=unifiedCalendarKey(card);
  const zone=[...column.querySelectorAll('.unifiedDayList')].find(el=>el.dataset.unifiedPeriod===period);
  if(!zone)return false;
  const siblings=[...zone.children].filter(el=>el.matches('.item,.wmGroupSummary')&&el!==card);
  return unifiedCommitArrangement(column,source,siblings.length?unifiedCalendarKey(siblings.at(-1)):'',false,period);
}
function openUnifiedArrangeDialog(card,column){
  const old=document.querySelector('#unifiedArrangeDlg');if(old){old.close();old.remove();}
  const dlg=document.createElement('dialog');
  dlg.id='unifiedArrangeDlg';dlg.className='smallDlg unifiedArrangeDialog';
  const period=card.parentElement.dataset.unifiedPeriod||'';
  const siblings=[...card.parentElement.children].filter(el=>el.matches('.item,.wmGroupSummary'));
  const index=siblings.indexOf(card),key=unifiedCalendarKey(card);
  dlg.innerHTML=`<div class="unifiedArrangeHead"><b>일정 배치</b><button type="button" data-arrange-close aria-label="닫기">×</button></div><div class="unifiedArrangeActions"><button type="button" data-arrange="up" ${index<=0?'disabled':''}>↑ 위로</button><button type="button" data-arrange="down" ${index<0||index===siblings.length-1?'disabled':''}>↓ 아래로</button></div>${period?`<div class="unifiedArrangePeriods">${UNIFIED_PERIODS.map(([id,label])=>`<button type="button" data-arrange-period="${id}" ${id===period?'disabled':''}>${esc(label)}</button>`).join('')}</div>`:''}`;
  document.body.append(dlg);
  dlg.addEventListener('close',()=>dlg.remove(),{once:true});
  dlg.querySelector('[data-arrange-close]').onclick=()=>dlg.close();
  dlg.querySelectorAll('[data-arrange]').forEach(btn=>btn.onclick=()=>{
    const up=btn.dataset.arrange==='up',target=siblings[index+(up?-1:1)];dlg.close();
    if(target)unifiedCommitArrangement(column,key,unifiedCalendarKey(target),up,period);
  });
  dlg.querySelectorAll('[data-arrange-period]').forEach(btn=>btn.onclick=()=>{
    dlg.close();unifiedMoveToPeriod(column,card,btn.dataset.arrangePeriod);
  });
  dlg.showModal();
}
function finishUnifiedCalendar(main){
  if(!main?.classList.contains('unifiedCalendarView'))return;
  const split=!!state.settings.unifiedCalendarSplit;
  const columns=[...main.querySelectorAll('.unifiedDayColumn')];
  for(const column of columns){
    const date=column.dataset.unifiedDate,layout=unifiedCalendarDay(date);
    const original=column.querySelector('.unifiedDayList');
    const sorted=unifiedCalendarSorted([...original.children].filter(el=>el.matches('.item,.wmGroupSummary')),layout);
    if(!split)sorted.forEach(card=>original.appendChild(card));
    else{
      original.remove();
      UNIFIED_PERIODS.forEach(([id,label],i)=>{
        const zone=document.createElement('div');
        zone.className='unifiedDayList unifiedPeriod';
        zone.dataset.dropdate=date;zone.dataset.unifiedPeriod=id;
        zone.style.setProperty('--unified-row',String(i+2));
        zone.innerHTML=`<div class="unifiedPeriodHead ${id}">${esc(label)}</div>`;
        for(const card of sorted)if(unifiedCalendarPeriod(card,date,layout)===id)zone.appendChild(card);
        column.appendChild(zone);
      });
    }
  }
  bindItems(); // Original edit, complete, checklist and date-drop handlers.
  for(const column of columns){
    const date=column.dataset.unifiedDate;
    const cards=unifiedCalendarCards(column);
    for(const card of cards){
      const key=unifiedCalendarKey(card);
      const originalStart=card.draggable?card.ondragstart:null,originalEnd=card.ondragend;
      const originalOver=card.ondragover,originalDrop=card.ondrop,originalLeave=card.ondragleave;
      // Purchase dues, deadlines and work summaries can be arranged inside
      // the date without unlocking their original cross-date restrictions.
      card.draggable=true;
      card.ondragstart=e=>{
        if(e.target.closest('.unifiedArrangeBtn')){e.preventDefault();return;}
        if(originalStart)originalStart.call(card,e);
        else{
          activeDrag={type:'unifiedOrder',day:date,unifiedKey:key};
          card.classList.add('dragging');document.body.classList.add('calendarEventDragging');
          e.dataTransfer.effectAllowed='move';
          e.dataTransfer.setData('text/plain','calendar-unified-order');
        }
        if(activeDrag)activeDrag.unifiedKey=key;
      };
      card.ondragend=e=>{
        if(originalEnd)originalEnd.call(card,e);
        activeDrag=null;card.classList.remove('dragging');document.body.classList.remove('calendarEventDragging');
        main.querySelectorAll('.dropReady,.orderDropBefore,.orderDropAfter').forEach(el=>el.classList.remove('dropReady','orderDropBefore','orderDropAfter'));
      };
      const isOwnDate=payload=>payload?.unifiedKey&&payload.day===date;
      card.ondragover=e=>{
        const payload=activeDrag||readDragPayload(e.dataTransfer);
        if(!isOwnDate(payload)){if(originalOver)originalOver.call(card,e);return;}
        e.preventDefault();e.stopPropagation();
        if(payload.unifiedKey===key){e.dataTransfer.dropEffect='none';return;}
        e.dataTransfer.dropEffect='move';
        const rect=card.getBoundingClientRect(),before=e.clientY<rect.top+rect.height/2;
        card.classList.toggle('orderDropBefore',before);card.classList.toggle('orderDropAfter',!before);
      };
      card.ondragleave=e=>{
        if(originalLeave)originalLeave.call(card,e);
        card.classList.remove('orderDropBefore','orderDropAfter');
      };
      card.ondrop=e=>{
        const payload=activeDrag||readDragPayload(e.dataTransfer);
        if(!isOwnDate(payload)){if(originalDrop)originalDrop.call(card,e);return;}
        e.preventDefault();e.stopPropagation();
        const rect=card.getBoundingClientRect(),before=e.clientY<rect.top+rect.height/2;
        card.classList.remove('orderDropBefore','orderDropAfter');
        activeDrag=null;document.body.classList.remove('calendarEventDragging');
        unifiedCommitArrangement(column,payload.unifiedKey,key,before,card.parentElement.dataset.unifiedPeriod||'');
      };
      const arrange=document.createElement('button');arrange.type='button';arrange.className='unifiedArrangeBtn';
      arrange.textContent='⋮';arrange.title='순서 및 시간 구역 배치';arrange.setAttribute('aria-label',arrange.title);
      arrange.onclick=e=>{e.preventDefault();e.stopPropagation();openUnifiedArrangeDialog(card,column);};
      (card.querySelector('.itemRow')||card).appendChild(arrange);
    }
    for(const zone of column.querySelectorAll('.unifiedDayList')){
      const originalDrop=zone.ondrop,originalOver=zone.ondragover;
      zone.ondragover=e=>{
        const p=activeDrag||readDragPayload(e.dataTransfer);
        if(p?.unifiedKey&&p.day===date){e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='move';zone.classList.add('dropReady');return;}
        if(p?.type==='unifiedOrder'){e.dataTransfer.dropEffect='none';return;}
        if(originalOver)originalOver.call(zone,e);
      };
      zone.ondrop=e=>{
        const p=activeDrag||readDragPayload(e.dataTransfer);
        if(p?.unifiedKey&&p.day===date){
          e.preventDefault();e.stopPropagation();zone.classList.remove('dropReady');activeDrag=null;document.body.classList.remove('calendarEventDragging');
          const period=zone.dataset.unifiedPeriod||'';
          const cards=[...zone.children].filter(el=>el.matches('.item,.wmGroupSummary')&&unifiedCalendarKey(el)!==p.unifiedKey);
          unifiedCommitArrangement(column,p.unifiedKey,cards.length?unifiedCalendarKey(cards.at(-1)):'',false,period);return;
        }
        if(p?.type==='unifiedOrder'){e.preventDefault();e.stopPropagation();zone.classList.remove('dropReady');return;}
        if(originalDrop)originalDrop.call(zone,e);
      };
      zone.ondblclick=e=>{if(isBlankSectionDoubleClickTarget(e.target)&&!e.target.closest('.wmGroupSummary'))openEvent(date);};
    }
  }
  if(columns.length===7)bindWeekdayWidthResizers();
}

function renderWeek(){
  if(!isMobileSchedule() && state.settings?.weekViewMode==='compact'){ renderMultiWeek(1); return; }
  const s=startWeek(cursor), days=[0,1,2,3,4,5,6].map(i=>add(s,i)), map=buildOccurrenceMap(ds(s),ds(days[6]),{calendarIds:focusedCalendarIds()});
  setRangeLabel(`${s.getFullYear()}. ${s.getMonth()+1}. ${s.getDate()} - ${days[6].getFullYear()}. ${days[6].getMonth()+1}. ${days[6].getDate()}${focusSuffix()}`,`${s.getMonth()+1}/${s.getDate()}–${days[6].getMonth()+1}/${days[6].getDate()}${compactFocusSuffix()}`);
  if(isMobileSchedule()){ renderMobileSchedule(days,map); return; }
  $('#main').className='laneView weekLaneView';
  $('#main').innerHTML=scheduleWeekBoard(days,map);
  bindItems(); bindScheduleLanes(); bindWeekdayWidthResizers();
}
// v2.45: 월 칸의 실제 남는 높이에 따라 표시 개수 자동 결정.
function monthCellEventsHtml(date, es){
  const priority=e=>e.kind==='anniversary'?0:e.kind==='appointment'?1:isQuickLaneItem(e)?2:e.kind==='payment'?3:4;
  const ordered=[...(es||[])].sort((a,b)=>priority(a)-priority(b));
  const common=ordered.filter(e=>!isPreparationManagedItem(e)&&(e.kind==='anniversary' || e.kind==='appointment'));
  const prep=ordered.filter(e=>isPreparationLaneItem(e));
  const quick=ordered.filter(e=>!isPreparationManagedItem(e)&&isQuickLaneItem(e));
  const payments=ordered.filter(isSharedPaymentLaneItem);
  const normal=companyPaymentFirst(ordered.filter(isCalendarLaneItem));
  return `${commonTopLaneHtml(common,true)}${prepLaneHtml(prep,true)}${quickLaneHtml(quick,true)}${paymentLaneHtml(payments,true)}${normal.map(e=>eventItemHtml(e,true)).join('')}<button type="button" class="moreEventsBtn" data-more-date="${esc(date)}" hidden></button>`;
}
// 모든 카드를 배치한 뒤 실제 셀의 높이로 판단한다. 넘치는 경우에만 +N 표시.
function fitMonthCellEvents(){
  const root=$('#main');
  if(!root?.classList.contains('month')) return;
  for(const cell of root.querySelectorAll('.cell')){
    const more=cell.querySelector('.moreEventsBtn');
    if(!more) continue;
    const items=[...cell.querySelectorAll('.item,.wmGroupSummary')];
    const lanes=[...cell.querySelectorAll('.commonTopLane,.prepLane,.quickLane,.paymentLane,.quickCalGroup')];
    for(const item of items) item.style.removeProperty('display');
    for(const lane of lanes) lane.style.removeProperty('display');
    more.hidden=true;
    more.textContent='';
    if(!items.length) continue;
    const pad=parseFloat(getComputedStyle(cell).paddingBottom)||0;
    const bottom=cell.getBoundingClientRect().bottom;
    const last=items[items.length-1];
    if(last.getBoundingClientRect().bottom<=bottom-pad+0.5) continue;
    // 버튼 높이를 확보한 상태에서 마지막 일정부터 하나씩 접는다.
    more.hidden=false;
    const limit=bottom-Math.max(pad,more.getBoundingClientRect().height+7);
    let hidden=0;
    for(let i=items.length-1;i>=0;i--){
      if(lastVisibleMonthItemBottom(items)<=limit+0.5) break;
      items[i].style.display='none';
      hidden++;
      for(const lane of lanes.slice().reverse()){
        if(!lane.querySelector('.item:not([style*="display: none"]),.wmGroupSummary:not([style*="display: none"])')) lane.style.display='none';
      }
    }
    more.textContent=`+ ${hidden}건`;
    more.hidden=hidden===0;
  }
}
function lastVisibleMonthItemBottom(items){
  for(let i=items.length-1;i>=0;i--){
    if(items[i].getClientRects().length) return items[i].getBoundingClientRect().bottom;
  }
  return -Infinity;
}
let monthFitFrame=0;
function scheduleMonthCellFit(){
  cancelAnimationFrame(monthFitFrame);
  monthFitFrame=requestAnimationFrame(()=>{fitMonthCellEvents();});
}
window.addEventListener('resize',scheduleMonthCellFit);
function openDayList(date){
  const map=buildOccurrenceMap(date,date,{calendarIds:focusedCalendarIds(),includeCommon:view!=='month'||!calendarFocusIds.size||state.settings.monthShowCommonWithFocus!==false});
  const h=holidayLabel(date);
  $('#dayListTitle').textContent=`${date}${h?` · ${h}`:''}`;
  $('#dayListBody').innerHTML=groupHtml(date,map[date]||[]);
  openDialog($('#dayListDlg')); bindItems();
}
$('#closeDayList').onclick=()=>closeDialog($('#dayListDlg'));

// v2.46: 주간 압축 보기에서도 영역 순서(공통→준비→Quick→납부→캘린더)를 유지한다.
// 같은 캘린더에 속하는 일반 일정은 사용자 설정 캘린더 순서대로 모아서 보여준다.
function orderedMultiWeekEvents(es){
  const events=(es||[]);
  const calPositions=new Map(cals().map((c,i)=>[c.id,i]));
  const laneRank=e=>{
    if(!isPreparationManagedItem(e)&&(e.kind==='anniversary'||e.kind==='appointment')) return 0;
    if(isPreparationLaneItem(e)) return 1;
    if(!isPreparationManagedItem(e)&&isQuickLaneItem(e)) return 2;
    if(isSharedPaymentLaneItem(e)) return 3;
    return 4;
  };
  return events.map((e,index)=>({e,index,lane:laneRank(e)}))
    .sort((a,b)=>{
      if(a.lane!==b.lane) return a.lane-b.lane;
      // 영역 안에서는 캘린더 설정에서 저장한 순서(부속 캘린더 포함)를 따른다.
      if(a.lane===2||a.lane===3||a.lane===4){
        const ar=topAncestor(a.e.calId),br=topAncestor(b.e.calId);
        if(a.lane===4&&ar?.id&&ar.id===br?.id){
          const paymentRank=Number(isCompanyPayment(b.e))-Number(isCompanyPayment(a.e));
          if(paymentRank)return paymentRank;
        }
        const ca=calPositions.get(a.e.calId)??99999;
        const cb=calPositions.get(b.e.calId)??99999;
        if(ca!==cb) return ca-cb;
      }
      // 같은 영역/캘린더 안에서 사용자가 지정한 순서를 훼손하지 않는다.
      return a.index-b.index;
    }).map(x=>x.e);
}
function multiWeekCellEventsHtml(date, es, weeks){
  const ordered=orderedMultiWeekEvents(es);
  // 실제 셀에 들어가는 일정 개수는 기존 자동 높이 계산을 그대로 사용한다.
  return `<div class="multiCompactEvents">${ordered.map(e=>eventItemHtml(e,true)).join('')}</div><button type="button" class="multiCompactMore" data-more-date="${esc(date)}" hidden></button>`;
}
function fitMultiWeekCellEvents(){
  const root=$('#main');
  if(!root || !root.classList.contains('multiCompactView')) return;
  root.querySelectorAll('.multiCompactCell').forEach(cell=>{
    const box=cell.querySelector('.multiCompactEvents');
    const more=cell.querySelector('.multiCompactMore');
    if(!box || !more) return;
    const items=[...box.children].filter(el=>el.matches('.item,.wmGroupSummary'));
    items.forEach(el=>{ el.style.display=''; });
    more.hidden=true;
    more.textContent='';
    if(!items.length) return;

    const cellRect=cell.getBoundingClientRect();
    const cs=getComputedStyle(cell);
    const padBottom=parseFloat(cs.paddingBottom)||0;
    const naturalBottom=cellRect.bottom-padBottom;
    const lastBottom=items[items.length-1].getBoundingClientRect().bottom;
    // 전부 들어가면 +N 없이 모두 표시한다.
    if(lastBottom<=naturalBottom+0.5) return;

    // 넘치는 경우에만 +N 버튼 자리를 남기고 실제로 들어가는 개수를 계산한다.
    const moreH=14;
    const fitBottom=cellRect.bottom-Math.max(padBottom,moreH+4);
    let visibleCount=0;
    for(const item of items){
      if(item.getBoundingClientRect().bottom<=fitBottom+0.5) visibleCount++;
      else break;
    }
    items.forEach((item,i)=>{ if(i>=visibleCount) item.style.display='none'; });
    const hiddenCount=Math.max(0,items.length-visibleCount);
    if(hiddenCount){
      more.textContent=`+${hiddenCount}`;
      more.hidden=false;
    }
  });
}
let multiWeekFitRaf=0;
function scheduleMultiWeekCellFit(){
  cancelAnimationFrame(multiWeekFitRaf);
  multiWeekFitRaf=requestAnimationFrame(fitMultiWeekCellEvents);
}
function renderMultiWeek(weeks=2){
  const s=startWeek(cursor), total=weeks*7, allDays=[...Array(total)].map((_,i)=>add(s,i)), map=buildOccurrenceMap(ds(s),ds(allDays[allDays.length-1]),{calendarIds:focusedCalendarIds()});
  const last=allDays[allDays.length-1];
  setRangeLabel(`${s.getFullYear()}. ${s.getMonth()+1}. ${s.getDate()} - ${last.getFullYear()}. ${last.getMonth()+1}. ${last.getDate()}${focusSuffix()}`,`${s.getMonth()+1}/${s.getDate()}–${last.getMonth()+1}/${last.getDate()}${compactFocusSuffix()}`);
  if(isMobileSchedule()){ renderMobileSchedule(allDays,map); return; }
  $('#main').className=`multiCompactView weeks${weeks}`;
  $('#main').style.setProperty('--multi-weeks',String(weeks));
  const heads=['월','화','수','목','금','토','일'].map((x,i)=>`<div class="multiCompactWeekday ${i===5?'saturday':i===6?'sunday':''}" data-weekday-index="${i}">${x}<span class="weekdayWidthHandle" data-weekday-resize="${i}" title="좌우로 드래그해 ${x}요일만 너비 조절 · 더블클릭하면 전체 기본 너비로 초기화"></span></div>`).join('');
  const today=ds(new Date());
  const cells=allDays.map(d=>{
    const key=ds(d), es=map[key]||[], h=holidayLabel(key), dow=d.getDay();
    const cls=[key===today?'today':'',holidayClass(key),dow===0?'sunday':'',dow===6?'saturday':''].filter(Boolean).join(' ');
    return `<div class="multiCompactCell ${cls}" data-dropdate="${key}" ondblclick="window.__newEvent?.('${key}')"><div class="multiCompactDate"><span class="multiCompactDatePair"><span>${d.getDate()}</span><small>${['일','월','화','수','목','금','토'][dow]}</small></span><b title="${h?esc(h):''}">${h?esc(h):''}</b></div>${selectedDdayMarkerHtml(key,'multiDdayOffset')}${multiWeekCellEventsHtml(key,es,weeks)}</div>`;
  }).join('');
  $('#main').innerHTML=heads+cells;
  bindItems();
  $$('.multiCompactMore').forEach(btn=>btn.onclick=e=>{e.stopPropagation();openDayList(btn.dataset.moreDate)});
  scheduleMultiWeekCellFit();
  bindWeekdayWidthResizers();
}
function updateMonthCommonToggle(){
  const label=$('#monthCommonToggleLabel'), box=$('#monthCommonToggle');
  if(!label||!box) return;
  label.hidden=(view!=='month');
  box.disabled=(calendarFocusIds.size===0);
  label.title=calendarFocusIds.size===0?'특정 캘린더를 선택하면 공통일정 표시를 선택할 수 있습니다.':'선택한 캘린더와 공통일정을 함께 표시합니다.';
  box.checked=state.settings.monthShowCommonWithFocus!==false;
}
$('#monthCommonToggle')?.addEventListener('change',e=>{
  state.settings.monthShowCommonWithFocus=!!e.target.checked;
  save();
});
function renderMonth(){
  const y=cursor.getFullYear(),m=cursor.getMonth(),first=new Date(y,m,1),s=startWeek(first);
  // 현재 달이 실제로 차지하는 주 수(4/5/6주)만 렌더링합니다.
  // 예: 2026년 10월은 9/28~11/1의 5주만 보여주고, 11/2~11/8은 불필요하므로 만들지 않습니다.
  const monthDays=new Date(y,m+1,0).getDate();
  const mondayOffset=(first.getDay()+6)%7;
  const weekCount=Math.ceil((mondayOffset+monthDays)/7);
  const totalCells=weekCount*7;
  const showPurchasesInMonth=!calendarFocusIds.size||focusedCalendarList().some(c=>c.name.trim()==='구매목록');
  const end=add(s,totalCells-1),map=buildOccurrenceMap(ds(s),ds(end),{calendarIds:focusedCalendarIds(),includeCommon:!calendarFocusIds.size||state.settings.monthShowCommonWithFocus!==false,includePurchases:showPurchasesInMonth});
  setRangeLabel(`${y}년 ${m+1}월${focusSuffix()}`,`${y}.${m+1}${compactFocusSuffix()}`);
  $('#main').className='month';
  $('#main').style.setProperty('--month-weeks',String(weekCount));
  const heads=['월','화','수','목','금','토','일'].map((x,i)=>`<div class="weekdayHeader ${i===5?'saturday':i===6?'sunday':''}" data-weekday-index="${i}">${x}<span class="weekdayWidthHandle" data-weekday-resize="${i}" title="좌우로 드래그해 ${x}요일만 너비 조절 · 더블클릭하면 전체 기본 너비로 초기화"></span></div>`).join('');
  const cells=[...Array(totalCells)].map((_,i)=>{
    const d=add(s,i),key=ds(d),es=map[key]||[],hasDiary=!!state.diary[key]?.text,h=holidayLabel(key),dow=d.getDay();
    const cellClass=[d.getMonth()!==m?'other':'',holidayClass(key),dow===0?'sunday':'',dow===6?'saturday':''].filter(Boolean).join(' ');
    const ddayMarker=selectedDdayMarkerHtml(key,'monthDdayOffset');
    // v2.36: 월간 상단은 1줄. D-day는 날짜 왼쪽, 공휴일과 일기는 오른쪽.
    return `<div class="cell ${cellClass}" data-dropdate="${key}" ondblclick="window.__newEvent?.('${key}')"><div class="mhead monthInlineDateHead"><div class="monthHeadLeft">${ddayMarker}</div><span class="monthDateGroup"><span class="monthDateNumber">${d.getDate()}</span><span class="monthDateDow">${['일','월','화','수','목','금','토'][dow]}</span></span><div class="monthHeadRight">${h?`<span class="holidayName monthInlineHoliday" title="${esc(h)}">${esc(h)}</span>`:''}<button type="button" class="diaryBtn ${hasDiary?'hasDiary':''}" data-diarydate="${key}" title="${hasDiary?'다이어리 보기 · 작성됨':'다이어리 작성 · 미작성'}" aria-label="${hasDiary?'다이어리 작성됨':'다이어리 미작성'}">${diaryIconHtml(hasDiary)}</button></div></div>${monthCellEventsHtml(key,es)}</div>`;
  }).join('');
  $('#main').innerHTML=heads+cells; bindItems(); bindWeekdayWidthResizers(); scheduleMonthCellFit();
}

const DAY_LANE_HEIGHT_DEFAULTS={common:112,prep:132,quick:112,payment:112,calendar:176};
function dayLaneHeight(key,type='calendar'){
  state.settings.dayLaneHeights=state.settings.dayLaneHeights||{};
  const stored=Number(state.settings.dayLaneHeights[key]);
  return stored?Math.max(52,Math.min(640,stored)):(DAY_LANE_HEIGHT_DEFAULTS[type]||176);
}
function dayResizableSectionHtml(key,innerHtml,{type='calendar',color='#d9d9d9'}={}){
  const h=dayLaneHeight(key,type);
  state.settings.dayLaneManual=state.settings.dayLaneManual||{};
  const manual=!!state.settings.dayLaneManual[key];
  return `<section class="dayResizableSection ${manual?'manualDayHeight':''}" data-day-lane-key="${esc(key)}" style="--day-lane-h:${h}px;--day-lane-color:${esc(color)}"><div class="dayResizableContent">${innerHtml}</div><div class="dayLaneHeightResizer" data-day-lane-resize="${esc(key)}" data-day-lane-type="${esc(type)}" title="위아래로 드래그해 구역 높이 조절 · 더블클릭 자동높이"><span></span></div></section>`;
}
function dayViewGroupHtml(date,es){
  const filtering=calendarFocusIds.size>0;
  const commonTopHtml=dayResizableSectionHtml('common',commonTopLaneHtml(es,false,true),{type:'common',color:'#d9b5cc'});
  const prepInner=prepLaneHtml(es,false,!filtering), quickInner=quickLaneHtml(es,false,!filtering), paymentInner=paymentLaneHtml(es,false,!filtering);
  const prepHtml=prepInner?dayResizableSectionHtml('prep',prepInner,{type:'prep',color:'#b8c8ef'}):'';
  const quickHtml=quickInner?dayResizableSectionHtml('quick',quickInner,{type:'quick',color:'#cfd5dc'}):'';
  const paymentHtml=paymentInner?dayResizableSectionHtml('payment',paymentInner,{type:'payment',color:'#e6d399'}):'';
  const appointmentEvents=(es||[]).filter(e=>e.kind==='appointment'&&!isPreparationManagedItem(e));
  const quickEvents=(es||[]).filter(e=>isQuickLaneItem(e)&&!isPreparationManagedItem(e));
  const workEvents=(es||[]).filter(isCalendarLaneItem);
  let html='';
  const visible=displayCals(), visibleIds=new Set(visible.map(c=>c.id));
  let total=appointmentEvents.reduce((sum,e)=>sum+workloadDuration(e),0) + quickEvents.reduce((sum,e)=>sum+workloadDuration(e),0), totalCapacity=0, hasUnknownCapacity=false, blockedRootCount=0;
  for(const root of topLevelCals()){
    const members=[root,...descendants(root.id)].filter(c=>visibleIds.has(c.id));
    if(!members.length) continue;
    const memberIds=new Set(members.map(c=>c.id));
    const groupEvents=companyPaymentFirst(workEvents.filter(e=>memberIds.has(e.calId)));
    if(!groupEvents.length) continue;
    const rootSum=groupEvents.filter(e=>!isPreparationManagedItem(e)&&e.kind!=='payment').reduce((sum,e)=>sum+workloadDuration(e),0);
    total+=rootSum;
    const rootCapInfo=capacityForDate(root,date);
    if(rootCapInfo.blocked) blockedRootCount++;
    if(rootCapInfo.unknown) hasUnknownCapacity=true; else totalCapacity+=rootCapInfo.hours;
    const singleChildOnly=!visibleIds.has(root.id)&&members.length===1;
    const displayCal=singleChildOnly?members[0]:root;
    const rootCollapsed=isDayCalCollapsed(date,displayCal.id);
    const blockedTitle=rootCapInfo.blocked?' · 가용시간 차단 일정 있음':'';
    let body=`<div class="group calendarTreeGroup ${rootCollapsed?'collapsed':''}" style="--group-color:${esc(displayCal.color)}"><div class="groupHead" style="background:${esc(displayCal.color)}55" title="${esc(displayCal.name)}${blockedTitle}">${dayCalHeadHtml(date,displayCal,rootSum,rootCapInfo.hours,rootCapInfo.unknown)}</div><div class="dayCalGroupBody laneMergedDayItems">`;
    body+=laneOrderedItemsHtml(groupEvents,displayCal.id);
    body+=`</div></div>`;
    html+=dayResizableSectionHtml(`cal:${displayCal.id}`,body,{type:'calendar',color:displayCal.color});
  }
  const overallOver=!hasUnknownCapacity && totalCapacity>0 && total>totalCapacity;
  let capacitySummary=hasUnknownCapacity
    ? `${totalCapacity?` · 확인된 가용 ${fmtH(totalCapacity)}`:''} · 일부 가용시간 미정`
    : (totalCapacity?` / 캘린더 가용 ${fmtH(totalCapacity)}`:'');
  if(blockedRootCount) capacitySummary+=` · 가용차단 ${blockedRootCount}개`;
  return commonTopHtml+prepHtml+quickHtml+paymentHtml+html+`<div class="dayTotal ${overallOver?'overallOver':''}">총 계획 ${fmtH(total)}${capacitySummary}</div>`;
}
function fitAllDayLaneHeights(){
  const sections=$$('.dayResizableSection');
  if(!sections.length) return;
  state.settings.dayLaneHeights=state.settings.dayLaneHeights||{};
  state.settings.dayLaneManual=state.settings.dayLaneManual||{};
  sections.forEach(section=>{
    const key=section.dataset.dayLaneKey||'';
    const content=section.querySelector('.dayResizableContent');
    const resizer=section.querySelector('.dayLaneHeightResizer');
    const resizerH=Math.ceil(resizer?.getBoundingClientRect().height||8);
    const natural=naturalStackHeight(content);
    const h=Math.max(52,Math.min(640,natural+resizerH+2));
    state.settings.dayLaneHeights[key]=h;
    state.settings.dayLaneManual[key]=true;
    section.classList.add('manualDayHeight');
    section.style.setProperty('--day-lane-h',`${h}px`);
  });
  save({rerender:false});
}


function bindDayViewResizers(){
  $('[data-auto-fit-day-lanes]')?.addEventListener('click',e=>{ e.preventDefault(); e.stopPropagation(); fitAllDayLaneHeights(); });
  $$('.dayResizableSection').forEach(section=>{
    section.ondblclick=e=>{
      if(!isBlankSectionDoubleClickTarget(e.target)) return;
      e.preventDefault(); e.stopPropagation();
      const date=section.closest('.dayResizableBoard')?.dataset.dropdate||ds(cursor);
      const key=section.dataset.dayLaneKey||'';
      openEventForSection(date,key);
    };
  });
  $$('[data-day-lane-resize]').forEach(handle=>{
    handle.ondblclick=e=>{
      e.preventDefault(); e.stopPropagation();
      const key=handle.dataset.dayLaneResize;
      state.settings.dayLaneHeights=state.settings.dayLaneHeights||{};
      state.settings.dayLaneManual=state.settings.dayLaneManual||{};
      delete state.settings.dayLaneHeights[key];
      delete state.settings.dayLaneManual[key];
      const section=handle.closest('.dayResizableSection');
      section?.classList.remove('manualDayHeight');
      section?.style.removeProperty('--day-lane-h');
      save({rerender:false});
    };
    handle.onpointerdown=e=>{
      if(e.pointerType==='mouse' && e.button!==0) return;
      e.preventDefault(); e.stopPropagation();
      const section=handle.closest('.dayResizableSection'), key=handle.dataset.dayLaneResize;
      if(!section) return;
      state.settings.dayLaneManual=state.settings.dayLaneManual||{};
      state.settings.dayLaneManual[key]=true;
      section.classList.add('manualDayHeight');
      const startY=e.clientY, startH=Math.max(52,Math.round(section.getBoundingClientRect().height||dayLaneHeight(key,handle.dataset.dayLaneType||'calendar')));
      section.style.setProperty('--day-lane-h',`${startH}px`);
      let currentH=startH;
      handle.setPointerCapture?.(e.pointerId);
      document.body.classList.add('resizingDayLane');
      const move=ev=>{
        currentH=Math.max(52,Math.min(640,startH+(ev.clientY-startY)));
        section.style.setProperty('--day-lane-h',`${Math.round(currentH)}px`);
      };
      const up=ev=>{
        handle.removeEventListener('pointermove',move);
        handle.removeEventListener('pointerup',up);
        handle.removeEventListener('pointercancel',up);
        document.body.classList.remove('resizingDayLane');
        const h=Math.max(52,Math.min(640,Math.round(currentH)));
        state.settings.dayLaneHeights=state.settings.dayLaneHeights||{};
        state.settings.dayLaneHeights[key]=h;
        save({rerender:false});
        try{handle.releasePointerCapture?.(ev.pointerId)}catch{}
      };
      handle.addEventListener('pointermove',move);
      handle.addEventListener('pointerup',up,{once:true});
      handle.addEventListener('pointercancel',up,{once:true});
    };
    handle.onwheel=e=>{
      e.preventDefault(); e.stopPropagation();
      const section=handle.closest('.dayResizableSection'), key=handle.dataset.dayLaneResize;
      if(!section) return;
      state.settings.dayLaneHeights=state.settings.dayLaneHeights||{};
      state.settings.dayLaneManual=state.settings.dayLaneManual||{};
      state.settings.dayLaneManual[key]=true; section.classList.add('manualDayHeight');
      const current=Math.max(52,Math.round(section.getBoundingClientRect().height||dayLaneHeight(key,handle.dataset.dayLaneType||'calendar')));
      const next=Math.max(52,Math.min(640,current+(e.deltaY>0?16:-16)));
      state.settings.dayLaneHeights[key]=next; section.style.setProperty('--day-lane-h',`${next}px`); save({rerender:false});
    };
  });
}

function renderDay(){
  const d=ds(cursor),map=buildOccurrenceMap(d,d,{calendarIds:focusedCalendarIds()}),hasDiary=!!state.diary[d]?.text;
  const h=holidayLabel(d); setRangeLabel(`${d}${focusSuffix()}`,`${d.slice(5).replace('-', '/')}${compactFocusSuffix()}`); $('#main').className='daySingle';
  $('#main').innerHTML=`<div class="dayCompactTop"><span class="dayCompactDate">${d.slice(5).replace('-', '/')} <small class="dayCompactDow">${['일','월','화','수','목','금','토'][parse(d).getDay()]}</small></span><span class="dayCompactDday">${selectedDdayMarkerHtml(d,'dayViewDdayOffset')}</span><span class="dayCompactRight">${h?`<span class="dayCompactHoliday" title="${esc(h)}">${esc(h)}</span>`:''}<button type="button" class="diaryBtn ${hasDiary?'hasDiary':''}" data-diarydate="${d}" title="${hasDiary?'다이어리 보기 · 작성됨':'다이어리 작성 · 미작성'}">${diaryIconHtml(hasDiary)}</button></span></div><div class="dayResizableBoard" data-dropdate="${d}" ondblclick="window.__newEvent?.('${d}')">${dayViewGroupHtml(d,map[d]||[])}</div>`; bindItems(); bindDayViewResizers();
}
function renderList(){
  const start=ds(add(new Date(),-30)),end=ds(add(new Date(),365));
  const allowed=focusedCalendarIds();
  const selected=focusedCalendarList();
  const map=buildOccurrenceMap(start,end,{calendarIds:allowed});
  const rows=[]; for(const [date,es] of Object.entries(map)) for(const e of es){ if((e._occurrenceStart||e.date)===date) rows.push({date,e}); }
  const label=focusLabel();
  setRangeLabel(selected.length?`${label} 관련 일정`:'일정 목록',selected.length?`${label} 목록`:'목록'); $('#main').className='listView';
  let last='';
  let top='';
  if(selected.length){
    const sourceEvents=state.events.filter(e=>allowed?.has(e.calId));
    const manualFixed=state.fixed.filter(f=>allowed?.has(f.calId));
    const color=selected[0]?.color||'#d9d9d9';
    top=`<div class="calendarFocusHeader" style="border-left-color:${esc(color)}"><div><b>${esc(label)}</b><small>선택 ${selected.length}개 · 관련 일정 ${sourceEvents.length}개 · 날짜지정 ${manualFixed.length}개 · 공통 일정은 항상 함께 표시</small></div><button id="clearCalendarFocus" type="button">전체 일정 보기</button></div>`;
    if(manualFixed.length){
      top+=`<div class="calendarFocusFixed"><b>날짜 지정 배치 업무</b>${manualFixed.map(f=>`<button type="button" class="focusFixedItem" data-fid="${esc(f.id)}" style="border-left-color:${esc(cal(f.calId).color)}"><span>${esc(f.name)}</span><small>${esc(calendarPath(f.calId))} · ${esc(durationLabel(f))}</small></button>`).join('')}</div>`;
    }
  }
  const note=`<div class="listNote">오늘 기준 과거 30일 ~ 앞으로 1년의 ${selected.length?'선택한 캘린더 관련 일정과 공통 ':'전체 '}일정입니다. 반복 일정도 각 발생일에 표시됩니다.</div>`;
  $('#main').innerHTML=top+note+(rows.map(({date,e})=>{let h='';if(last!==date){last=date;h=`<div class="listDate ${holidayClass(date)}">${date}${holidayLabel(date)?` · ${esc(holidayLabel(date))}`:''}</div>`}return h+eventItemHtml(e);}).join('')||'<div class="empty">등록된 일정이 없습니다.</div>');
  $('#clearCalendarFocus')?.addEventListener('click',()=>{calendarFocusIds.clear(); render();});
  $$('.focusFixedItem').forEach(x=>x.onclick=()=>openFixed(x.dataset.fid));
  bindItems();
}

// v2.82 · 날짜별 업무 메모. 기존 event / prep / purchase 원본과 완료 상태를 공유합니다.
const isTodayWorkPopup = new URLSearchParams(window.location.search).get('todayWorkPopup')==='1';
let workMemoVisible=false;
let workMemoDate=ds(add(new Date(),-1));
// Each independent window keeps its own chosen day. Using _blank prevents a second
// day's popup from overwriting the first popup window.
let workPopupFollowToday=false;
// v2.94: 업무 카드만 주소창 없이 띄우는 문서 PIP. 브라우저 미지원 시 기존 일반 창 사용.
// PIP는 페이지당 1개만 열 수 있으므로 여러 날을 동시에 보려면 일반 창 옵션도 유지합니다.
async function openTodayWorkWindow(date=ds(new Date()),{normalWindow=false}={}){
  const selected=workMemoDateValid(date)?date:ds(new Date());
  const url=new URL(window.location.href);
  url.searchParams.set('todayWorkPopup','1');
  url.searchParams.set('workPopupDate',selected);
  url.hash='';
  if(!normalWindow && !isTodayWorkPopup && window.documentPictureInPicture?.requestWindow){
    try{
      // 클릭 사용자 동작 안에서 바로 요청해야 브라우저가 허용합니다.
      const grantUid=currentUser?.uid;
      const grantAllowed=!!grantUid&&privacyLock.canOpenPip(grantUid);
      const pip=await window.documentPictureInPicture.requestWindow({width:455,height:740,disallowReturnToOpener:true});
      pip.document.title=`${workMemoShortDate(selected)} 업무 · 아도라블`;
      pip.document.documentElement.style.cssText='width:100%;height:100%;margin:0;overflow:hidden';
      pip.document.body.style.cssText='margin:0;width:100%;height:100%;background:#f5f7fa;overflow:hidden';
      const iframe=pip.document.createElement('iframe');
      iframe.title=`${workMemoShortDate(selected)} 날짜별 업무 목록`;
      // One-time in-memory grant for this actual PiP iframe, from an unlocked calendar only.
      let granted=grantAllowed;
      pip.__calendarClaimPip=(child,uid)=>{if(!granted||uid!==grantUid||child!==iframe.contentWindow)return false;granted=false;return true;};
      iframe.src=url.href;
      iframe.style.cssText='display:block;width:100%;height:100%;border:0;margin:0;padding:0;background:#fff';
      pip.document.body.appendChild(iframe);
      return;
    }catch(err){console.warn('주소창 없는 업무 창을 열 수 없어 일반 창으로 전환합니다.',err);}
  }
  const width=485,height=780;
  const left=Math.max(0,Math.round(window.screenX+Math.max(0,(window.outerWidth-width)/2)));
  const top=Math.max(0,Math.round(window.screenY+45));
  const popup=window.open(url.href,'_blank',`popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`);
  if(!popup){alert('팝업이 차단되었어. 이 사이트의 팝업을 허용한 다음 다시 눌러줘.');return;}
  popup.focus();
}
function setWorkMemoPopupDate(date,{followToday=false}={}){
  if(!workMemoDateValid(date))return;
  workMemoDate=date;
  if(isTodayWorkPopup){
    workPopupFollowToday=followToday;
    const url=new URL(window.location.href);
    url.searchParams.set('workPopupDate',date);
    window.history.replaceState(window.history.state,'',url.href);
    document.title=`${workMemoShortDate(date)} 업무 · 아도라블`;
  }
  renderWorkMemoPanel();
}
function exitTodayWorkPopup(){
  if(window.parent!==window){try{if(typeof window.parent.__calendarClaimPip==='function'){window.parent.close();return;}}catch{}}
  if(window.opener && !window.opener.closed){window.close();return;}
  const url=new URL(window.location.href);url.searchParams.delete('todayWorkPopup');url.searchParams.delete('workPopupDate');
  window.location.assign(url.href);
}

// v2.130 · 업무 보드 전용 날짜 표시 설정 (실제 일정/Firebase에는 영향을 주지 않음).
// 명시적으로 선택하지 않은 경우에는 기존 창 너비별 연속 날짜 보기를 사용합니다.
const WM_DATES_KEY='myCalendar:workBoardSelectedDates:v2.130';
let wmSelectedBoardDates=null;
let wmDatesLoadedFor='';
let wmDatePickerVisible=false;
let wmDatePickerDraft=[];
let wmDatePickerAnchor='';
let wmDragPointerStartedOnControl=false;
let wmDraggedTask=null;
function wmSelectedDaysStorageKey(){return `${WM_DATES_KEY}:${currentUser?.uid||'guest'}`;}
function wmNormalizeSelectedDays(dates){
  return [...new Set((Array.isArray(dates)?dates:[]).filter(workMemoDateValid))].sort().slice(0,31);
}
function wmLoadSelectedDays(){
  const key=wmSelectedDaysStorageKey();
  if(wmDatesLoadedFor===key)return;
  wmDatesLoadedFor=key;
  try{const data=JSON.parse(localStorage.getItem(key)||'null');wmSelectedBoardDates=Array.isArray(data)&&data.length?wmNormalizeSelectedDays(data):null;}
  catch(_err){wmSelectedBoardDates=null;}
}
function wmSaveSelectedDays(){
  try{localStorage.setItem(wmSelectedDaysStorageKey(),JSON.stringify(wmSelectedBoardDates));}catch(_err){}
}
function wmVisibleDates(){
  if(isTodayWorkPopup)return [workMemoDate];
  wmLoadSelectedDays();
  if(wmSelectedBoardDates?.length)return wmSelectedBoardDates;
  return Array.from({length:workMemoBoardDays()},(_,i)=>ds(add(parse(workMemoDate),i)));
}
function wmDateChoiceMarkup(){
  const begin=workMemoDateValid(wmDatePickerAnchor)?wmDatePickerAnchor:workMemoDate;
  const chosen=new Set(wmDatePickerDraft);
  const weekday=['일','월','화','수','목','금','토'];
  return `<div class="wmDatePickerHead"><strong>표시할 날짜 선택 <small>${chosen.size}일 선택</small></strong><span>서로 떨어진 날짜도 함께 표시할 수 있어요.</span></div>
  <div class="wmDatePickerNav"><button type="button" data-wm-picker-back>‹ 이전 7일</button><label>선택할 날짜 범위 <input type="date" data-wm-picker-anchor value="${begin}"></label><button type="button" data-wm-picker-forward>다음 7일 ›</button></div>
  <div class="wmDateChoices">${Array.from({length:14},(_,i)=>{
    const date=ds(add(parse(begin),i)),day=weekday[parse(date).getDay()];
    return `<button type="button" data-wm-picker-toggle="${date}" aria-pressed="${chosen.has(date)}" class="${chosen.has(date)?'active':''}">${chosen.has(date)?'✓ ':''}${esc(workMemoShortDate(date))} (${day})</button>`;
  }).join('')}</div>
  <div class="wmDatePickerBottom"><label>다른 날짜 추가 <input type="date" data-wm-picker-extra aria-label="선택 목록에 추가할 날짜"></label><button type="button" data-wm-picker-add>추가</button><button type="button" data-wm-picker-clear>선택 비우기</button><button type="button" data-wm-picker-default>자동 표시로 돌아가기</button><button type="button" class="wmDatePickerApply" data-wm-picker-apply>선택한 날짜 적용</button></div>
  <div class="wmDateSelectedList">${wmDatePickerDraft.length?`선택됨: ${wmDatePickerDraft.map(workMemoShortDate).join(' · ')}`:'날짜를 하나 이상 선택해 주세요.'}</div>`;
}
function wmRenderDatePicker(){
  const area=$('#wmDateSelectionPanel');if(!area)return;
  area.hidden=isTodayWorkPopup||!wmDatePickerVisible;
  if(!area.hidden)area.innerHTML=wmDateChoiceMarkup();
  const btn=$('#wmSelectDaysBtn');if(btn){btn.setAttribute('aria-expanded',String(!area.hidden));btn.classList.toggle('active',!!wmSelectedBoardDates?.length);}
}
function wmOpenDatePicker(){
  wmLoadSelectedDays();
  wmDatePickerVisible=!wmDatePickerVisible;
  if(wmDatePickerVisible){wmDatePickerDraft=[...wmVisibleDates()];wmDatePickerAnchor=wmVisibleDates()[0]||workMemoDate;}
  wmRenderDatePicker();
}
function wmShiftDates(days){
  wmLoadSelectedDays();
  if(wmSelectedBoardDates?.length){
    wmSelectedBoardDates=wmSelectedBoardDates.map(d=>ds(add(parse(d),days)));
    wmSaveSelectedDays();
    workMemoDate=wmSelectedBoardDates[0];
    renderWorkMemoPanel();return;
  }
  setWorkMemoPopupDate(ds(add(parse(workMemoDate),days)));
}
const workMemoMissedDates=new Set();
let workMemoLastPending=[];
const workMemoDateValid=x=>/^\d{4}-\d{2}-\d{2}$/.test(String(x||''));
const workMemoShortDate=x=>workMemoDateValid(x)?`${Number(x.slice(5,7))}/${Number(x.slice(8,10))}`:'';
function wmNormalizeTaskGroups(value){
  const valid=['payment','notice','daily','weekly','monthly','extra'];
  return value && typeof value==='object' && !Array.isArray(value)
    ?Object.fromEntries(Object.entries(value).filter(([key,group])=>key.length<=260 && /^(ev|custom|prep|buy)\|/.test(key) && valid.includes(group)))
    :{};
}
function workMemoDay(date){
  state.workMemos=state.workMemos&&typeof state.workMemos==='object'?state.workMemos:{};
  if(!state.workMemos[date]) state.workMemos[date]={imports:[],custom:[],movedOut:[],freeText:'',taskOrder:{},taskGroup:{}};
  const x=state.workMemos[date];
  x.imports=Array.isArray(x.imports)?x.imports:[];
  x.custom=Array.isArray(x.custom)?x.custom:[];
  x.movedOut=Array.isArray(x.movedOut)?x.movedOut:[];
  x.freeText=String(x.freeText||'');
  x.taskOrder=x.taskOrder&&typeof x.taskOrder==='object'&&!Array.isArray(x.taskOrder)?x.taskOrder:{};
  x.taskGroup=x.taskGroup&&typeof x.taskGroup==='object'&&!Array.isArray(x.taskGroup)?x.taskGroup:{};
  return x;
}
function adorableRoot(){
  return topLevelCals().find(c=>c.id==='work'||c.id==='adorable'||/^(아도라블|adorable)$/i.test(String(c.name||'').trim())) || null;
}
function isAdorableCalendar(calId){
  const root=adorableRoot(), top=topAncestor(calId);
  return !!root && !!top && top.id===root.id;
}
// v2.94 · 반복 요일과 업무 분류는 별도로 선택합니다.
// 기존 daily/today 값은 구 데이터 호환용으로 해석하며 신규 값은 daily/weekly/monthly/off 입니다.
const WM_GROUPS=[['payment','납부일정'],['notice','전달사항'],['daily','일업무'],['weekly','주업무'],['monthly','월업무'],['extra','추가업무']];
function defaultMemoGroupForRepeat(repeat){
  return repeat==='daily'?'daily':repeat==='monthly'||repeat==='yearly'?'monthly':'weekly';
}
function memoTaskPlacement(e){
  if(!e)return 'off';
  if(['off','daily','weekly','monthly','notice','extra'].includes(e.memoCategory))return e.memoCategory;
  if(e.memoCategory==='today')return defaultMemoGroupForRepeat(e.repeat);
  if(e.memoOriginalCategory)return e.memoOriginalCategory;
  if(e.memoFromDaily && e.memoOriginalDate)return 'daily';
  if(typeof e.memoEnabled==='boolean' && !e.memoEnabled)return 'off';
  if(e.memoDaily)return 'daily';
  if(e.repeat==='daily')return 'off'; // 구버전: 명시적으로 선택하지 않은 매일 반복
  return defaultMemoGroupForRepeat(e.repeat);
}
function workMemoGroup(e,date=e?._renderDate){
  const base=workMemoBaseGroup(e);
  if(base==='off'||!workMemoDateValid(date))return base;
  const group=state.workMemos?.[date]?.taskGroup?.[workMemoRef(e)];
  return WM_GROUPS.some(([kind])=>kind===group)?group:base;
}
function workMemoBaseGroup(e){
  if(!e || !isAdorableCalendar(e.calId))return 'off';
  // 납부일정은 저장된 월업무 분류를 변경하지 않고 업무 화면에서만 독립 구역으로 표시합니다.
  if(e.kind==='payment')return 'payment';
  if(e._prepDay || e._purchaseDue)return 'extra';
  // 날짜 지정 배치 업무는 월별로 한 번씩 배치되는 업무입니다.
  // 배치 후 생성된 개별 일정의 repeat='none' 때문에 '추가업무'로 분류하지 않습니다.
  // 이월한 업무는 원래 업무 분류를 우선해서 유지합니다.
  if(e.memoOriginalDate){
    if(e.memoCategory==='off')return 'off';
    if(['daily','weekly','monthly','notice','extra'].includes(e.memoOriginalCategory))return e.memoOriginalCategory;
    if(e.memoFromDaily)return 'daily';
  }
  if(['off','daily','weekly','monthly','notice','extra'].includes(e.memoCategory))return e.memoCategory;
  // Repair previously moved recurring instances that predate the above fix:
  // infer their group from the actual source series, rather than the split
  // instance's repeat='none'. Do not alter persisted events while rendering.
  if(e.detachedFromRepeatId){
    const source=state.events.find(x=>String(x.id)===String(e.detachedFromRepeatId));
    if(source && source!==e && (source.repeat||'none')!=='none' && isAdorableCalendar(source.calId)){
      return workMemoBaseGroup(source);
    }
  }
  if(e.fixedId && state.fixed.some(f=>String(f.id)===String(e.fixedId)))return 'monthly';
  if((e.repeat||'none')==='none')return 'extra';
  // 일업무를 월~목에만 반복 설정해도 일업무로 표시합니다.
  const category=memoTaskPlacement(e);
  return category==='off'?'off':category;
}
function isMemoRecurrenceEnabled(e){return memoTaskPlacement(e)!=='off';}
function isMemoVisibleEvent(e){
  if(!e || !isAdorableCalendar(e.calId))return false;
  return workMemoGroup(e)!=='off';
}
function isMemoDaily(e){
  return workMemoGroup(e)==='daily' && (e._occurrenceStart||e.date)===(e._renderDate||e.date);
}
function isUnselectedDailyOccurrence(e){
  return !!e && e.repeat!=='none' && workMemoGroup(e)==='off';
}
function workMemoRef(e){
  if(e._purchaseDue) return `buy|${e.purchaseId}`;
  if(e._prepDay) return `prep|${e.id}|${e._prepKey}`;
  return `ev|${e.id}|${e._occurrenceStart||e.date}`;
}
function workMemoEvents(date){
  if(!workMemoDateValid(date))return [];
  const root=adorableRoot();if(!root)return [];
  const allowed=new Set([root.id,...descendants(root.id).map(c=>c.id)]);
  return (buildOccurrenceMap(date,date,{includeHidden:true,includePreparations:true,includePurchases:false,includeCommon:false,calendarIds:allowed})[date]||[]).filter(e=>isAdorableCalendar(e.calId));
}
function workMemoIsDone(e){
  if(e._purchaseDue)return false;
  if(e._prepDay)return preparationEntryDone(e,e._prepKey);
  if(isPreparationDeadlineOccurrence(e)){
    const p=preparationProgress(e);
    if(p.total)return preparationClosed(e,p);
  }
  return isDone(e);
}
// v2.105 · 업무 목록/PIP/달력 상세 팝업에 달력의 중요(★) 표시를 동일하게 반영합니다.
// 읽기 전용 표시이므로 중요 상태나 완료 기록을 다시 저장하지 않습니다.
function workMemoStarMarkup(row){
  return row?.e?.important ? '<span class="wmImportantStar" title="중요 업무" aria-label="중요 업무">★</span>' : '';
}
function workMemoTitle(e){
  if(e._purchaseDue)return `구매 · ${e.title}`;
  if(e._prepDay)return String(e._prepNote||'').trim()||`준비 · ${e.title}`;
  return e.title;
}
// An earlier transfer is no longer active when the exact task occurrence
// has been edited back onto its source date. Keep the saved audit entry but
// never hide a task that the calendar currently contains on that date.
function workMemoActiveMovedOut(date,note=workMemoDay(date),events=workMemoEvents(date)){
  const existing=new Set(events.filter(isMemoVisibleEvent).map(workMemoRef));
  for(const x of note.custom||[])if(!x.movedTo)existing.add(`custom|${x.id}`);
  return (note.movedOut||[]).filter(x=>x?.key && !existing.has(x.key));
}
function workMemoTasks(date,includeAll=false){
  const note=workMemoDay(date),events=workMemoEvents(date),byRef=new Map(events.map(e=>[workMemoRef(e),e]));
  const transferred=new Set(workMemoActiveMovedOut(date,note,events).map(x=>x.key));
  const rows=[],seen=new Set();
  function push(e,kind,key=workMemoRef(e)){
    if(seen.has(key)||transferred.has(key)||!isAdorableCalendar(e.calId))return;
    seen.add(key);
    rows.push({key,kind,e,title:workMemoTitle(e),done:workMemoIsDone(e),skipped:isSkipped(e),originDate:e.memoOriginalDate||'',sourceDate:date});
  }
  // Calendar is the single source of tasks: no manual import is required.
  // The same occurrence ID is used for the memo and calendar checkbox.
  events.filter(isMemoVisibleEvent).forEach(e=>push(e,workMemoGroup(e,date)));
  // Older memo imports remain in storage for backward compatibility; only
  // still-existing, opted-in calendar events can be displayed.
  for(const entry of note.imports){
    const e=byRef.get(entry.key);
    if(e && isMemoVisibleEvent(e) && !isUnselectedDailyOccurrence(e))push(e,workMemoGroup(e,date),entry.key);
  }
  for(const x of note.custom){
    if(x.movedTo)continue;
    const key=`custom|${x.id}`;
    if(!seen.has(key)){seen.add(key);rows.push({key,kind:note.taskGroup[key]||'extra',custom:x,title:x.title,done:!!x.done,skipped:false,originDate:x.originDate||'',sourceDate:date});}
  }
  // v2.135 · 날짜별/박스별 순서만 변경합니다. 원본 이벤트/반복회차/달력 순서는 보존합니다.
  const orders=note.taskOrder||{};
  const orderedByKind=new Map();
  for(const [kind] of WM_GROUPS){
    const groupRows=rows.filter(row=>row.kind===kind);
    const saved=Array.isArray(orders[kind])?orders[kind]:[];
    groupRows.sort((a,b)=>{
      const ai=saved.indexOf(a.key),bi=saved.indexOf(b.key);
      return ai<0&&bi<0?0:ai<0?1:bi<0?-1:ai-bi;
    });
    orderedByKind.set(kind,groupRows);
  }
  // 종류별 항목만 정렬하고 종류가 섞인 원래 데이터 위치는 그대로 유지.
  const offsets=new Map();
  return rows.map(row=>{
    const items=orderedByKind.get(row.kind);
    if(!items)return row;
    const i=offsets.get(row.kind)||0;
    offsets.set(row.kind,i+1);
    return items[i];
  });
}
// 통합 보기의 정렬은 원래 업무 분류/분류별 순서와 독립적으로 저장합니다.
const WM_COMBINED_KINDS=new Set(['daily','weekly','monthly','extra']);
function wmCombinedViewKey(date){return `myCalendar:workCombined:${currentUser?.uid||'guest'}:${date}`;}
const wmCombinedViewFallback=new Map();
function wmIsCombinedView(date){
  const key=wmCombinedViewKey(date);
  try{return localStorage.getItem(key)==='1';}catch{return wmCombinedViewFallback.get(key)===true;}
}
function wmToggleCombinedView(date){
  const key=wmCombinedViewKey(date),value=!wmIsCombinedView(date);
  wmCombinedViewFallback.set(key,value);
  try{if(value)localStorage.setItem(key,'1');else localStorage.removeItem(key);}catch{}
  renderWorkMemoPanel();
}
function wmCombinedRows(date,rows=workMemoTasks(date)){
  const saved=workMemoDay(date).taskOrder.combined||[];
  const grouped=[...WM_COMBINED_KINDS].flatMap(kind=>rows.filter(row=>row.kind===kind));
  const rank=new Map(saved.map((key,i)=>[key,i]));
  return grouped.sort((a,b)=>(rank.get(a.key)??Infinity)-(rank.get(b.key)??Infinity));
}
function wmRowsForOrder(date,kind){return kind==='combined'?wmCombinedRows(date):workMemoTasks(date).filter(row=>row.kind===kind);}
function wmCommitTaskReorder(date,kind,sourceKey,targetKey,after=false){
  if(!workMemoDateValid(date)||(kind!=='combined'&&!WM_GROUPS.some(([g])=>g===kind))||sourceKey===targetKey)return false;
  const rows=wmRowsForOrder(date,kind);
  const keys=rows.map(row=>row.key);
  if(!keys.includes(sourceKey)||!keys.includes(targetKey))return false;
  const before=keys.join('\u001f');
  keys.splice(keys.indexOf(sourceKey),1);
  const targetIndex=keys.indexOf(targetKey);
  keys.splice(targetIndex+(after?1:0),0,sourceKey);
  if(before===keys.join('\u001f'))return false;
  workMemoDay(date).taskOrder[kind]=keys;
  save();
  return true;
}
// v2.156 · same-day section change. The occurrence key and original event remain intact.
function wmCommitTaskGroupChange(date,sourceKey,targetKind,targetKey='',after=false){
  if(!workMemoDateValid(date)||!WM_GROUPS.some(([g])=>g===targetKind))return false;
  const rows=workMemoTasks(date),row=rows.find(r=>r.key===sourceKey);
  if(!row||row.kind===targetKind)return false;
  const dest=rows.filter(r=>r.kind===targetKind).map(r=>r.key);
  const i=dest.indexOf(targetKey);
  dest.splice(i<0?dest.length:i+Number(after),0,sourceKey);
  const note=workMemoDay(date);
  const base=row.e?workMemoBaseGroup(row.e):'extra';
  if(base===targetKind)delete note.taskGroup[sourceKey];
  else note.taskGroup[sourceKey]=targetKind;
  note.taskOrder[row.kind]=rows.filter(r=>r.kind===row.kind&&r.key!==sourceKey).map(r=>r.key);
  note.taskOrder[targetKind]=dest;
  // Opening a collapsed destination makes the relocated task immediately visible.
  wmDisclosureStates.set(`group|${date}|${targetKind}`,true);
  wmFoldCounts.delete(`group|${date}|${targetKind}`);
  save();
  return true;
}
function workMemoSave(){save();}
function workMemoStats(rows,moved=0){
  const active=rows.filter(x=>!x.skipped);
  const done=active.filter(x=>x.done).length,skipped=rows.length-active.length;
  // v2.178: 최초 업무 수 - 이동 수 = 당일 업무 수 / 완료 수.
  const total=active.length;
  const base=moved?`${total+moved}-${moved}=${total}/${done}`:`${total}/${done}`;
  return {done,total:active.length,skipped,complete:active.length>0&&done===active.length,
    label:`${base}${skipped?` · 안 함 ${skipped}`:''}`};
}
// Payment delivery and actual payment are independent occurrence states.
function paymentSummaryStats(rows,moved=0){
  const stats=workMemoStats(rows,moved);
  const stages=rows.some(row=>row.e&&isTwoStagePayment(row.e));
  if(!stages)return {...stats,description:stats.label};
  const delivered=rows.filter(row=>!row.skipped&&row.e&&isTwoStagePayment(row.e)&&isPaymentDelivered(row.e,row.e._occurrenceStart||row.e.date)).length;
  const base=moved?`${stats.total+moved}-${moved}=${stats.total}`:String(stats.total);
  return {...stats,delivered,label:`${base}·전${delivered}·납${stats.done}${stats.skipped?` · 안 함 ${stats.skipped}`:''}`,
    description:`${moved?`최초 ${stats.total+moved}건 · 이월 ${moved}건 · `:''}당일 ${stats.total}건 · 전달완료 ${delivered}건 · 납부완료 ${stats.done}건${stats.skipped?` · 안 함 ${stats.skipped}건`:''}`};
}
function calendarGroupSummaryStats(kind,rows,moved=0){
  return kind==='payment'||kind==='goldenpig-payment'?paymentSummaryStats(rows,moved):workMemoStats(rows,moved);
}
// Read Golden Pig's actual calendar occurrences, never the Adorable work board.
function goldenPigPaymentRows(date,rootId){
  if(!workMemoDateValid(date)||!isGoldenPigCalendar(rootId))return [];
  const es=buildOccurrenceMap(date,date,{calendarIds:focusedCalendarIds(),includePreparations:false,includePurchases:false,includeCommon:false})[date]||[];
  const seen=new Set();
  return es.filter(e=>e.kind==='payment'&&!isPreparationManagedItem(e)&&topAncestor(e.calId)?.id===rootId)
    .flatMap(e=>{
      const key=workMemoRef(e);
      if(seen.has(key))return [];
      seen.add(key);
      return [{key,kind:'goldenpig-payment',e,title:e.title,done:isDone(e),skipped:isSkipped(e),originDate:e.memoOriginalDate||'',sourceDate:date}];
    });
}
function workMemoToggleSkip(key,date){
  const row=workMemoTasks(date).find(x=>x.key===key);
  if(!row?.e || !canSkipEvent(row.e))return;
  toggleSkip(row.e.id,row.e._occurrenceStart||row.e.date);
}
// 달력 묶음 클릭 시 달력을 가리지 않는 목록을 열어 드래그 이동할 수 있습니다.
let workGroupPopupState=null;
function closeWorkGroupPopup(){
  workGroupPopupState=null;
  const pop=$('#wmGroupPopup');if(pop){pop.classList.add('hidden');pop.innerHTML='';}
}
function positionWorkGroupPopup(anchor){
  const pop=$('#wmGroupPopup');if(!pop||!anchor)return;
  const r=anchor.getBoundingClientRect(),width=Math.min(360,window.innerWidth-20);
  const left=Math.max(8,Math.min(window.innerWidth-width-8,r.left));
  pop.style.width=width+'px';pop.style.left=left+'px';
  pop.style.top=Math.max(8,Math.min(window.innerHeight-pop.offsetHeight-8,r.bottom+6))+'px';
}
function workGroupPopupRows(info){
  const {date,kind,paymentRootId}=info;
  if(kind==='goldenpig-payment')return goldenPigPaymentRows(date,paymentRootId);
  const focus=focusedCalendarIds();
  return workMemoTasks(date).filter(x=>x.kind===kind&&!isMorningWork(x.e)&&
    (kind!=='payment'||!x.e||(!isCalendarHidden(x.e.calId)&&(!focus||focus.has(x.e.calId)))));
}
function refreshWorkGroupPopup(){
  const info=workGroupPopupState,pop=$('#wmGroupPopup');if(!info||!pop)return;
  const {date,kind,paymentRootId}=info;
  const gp=kind==='goldenpig-payment';
  const anchor=[...document.querySelectorAll('#main [data-daily-summary]')].find(x=>x.dataset.dailySummary===date && x.dataset.workGroup===kind && (!gp||x.dataset.paymentRoot===paymentRootId));
  if(!anchor){closeWorkGroupPopup();return;}
  const label=gp?`${cal(paymentRootId).name} 납부`:(WM_GROUPS.find(x=>x[0]===kind)?.[1]||'업무');
  const rows=workGroupPopupRows(info);
  const moved=gp?0:workMemoActiveMovedOut(date).filter(x=>(x.group||(x.daily?'daily':'extra'))===kind).length;
  const stats=calendarGroupSummaryStats(kind,rows,moved);
  const currentScroll=pop.querySelector('.wmGroupPopupList')?.scrollTop||0;
  const popupFoldKey=`popup|${date}|${kind}${gp?'|'+paymentRootId:''}`;
  pop.innerHTML=`<div class="wmGroupPopupHeader"><strong>${esc(workMemoShortDate(date))} ${esc(label)} <small title="${esc(stats.description||stats.label)}">${esc(stats.label)}</small></strong><button type="button" data-wm-popup-close aria-label="목록 닫기">✕</button></div><details class="wmGroupPopupDetails" data-wm-fold-key="${esc(popupFoldKey)}"${wmFoldOpen(popupFoldKey)}><summary class="wmGroupPopupFold">${esc(label)} 목록 <b>${rows.length}건</b></summary><p class="wmGroupPopupHelp">미완료 업무를 잡아 달력의 다른 날짜로 드래그하세요. 휴대폰은 날짜를 선택해 이동할 수 있어요.</p><div class="wmGroupPopupList">${rows.length?rows.map(row=>{
    const moveable=!row.done && !row.skipped && (!!row.e || !!row.custom);
    const origin=row.originDate&&row.originDate!==date?` <small>(${esc(workMemoShortDate(row.originDate))})</small>`:'';
    const twoStage=!!row.e&&isTwoStagePayment(row.e), delivered=twoStage&&isPaymentDelivered(row.e,row.e._occurrenceStart||row.e.date);
    return `<div class="wmPopupTask ${row.done?'completed':''} ${twoStage?'paymentTwoStage':''} ${delivered?'paymentDelivered':''} ${row.skipped?'skipped':''}" ${twoStage?`style="--payment-calendar-color:${esc(cal(row.e.calId).color)}"`:""} data-wm-popup-key="${esc(row.key)}" ${moveable?'draggable="true"':''}><div class="wmPopupTaskMain">${twoStage?paymentStageHtml(row.e,row.e._occurrenceStart||row.e.date,'popup'):`<input type="checkbox" data-wm-popup-check="${esc(row.key)}" ${row.done?'checked':''} ${(row.e?.kind==='anniversary'||row.skipped)?'disabled':''}>`}${row.e&&canSkipEvent(row.e)?`<button type="button" class="wmSkipAction ${row.skipped?'active':''}" data-wm-popup-skip aria-pressed="${row.skipped?'true':'false'}" aria-label="${row.skipped?'미완료로 되돌리기':'안 함으로 기록'}" title="${row.skipped?'미완료로 되돌리기':'안 함으로 기록 · 삭제되지 않음'}">안함</button>`:''}<span title="${moveable?'드래그해서 날짜 이동':''}">${moveable?'<span class="wmDragGrip">⠿</span> ':''}${workMemoStarMarkup(row)}${paymentDeliveryMarkHtml(delivered)}${esc(row.title)}${eventMemoMarkHtml(row.e)}${row.e?.kind==='payment'&&Number(row.e.paymentAmount)>0?` <small>₩${Number(row.e.paymentAmount).toLocaleString('ko-KR')}</small>`:''}${origin}${carryoverBadgeHtml(row.e)}${manualMergeWorkBadgeHtml(row.e)}</span></div>${workMemoSubtasksMarkup(row)}<div class="wmPopupTaskActions">${row.skipped?'<span class="wmSkippedMark">안 함</span>':''}<button type="button" data-wm-popup-edit>✎ 수정·삭제</button>${moveable?`<input type="date" aria-label="이동할 날짜" value="${date}"><button type="button" data-wm-popup-move>이동</button>`:''}</div></div>`;
  }).join(''):'<div class="wmGroupPopupEmpty">해당 날짜의 업무가 없습니다.</div>'}</div></details>`;
  pop.classList.remove('hidden');
  const list=pop.querySelector('.wmGroupPopupList');if(list)list.scrollTop=currentScroll;
  positionWorkGroupPopup(anchor);
}
function openWorkGroupPopup(date,kind,paymentRootId=''){
  if(workGroupPopupState?.date===date&&workGroupPopupState?.kind===kind&&workGroupPopupState?.paymentRootId===paymentRootId){closeWorkGroupPopup();return;}
  workGroupPopupState={date,kind,paymentRootId};refreshWorkGroupPopup();
}
function initWorkGroupPopup(){
  const pop=$('#wmGroupPopup');if(!pop)return;
  pop.addEventListener('click',e=>{
    if(e.target.closest('[data-wm-popup-close]')){closeWorkGroupPopup();return;}
    const skip=e.target.closest('[data-wm-popup-skip]');
    if(skip){
      const info=workGroupPopupState,item=skip.closest('[data-wm-popup-key]');
      const row=info&&item?workGroupPopupRows(info).find(x=>x.key===item.dataset.wmPopupKey):null;
      if(row){
        if(info.kind==='goldenpig-payment'&&row.e)toggleSkip(row.e.id,row.e._occurrenceStart||row.e.date);
        else workMemoToggleSkip(row.key,info.date);
      }
      return;
    }
    const edit=e.target.closest('[data-wm-popup-edit]');
    if(edit){
      const info=workGroupPopupState,item=edit.closest('[data-wm-popup-key]');
      const row=info&&item?workGroupPopupRows(info).find(x=>x.key===item.dataset.wmPopupKey):null;
      if(row){closeWorkGroupPopup();workMemoEditTask(row,info.date);}
      return;
    }
    const move=e.target.closest('[data-wm-popup-move]');if(!move)return;
    const item=move.closest('[data-wm-popup-key]'),info=workGroupPopupState;
    if(!info||!item)return;
    const row=workGroupPopupRows(info).find(x=>x.key===item.dataset.wmPopupKey);
    const date=item.querySelector('input[type=date]')?.value;
    if(row){
      if(info.kind==='goldenpig-payment'){
        if(workMemoDateValid(date)&&date!==info.date&&!row.done&&!row.skipped&&row.e)moveEventToDate(row.e.id,date,row.e._occurrenceStart||row.e.date,info.date);
      }else workMemoMoveRow(row,date);
    }
  });
  pop.addEventListener('change',e=>{
    if(!workGroupPopupState)return;
    const sub=e.target.closest('[data-wm-subcheck]');
    if(sub){
      if(workGroupPopupState.kind==='goldenpig-payment'){
        const row=workGroupPopupRows(workGroupPopupState).find(x=>x.key===sub.dataset.wmSubcheck);
        if(row?.e&&!row.skipped)toggleSubtask(row.e.id,checklistOccurrenceKey(row.e),sub.dataset.wmSubid);
      }else workMemoToggleSubtask(sub.dataset.wmSubcheck,sub.dataset.wmSubid,workGroupPopupState.date);
      return;
    }
    const stage=e.target.closest('[data-wm-popup-delivery],[data-wm-popup-paid]');
    if(stage){const row=workGroupPopupRows(workGroupPopupState).find(x=>x.key===stage.dataset.wmPopupDelivery||x.key===stage.dataset.wmPopupPaid);if(row?.e){if(stage.hasAttribute('data-wm-popup-delivery'))togglePaymentDelivered(row.e.id,row.e._occurrenceStart||row.e.date);else toggleDone(row.e.id,row.e._occurrenceStart||row.e.date);refreshWorkGroupPopup();}return;}
    const check=e.target.closest('[data-wm-popup-check]');if(!check)return;
    if(workGroupPopupState.kind==='goldenpig-payment'){
      const row=workGroupPopupRows(workGroupPopupState).find(x=>x.key===check.dataset.wmPopupCheck);
      if(row?.e&&!row.skipped)toggleDone(row.e.id,row.e._occurrenceStart||row.e.date);
    }else workMemoToggleTask(check.dataset.wmPopupCheck,workGroupPopupState.date);
  });
  pop.addEventListener('dragstart',e=>{
    if(e.target.closest('.wmSubtaskList')){e.preventDefault();return;}
    const item=e.target.closest('[data-wm-popup-key][draggable=true]'),info=workGroupPopupState;
    if(!item||!info){e.preventDefault();return;}
    const row=workGroupPopupRows(info).find(x=>x.key===item.dataset.wmPopupKey);
    if(!row||row.done||row.skipped){e.preventDefault();return;}
    activeDrag=info.kind==='goldenpig-payment'&&row.e?
      {type:'event',id:row.e.id,occurrence:row.e._occurrenceStart||row.e.date,day:info.date,calId:row.e.calId,lane:'payment'}:
      {type:'memoTask',key:row.key,sourceDate:info.date,kind:info.kind};
    e.dataTransfer.effectAllowed='move';
    try{e.dataTransfer.setData('application/x-calendar-event',JSON.stringify(activeDrag));}catch(_e){}
    e.dataTransfer.setData('text/plain',activeDrag.type==='event'?`calendar-event:${activeDrag.id}:${activeDrag.occurrence}:${activeDrag.day}`:`calendar-memo:${row.key}`);
    item.classList.add('dragging');
    document.body.classList.add('calendarEventDragging');
  });
  pop.addEventListener('dragend',e=>{
    e.target.closest('[data-wm-popup-key]')?.classList.remove('dragging');
    activeDrag=null;document.body.classList.remove('calendarEventDragging');
    $$('.dropReady').forEach(x=>x.classList.remove('dropReady'));
  });
  document.addEventListener('pointerdown',e=>{
    if(workGroupPopupState&&!e.target.closest('#wmGroupPopup')&&!e.target.closest('[data-daily-summary]'))closeWorkGroupPopup();
  });
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&workGroupPopupState&&!anyModalDialogOpen())closeWorkGroupPopup();});
  window.addEventListener('resize',()=>{if(workGroupPopupState)refreshWorkGroupPopup();});
}
initWorkGroupPopup();
// 캘린더는 날짜마다 일/주/월/추가업무를 각각 한 줄로 묶어 표시합니다.
// 선택하지 않은 반복업무와 다른 캘린더의 업무는 원래 모습 그대로 둡니다.
function compactGoldenPigPayments(root){
  if(view==='list'||root.classList.contains('unifiedCalendarView'))return;
  // Do not add these summaries to Adorable's date-based group sorting.
  const groups=new Map();
  root.querySelectorAll('.item[data-eid]').forEach(node=>{
    const e=state.events.find(x=>String(x.id)===node.dataset.eid);
    const date=node.dataset.renderDate||node.dataset.occurrence;
    if(e?.kind!=='payment'||!isGoldenPigCalendar(e.calId)||node.dataset.prepDay==='1'||node.dataset.purchaseDue==='1'||isPreparationManagedItem(e)||!workMemoDateValid(date))return;
    const rootId=topAncestor(e.calId)?.id;
    const key=JSON.stringify([date,rootId]);
    if(!groups.has(key))groups.set(key,{date,rootId,nodes:[]});
    groups.get(key).nodes.push(node);
  });
  for(const {date,rootId,nodes} of groups.values()){
    const rows=goldenPigPaymentRows(date,rootId);
    if(!rows.length)continue;
    const stats=paymentSummaryStats(rows);
    const status=stats.total===0&&stats.skipped>0?'skippedOnly':stats.complete?'completed':'pending';
    const summary=document.createElement('div');
    summary.className=`dailySummaryBtn wmGroupSummary wmGroup-goldenpig-payment ${status}`;
    summary.dataset.dailySummary=date;summary.dataset.workGroup='goldenpig-payment';summary.dataset.paymentRoot=rootId;
    const title=esc(`골든피그 납부 · ${stats.description} · 상세 목록 열기`);
    summary.innerHTML=`<button type="button" class="wmGroupNameBtn" data-wm-summary-list="${esc(date)}" title="${title}"><i class="wmGroupMark" aria-hidden="true">${stats.complete?'✓':'○'}</i><span>납부</span></button><button type="button" class="wmGroupCountBtn" data-wm-summary-list="${esc(date)}" title="${title}">${esc(stats.label)}</button>`;
    const first=nodes[0].closest('.laneOrderedItem, .mobileCalendarEvent')||nodes[0];
    const host=first.parentElement;
    if(!host)continue;
    // In company lanes keep payments above even morning work. In flat cells,
    // preserve the original company payment position relative to other calendars.
    const firstCard=host.matches('.scheduleLaneCell,.mobileAgendaBody,.dayCalGroupBody')?
      [...host.children].find(x=>x.matches('.item,.laneOrderedItem,.mobileCalendarEvent,.wmGroupSummary')):null;
    host.insertBefore(summary,firstCard||first);
    for(const node of nodes)(node.closest('.laneOrderedItem, .mobileCalendarEvent')||node).remove();
  }
}
function compactDailyEventsInCalendar(){
  const root=$('#main');if(!root||view==='diary')return;
  const groups=new Map();
  root.querySelectorAll('.item[data-eid]').forEach(node=>{
    const e=state.events.find(x=>String(x.id)===node.dataset.eid);
    if(!e)return;
    const date=node.dataset.renderDate||node.dataset.occurrence;
    if(!workMemoDateValid(date))return;
    // Adorable's actual payment cards join its existing payment summary;
    // Golden Pig is grouped separately below; personal payments remain individual.
    // Unified/list views keep independent payment cards.
    if(['anniversary','appointment'].includes(e.kind)||e.prepEnabled||node.dataset.prepDay==='1'||node.dataset.purchaseDue==='1')return;
    const occurrence={...e,_renderDate:date,_occurrenceStart:node.dataset.occurrence};
    const kind=workMemoGroup(occurrence);
    if(e.kind==='payment'&&(!isAdorableCalendar(e.calId)||kind!=='payment'||root.classList.contains('unifiedCalendarView')||view==='list'))return;
    if(kind==='off'||isMorningWork(occurrence))return;
    // 여러 날짜에 걸친 일정은 시작 날짜에만 하나로 묶고 나머지는 유지합니다.
    if(e.repeat!=='none' && node.dataset.occurrence!==date)return;
    const key=`${date}|${kind}`;
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push({node,e:occurrence});
  });
  for(const [key,rows] of groups){
    const [date,kind]=key.split('|');
    const unique=[],keys=new Set();
    for(const r of rows){
      const k=workMemoRef(r.e);
      if(!keys.has(k)){keys.add(k);unique.push(r);}
    }
    // Use the same live task set as the board/popup, not the raw calendar DOM.
    // Raw DOM can contain an occurrence whose outdated movedOut record used to
    // hide it in the popup after its date was manually changed back.
    const visible=workMemoTasks(date).filter(x=>x.kind===kind && keys.has(x.key));
    const memoRows=visible.filter(row=>eventHasMemo(row.e));
    const memoMark=memoRows.length?`<i class="wmGroupMemoMark" title="메모: ${esc(eventMemoPreview(eventMemoRaw(memoRows[0].e),60))}${memoRows.length>1?` 외 ${memoRows.length-1}건`:''}" aria-label="메모 있는 업무 ${memoRows.length}건">${EVENT_MEMO_ICON}</i>`:'';
    const moved=workMemoActiveMovedOut(date).filter(x=>{
      const ev=state.events.find(e=>e.id===x.eventId);
      const rowGroup=x.group||(x.daily?'daily':'extra');
      return rowGroup===kind && ev && isAdorableCalendar(ev.calId) && (!calendarFocusIds.size || focusedCalendarIds()?.has(ev.calId));
    });
    const statsWithMoved=calendarGroupSummaryStats(kind,visible,moved.length);
    const label=statsWithMoved.label;
    const complete=statsWithMoved.complete;
    // When every task is marked "안 함", dim the group without marking it completed.
    // This remains a presentation-only status: completion statistics stay unchanged.
    const skippedOnly=statsWithMoved.total===0 && statsWithMoved.skipped>0;
    const name=kind==='payment'?'납부':(WM_GROUPS.find(x=>x[0]===kind)?.[1]||'업무');
    // 이름과 숫자는 서로 다른 동작: 이름은 해당 날짜의 업무 화면, 숫자는 상세 팝업.
    // button 안에 button을 중첩하지 않도록 묶음 컨테이너는 div로 구성합니다.
    const summary=document.createElement('div');
    summary.className=`dailySummaryBtn wmGroupSummary wmGroup-${kind} ${skippedOnly?'skippedOnly':complete?'completed':'pending'}`;
    summary.dataset.dailySummary=date;summary.dataset.workGroup=kind;
    summary.innerHTML=`<button type="button" class="wmGroupNameBtn" data-wm-summary-open="${esc(date)}" title="${esc(name)} · ${esc(date)} 업무 화면으로 이동"><i class="wmGroupMark" aria-hidden="true">${complete?'✓':'○'}</i><span>${esc(name)}</span>${memoMark}</button><button type="button" class="wmGroupCountBtn" data-wm-summary-list="${esc(date)}" title="${esc(name)} ${esc(statsWithMoved.description||label)} · 상세 목록 열기">${esc(label)}</button>`;
    const first=rows[0].node;
    const host=first.closest('.laneOrderedItem, .mobileCalendarEvent')||first;
    host.parentElement?.insertBefore(summary,host);
    for(const {node} of rows){
      const wrap=node.closest('.laneOrderedItem, .mobileCalendarEvent');
      if(wrap)wrap.remove();else node.remove();
    }
  }
  // Some compact views omit an event item from the DOM even though the event
  // exists in the calendar. Build a missing summary from actual occurrences so
  // the '추가업무' count never silently disappears from the calendar.
  if(view!=='list'){
    const displayDates=new Set([...root.querySelectorAll('[data-dropdate]')].map(x=>x.dataset.dropdate).filter(workMemoDateValid));
    if(root.classList.contains('mobileScheduleView')){displayDates.clear();if(workMemoDateValid(mobileSelectedDate))displayDates.add(mobileSelectedDate);}
    const focus=focusedCalendarIds();
    for(const date of displayDates){
      const tasks=workMemoTasks(date).filter(row=>{
        if(!WM_GROUPS.some(([kind])=>kind===row.kind)||isMorningWork(row.e))return false;
        if(row.custom)return !focus || focus.has(adorableRoot()?.id);
        const e=row.e;
        return !!e && !isCalendarHidden(e.calId) && (!focus||focus.has(e.calId)) &&
          !['anniversary','appointment'].includes(e.kind) &&
          (e.kind!=='payment'||(row.kind==='payment'&&isAdorableCalendar(e.calId)&&!root.classList.contains('unifiedCalendarView'))) &&
          !e._prepDay && !e._purchaseDue && !e.prepEnabled;
      });
      for(const [kind,groupName] of WM_GROUPS){
        const name=kind==='payment'?'납부':groupName;
        if(root.querySelector(`[data-daily-summary="${date}"][data-work-group="${kind}"]`))continue;
        const rows=tasks.filter(row=>row.kind===kind);
        if(!rows.length)continue;
        const moved=workMemoActiveMovedOut(date).filter(x=>(x.group||(x.daily?'daily':'extra'))===kind).length;
        const stats=calendarGroupSummaryStats(kind,rows,moved),complete=stats.complete;
        const skippedOnly=stats.total===0 && stats.skipped>0;
        const label=stats.label;
        const memoRows=rows.filter(row=>eventHasMemo(row.e));
        const memoMark=memoRows.length?`<i class="wmGroupMemoMark" title="메모: ${esc(eventMemoPreview(eventMemoRaw(memoRows[0].e),60))}${memoRows.length>1?` 외 ${memoRows.length-1}건`:''}" aria-label="메모 있는 업무 ${memoRows.length}건">${EVENT_MEMO_ICON}</i>`:'';
        const sum=document.createElement('div');
        sum.className=`dailySummaryBtn wmGroupSummary wmGroup-${kind} ${skippedOnly?'skippedOnly':complete?'completed':'pending'}`;
        sum.dataset.dailySummary=date;sum.dataset.workGroup=kind;
        sum.innerHTML=`<button type="button" class="wmGroupNameBtn" data-wm-summary-open="${esc(date)}" title="${esc(name)} 업무 화면으로 이동"><i class="wmGroupMark" aria-hidden="true">${complete?'✓':'○'}</i><span>${esc(name)}</span>${memoMark}</button><button type="button" class="wmGroupCountBtn" data-wm-summary-list="${esc(date)}" title="${esc(name)} ${esc(stats.description||label)} · 상세 목록">${esc(label)}</button>`;
        let host=null;
        if(root.classList.contains('unifiedCalendarView')){
          host=root.querySelector(`.unifiedDayList[data-dropdate="${date}"]`);
        }else{
          const company=adorableRoot();
          const members=company?laneCalendarMembers(company,new Set(displayCals().map(c=>c.id))):[];
          const rootId=members.length===1&&members[0].id!==company?.id?members[0].id:company?.id;
          if(root.classList.contains('mobileScheduleView')){
            host=root.querySelector(`[data-mobile-section="cal:${rootId}"] .mobileAgendaBody`);
          }else{
            host=root.querySelector(`.scheduleLane[data-lane-key="cal:${rootId}"] .scheduleLaneCell[data-dropdate="${date}"]`)
              ||root.querySelector(`.dayResizableSection[data-day-lane-key="cal:${rootId}"] .dayCalGroupBody`)
              ||root.querySelector(`.multiCompactCell[data-dropdate="${date}"] .multiCompactEvents`)
              ||root.querySelector(`.cell[data-dropdate="${date}"],.dayResizableBoard[data-dropdate="${date}"]`);
          }
        }
        if(host)host.appendChild(sum);
      }
    }
  }
  // v2.94: 날짜별 캘린더 업무 묶음은 원본 일정 등록 순서가 아닌
  // 납부일정 → 일업무 → 주업무 → 월업무 → 추가업무 순서로 보여줍니다.
  // 업무 묶음 외의 일정 DOM 순서는 변경하지 않습니다.
  const workGroupRank=new Map(WM_GROUPS.map(([kind],index)=>[kind,index]));
  const summariesByDate=new Map();
  root.querySelectorAll('.wmGroupSummary[data-daily-summary]').forEach(summary=>{
    const date=summary.dataset.dailySummary;
    if(!summariesByDate.has(date))summariesByDate.set(date,[]);
    summariesByDate.get(date).push(summary);
  });
  for(const summaries of summariesByDate.values()){
    if(summaries.length<2)continue;
    // 가능한 경우 아도라블 캘린더 영역에 네 업무 분류를 모읍니다.
    // 각 보기에 따라 업무 묶음이 Quick과 캘린더 구역에 흩어질 수 있습니다.
    const anchor=summaries.find(el=>el.closest('.scheduleLane[data-lane-key^="cal:"], .mobileAgendaSection[data-mobile-section^="cal:"], .calendarTreeGroup'))
      ||summaries.find(el=>el.parentElement?.matches('.cell, .multiCompactCell, .dayResizableBoard'))
      ||summaries[0];
    const host=anchor.parentNode;
    if(!host)continue;
    const marker=document.createComment('calendar work summary order');
    host.insertBefore(marker,anchor);
    summaries.sort((a,b)=>(workGroupRank.get(a.dataset.workGroup)??99)-(workGroupRank.get(b.dataset.workGroup)??99));
    for(const summary of summaries)host.insertBefore(summary,marker);
    marker.remove();
  }
  // Morning cards stay in their original calendar section; put them before other tasks there.
  const morningByHost=new Map();
  root.querySelectorAll('.item[data-eid]').forEach(node=>{
    const ev=state.events.find(x=>String(x.id)===node.dataset.eid);
    if(!isMorningWork(ev)||node.dataset.prepDay==='1')return;
    const wrap=node.closest('.laneOrderedItem, .mobileCalendarEvent')||node;
    const host=wrap.parentElement;if(!host)return;
    node.classList.add('morningWorkItem');
    if(!morningByHost.has(host))morningByHost.set(host,[]);
    morningByHost.get(host).push({wrap,ev});
  });
  for(const [host,items] of morningByHost){
    const first=[...host.children].find(x=>x.matches('.item,.laneOrderedItem,.mobileCalendarEvent,.wmGroupSummary'));
    if(!first)continue;const marker=document.createComment('morning work');host.insertBefore(marker,first);
    items.sort((a,b)=>(a.ev.workMorningTime||'').localeCompare(b.ev.workMorningTime||''));
    for(const {wrap} of items)host.insertBefore(wrap,marker);marker.remove();
  }
  compactGoldenPigPayments(root);
  root.querySelectorAll('[data-daily-summary]').forEach(group=>group.addEventListener('click',e=>{
    const open=e.target.closest('[data-wm-summary-open]');
    const list=e.target.closest('[data-wm-summary-list]');
    if(!open&&!list)return;
    e.preventDefault();e.stopPropagation();
    if(open){closeWorkGroupPopup();openWorkMemo(group.dataset.dailySummary);}
    else openWorkGroupPopup(group.dataset.dailySummary,group.dataset.workGroup,group.dataset.paymentRoot||'');
  }));
}
function workMemoBoardDays(){
  if(isTodayWorkPopup)return 1;
  // 실제 표시 날짜는 wmVisibleDates()가 결정합니다. 자동 모드는 기존 칸 수를 유지합니다.
  const width=Math.max(300,window.innerWidth-42);
  return clamp(Math.floor((width+12)/342),1,8);
}
function openWorkMemo(date=ds(new Date())){
  // 선택한 날짜 앞의 하루도 업무 보드에 함께 표시합니다.
  const target=workMemoDateValid(date)?date:ds(new Date());
  workMemoDate=isTodayWorkPopup?target:ds(add(parse(target),-1));
  if(!isTodayWorkPopup){wmLoadSelectedDays();if(wmSelectedBoardDates?.length)workMemoDate=wmSelectedBoardDates[0];}
  wmDatePickerVisible=false;
  // Opening the board afresh restores memo defaults without changing other folds.
  if(!workMemoVisible)wmClearNoteFolds();
  workMemoVisible=true;workMemoMissedDates.clear();
  $('#workMemoPanel')?.classList.remove('hidden');
  document.body.classList.add('wmBoardActive');
  renderWorkMemoPanel();
}
function closeWorkMemo(){
  if(isTodayWorkPopup){exitTodayWorkPopup();return;}
  workMemoVisible=false;wmDatePickerVisible=false;
  $('#workMemoPanel')?.classList.add('hidden');
  document.body.classList.remove('wmBoardActive');
}
// v2.104 · 접기/펼치기는 화면 상태만 기록합니다. 일정 데이터/Firebase에 저장하지 않습니다.
// 체크한 뒤 다시 렌더링되어도 각 날짜, 업무 종류, 세부 체크리스트의 접힘 상태를 유지합니다.
const wmDisclosureStates = new Map();
// v2.190: 사용자가 직접 접고/펼친 기록이 어느 항목 수에서 만들어졌는지 함께 기억합니다.
const wmFoldCounts = new Map();
function wmFoldOpen(key,defaultOpen=true){return (wmDisclosureStates.has(key)?wmDisclosureStates.get(key):defaultOpen)?' open':'';}
// v2.190: 업무 섹션·메모는 항목이 없으면 접힘, 내용이 있으면 펼침.
// 사용자가 직접 접거나 펼친 상태는 그때의 항목 수가 그대로일 때만 유지하고,
// 빈 섹션에 새 업무·메모가 생기면(0 → 1+) 내용 유무 기준으로 다시 자동으로 펼칩니다.
function wmFoldOpenForCount(key,count){
  if(wmDisclosureStates.has(key) && wmFoldCounts.has(key) && wmFoldCounts.get(key)===count) return wmDisclosureStates.get(key)?' open':'';
  return count>0?' open':'';
}
function wmClearNoteFolds(visibleDates=[]){
  const visible=new Set(visibleDates);
  for(const key of wmDisclosureStates.keys())if(key.startsWith('note|')&&!visible.has(key.slice(5))){wmDisclosureStates.delete(key);wmFoldCounts.delete(key);}
}
function wmFitNote(area){if(!area||!area.getClientRects().length)return;area.style.height='auto';area.style.height=(area.scrollHeight+area.offsetHeight-area.clientHeight)+'px';}
function wmRememberDisclosureToggle(event){
  const details=event.target;
  if(details?.matches?.('details[data-wm-fold-key]')){
    // Initial DOM insertion can emit a toggle event: only a real summary click records a preference.
    if(details.open)wmFitNote(details.querySelector('[data-wm-note]'));
    syncWorkMemoExpandBtn(details.closest('.wmDayCard'));
  }
}
// toggle 이벤트는 버블링하지 않으므로 캡처 단계에서 처리합니다.
document.addEventListener('toggle',wmRememberDisclosureToggle,true);
window.addEventListener('resize',()=>document.querySelectorAll('.wmNoteSection[open] [data-wm-note]').forEach(wmFitNote));
document.addEventListener('click',event=>{const summary=event.target.closest?.('summary');const details=summary?.parentElement;if(details?.matches('details[data-wm-fold-key]')){const key=details.dataset.wmFoldKey;wmDisclosureStates.set(key,!details.open);if(details.dataset.wmFoldCount!==undefined)wmFoldCounts.set(key,Number(details.dataset.wmFoldCount)||0);}},true);
// v2.101 · 업무 화면/달력 묶음 팝업에서도 원본 일정의 세부 체크리스트를 표시합니다.
// 세부 항목은 별도의 일정으로 복제하지 않으며, 반복 회차별 완료 기록에 직접 연결합니다.
function workMemoSubtasksMarkup(row){
  const e=row?.e;
  if(!e || e._prepDay || e._purchaseDue)return '';
  const items=checklistItems(e);
  if(!items.length)return '';
  const occ=checklistOccurrenceKey(e),doneSet=checklistDoneSet(e,occ);
  const completed=items.reduce((n,x)=>n+Number(doneSet.has(String(x.id))),0);
  const foldKey=`sub|${row.sourceDate||''}|${row.key}`;
  return `<details class="wmSubtaskList" data-wm-fold-key="${esc(foldKey)}" aria-label="${esc(row.title)} 세부 체크리스트"${wmFoldOpen(foldKey,false)}>
    <summary class="wmSubtaskHead">세부 체크리스트 <span>${completed}/${items.length}</span></summary>
    <div class="wmSubtaskBody">${items.map(x=>{const checked=doneSet.has(String(x.id));return `<label class="wmSubtask ${checked?'done':''}"><input type="checkbox" data-wm-subcheck="${esc(row.key)}" data-wm-subid="${esc(x.id)}" ${checked?'checked':''} ${row.skipped?'disabled':''}><span>${esc(x.text)}</span></label>`;}).join('')}</div>
  </details>`;
}
function workMemoToggleSubtask(key,subId,date){
  const row=workMemoTasks(date).find(x=>x.key===key);
  if(!row?.e || row.e._prepDay || row.e._purchaseDue || row.skipped)return;
  const e=row.e;
  // 캘린더의 기존 toggleSubtask와 동일한 원본 ID/반복 회차를 사용합니다.
  toggleSubtask(e.id,checklistOccurrenceKey(e),subId);
}
// v2.194 · 모바일 업무 행 '다른 날짜로 이동' 아이콘: 달력 윤곽(상단 바·고리 2개) + 오른쪽 위
// 흰 원(halo)으로 달력 모서리를 가리고 ↗ 화살표를 얹은 인라인 SVG(currentColor, 16px, 24 viewBox).
const WM_MOVE_ICON='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="2.8" y="6.2" width="15" height="14.2" rx="3" stroke-width="1.8"/><path d="M2.8 10.5h15M7.2 3.2v3.6M13.2 3.2v3.6" stroke-width="1.8"/><circle cx="19.6" cy="4.3" r="4.1" fill="#fff" stroke="none"/><path d="M15.4 8.8 21.5 2.7M18 2.7h3.5v3.5" stroke-width="2.3"/></svg>';
function workMemoTaskMarkup(row,date){
  const done=!!row.done,skipped=!!row.skipped,origin=row.originDate && row.originDate!==date;
  const label=origin?` <span class="wmOrigin">(${esc(workMemoShortDate(row.originDate))})</span>`:'';
  const kind=['daily','weekly','monthly','payment','notice','extra'].includes(row.kind)?row.kind:'extra';
  const type=row.e?row.e.kind==='payment'?'납부':row.e._prepDay?'준비':row.e._purchaseDue?'구매':row.e.kind==='appointment'?'약속':'일정':'';
  const twoStage=!!row.e && isTwoStagePayment(row.e);
  const delivered=twoStage && isPaymentDelivered(row.e,row.e._occurrenceStart||row.e.date);
  const noCheck=(!!row.e?.kind && row.e.kind==='anniversary')||skipped;
  const subtasks=workMemoSubtasksMarkup(row);
  const mergedBadge=manualMergeWorkBadgeHtml(row.e);
  const memoMark=eventMemoMarkHtml(row.e);
  const moveable=!done&&!skipped&&!!(row.e||row.custom);
  const canMergeMonth=!!workMemoAvailableMonthMerge(row,date);
  const mergeMonthBtn=canMergeMonth?`<button type="button" class="wmMonthMergeBtn" data-wm-month-merge="${esc(row.key)}" title="지난달 미완료분을 재배치하거나 이번 달 업무와 함께 배치">재배치</button>`:'';
  // v2.190: '안함'은 체크박스 바로 옆, 수정(✎)은 오른쪽 끝에 혼자 둡니다.
  const skipBtn=row.e&&canSkipEvent(row.e)?`<button type="button" class="wmSkipAction ${skipped?'active':''}" data-wm-skip="${esc(row.key)}" aria-pressed="${skipped?'true':'false'}" aria-label="${skipped?'미완료로 되돌리기':'안 함으로 기록'}" title="${skipped?'미완료로 되돌리기':'안 함으로 기록 · 삭제되지 않음'}">안함</button>`:'';
  return `<div class="wmTask ${done?'done':''} ${twoStage?'paymentTwoStage':''} ${delivered?'paymentDelivered':''} ${skipped?'skipped':''} ${subtasks?'wmTaskWithSubtasks':''}" data-wm-task="${esc(row.key)}" data-wm-kind="${kind}" ${twoStage?`style="--payment-calendar-color:${esc(cal(row.e.calId).color)}"`:""} draggable="false" title="드래그하여 업무 순서 또는 같은 날짜의 업무 분류 변경${moveable?' · 다른 날짜로도 이동 가능':''}">${twoStage?`<span class="wmPaymentTitle">${workMemoStarMarkup(row)}<span class="wmTaskLabel">${paymentDeliveryMarkHtml(delivered)}${esc(row.title)}${memoMark}${label}</span></span>${paymentStageHtml(row.e,row.e._occurrenceStart||row.e.date)}${skipBtn}`:`<label><input type="checkbox" data-wm-check="${esc(row.key)}" ${done?'checked':''} ${noCheck?'disabled':''}>${skipBtn}${workMemoStarMarkup(row)}<span class="wmTaskLabel ${mergedBadge?'hasMergedMonths':''}">${esc(morningWorkPrefix(row.e))}${esc(row.title)}${memoMark}${label}${mergedBadge}${carryoverBadgeHtml(row.e)}</span>${skipped?'<span class="wmSkippedMark">안 함</span>':''}</label>`}${type&&type!=='일정'&&row.kind!=='daily'&&row.kind!=='payment'?`<small>${esc(type)}</small>`:''}${mergeMonthBtn}<button type="button" class="wmTaskEditBtn" data-wm-edit="${esc(row.key)}" title="수정 · 삭제" aria-label="${esc(row.title)} 수정 또는 삭제">✎</button>${moveable?`<button type="button" class="wmTaskMobileMove" data-wm-direct-date-toggle="${esc(row.key)}" aria-label="다른 날짜로 이동" title="날짜 이동">${WM_MOVE_ICON}</button><span class="wmTaskDirectDateTools" hidden><input type="date" value="${date}" aria-label="이동할 날짜"><button type="button" data-wm-direct-date-move="${esc(row.key)}">이동</button></span>`:''}${subtasks}</div>`;
}
function workMemoMissedTasks(date){
  const previous=ds(add(parse(date),-1)),note=workMemoDay(previous);
  const rows=workMemoTasks(previous,false);
  const alreadyMoved=new Set(workMemoActiveMovedOut(previous,note).map(x=>x.key));
  return rows.filter(x=>!x.done && !x.skipped && x.e?.kind!=='anniversary' && !alreadyMoved.has(x.key));
}
const workMemoMissedByDate=new Map();
let workMemoSettingsShown=false;
function workMemoDailySettingsHtml(){
  const all=state.events.filter(e=>isAdorableCalendar(e.calId) && e.repeat!=='none' && !e.prepEnabled && e.kind!=='payment');
  const opts=[['off','반영 안 함'],['notice','전달사항'],['daily','일업무'],['weekly','주업무'],['monthly','월업무']];
  return `<div class="wmDailyConfig"><div class="wmDailyConfigTitle">반복업무 분류 <small>${all.filter(e=>memoTaskPlacement(e)!=='off').length}/${all.length}개 업무 화면 반영</small></div>${all.map(e=>`<div class="wmConfigRow"><span>${esc(e.title)}<small class="wmConfigMeta">${esc(calendarPath(e.calId))} · ${esc(repeatRuleLabel(e))}</small></span><select data-wm-placement="${esc(e.id)}" aria-label="${esc(e.title)} 업무 분류">${opts.map(([value,label])=>`<option value="${value}" ${memoTaskPlacement(e)===value?'selected':''}>${label}</option>`).join('')}</select></div>`).join('')||'<div class="wmEmpty">아도라블에 등록된 반복업무가 없어.</div>'}<p class="wmInfo">반복 요일과 관계없이 일업무 / 주업무 / 월업무를 직접 선택합니다. 날짜 지정으로 한 번만 등록한 업무는 추가업무로 표시됩니다. 변경 시 적용 시작일을 선택할 수 있습니다.</p></div>`;
}
function wmCompactToolbar(date,combined,dayStats,today){
  const missed=workMemoMissedDates.has(date),short=workMemoShortDate(date);
  const svg=path=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const prev=svg('<path d="m15 18-6-6 6-6"/>'),next=svg('<path d="m9 18 6-6-6-6"/>');
  const calendar=svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>');
  const view=combined?svg('<path d="M4 5h16M4 12h16M4 19h16M4 7h5M4 14h5M4 21h5"/>'):svg('<path d="M8 5h12M8 12h12M8 19h12M4 5h.01M4 12h.01M4 19h.01"/>');
  const carry=svg('<path d="M14 2H8a2 2 0 0 0-2 2v3M14 2v6h6M14 2l6 6v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-3M2 12h10m-3-3 3 3-3 3"/>');
  const plus=svg('<path d="M12 5v14M5 12h14"/>');
  const viewTitle=combined?'분류 보기':'통합 보기',missTitle=missed?'전날 못한 일 접기':'전날 못한 일 불러오기';
  return `<div class="wmDayHead wmCompactToolbar" role="group" aria-label="날짜별 업무 도구">
    <button type="button" class="wmCompactIcon" data-wm-compact-prev title="이전 날짜" aria-label="이전 날짜">${prev}</button>
    <label class="wmCompactDateControl ${today?'isToday':''}" title="${esc(date+(today?' · 오늘':'')+' · 업무 '+dayStats.label+' · 날짜 선택')}"><span aria-hidden="true">${esc(short)} ${calendar}</span><input type="date" class="wmCompactDate" data-wm-compact-date value="${date}" aria-label="업무 날짜 선택 (${esc(date)}, 업무 ${esc(dayStats.label)})"></label>
    <button type="button" class="wmCompactIcon" data-wm-compact-next title="다음 날짜" aria-label="다음 날짜">${next}</button>
    <button type="button" class="wmCompactIcon wmCombinedToggle ${combined?'active':''}" data-wm-combined-toggle="${date}" aria-pressed="${combined}" title="${viewTitle}" aria-label="${viewTitle}">${view}</button>
    <button type="button" class="wmCompactIcon wmCompactMissed ${missed?'active':''}" data-wm-missed-toggle="${date}" aria-pressed="${missed}" title="${missTitle}" aria-label="${missTitle}">${carry}</button>
    <button type="button" class="wmCompactIcon wmCreateAction" data-wm-create="${date}" title="업무 등록" aria-label="업무 등록">${plus}</button>
    <small class="wmCompactCount" title="업무 개수: ${esc(dayStats.label)}">${esc(dayStats.label)}</small>
  </div>`;
}
function workMemoDayCard(date){
  const n=workMemoDay(date),rows=workMemoTasks(date);
  const activeMoved=workMemoActiveMovedOut(date,n);
  const wd=['일','월','화','수','목','금','토'][parse(date).getDay()],today=date===ds(new Date());
  const dayStats=workMemoStats(rows,activeMoved.length);
  const list=items=>items.length?items.map(x=>workMemoTaskMarkup(x,date)).join(''):'<div class="wmEmpty">등록된 업무 없음</div>';
  let missed='';
  if(workMemoMissedDates.has(date)){
    const prev=ds(add(parse(date),-1)),pending=workMemoMissedTasks(date);
    workMemoMissedByDate.set(date,pending);
    const missedKey=`missed|${date}`;
    missed=`<details class="wmMissedArea" data-wm-fold-key="${esc(missedKey)}"${wmFoldOpen(missedKey)}><summary class="wmSectionTitle">${esc(workMemoShortDate(prev))} 미완료 <b>${pending.length}건</b></summary>${pending.length?pending.map((x,i)=>`<div class="wmMissed" data-wm-missed="${i}"><strong>${workMemoStarMarkup(x)}${esc(x.title)}${x.originDate?` (${esc(workMemoShortDate(x.originDate))})`:''}</strong><div class="wmMissedAction"><button type="button" data-wm-today="${i}">오늘로</button><span class="wmMissedDatePicker"><button type="button" data-wm-date-toggle="${i}" aria-expanded="false">날짜 지정</button><span class="wmMissedDateTools" hidden><input type="date" value="${date}" aria-label="이동할 날짜"><button type="button" data-wm-move="${i}">이동</button></span></span><button type="button" data-wm-missed-edit="${i}">수정</button><button type="button" class="wmMissedDelete" data-wm-missed-delete="${i}">삭제</button></div></div>`).join(''):'<div class="wmEmpty">전날 미완료 업무 없음</div>'}</details>`;
  }
  const combined=wmIsCombinedView(date);
  const groups=combined?[...WM_GROUPS.filter(([kind])=>!WM_COMBINED_KINDS.has(kind)),['combined','통합 업무']]:WM_GROUPS;
  const sections=groups.map(([kind,title])=>{
    const items=kind==='combined'?wmCombinedRows(date,rows):rows.filter(x=>x.kind===kind);
    const moved=activeMoved.filter(x=>{const g=x.group||(x.daily?'daily':'extra');return kind==='combined'?WM_COMBINED_KINDS.has(g):g===kind;});
    const stat=calendarGroupSummaryStats(kind,items,moved.length);
    const foldKey=`group|${date}|${kind}`;
    return `<details class="wmSection wmSection-${kind}" data-wm-section="${kind}" data-wm-fold-key="${esc(foldKey)}" data-wm-fold-count="${items.length}"${wmFoldOpenForCount(foldKey,items.length)}><summary class="wmSectionTitle">${title} <b title="${esc(stat.description||stat.label)}">${esc(stat.label)}</b></summary>${list(items)}</details>`;
  }).join('');
  return `<article class="wmDayCard ${today?'wmTodayCard':''}" data-wm-date="${date}">
    ${isTodayWorkPopup?wmCompactToolbar(date,combined,dayStats,today):`<div class="wmDayHead"><div><strong>${Number(date.slice(5,7))}/${Number(date.slice(8,10))} <span>(${wd})</span></strong>${today?'<em>오늘</em>':''}</div><div class="wmDayHeadActions">${isTodayWorkPopup?`<button type="button" class="wmCompactNav" data-wm-compact-prev aria-label="이전 날짜">‹</button><input class="wmCompactDate" type="date" data-wm-compact-date value="${date}" aria-label="업무 날짜 선택"><button type="button" class="wmCompactNav" data-wm-compact-next aria-label="다음 날짜">›</button>`:''}<span class="wmDayStatusActions"><small>${esc(dayStats.label)}</small><button type="button" class="wmCombinedToggle ${combined?'active':''}" data-wm-combined-toggle="${date}" aria-pressed="${combined}" title="${combined?'일·주·월·추가업무 분류별 보기':'일·주·월·추가업무를 한 목록에서 순서대로 보기'}">${combined?'분류 보기':'통합 보기'}</button>${!isTodayWorkPopup?`<button type="button" data-wm-popout="${date}" title="${esc(workMemoShortDate(date))} 업무를 별도 창에서 보기">↗ 팝업</button>`:''}</span><button type="button" class="wmNonEmptyExpandBtn" data-wm-expand-nonempty="${date}" title="업무가 있는 구역을 모두 펴요" aria-label="업무 있는 구역 모두 펴기" aria-pressed="false">${expandPaperIcon(false)}</button></div></div>`}
    <div class="wmDayScroll">${isTodayWorkPopup?'':`<div class="wmDayActions wmDayActionPair"><button type="button" data-wm-missed-toggle="${date}" class="${workMemoMissedDates.has(date)?'active':''}">전날 못한 일 ${workMemoMissedDates.has(date)?'접기':'불러오기'}</button><button type="button" class="wmCreateAction" data-wm-create="${date}" title="전달 · 일 · 주 · 월 · 추가업무 등록">＋ 업무 등록</button></div><div class="wmDayViewLine"><div class="wmInfo" data-wm-info="${date}">아도라블 일정 자동 연동 · 캘린더와 업무 화면에서 등록·수정 가능</div></div>`}
    ${missed}
    ${sections}
    ${activeMoved.length?`<details class="wmHistory"><summary>다른 날짜로 옮긴 일 ${activeMoved.length}건</summary>${activeMoved.map(x=>`<div>${esc(x.title)} → ${esc(workMemoShortDate(x.toDate))}</div>`).join('')}</details>`:''}
    <details class="wmSection wmNoteSection" data-wm-fold-key="${esc(`note|${date}`)}" data-wm-fold-count="${n.freeText.trim()?1:0}"${wmFoldOpenForCount(`note|${date}`,n.freeText.trim()?1:0)}><summary class="wmSectionTitle">메모</summary><textarea rows="1" data-wm-note="${date}" placeholder="그날의 메모를 자유롭게 작성">${esc(n.freeText)}</textarea></details>
    </div></article>`;
}
// v2.196 · 업무 메모 '있는 구역 펴기' — 업무/메모가 1건 이상 있는 구역(납부일정·전달사항·
// 일업무·주업무·월업무·추가업무·메모·전날 미완료)만 모두 펼치고 0건 구역은 접힌 상태를 유지합니다.
// 접기/펴기는 기존 wmDisclosureStates와 같은 화면 상태 메모리에만 기록합니다(데이터·Firebase 무변경).
function workMemoExpandSections(card){
  return card?[...card.querySelectorAll('details.wmSection[data-wm-fold-key], details.wmMissedArea[data-wm-fold-key]')]:[];
}
// v2.201 · 업무 메모 '있는 구역 펴기' 버튼 상태를 실제 details 열림 상태에서 계산합니다.
// 업무/메모가 있는 구역이 1건 이상이고 그 구역이 모두 펼쳐졌을 때만 켜짐(깨끗한 펴진 종이)입니다.
function workMemoNonEmptyExpandState(card){
  const sections=workMemoExpandSections(card);
  let nonEmpty=0,collapsed=0;
  for(const d of sections){
    const count=d.dataset.wmFoldCount!==undefined?Number(d.dataset.wmFoldCount)||0:d.querySelectorAll('.wmMissed').length;
    if(count>0){ nonEmpty++; if(!d.open) collapsed++; }
  }
  return {nonEmpty,collapsed,on:nonEmpty>0&&collapsed===0};
}
function syncWorkMemoExpandBtn(card){
  if(!card) return;
  const btn=card.querySelector('.wmNonEmptyExpandBtn'); if(!btn) return;
  const st=workMemoNonEmptyExpandState(card);
  const empty=st.nonEmpty===0;
  setExpandPaperButtonState(btn,st.on,empty);
  // v2.202 · 버튼에 보이는 글씨(있는 구역 펴기/펴짐)를 없애고 종이 아이콘만 표시합니다.
  // 상태 안내는 title·aria-label·aria-pressed로만 남깁니다.
  // v2.203 · 펼칠 구역이 0개인 날은 '펼칠 업무가 없어요' 안내와 비활성(흐린 회색) 상태.
  btn.title=empty?'펼칠 업무가 없어요':(st.on?'업무가 있는 구역이 모두 펴져 있어요':'업무가 있는 구역을 모두 펴요');
  btn.setAttribute('aria-label',empty?'펼칠 업무가 없어요':(st.on?'업무 있는 구역 모두 펴짐':'업무 있는 구역 모두 펴기'));
}
function expandWorkMemoNonEmptySections(card){
  if(!card) return;
  // v2.203 · 펼칠 구역이 0개인 날은 비활성 버튼이라 아무 일도 하지 않습니다.
  if(workMemoNonEmptyExpandState(card).nonEmpty===0){ syncWorkMemoExpandBtn(card); return; }
  const sections=workMemoExpandSections(card);
  let nonEmpty=0,emptyCollapsed=0;
  for(const d of sections){
    const key=d.dataset.wmFoldKey;
    const count=d.dataset.wmFoldCount!==undefined?Number(d.dataset.wmFoldCount)||0:d.querySelectorAll('.wmMissed').length;
    if(count>0){
      nonEmpty++;
      wmDisclosureStates.set(key,true);
      wmFoldCounts.set(key,count);
      if(!d.open){
        d.open=true;
        if(d.classList.contains('wmNoteSection')) wmFitNote(d.querySelector('[data-wm-note]'));
      }
    }else if(!d.open) emptyCollapsed++;
  }
  syncWorkMemoExpandBtn(card);
  showAppToast(mobileNonEmptyExpandMessage(nonEmpty,emptyCollapsed,'업무'));
}
function renderWorkMemoPanel(){
  const panel=$('#workMemoPanel');if(!panel||!workMemoVisible)return;
  // 완료 체크 후 다시 그리더라도 날짜 칸마다 스크롤 위치를 유지합니다.
  // 브라우저 전체 스크롤과 날짜별 내부 스크롤은 별개의 영역입니다.
  const board=$('#wmBoard');
  const boardScroll=board?{top:board.scrollTop,left:board.scrollLeft}:null;
  const dayScrolls=new Map();
  board?.querySelectorAll('[data-wm-date]').forEach(card=>{
    const area=card.querySelector('.wmDayScroll');
    if(area)dayScrolls.set(card.dataset.wmDate,{top:area.scrollTop,left:area.scrollLeft});
  });
  const dates=wmVisibleDates(),days=dates.length;
  wmClearNoteFolds(dates);
  const custom=!isTodayWorkPopup&&!!wmSelectedBoardDates?.length;
  $('#wmBoardRange').textContent=isTodayWorkPopup?`${workMemoShortDate(dates[0])} (${['일','월','화','수','목','금','토'][parse(dates[0]).getDay()]})`:custom?`선택 ${days}일`:`${workMemoShortDate(dates[0])} – ${workMemoShortDate(dates[days-1])}`;
  $('#wmBoardRange').title=custom?dates.join(' · '):'';
  $('#wmStartDate').value=dates[0]||workMemoDate;
  $('#wmBoard').style.setProperty('--wm-columns',String(days));
  $('#wmBoard').classList.toggle('wmCustomDates',custom);
  wmRenderDatePicker();
  workMemoMissedByDate.clear();
  $('#wmBoard').innerHTML=dates.map(workMemoDayCard).join('');
  board?.querySelectorAll('.wmDayCard').forEach(syncWorkMemoExpandBtn);
  board?.querySelectorAll('details[open] [data-wm-note]').forEach(wmFitNote);
  const settings=$('#wmDailySettings');settings.classList.toggle('hidden',!workMemoSettingsShown);
  if(workMemoSettingsShown)settings.innerHTML=workMemoDailySettingsHtml();
  $('#wmSettingsBtn').setAttribute('aria-expanded',String(workMemoSettingsShown));
  board?.querySelectorAll('[data-wm-date]').forEach(card=>{
    const saved=dayScrolls.get(card.dataset.wmDate),area=card.querySelector('.wmDayScroll');
    if(saved&&area){area.scrollTop=saved.top;area.scrollLeft=saved.left;}
  });
  if(boardScroll&&board){board.scrollTop=boardScroll.top;board.scrollLeft=boardScroll.left;}
}
function workMemoToggleTask(key,date=workMemoDate){
  const row=workMemoTasks(date).find(x=>x.key===key);if(!row)return;
  if(row.custom){
    row.custom.done=!row.custom.done;save();return;
  }
  const e=row.e;
  if(e._prepDay){togglePreparationDone(e.id,e._prepKey);return;}
  if(e._purchaseDue){
    const previous=workMemoDay(date), pId=e.purchaseId;
    completePurchase(pId,date);
    const purchased=state.events.find(x=>x.sourceType==='purchase' && x.purchaseSourceId===pId);
    if(purchased){previous.imports=previous.imports.map(x=>x.key===key?{key:`ev|${purchased.id}|${date}`,title:purchased.title}:x);save();}
    return;
  }
  if(e.kind==='anniversary')return;
  // 준비일정 마감의 완료 여부는 개별 준비항목 전체에서 계산됩니다.
  // 원본 일정의 done만 토글하면 메모/캘린더 표시가 어긋나므로 준비항목과 함께 변경합니다.
  if(isPreparationDeadlineOccurrence(e)){
    const base=state.events.find(x=>x.id===e.id),entries=base?preparationEntries(base):[];
    if(entries.length){
      const completed=preparationComplete(base,preparationProgress(base));
      base.prepDone=base.prepDone||{};base.prepMissed=base.prepMissed||{};
      entries.forEach(entry=>{
        if(completed)delete base.prepDone[entry.key];
        else{base.prepDone[entry.key]=true;delete base.prepMissed[entry.key];}
      });
      save();return;
    }
  }
  toggleDone(e.id,e._occurrenceStart||e.date);
}
function workMemoEditTask(row,date){
  if(!row)return;
  if(row.custom){
    // Backward compatibility for records created by older note-only versions.
    const changed=prompt('기존 업무 제목 수정 (삭제하려면 취소 후 확인)',row.custom.title||'');
    if(changed===null){
      if(confirm('이 메모 전용 업무를 삭제할까요?')){const n=workMemoDay(date);trashLog('memo',{date,row:structuredClone(row.custom)},row.custom.title,date);n.custom=n.custom.filter(x=>x.id!==row.custom.id);save();}
    }else if(changed.trim()){row.custom.title=changed.trim();save();}
    return;
  }
  const e=row.e;if(!e)return;
  if(e._purchaseDue){openPurchase(e.purchaseId);return;}
  if(e._prepDay){openPreparationPlan(e.id,date);return;}
  if(e.sourceType==='purchase' && e.purchaseSourceId){openPurchase(e.purchaseSourceId);return;}
  openEvent(e._occurrenceStart||date,e.id);
}
function workMemoCreateTask(date){
  if(!workMemoDateValid(date))return;
  const root=adorableRoot();
  if(!root){alert('아도라블 캘린더가 없어 업무를 등록할 수 없어.');return;}
  openEvent(date,null,{calId:root.id,memoCategory:'extra'});
}
function workMemoMoveRow(row,dest){
  if(!row||!workMemoDateValid(dest))return false;
  if(row.done||row.skipped){alert('완료 또는 안 함 상태의 업무는 먼저 미완료로 되돌린 뒤 이동해 줘.');return false;}
  const from=row.sourceDate, key=row.key;
  if(dest===from){alert('원래 날짜와 같아. 다른 날짜를 선택해 줘.');return false;}
  const origin=row.originDate||from;
  const fromNote=workMemoDay(from);
  const groupOverride=fromNote.taskGroup[key];
  if(workMemoActiveMovedOut(from,fromNote).some(x=>x.key===key)){alert('이미 이동한 업무야.');return;}
  let newRef='';
  if(row.custom){
    const x=row.custom;
    x.movedTo=dest;
    const clone={...structuredClone(x),id:uid(),done:false,movedTo:'',originDate:origin};
    workMemoDay(dest).custom.push(clone);
    newRef=`custom|${clone.id}`;
  }else if(row.e?._purchaseDue){
    const p=state.purchases.find(x=>String(x.id)===String(row.e.purchaseId));if(!p){alert('구매업무를 찾을 수 없어.');return;}
    p.dueDate=dest;newRef=`buy|${p.id}`;
  }else if(row.e?._prepDay){
    const e=state.events.find(x=>x.id===row.e.id);
    if(e?.prepDeadline && dest>e.prepDeadline){alert('마감일 이후로 준비업무를 옮길 수 없어. 먼저 마감일을 수정해 줘.');return;}
    const existing=preparationEntries(e).find(x=>x.key===row.e._prepKey);
    if(!existing){alert('원래 준비업무를 찾을 수 없어.');return;}
    const k=existing.key;
    const rid=existing.ruleId||'';
    if(existing.type==='date'&&rid){const t=e.prepTasks?.find(x=>String(x.id)===String(rid));if(t)t.date=dest;}
    else{e.prepMoves=e.prepMoves||{};e.prepMoves[k]=dest;}
    e.memoPrepOrigins=e.memoPrepOrigins||{};e.memoPrepOrigins[k]=origin;
    newRef=`prep|${e.id}|${k}`;
  }else{
    const e=state.events.find(x=>x.id===row.e?.id);
    if(!e){alert('기존 일정을 찾지 못했어.');return;}
    const sourceGroup=groupOverride?workMemoBaseGroup(row.e):row.kind, daily=sourceGroup==='daily',occ=row.e._occurrenceStart||e.date;
    if((e.repeat||'none')!=='none'){
      const before=new Set(state.events.map(x=>x.id));
      moveRecurringOccurrenceOnly(e,dest,occ);
      const detached=state.events.find(x=>!before.has(x.id));
      if(!detached){alert('업무 이동에 실패했어.');return;}
      detached.memoOriginalDate=origin;
      detached.memoOriginalCategory=sourceGroup;
      detached.memoFromDaily=daily;
      newRef=`ev|${detached.id}|${dest}`;
    }else{
      const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
      const old=e.date;
      if(e.fixedId){e.fixedPlacementMonth=manualPlacementMonth(e);e.fixedAssignedDate=manualOriginalPlacementDate(e)||old;}
      e.date=dest;e.endDate=ds(add(parse(dest),span));
      e.memoOriginalDate=origin;
      e.memoOriginalCategory=sourceGroup;
      e.memoFromDaily=!!e.memoFromDaily||daily;
      if(e.checklistDoneByDate?.[old]){e.checklistDoneByDate[dest]=e.checklistDoneByDate[old];delete e.checklistDoneByDate[old];}
      newRef=`ev|${e.id}|${dest}`;
    }
  }
  if(newRef && groupOverride){
    workMemoDay(dest).taskGroup[newRef]=groupOverride;
    delete fromNote.taskGroup[key];
  }
  // A task moved back by manual date edit may have an obsolete transfer
  // under this same source key; replace it rather than stacking ghost moves.
  fromNote.movedOut=fromNote.movedOut.filter(x=>x.key!==key);
  fromNote.movedOut.push({key,toDate:dest,title:row.title,daily:row.kind==='daily',group:row.kind,eventId:row.e?.id||''});
  if(newRef && !workMemoDay(dest).imports.some(x=>x.key===newRef) && !newRef.startsWith('custom|'))workMemoDay(dest).imports.push({key:newRef,title:row.title});
  // 미완료 목록은 사용자가 '접기'를 누를 때까지 유지합니다.
  closeWorkGroupPopup();
  save();
  const info=$(`[data-wm-date="${from}"] [data-wm-info]`);if(info)info.textContent=`${workMemoShortDate(from)} → ${workMemoShortDate(dest)} 이동 완료`;
  return true;
}
function workMemoMoveMissed(index,dest,date=workMemoDate){
  const row=(workMemoMissedByDate.get(date)||[])[index];
  return workMemoMoveRow(row,dest);
}
// v2.116 · 미완료 목록에서도 원본 일정과 동일한 수정/삭제 흐름을 사용합니다.
function workMemoEditMissed(index,date=workMemoDate){
  const row=(workMemoMissedByDate.get(date)||[])[index];
  if(!row)return;
  workMemoEditTask(row,row.sourceDate||ds(add(parse(date),-1)));
}
function workMemoDeleteMissed(index,date=workMemoDate){
  const row=(workMemoMissedByDate.get(date)||[])[index];
  if(!row)return;
  const sourceDate=row.sourceDate||ds(add(parse(date),-1));
  if(row.custom){
    if(confirm(`「${row.title}」 업무를 삭제할까요? 이 업무 기록도 삭제됩니다.`)){
      const memo=workMemoDay(sourceDate);
      trashLog('memo',{date:sourceDate,row:structuredClone(row.custom)},row.custom.title,sourceDate);
      memo.custom=memo.custom.filter(x=>x.id!==row.custom.id);
      save();
    }
    return;
  }
  const event=row.e;
  if(!event)return;
  // 구매 항목은 구매 편집창의 삭제 절차를 그대로 이용합니다.
  if(event._purchaseDue || (event.sourceType==='purchase'&&event.purchaseSourceId)){
    openPurchase(event._purchaseDue?event.purchaseId:event.purchaseSourceId);
    $('#deletePurchase')?.click();
    return;
  }
  // 준비업무는 개별 준비 규칙과 부모 일정이 연결되어 있으므로 원본 편집창에서 삭제합니다.
  if(event._prepDay){
    alert('이 업무는 준비일정에 속해 있어요. 원본 일정의 준비업무 목록에서 해당 항목을 삭제해 주세요.');
    openEvent(null,event.id);
    return;
  }
  const original=state.events.find(x=>x.id===event.id);
  if(!original)return;
  if((original.repeat||'none')==='none'){
    if(confirm(`「${row.title}」 일정을 삭제할까요? 캘린더에서도 삭제됩니다.`)){
      deleteEventAndUnlink(original.id);
      save();
    }
    return;
  }
  // 반복 일정 삭제는 이 날짜만/이후 전체/반복 전체 선택창을 그대로 표시합니다.
  openEvent(event._occurrenceStart||sourceDate,original.id);
  $('#deleteEvent')?.click();
}
function workMemoAddTask(date,title){
  const root=adorableRoot(),text=String(title||'').trim();
  if(!root){alert('아도라블 캘린더가 없어 업무를 추가할 수 없어.');return false;}
  if(!workMemoDateValid(date)||!text)return false;
  // 업무 화면에서도 캘린더와 동일한 일정 객체를 한 번만 등록합니다.
  state.events.push({
    id:uid(),title:text,calId:root.id,date,endDate:date,allDay:true,start:'',end:'',
    hours:0,noDuration:true,kind:'todo',place:'',repeat:'none',repeatRule:null,
    memo:'',memoCategory:'extra',memoEnabled:true,important:false,done:false,
    doneDates:[],excludedDates:[],checklist:[],checklistDoneByDate:{},orderByDate:{}
  });
  save();
  return true;
}
function initWorkMemo(){
  const panel=$('#workMemoPanel');
  $('#workMemoOpenBtn')?.addEventListener('click',()=>workMemoVisible?closeWorkMemo():openWorkMemo(ds(new Date())));
  // The work-board toolbar opens its current start day; each day card can pop out independently.
  $('#wmTodayPopupBtn')?.addEventListener('click',()=>openTodayWorkWindow(workMemoDate));
  $('#wmClose')?.addEventListener('click',closeWorkMemo);
  $('#wmBack')?.addEventListener('click',closeWorkMemo);
  $('#wmPrev')?.addEventListener('click',()=>wmShiftDates(wmSelectedBoardDates?.length?-7:-workMemoBoardDays()));
  $('#wmNext')?.addEventListener('click',()=>wmShiftDates(wmSelectedBoardDates?.length?7:workMemoBoardDays()));
  $('#wmToday')?.addEventListener('click',()=>{
    workMemoMissedDates.clear();
    // 오늘은 기본 연속 날짜 보기로 복귀합니다. 선택 보기 상태는 기기에만 저장됩니다.
    if(!isTodayWorkPopup){wmSelectedBoardDates=null;wmSaveSelectedDays();wmDatePickerVisible=false;}
    setWorkMemoPopupDate(ds(add(new Date(),workMemoBoardDays()>1?-1:0)),{followToday:true});
  });
  $('#wmStartDate')?.addEventListener('change',e=>{
    if(!workMemoDateValid(e.target.value))return;
    if(wmSelectedBoardDates?.length&&!isTodayWorkPopup){
      const delta=diffDays(wmSelectedBoardDates[0],e.target.value);
      wmShiftDates(delta);
    }else setWorkMemoPopupDate(e.target.value);
  });
  $('#wmSelectDaysBtn')?.addEventListener('click',wmOpenDatePicker);
  $('#wmDateSelectionPanel')?.addEventListener('click',e=>{
    const button=e.target.closest('button');if(!button)return;
    const date=button.dataset.wmPickerToggle;
    if(date){
      wmDatePickerDraft=wmDatePickerDraft.includes(date)?wmDatePickerDraft.filter(x=>x!==date):wmNormalizeSelectedDays([...wmDatePickerDraft,date]);
      wmRenderDatePicker();return;
    }
    if(button.hasAttribute('data-wm-picker-back')||button.hasAttribute('data-wm-picker-forward')){
      wmDatePickerAnchor=ds(add(parse(wmDatePickerAnchor),button.hasAttribute('data-wm-picker-back')?-7:7));
      wmRenderDatePicker();return;
    }
    if(button.hasAttribute('data-wm-picker-add')){
      const extra=$('#wmDateSelectionPanel [data-wm-picker-extra]')?.value;
      if(!workMemoDateValid(extra)){alert('추가할 날짜를 선택해 줘.');return;}
      wmDatePickerDraft=wmNormalizeSelectedDays([...wmDatePickerDraft,extra]);
      if(wmDatePickerDraft.length>31)alert('한 번에 최대 31일까지 선택할 수 있어.');
      wmDatePickerAnchor=extra;wmRenderDatePicker();return;
    }
    if(button.hasAttribute('data-wm-picker-clear')){wmDatePickerDraft=[];wmRenderDatePicker();return;}
    if(button.hasAttribute('data-wm-picker-default')){
      wmSelectedBoardDates=null;wmSaveSelectedDays();wmDatePickerVisible=false;
      renderWorkMemoPanel();return;
    }
    if(button.hasAttribute('data-wm-picker-apply')){
      if(!wmDatePickerDraft.length){alert('보려는 날짜를 하나 이상 선택해 줘.');return;}
      wmSelectedBoardDates=wmNormalizeSelectedDays(wmDatePickerDraft);
      wmSaveSelectedDays();workMemoDate=wmSelectedBoardDates[0];wmDatePickerVisible=false;
      renderWorkMemoPanel();return;
    }
  });
  $('#wmDateSelectionPanel')?.addEventListener('change',e=>{
    if(e.target.matches('[data-wm-picker-anchor]')&&workMemoDateValid(e.target.value)){
      wmDatePickerAnchor=e.target.value;wmRenderDatePicker();
    }
  });
  $('#wmSettingsBtn')?.addEventListener('click',()=>{workMemoSettingsShown=!workMemoSettingsShown;renderWorkMemoPanel();});
  window.addEventListener('resize',()=>{
    // 선택한 날짜가 있다면 날짜 수는 화면 너비와 무관합니다.
    if(workMemoVisible && !wmSelectedBoardDates?.length && workMemoBoardDays()!==Number($('#wmBoard')?.style.getPropertyValue('--wm-columns')||0))renderWorkMemoPanel();
  });
  // v2.135 · PC 마우스/펜 포인터와 모바일 터치의 같은-박스 정렬을 단일 로직으로 처리합니다.
  // HTML5 native drag는 터치에서 불안정하고 드롭 위치가 정확하지 않으면 정렬이 되지 않을 수 있어 사용하지 않습니다.
  let wmGesture=null;
  let wmTouchHoldTimer=0;
  let wmBlockClickUntil=0;
  const wmGestureClear=()=>{
    if(wmTouchHoldTimer){clearTimeout(wmTouchHoldTimer);wmTouchHoldTimer=0;}
    const pid=wmGesture?.pointerId,captureEl=wmGesture?.captureEl;
    if(pid!==undefined && captureEl?.hasPointerCapture?.(pid)){
      try{captureEl.releasePointerCapture(pid)}catch{}
    }
    wmGesture=null;
    panel?.querySelectorAll('.wmDayCard.wmDropTarget,.wmSection.wmGroupDropTarget,.wmTask.wmDragging,.wmTask.wmSortBefore,.wmTask.wmSortAfter')
      .forEach(el=>el.classList.remove('wmDropTarget','wmGroupDropTarget','wmDragging','wmSortBefore','wmSortAfter'));
    document.body.classList.remove('wmBoardDragging','wmBoardPointerSorting');
  };
  const wmCanStartGesture=e=>{
    if(e.target.closest('button,input,textarea,select,summary,.wmSubtaskList,.wmTaskDirectDateTools'))return null;
    const task=e.target.closest('.wmTask[data-wm-task]');
    if(!task || !panel?.contains(task))return null;
    const date=task.closest('.wmDayCard[data-wm-date]')?.dataset.wmDate;
    const row=date?workMemoTasks(date).find(x=>x.key===task.dataset.wmTask):null;
    if(!row)return null;
    return {sourceKey:row.key,sourceDate:date,kind:row.kind,orderKind:task.closest('[data-wm-section]')?.dataset.wmSection==='combined'?'combined':row.kind,canMove:!row.done&&!row.skipped,sourceEl:task,active:false,hover:null};
  };
  const wmFindGestureDrop=(clientX,clientY,gesture)=>{
    const hit=document.elementFromPoint(clientX,clientY);
    if(!hit || !panel?.contains(hit))return null;
    const card=hit.closest('.wmDayCard[data-wm-date]');
    if(!card)return null;
    if(card.dataset.wmDate!==gesture.sourceDate)
      return gesture.canMove?{type:'date',date:card.dataset.wmDate,card}:null;
    const task=hit.closest('.wmTask[data-wm-task]');
    const section=hit.closest('.wmSection[data-wm-section]');
    const targetKind=section?.dataset.wmSection;
    if(gesture.orderKind==='combined'&&targetKind==='combined'){
      const keys=wmCombinedRows(gesture.sourceDate).map(row=>row.key);
      const targetKey=task?.dataset.wmTask;
      if(targetKey&&targetKey!==gesture.sourceKey&&keys.includes(targetKey))return {type:'sort',targetKey,after:keys.indexOf(gesture.sourceKey)<keys.indexOf(targetKey),task};
      if(!task&&keys.length&&keys.at(-1)!==gesture.sourceKey){
        const last=keys.at(-1),lastEl=[...section.querySelectorAll('.wmTask[data-wm-task]')].find(x=>x.dataset.wmTask===last);
        return {type:'sort',targetKey:last,after:true,task:lastEl};
      }
      return null;
    }
    if(targetKind==='combined')return null; // 분류를 알 수 없는 통합 박스에는 분류 변경하지 않음
    if(targetKind && targetKind!==gesture.kind && WM_GROUPS.some(([g])=>g===targetKind)){
      const targetTask=task?.dataset.wmKind===targetKind?task:null;
      const rect=targetTask?.getBoundingClientRect();
      return {type:'group',kind:targetKind,section,task:targetTask,targetKey:targetTask?.dataset.wmTask||'',after:!!rect&&clientY>=rect.top+rect.height/2};
    }
    if(task?.dataset.wmKind===gesture.kind && task.dataset.wmTask!==gesture.sourceKey){
      const keys=workMemoTasks(gesture.sourceDate).filter(x=>x.kind===gesture.kind).map(x=>x.key);
      const from=keys.indexOf(gesture.sourceKey),to=keys.indexOf(task.dataset.wmTask);
      if(from<0||to<0)return null;
      // 이동하는 방향을 따라 대상 앞/뒤로 배치: 인접 항목을 지나갔는데 원위치로 돌아가는 현상 방지.
      return {type:'sort',targetKey:task.dataset.wmTask,after:from<to,task};
    }
    // 같은 종류 박스의 빈 공간에 놓으면 맨 뒤로 이동합니다.
    if(section?.dataset.wmSection===gesture.kind){
      const candidates=workMemoTasks(gesture.sourceDate).filter(x=>x.kind===gesture.kind);
      const last=candidates[candidates.length-1];
      if(last && last.key!==gesture.sourceKey){
        const lastEl=[...section.querySelectorAll('.wmTask[data-wm-task]')].find(x=>x.dataset.wmTask===last.key);
        return {type:'sort',targetKey:last.key,after:true,task:lastEl};
      }
    }
    return null;
  };
  const wmUpdateGestureHover=(x,y)=>{
    if(!wmGesture?.active)return;
    const found=wmFindGestureDrop(x,y,wmGesture);
    panel.querySelectorAll('.wmTask.wmSortBefore,.wmTask.wmSortAfter,.wmDayCard.wmDropTarget,.wmSection.wmGroupDropTarget').forEach(el=>el.classList.remove('wmSortBefore','wmSortAfter','wmDropTarget','wmGroupDropTarget'));
    if(found){
      wmGesture.hover=found;
      if(found.type==='sort') found.task?.classList.add(found.after?'wmSortAfter':'wmSortBefore');
      if(found.type==='date') found.card.classList.add('wmDropTarget');
      if(found.type==='group'){
        found.section.classList.add('wmGroupDropTarget');
        found.task?.classList.add(found.after?'wmSortAfter':'wmSortBefore');
      }
    }else wmGesture.hover=null;
  };
  const wmFinishGesture=(x,y)=>{
    if(!wmGesture){wmGestureClear();return;}
    const gesture=wmGesture;
    const wasActive=gesture.active;
    const found=wasActive?(wmFindGestureDrop(x,y,gesture)||gesture.hover):null;
    wmGestureClear();
    if(!wasActive)return;
    wmBlockClickUntil=Date.now()+650;
    if(found?.type==='sort'){
      const changed=wmCommitTaskReorder(gesture.sourceDate,gesture.orderKind,gesture.sourceKey,found.targetKey,found.after);
      if(changed){
        // Save() redraws the board; show clear local feedback without implying Firebase success.
        const info=panel?.querySelector(`[data-wm-date="${gesture.sourceDate}"] [data-wm-info]`);
        if(info)info.textContent=syncReady?'업무 순서 변경 · 서버 저장 요청 중':'업무 순서 기기에 저장됨 · 서버 동기화 확인 필요';
      }
    }else if(found?.type==='group'){
      if(wmCommitTaskGroupChange(gesture.sourceDate,gesture.sourceKey,found.kind,found.targetKey,found.after)){
        const info=panel?.querySelector(`[data-wm-date="${gesture.sourceDate}"] [data-wm-info]`);
        const name=WM_GROUPS.find(([kind])=>kind===found.kind)?.[1]||'업무';
        if(info)info.textContent=`${name}으로 변경 · ${syncReady?'서버 저장 요청 중':'기기에 저장됨 · 서버 동기화 확인 필요'}`;
      }
    }else if(found?.type==='date'&&gesture.canMove){
      const row=workMemoTasks(gesture.sourceDate).find(x=>x.key===gesture.sourceKey);
      if(row)workMemoMoveRow(row,found.date);
    }
  };
  // 드래그 뒤에 모바일에서 합성 클릭이 발생하여 완료 체크가 바뀌는 일을 막습니다.
  panel?.addEventListener('click',e=>{
    if(Date.now()<wmBlockClickUntil && e.target.closest('.wmTask,.wmSection>summary')){
      e.preventDefault();e.stopPropagation();wmBlockClickUntil=0;
    }
  },true);
  panel?.addEventListener('pointerdown',e=>{
    if(e.pointerType==='touch'||e.button!==0)return;
    const gesture=wmCanStartGesture(e);if(!gesture)return;
    if(wmGesture)wmGestureClear();
    wmGesture={...gesture,pointerId:e.pointerId,startX:e.clientX,startY:e.clientY,latestX:e.clientX,latestY:e.clientY,captureEl:e.target};
    // Capture on the original element (not on panel) to preserve label->checkbox clicks.
    // Pointer release still arrives when the cursor is outside the original task.
    try{e.target.setPointerCapture(e.pointerId)}catch{}
  });
  document.addEventListener('pointermove',e=>{
    if(!wmGesture||wmGesture.pointerId!==e.pointerId)return;
    wmGesture.latestX=e.clientX;wmGesture.latestY=e.clientY;
    const dx=e.clientX-wmGesture.startX,dy=e.clientY-wmGesture.startY;
    if(!wmGesture.active){
      if(Math.hypot(dx,dy)<6)return;
      wmGesture.active=true;
      wmGesture.sourceEl.classList.add('wmDragging');
      document.body.classList.add('wmBoardDragging','wmBoardPointerSorting');
      window.getSelection?.()?.removeAllRanges();
    }
    if(e.cancelable)e.preventDefault();
    wmUpdateGestureHover(e.clientX,e.clientY);
  });
  document.addEventListener('pointerup',e=>{
    if(wmGesture?.pointerId!==e.pointerId)return;
    if(wmGesture.active){e.preventDefault();e.stopPropagation();}
    wmFinishGesture(e.clientX,e.clientY);
  });
  document.addEventListener('pointercancel',e=>{
    if(wmGesture?.pointerId!==e.pointerId)return;
    // Some browsers cancel native dragging rather than firing pointerup.
    // Honor the last highlighted target instead of silently resetting the order.
    if(wmGesture.active && wmGesture.hover)wmFinishGesture(wmGesture.latestX,wmGesture.latestY);
    else wmGestureClear();
  });
  // iOS Safari는 HTML5 드래그를 지원하지 않으므로 꾹 누른 뒤 움직이는 touch 이벤트를 별도로 처리합니다.
  panel?.addEventListener('touchstart',e=>{
    if(e.touches.length!==1)return;
    const gesture=wmCanStartGesture(e);if(!gesture)return;
    const t=e.touches[0];
    wmGestureClear();
    wmGesture={...gesture,touchId:t.identifier,startX:t.clientX,startY:t.clientY,latestX:t.clientX,latestY:t.clientY};
    wmTouchHoldTimer=setTimeout(()=>{
      wmTouchHoldTimer=0;
      if(!wmGesture || wmGesture.touchId!==t.identifier)return;
      wmGesture.active=true;
      wmGesture.sourceEl.classList.add('wmDragging');
      document.body.classList.add('wmBoardDragging','wmBoardPointerSorting');
      wmUpdateGestureHover(wmGesture.latestX,wmGesture.latestY);
    },350);
  },{passive:true});
  panel?.addEventListener('touchmove',e=>{
    if(wmGesture?.touchId===undefined)return;
    const t=[...e.touches].find(x=>x.identifier===wmGesture.touchId);
    if(!t){wmGestureClear();return;}
    wmGesture.latestX=t.clientX;wmGesture.latestY=t.clientY;
    if(!wmGesture.active){
      if(Math.hypot(t.clientX-wmGesture.startX,t.clientY-wmGesture.startY)>10)wmGestureClear();
      return; // 짧게 스와이프하는 보통 스크롤은 허용합니다.
    }
    if(e.cancelable)e.preventDefault();
    wmUpdateGestureHover(t.clientX,t.clientY);
    const scroller=document.elementFromPoint(t.clientX,t.clientY)?.closest('.wmDayScroll');
    if(scroller){
      const rect=scroller.getBoundingClientRect(),pad=36;
      if(t.clientY<rect.top+pad)scroller.scrollTop-=12;
      else if(t.clientY>rect.bottom-pad)scroller.scrollTop+=12;
    }
  },{passive:false});
  panel?.addEventListener('touchend',e=>{
    if(wmGesture?.touchId===undefined)return;
    const t=[...e.changedTouches].find(x=>x.identifier===wmGesture.touchId);
    if(!t)return;
    if(wmGesture.active){if(e.cancelable)e.preventDefault();e.stopPropagation();}
    wmFinishGesture(t.clientX,t.clientY);
  },{passive:false});
  panel?.addEventListener('touchcancel',()=>wmGestureClear(),{passive:true});
  panel?.addEventListener('contextmenu',e=>{
    if(e.target.closest('.wmTask[data-wm-task]') && wmGesture?.active)e.preventDefault();
  });
  panel?.addEventListener('dragstart',e=>{
    // 업무 카드는 custom drag로 처리; 다른 곳의 HTML5 드래그는 기존대로 둡니다.
    if(e.target.closest('.wmTask[data-wm-task]'))e.preventDefault();
  });
  panel?.addEventListener('change',e=>{
    const popupDate=e.target.closest('[data-wm-compact-date]');
    if(popupDate){setWorkMemoPopupDate(popupDate.value,{followToday:popupDate.value===ds(new Date())});return;}
    const placement=e.target.closest('[data-wm-placement]');if(placement){
      const obj=state.events.find(x=>x.id===placement.dataset.wmPlacement);
      if(obj){
        const before=memoTaskPlacement(obj),target=placement.value;
        if(before!==target){
          const changed={...structuredClone(obj),memoCategory:target,memoEnabled:target!=='off',memoDaily:target==='daily'};
          sidebarSeriesEditActive=true;
          pendingRepeatEdit={id:obj.id,occ:obj.date,obj:changed,chosenDate:obj.date,ruleEdited:false,sidebar:true};
          $('#repeatEditDlg').querySelector('h3').textContent='업무 분류 적용 시작일';
          $('#sidebarSeriesApply').classList.remove('hidden');
          $('#repeatEditDlg .scopeActions').classList.add('hidden');
          const inp=$('#sidebarApplyStartDate');inp.min=obj.date;inp.value=ds(new Date())<obj.date?obj.date:ds(new Date());
          $('#repeatEditInfo').textContent='선택한 날짜 이후 업무만 새 분류로 표시합니다. 지난 날짜는 변경하지 않습니다.';
          $('#repeatEditDateChange').classList.add('hidden');
          placement.value=before;
          openDialog($('#repeatEditDlg'));
        }
      }return;}
    const sub=e.target.closest('[data-wm-subcheck]');
    if(sub){const date=sub.closest('[data-wm-date]')?.dataset.wmDate;if(date)workMemoToggleSubtask(sub.dataset.wmSubcheck,sub.dataset.wmSubid,date);return;}
    const stage=e.target.closest('[data-wm-delivery],[data-wm-paid]');
    if(stage){const date=stage.closest('[data-wm-date]')?.dataset.wmDate;const key=stage.dataset.wmDelivery||stage.dataset.wmPaid;const row=date?workMemoTasks(date).find(x=>x.key===key):null;if(row?.e){if(stage.hasAttribute('data-wm-delivery'))togglePaymentDelivered(row.e.id,row.e._occurrenceStart||row.e.date);else toggleDone(row.e.id,row.e._occurrenceStart||row.e.date);}return;}
    const checkbox=e.target.closest('[data-wm-check]');if(checkbox){const date=checkbox.closest('[data-wm-date]')?.dataset.wmDate;if(date)workMemoToggleTask(checkbox.dataset.wmCheck,date);}
  });
  panel?.addEventListener('click',e=>{
    const dateInput=e.target.closest('[data-wm-compact-date]');
    if(dateInput&&typeof dateInput.showPicker==='function'){try{dateInput.showPicker();e.preventDefault();}catch{}return;}
    const btn=e.target.closest('button');if(!btn)return;
    if(btn.hasAttribute('data-wm-compact-prev')){setWorkMemoPopupDate(ds(add(parse(workMemoDate),-1)));return;}
    if(btn.hasAttribute('data-wm-compact-next')){setWorkMemoPopupDate(ds(add(parse(workMemoDate),1)));return;}
    if(btn.dataset.wmPopout){openTodayWorkWindow(btn.dataset.wmPopout);return;}
    if(btn.dataset.wmExpandNonempty!==undefined){if(btn.disabled)return;expandWorkMemoNonEmptySections(btn.closest('.wmDayCard'));return;}
    if(btn.dataset.wmCombinedToggle){wmToggleCombinedView(btn.dataset.wmCombinedToggle);return;}
    if(btn.dataset.wmCreate){workMemoCreateTask(btn.dataset.wmCreate);return;}
    if(btn.dataset.wmDirectDateToggle!==undefined){
      const tools=btn.closest('.wmTask')?.querySelector('.wmTaskDirectDateTools');
      if(tools){tools.hidden=!tools.hidden;if(!tools.hidden)tools.querySelector('input[type=date]')?.focus();}
      return;
    }
    if(btn.dataset.wmDirectDateMove!==undefined){
      const task=btn.closest('.wmTask'),date=btn.closest('.wmDayCard')?.dataset.wmDate;
      const target=task?.querySelector('.wmTaskDirectDateTools input[type=date]')?.value;
      const row=date?workMemoTasks(date).find(x=>x.key===btn.dataset.wmDirectDateMove):null;
      if(row)workMemoMoveRow(row,target);
      return;
    }
    if(btn.dataset.wmMonthMerge!==undefined){
      const date=btn.closest('[data-wm-date]')?.dataset.wmDate;
      const row=date?workMemoTasks(date).find(x=>x.key===btn.dataset.wmMonthMerge):null;
      if(row)openWorkMemoMonthMerge(row,date);
      return;
    }
    if(btn.dataset.wmSkip){const date=btn.closest('[data-wm-date]')?.dataset.wmDate;if(date)workMemoToggleSkip(btn.dataset.wmSkip,date);return;}
    if(btn.dataset.wmEdit){const date=btn.closest('[data-wm-date]')?.dataset.wmDate;const row=date?workMemoTasks(date).find(x=>x.key===btn.dataset.wmEdit):null;if(row)workMemoEditTask(row,date);return;}
    const date=btn.closest('[data-wm-date]')?.dataset.wmDate;
    if(btn.dataset.wmMissedToggle){const d=btn.dataset.wmMissedToggle;workMemoMissedDates.has(d)?workMemoMissedDates.delete(d):workMemoMissedDates.add(d);renderWorkMemoPanel();return;}
    if(btn.dataset.wmDateToggle!==undefined){
      const picker=btn.closest('.wmMissedDatePicker'),tools=picker?.querySelector('.wmMissedDateTools');
      if(tools){tools.hidden=!tools.hidden;btn.setAttribute('aria-expanded',String(!tools.hidden));if(!tools.hidden)tools.querySelector('input[type=date]')?.focus();}
      return;
    }
    if(btn.dataset.wmMissedEdit!==undefined){workMemoEditMissed(Number(btn.dataset.wmMissedEdit),date);return;}
    if(btn.dataset.wmMissedDelete!==undefined){workMemoDeleteMissed(Number(btn.dataset.wmMissedDelete),date);return;}
    if(btn.dataset.wmToday!==undefined || btn.dataset.wmMove!==undefined){
      const i=Number(btn.dataset.wmToday??btn.dataset.wmMove),dest=btn.dataset.wmToday!==undefined?date:btn.closest('.wmMissedDateTools')?.querySelector('input[type=date]')?.value;
      workMemoMoveMissed(i,dest,date);return;
    }
  });
  panel?.addEventListener('input',e=>{
    const area=e.target.closest('[data-wm-note]');if(!area)return;
    wmFitNote(area);
    workMemoDay(area.dataset.wmNote).freeText=area.value;
    save({rerender:false});
  });
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&workMemoVisible&&!anyModalDialogOpen()){e.preventDefault();closeWorkMemo();}});
}
initWorkMemo();
if(isTodayWorkPopup){
  document.body.classList.add('todayWorkPopup');
  $('#wmBoardTitleText').textContent='날짜별 업무';
  const requested=new URLSearchParams(window.location.search).get('workPopupDate');
  const selected=workMemoDateValid(requested)?requested:ds(new Date());
  workPopupFollowToday=selected===ds(new Date());
  openWorkMemo(selected);
  setWorkMemoPopupDate(selected,{followToday:workPopupFollowToday});
  // Only a window still following 'today' rolls forward at midnight.
  // Manually selected past/future dates must not suddenly jump to today.
  window.setInterval(()=>{
    const today=ds(new Date());
    if(workMemoVisible && workPopupFollowToday && workMemoDate!==today){
      workMemoMissedDates.clear();setWorkMemoPopupDate(today,{followToday:true});
    }
  },60000);
}
// 두 창이 같은 브라우저에 있을 때 저장 직후 업무 상태를 바로 반영합니다.
// 최신 상태를 받는 쪽에서는 Firebase에 다시 쓰지 않아 저장 충돌을 줄입니다.
// Cross-device and cross-tab changes are applied only after Firebase confirms
// the server snapshot. An unconfirmed localStorage write cannot replace it.
window.addEventListener('storage',e=>{
  if(e.key===`myCalendarSafetyLatest:${currentUser?.uid||'guest'}`)showSafetyButton();
});

function render(forceStartup=false){
  // Avoid constructing hidden calendar DOM before the authenticated server state is ready.
  if(document.documentElement.dataset.startupLoading && forceStartup!==true)return;
  // v2.204: 통합 보기는 '주' 버튼 토글로만 들어가는 주 전용 보기입니다.
  // 다른 보기로 나가면 기본(분류 보기)으로 돌아오고, 주 기본화면은 항상 상세 구역형으로 보여 줍니다.
  if(view!=='week'&&state.settings.unifiedCalendar)state.settings.unifiedCalendar=false;
  if(view==='week'&&state.settings.weekViewMode==='compact')state.settings.weekViewMode='detailed';
  renderHeaderGoals();
  const sidebar=$('#sidebar'), main=$('#main');
  const keep={sidebarTop:sidebar?.scrollTop||0,sidebarLeft:sidebar?.scrollLeft||0,mainTop:main?.scrollTop||0,mainLeft:main?.scrollLeft||0};
  renderSide();
  renderPaymentPending();
  $$('#currentViewMenu [data-view], .primaryViewButtons [data-view]').forEach(b=>b.classList.toggle('on',b.dataset.view===view));
  setCurrentViewButtonLabel();
  updateMonthCommonToggle();
  const weekBtn=$('.primaryViewButtons [data-view="week"]');
  if(weekBtn){
    const unified=isUnifiedCalendarView();
    weekBtn.title=unified?'주 보기 · 통합 (다시 누르면 분류 보기)':view==='week'?'주 보기 · 분류 (다시 누르면 통합 보기)':'주 보기 (분류 보기)';
    weekBtn.setAttribute('aria-label',weekBtn.title);
    weekBtn.setAttribute('aria-pressed',String(unified));
    weekBtn.classList.toggle('weekUnifiedActive',unified);
  }
  const viewSwitch=$('#diaryMainShortcut');
  if(viewSwitch){
    const inDiary=view==='diary';
    viewSwitch.classList.remove('hidden');
    viewSwitch.classList.toggle('scheduleReturn',inDiary);
    viewSwitch.title=inDiary?'일정으로':'다이어리로';
    viewSwitch.setAttribute('aria-label',inDiary?'일정으로':'다이어리로');
    viewSwitch.innerHTML=inDiary?'<span class="calendarSwitchGlyph" aria-hidden="true">📅</span>':diaryIconHtml(true);
  }
  updateUnifiedCalendarControls();
  if(isUnifiedCalendarView())renderUnifiedCalendar();
  else ({week:renderWeek,'2week':()=>renderMultiWeek(2),'3week':()=>renderMultiWeek(3),'4week':()=>renderMultiWeek(4),month:renderMonth,day:renderDay,list:renderList,diary:renderDiaryMain}[view]||renderWeek)();
  compactDailyEventsInCalendar();
  if(isUnifiedCalendarView())finishUnifiedCalendar(main);
  refreshMobileCalendarTags(main);
  timetableFeature.injectIcons();
  if(workGroupPopupState)refreshWorkGroupPopup();
  if(workMemoVisible) renderWorkMemoPanel();
  const sidebar2=$('#sidebar'), main2=$('#main');
  if(sidebar2){ sidebar2.scrollTop=keep.sidebarTop; sidebar2.scrollLeft=keep.sidebarLeft; }
  if(main2){ main2.scrollTop=keep.mainTop; main2.scrollLeft=keep.mainLeft; }
  quickEditValidate();
}

function timedHoursFromForm(){
  if($('#allDay').checked || !$('#start').value || !$('#end').value) return null;
  const startDate=$('#date').value||ds(new Date()), endDate=$('#endDate').value||startDate;
  const [sh,sm]=$('#start').value.split(':').map(Number), [eh,em]=$('#end').value.split(':').map(Number);
  const mins=diffDays(startDate,endDate)*1440 + (eh*60+em) - (sh*60+sm);
  return mins>0 ? mins/60 : null;
}
function updateDurationMode(){
  const payment=$('#kind').value==='payment';
  const autoHours=timedHoursFromForm();
  const cb=$('#noDuration'), h=$('#hoursH'), m=$('#hoursM'), hint=$('#durationAutoHint');
  if(payment){
    cb.checked=true; cb.disabled=true; h.disabled=true; m.disabled=true;
    hint.textContent='납부일정은 업무량 계산에서 제외됩니다.'; hint.classList.remove('hidden');
    return;
  }
  if(autoHours!==null){
    cb.checked=false; cb.disabled=true; setDurationInputs(autoHours); h.disabled=true; m.disabled=true;
    hint.textContent=`시작·종료시간 기준 자동 계산: ${fmtH(autoHours)}`; hint.classList.remove('hidden');
    return;
  }
  cb.disabled=false; hint.textContent=''; hint.classList.add('hidden'); updateDurationUI();
}
function updateAvailabilityBlockUI(){
  const unavailableKind=['payment','anniversary'].includes($('#kind').value);
  const field=$('#availabilityBlockFields'), cb=$('#availabilityBlock'), wrap=$('#availabilityTargetWrap');
  if(!field||!cb||!wrap) return;
  field.classList.toggle('hidden',unavailableKind);
  if(unavailableKind) cb.checked=false;
  wrap.classList.toggle('hidden',unavailableKind || !cb.checked);
}
function defaultAvailabilityTargetForSelectedCalendar(){
  const root=topAncestor($('#cal')?.value||'');
  return root?.id || topLevelCals()[0]?.id || '';
}
function updateKindUI(){
  const anniversary=$('#kind').value==='anniversary';
  $('#anniversaryCountFields')?.classList.toggle('hidden',!anniversary);
  const payment=$('#kind').value==='payment';
  $('#paymentFields').classList.toggle('hidden',!payment);
  $('#carryEvent').classList.toggle('paymentHidden',payment);
  updateAvailabilityBlockUI();
  updateDurationMode();
  if($('#prepFields')) updatePrepUI();
}
function updateAllDayUI(){ $('#timeFields').classList.toggle('hidden',$('#allDay').checked); updateDurationMode(); }
function updateMonthlyRepeatUI(){
  const date=$('#date').value||ds(new Date()), d=parse(date);
  const mode=$('#monthlyMode').value;
  const monthEnd=$('#monthlyMonthEnd');
  const wrap=$('#monthlyMonthEndWrap');
  const nth=Math.floor((d.getDate()-1)/7)+1;
  const isDateMode=mode==='date';
  wrap.classList.toggle('hidden',!isDateMode);
  if(!isDateMode) monthEnd.checked=false;
  if(mode==='nthWeekday'){
    $('#monthlyHint').textContent=`매월 ${getNthLabel(nth)} ${weekdayName(d.getDay())}에 반복됩니다.`;
  }else if(mode==='lastWeekday'){
    $('#monthlyHint').textContent=`매월 마지막 ${weekdayName(d.getDay())}에 반복됩니다.`;
  }else if(monthEnd.checked){
    $('#monthlyHint').textContent='매월 말일에 반복됩니다.';
  }else{
    $('#monthlyHint').textContent=`매월 ${d.getDate()}일에 반복됩니다.${d.getDate()>=29?' 해당 날짜가 없는 달은 건너뜁니다.':''}`;
  }
}
function updateLunarYearlyHint(){
  const hint=$('#lunarYearlyHint'); if(!hint) return;
  if(!lunarFormatter){ hint.textContent='이 브라우저에서는 음력 변환을 지원하지 않습니다.'; return; }
  const base=parse($('#date').value||ds(new Date()));
  const baseParts=lunarPartsFromSolar(base);
  const lunarYear=baseParts?.year || base.getFullYear();
  const month=clamp(Number($('#lunarMonth').value)||baseParts?.month||1,1,12);
  const day=clamp(Number($('#lunarDay').value)||baseParts?.day||1,1,30);
  const leap=!!$('#lunarLeap').checked;
  const solar=solarDateForLunarYear(lunarYear,month,day,leap);
  hint.textContent=solar
    ? `${lunarLabel(month,day,leap)} → ${ds(solar)} · 이후 매년 음력 기준으로 반복됩니다.${leap?' 윤달이 없는 해에는 표시되지 않습니다.':''}`
    : `${lunarLabel(month,day,leap)}은 음력 ${lunarYear}년에 존재하지 않습니다.${leap?' 윤달이 있는 해에만 표시됩니다.':''}`;
}
function updateYearlyCalendarUI(){
  const isLunar=$('#yearlyCalendar').value==='lunar';
  $('#solarYearlyOptions').classList.toggle('hidden',isLunar);
  $('#lunarYearlyOptions').classList.toggle('hidden',!isLunar);
  if(isLunar) updateLunarYearlyHint();
}
let eventSpanDaysDraft=0;
let lastRepeatFormType='none';
let memoCategoryManuallySet=false;
function internalEventEndDateFromForm(){
  const start=$('#date').value||ds(new Date());
  if($('#repeat').value==='none') return $('#endDate').value||start;
  return ds(add(parse(start),Math.max(0,Number(eventSpanDaysDraft)||0)));
}
function syncTopEndDateWithRepeat(){
  const repeat=$('#repeat').value;
  if(repeat==='none'){
    const start=$('#date').value;
    if(start) $('#endDate').value=ds(add(parse(start),Math.max(0,Number(eventSpanDaysDraft)||0)));
    return;
  }
  const endType=$('#repeatEndType').value;
  $('#endDate').value=endType==='date'?($('#repeatEndDate').value||''):'';
}
function handleRepeatTypeChange(){
  const next=$('#repeat').value;
  if(lastRepeatFormType==='none' && next!=='none'){
    const start=$('#date').value, end=$('#endDate').value||start;
    if(start&&end) eventSpanDaysDraft=Math.max(0,diffDays(start,end));
  }
  if(!$('#eid').value && lastRepeatFormType!==next && next!=='none' && !memoCategoryManuallySet){
    $('#memoTaskPlacement').value=defaultMemoGroupForRepeat(next);
  }
  lastRepeatFormType=next;
  updateRepeatUI();
}
function syncRepeatEndFromTop(){
  if($('#repeat').value==='none') return;
  const v=$('#endDate').value;
  if(v){ $('#repeatEndType').value='date'; $('#repeatEndDate').value=v; }
  else { $('#repeatEndType').value='never'; $('#repeatEndDate').value=''; }
  updateRepeatEndUI();
}
function updateMemoDailyOptIn(){
  const wrap=$('#memoDailyWrap');if(!wrap)return;
  const repeat=$('#repeat')?.value;
  const eligible=isAdorableCalendar($('#cal')?.value) && !$('#prepEnabled')?.checked && !['appointment','anniversary'].includes($('#kind')?.value);
  wrap.classList.toggle('hidden',!eligible);
  const select=$('#memoTaskPlacement');
  select.disabled=!eligible;
  const morningEligible=eligible && select.value!=='off' && $('#kind').value!=='payment';
  $('#workMorningWrap').classList.toggle('hidden',!morningEligible);
  $('#workMorning').disabled=!morningEligible;
  $('#workMorningTime').disabled=!morningEligible||!$('#workMorning').checked;
  $('#workMorningTimeLabel').classList.toggle('hidden',!$('#workMorning').checked);
  const hint=$('#memoTaskPlacementHint');
  if(hint)hint.textContent=select.value==='off'
    ?'캘린더에만 표시하고 업무 화면에는 반영하지 않습니다.'
    :`${{notice:'전달사항',daily:'일업무',weekly:'주업무',monthly:'월업무',extra:'추가업무'}[select.value]||'업무'}로 표시합니다. 반복 날짜와 업무 분류는 별개로 지정할 수 있습니다.`;
}
function updateRepeatUI(){
  const type=$('#repeat').value, date=$('#date').value||ds(new Date()), d=parse(date);
  $('#repeatDetails').classList.toggle('hidden',type==='none');
  updateMemoDailyOptIn();
  $('#weeklyOptions').classList.toggle('hidden',type!=='weekly');
  $('#monthlyOptions').classList.toggle('hidden',type!=='monthly');
  $('#yearlyOptions').classList.toggle('hidden',type!=='yearly');
  $('#repeatUnitLabel').value={daily:'일마다',weekly:'주마다',monthly:'개월마다',yearly:'년마다'}[type]||'';
  if(type==='monthly') updateMonthlyRepeatUI();
  if(!$('#yearlyMonth').value) $('#yearlyMonth').value=d.getMonth()+1;
  if(!$('#yearlyDay').value) $('#yearlyDay').value=d.getDate();
  const lp=lunarPartsFromSolar(d);
  if(!$('#lunarMonth').value) $('#lunarMonth').value=lp?.month||1;
  if(!$('#lunarDay').value) $('#lunarDay').value=lp?.day||1;
  if(type==='yearly') updateYearlyCalendarUI();
  updateRepeatEndUI();
  syncTopEndDateWithRepeat();
}
function updateRepeatEndUI(){
  const t=$('#repeatEndType').value;
  $('#repeatEndDateWrap').classList.toggle('hidden',t!=='date');
  $('#repeatCountWrap').classList.toggle('hidden',t!=='count');
  syncTopEndDateWithRepeat();
}
function getRepeatRule(){
  const date=$('#date').value, d=parse(date), nth=Math.floor((d.getDate()-1)/7)+1;
  const weekdays=$$('#weeklyOptions input[type=checkbox]:checked').map(x=>Number(x.value));
  return {
    interval:Math.max(1,Number($('#repeatInterval').value)||1),
    weekdays:weekdays.length?weekdays:[d.getDay()],
    monthlyMode:($('#monthlyMode').value==='date' && $('#monthlyMonthEnd').checked)?'monthEnd':$('#monthlyMode').value,
    monthDay:d.getDate(),
    nth,
    weekday:d.getDay(),
    yearlyCalendar:$('#yearlyCalendar').value==='lunar'?'lunar':'solar',
    yearlyMonth:clamp(Number($('#yearlyMonth').value)||d.getMonth()+1,1,12),
    yearlyDay:clamp(Number($('#yearlyDay').value)||d.getDate(),1,31),
    lunarMonth:clamp(Number($('#lunarMonth').value)||lunarPartsFromSolar(d)?.month||1,1,12),
    lunarDay:clamp(Number($('#lunarDay').value)||lunarPartsFromSolar(d)?.day||1,1,30),
    lunarLeap:!!$('#lunarLeap').checked,
    endType:$('#repeatEndType').value,
    until:$('#repeatEndDate').value,
    count:Math.max(1,Number($('#repeatCount').value)||10)
  };
}
function setRepeatRule(e){
  const rule=normalizedRule(e);
  $('#repeatInterval').value=rule.interval;
  $$('#weeklyOptions input[type=checkbox]').forEach(x=>x.checked=rule.weekdays.includes(Number(x.value)));
  $('#monthlyMode').value=rule.monthlyMode==='monthEnd'?'date':(rule.monthlyMode||'date');
  $('#monthlyMonthEnd').checked=rule.monthlyMode==='monthEnd';
  $('#yearlyCalendar').value=rule.yearlyCalendar==='lunar'?'lunar':'solar';
  $('#yearlyMonth').value=rule.yearlyMonth;
  $('#yearlyDay').value=rule.yearlyDay;
  $('#lunarMonth').value=rule.lunarMonth||1;
  $('#lunarDay').value=rule.lunarDay||1;
  $('#lunarLeap').checked=!!rule.lunarLeap;
  $('#repeatEndType').value=rule.endType||'never';
  $('#repeatEndDate').value=rule.until||'';
  $('#repeatCount').value=rule.count||10;
  updateRepeatUI();
}

let prepDraftNotes={};
let prepDraftTasks=[];
let prepDraftMoves={};
let prepDraftAutoEnabled=false;
let prepEditingTaskId='';
let prepEditingTaskType='';
function collectPrepDailyNotes(){
  const next={...prepDraftNotes};
  $$('#prepDailyRows [data-prep-date]').forEach(inp=>{ next[inp.dataset.prepDate]=inp.value; });
  prepDraftNotes=next;
  return next;
}
function prepFormDates(){
  return preparationDatesFromValues($('#prepDeadline')?.value||$('#date')?.value,Number($('#prepDays')?.value)||5,!!$('#prepWeekdaysOnly')?.checked,!!$('#prepIncludeDeadline')?.checked);
}
function prepCustomEntriesFromForm(){
  return prepTaskEntriesFromValues($('#prepDeadline')?.value||$('#date')?.value,prepDraftTasks);
}
function prepRepeatResolvedStart(task,deadline){
  if(!task || !deadline) return task?.startDate||'';
  if(task.startMode==='before') return ds(add(parse(deadline),-Math.max(0,Number(task.beforeDays)||0)));
  return task.startDate||'';
}
function prepRuleDescription(task,deadline){
  if(task.type==='date') return `${preparationDateLabel(task.date)} · ${task.text}`;
  const entries=prepTaskEntriesFromValues(deadline,[task]);
  const first=entries[0]?.date||prepRepeatResolvedStart(task,deadline)||task.startDate||'';
  const last=entries.at(-1)?.date||'';
  const count=entries.length;
  if(task.type==='weekly') return `매주 ${weekdayName(Number(task.weekday)||0)} · ${task.startDate}부터 · ${count?`${count}회${first&&last?` (${first}${first!==last?`~${last}`:''})`:''}`:'해당일 없음'} · ${task.text}`;
  const type=task.repeatType||'daily', interval=Math.max(1,Number(task.interval)||1);
  const weekdays=[...new Set((task.weekdays||[]).map(Number).filter(n=>n>=0&&n<=6))];
  let repeatLabel=type==='daily'?(interval===1?'매일':`${interval}일마다`):type==='weekdays'?'평일마다':type==='weekends'?'주말마다':`${interval===1?'매주':`${interval}주마다`} ${(weekdays.length?weekdays:[parse(first||deadline).getDay()]).map(weekdayName).join('·')}`;
  const startLabel=task.startMode==='before'?`마감 ${Math.max(0,Number(task.beforeDays)||0)}일 전부터`:`${task.startDate}부터`;
  const endLabel=task.endType==='date'&&task.endDate?`${task.endDate}까지`:(task.includeDeadline?'마감 당일까지':'마감 전까지');
  return `${startLabel} · ${repeatLabel} · ${endLabel} · ${count?`${count}회${first&&last?` (${first}${first!==last?`~${last}`:''})`:''}`:'해당일 없음'} · ${task.text}`;
}
function renderPrepTaskRules(){
  const list=$('#prepRuleList'); if(list){ list.innerHTML=''; list.classList.add('hidden'); }
}
function renderPrepDailyRows(){
  const wrap=$('#prepDailyRows'), summary=$('#prepCalcSummary'); if(!wrap||!summary) return;
  collectPrepDailyNotes();
  const enabled=!!$('#prepEnabled')?.checked;
  $('#prepDetails')?.classList.toggle('hidden',!enabled);
  if(!enabled){ wrap.innerHTML=''; summary.textContent=''; return; }
  const mode=$('#prepMode')?.value==='custom'?'custom':'auto';
  $('#prepAutoFields')?.classList.toggle('hidden',mode!=='auto');
  $('#prepCustomFields')?.classList.toggle('hidden',mode!=='custom');
  if($('#prepAutoEnabled')) $('#prepAutoEnabled').checked=!!prepDraftAutoEnabled;
  const deadline=$('#prepDeadline').value||$('#date').value;
  if(!deadline){ summary.textContent='기한 날짜를 입력하세요.'; summary.classList.add('warn'); wrap.innerHTML=''; return; }
  summary.classList.remove('warn');
  const autoDates=prepDraftAutoEnabled?prepFormDates():[];
  const manualEntries=prepCustomEntriesFromForm();
  const baseCombined=[];
  autoDates.forEach(date=>baseCombined.push({date,sourceDate:date,type:'auto',text:String(prepDraftNotes[date]||'').trim(),key:`auto:${date}`,ruleId:date,ruleLabel:'자동'}));
  manualEntries.forEach(entry=>baseCombined.push({...entry}));
  const combined=baseCombined.map(entry=>{
    const moved=typeof prepDraftMoves?.[entry.key]==='string'&&prepDraftMoves[entry.key]?prepDraftMoves[entry.key]:'';
    return moved?{...entry,date:moved,moved:true}:{...entry,moved:false};
  }).filter(entry=>!deadline||entry.date<=deadline);
  combined.sort((a,b)=>a.date.localeCompare(b.date)||(a.type==='auto'?-1:b.type==='auto'?1:a.text.localeCompare(b.text)));
  const uniqueDates=[...new Set(combined.map(x=>x.date))];
  const autoLabel=prepDraftAutoEnabled?`자동 ${autoDates.length}일`:'';
  const extraLabel=manualEntries.length?`추가 ${manualEntries.length}건`:'';
  summary.textContent=combined.length?`준비 진행계획 ${combined.length}건 · ${uniqueDates.length}일${autoLabel||extraLabel?' · ':''}${[autoLabel,extraLabel].filter(Boolean).join(' + ')} → 마감 ${deadline}`:`준비 진행계획을 추가하세요. → 마감 ${deadline}`;
  const seenRule=new Set();
  wrap.innerHTML=combined.length?combined.map(entry=>{
    const firstForRule=!seenRule.has(entry.ruleId); seenRule.add(entry.ruleId);
    const sourceDate=String(entry.sourceDate||entry.date||'');
    if(entry.type==='auto'){
      const movedMark=entry.moved?`<small class="prepEditorRule">이동</small>`:'<small>자동</small>';
      return `<label class="prepDailyRow prepPlanEditorRow"><span class="prepDailyDate">${esc(preparationDateLabel(entry.date))}${movedMark}</span><input data-prep-date="${esc(sourceDate)}" value="${esc(prepDraftNotes[sourceDate]||'')}" placeholder="이날 진행할 내용"></label>`;
    }
    const rule=entry.ruleLabel?`<small class="prepEditorRule">${esc(entry.ruleLabel)}${entry.moved?' · 이동':''}</small>`:'';
    const edit=firstForRule?`<button type="button" class="prepRuleDelete prepInlineEdit" data-prep-task-edit="${esc(entry.ruleId)}" title="이 준비업무 설정 수정" aria-label="준비업무 수정">✎</button>`:'';
    const del=firstForRule?`<button type="button" class="prepRuleDelete prepInlineDelete" data-prep-task-delete="${esc(entry.ruleId)}" title="${entry.type==='repeat'||entry.type==='weekly'?'이 반복 준비업무 전체 삭제':'이 준비업무 삭제'}">×</button>`:'';
    const actions=firstForRule?`<div class="prepPlanEditorActions">${edit}${del}</div>`:'';
    return `<div class="prepDailyRow prepPlanEditorRow prepManualPlanRow"><span class="prepDailyDate">${esc(preparationDateLabel(entry.date))}${rule}</span><div class="prepPlanEditorText">${esc(entry.text||'계획 미입력')}</div>${actions}</div>`;
  }).join(''):`<div class="prepRuleEmpty">아직 준비 진행계획이 없습니다. 위의 추가 방식에서 계획을 만들어 주세요.</div>`;
  renderPrepTaskRules();
}
function updatePrepUI(){
  const supported=!['anniversary','payment'].includes($('#kind')?.value||'event');
  $('#prepFields')?.classList.toggle('hidden',!supported);
  if(!supported && $('#prepEnabled')) $('#prepEnabled').checked=false;
  updatePrepRepeatRuleUI();
  renderPrepDailyRows();
}
function clearPrepTaskEditingState(clearFields=false){
  prepEditingTaskId=''; prepEditingTaskType='';
  const oneBtn=$('#addPrepOne'), repeatBtn=$('#addPrepRepeat');
  if(oneBtn){ oneBtn.textContent='추가'; oneBtn.classList.remove('prepEditingSave'); }
  if(repeatBtn){ repeatBtn.textContent='추가'; repeatBtn.classList.remove('prepEditingSave'); }
  $$('.prepRuleAdder').forEach(x=>x.classList.remove('prepTaskEditing'));
  if(clearFields){
    if($('#prepOneDate')) $('#prepOneDate').value='';
    if($('#prepOneText')) $('#prepOneText').value='';
    if($('#prepRepeatStartMode')) $('#prepRepeatStartMode').value='date';
    if($('#prepRepeatStartDate')) $('#prepRepeatStartDate').value='';
    if($('#prepRepeatBeforeDays')) $('#prepRepeatBeforeDays').value='5';
    if($('#prepRepeatType')) $('#prepRepeatType').value='daily';
    if($('#prepRepeatInterval')) $('#prepRepeatInterval').value='1';
    $$('#prepRepeatWeekdays input[type=checkbox]').forEach(x=>x.checked=false);
    if($('#prepRepeatEndType')) $('#prepRepeatEndType').value='deadline';
    if($('#prepRepeatEndDate')) $('#prepRepeatEndDate').value='';
    if($('#prepRepeatIncludeDeadline')) $('#prepRepeatIncludeDeadline').checked=false;
    if($('#prepRepeatText')) $('#prepRepeatText').value='';
    updatePrepRepeatRuleUI();
  }
}
function clearPrepMovesForTask(id){
  const sid=String(id||'');
  for(const key of Object.keys(prepDraftMoves||{})){
    if(key===`date:${sid}`||key.startsWith(`weekly:${sid}:`)||key.startsWith(`repeat:${sid}:`)) delete prepDraftMoves[key];
  }
}
function loadPrepTaskIntoEditor(id){
  const task=prepDraftTasks.find(x=>String(x.id)===String(id)); if(!task) return;
  clearPrepTaskEditingState(true);
  prepEditingTaskId=String(task.id); prepEditingTaskType=task.type;
  if($('#prepMode')) $('#prepMode').value='custom';
  renderPrepDailyRows();
  $$('.prepRuleAdder').forEach(x=>x.classList.remove('prepTaskEditing'));
  if(task.type==='date'){
    $('#prepOneDate').value=task.date||''; $('#prepOneText').value=task.text||'';
    $('#addPrepOne').textContent='저장'; $('#addPrepOne').classList.add('prepEditingSave');
    $('#prepOneDate')?.closest('.prepRuleAdder')?.classList.add('prepTaskEditing');
    $('#prepOneText')?.focus();
    $('#prepOneDate')?.closest('.prepRuleAdder')?.scrollIntoView({behavior:'smooth',block:'nearest'});
    return;
  }
  // 구버전 weekly 준비업무도 현재 반복 입력폼으로 불러와 수정할 수 있게 변환해 표시한다.
  const legacyWeekly=task.type==='weekly';
  $('#prepRepeatStartMode').value='date';
  $('#prepRepeatStartDate').value=task.startDate||'';
  $('#prepRepeatBeforeDays').value=String(task.beforeDays??5);
  $('#prepRepeatType').value=legacyWeekly?'weekly':(task.repeatType||'daily');
  $('#prepRepeatInterval').value=String(legacyWeekly?1:(task.interval||1));
  const selected=legacyWeekly?[Number(task.weekday)||0]:(Array.isArray(task.weekdays)?task.weekdays.map(Number):[]);
  $$('#prepRepeatWeekdays input[type=checkbox]').forEach(x=>x.checked=selected.includes(Number(x.value)));
  $('#prepRepeatEndType').value=legacyWeekly?'deadline':(task.endType==='date'?'date':'deadline');
  $('#prepRepeatEndDate').value=legacyWeekly?'':(task.endDate||'');
  $('#prepRepeatIncludeDeadline').checked=legacyWeekly?false:!!task.includeDeadline;
  $('#prepRepeatText').value=task.text||'';
  $('#addPrepRepeat').textContent='저장'; $('#addPrepRepeat').classList.add('prepEditingSave');
  updatePrepRepeatRuleUI();
  $('#prepRepeatText')?.closest('.prepRuleAdder')?.classList.add('prepTaskEditing');
  $('#prepRepeatText')?.focus();
  $('#prepRepeatText')?.closest('.prepRuleAdder')?.scrollIntoView({behavior:'smooth',block:'nearest'});
}
function addPrepDateTask(){
  const date=$('#prepOneDate')?.value||'', text=String($('#prepOneText')?.value||'').trim(), deadline=$('#prepDeadline')?.value||'';
  if(!date || !text){ alert('준비 날짜와 할 일을 입력하세요.'); return; }
  if(deadline && date>deadline){ alert('준비 날짜는 기한 날짜보다 늦을 수 없습니다.'); return; }
  if(prepEditingTaskId && prepEditingTaskType==='date'){
    const task=prepDraftTasks.find(x=>String(x.id)===prepEditingTaskId);
    if(!task) return;
    task.date=date; task.text=text; clearPrepMovesForTask(task.id);
    clearPrepTaskEditingState(true);
  }else{
    prepDraftTasks.push({id:uid(),type:'date',date,text,startDate:'',weekday:0});
    $('#prepOneText').value='';
  }
  renderPrepDailyRows();
}
function updatePrepRepeatRuleUI(){
  const mode=$('#prepRepeatStartMode')?.value||'date';
  $('#prepRepeatStartDateWrap')?.classList.toggle('hidden',mode!=='date');
  $('#prepRepeatBeforeWrap')?.classList.toggle('hidden',mode!=='before');
  const type=$('#prepRepeatType')?.value||'daily';
  $('#prepRepeatWeekdays')?.classList.toggle('hidden',type!=='weekly');
  $('#prepRepeatIntervalWrap')?.classList.toggle('hidden',!['daily','weekly'].includes(type));
  if($('#prepRepeatUnit')) $('#prepRepeatUnit').textContent=type==='weekly'?'주마다':'일마다';
  const endType=$('#prepRepeatEndType')?.value==='date'?'date':'deadline';
  $('#prepRepeatEndDateWrap')?.classList.toggle('hidden',endType!=='date');
  $('#prepRepeatIncludeDeadlineWrap')?.classList.toggle('hidden',endType==='date');
  const deadline=$('#prepDeadline')?.value||'';
  if($('#prepRepeatEndDate')){
    const startMin=mode==='date'?($('#prepRepeatStartDate')?.value||''):(deadline?ds(add(parse(deadline),-Math.max(0,Number($('#prepRepeatBeforeDays')?.value)||0))):'');
    $('#prepRepeatEndDate').min=startMin||'';
    $('#prepRepeatEndDate').max=deadline||'';
    if(endType==='date' && deadline && !$('#prepRepeatEndDate').value) $('#prepRepeatEndDate').value=deadline;
    if(startMin && $('#prepRepeatEndDate').value<startMin) $('#prepRepeatEndDate').value=startMin;
    if(deadline && $('#prepRepeatEndDate').value>deadline) $('#prepRepeatEndDate').value=deadline;
  }
}
function currentPrepRepeatTaskFromForm(id=''){
  const deadline=$('#prepDeadline')?.value||'';
  const startMode=$('#prepRepeatStartMode')?.value==='before'?'before':'date';
  const startDate=startMode==='date'?($('#prepRepeatStartDate')?.value||''):'';
  const beforeDays=startMode==='before'?Math.max(0,Math.min(365,Number($('#prepRepeatBeforeDays')?.value)||0)):0;
  const repeatType=$('#prepRepeatType')?.value||'daily';
  const interval=Math.max(1,Math.min(99,Number($('#prepRepeatInterval')?.value)||1));
  const weekdays=$$('#prepRepeatWeekdays input[type=checkbox]:checked').map(x=>Number(x.value));
  const text=String($('#prepRepeatText')?.value||'').trim();
  const endType=$('#prepRepeatEndType')?.value==='date'?'date':'deadline';
  const endDate=endType==='date'?($('#prepRepeatEndDate')?.value||''):'';
  const includeDeadline=endType==='deadline'&&!!$('#prepRepeatIncludeDeadline')?.checked;
  return {id:id||uid(),type:'repeat',text,startMode,startDate,beforeDays,repeatType,interval,weekdays,endType,endDate,includeDeadline,date:'',weekday:0,deadline};
}
function addPrepRepeatTask(){
  const editingId=(prepEditingTaskId && ['repeat','weekly'].includes(prepEditingTaskType))?prepEditingTaskId:'';
  const deadline=$('#prepDeadline')?.value||'', task=currentPrepRepeatTaskFromForm(editingId);
  if(!deadline){ alert('먼저 기한 날짜를 선택하세요.'); return; }
  if(!task.text){ alert('반복할 준비업무 내용을 입력하세요.'); return; }
  if(task.startMode==='date' && !task.startDate){ alert('반복 시작일을 선택하세요.'); return; }
  const resolvedStart=prepRepeatResolvedStart(task,deadline);
  if(task.endType==='date'){
    if(!task.endDate){ alert('반복 종료일을 선택하세요.'); return; }
    if(task.endDate>deadline){ alert('반복 종료일은 마감일보다 늦을 수 없습니다.'); return; }
    if(resolvedStart && task.endDate<resolvedStart){ alert('반복 종료일은 시작일보다 빠를 수 없습니다.'); return; }
  }
  if(resolvedStart>deadline || (task.endType==='deadline'&&!task.includeDeadline && resolvedStart===deadline)){ alert('반복 시작일은 마감일보다 앞이어야 합니다.'); return; }
  if(task.repeatType==='weekly' && !task.weekdays.length){ alert('반복할 요일을 하나 이상 선택하세요.'); return; }
  const test=prepTaskEntriesFromValues(deadline,[task]);
  if(!test.length){ alert('현재 반복 조건으로 마감 전에 생성되는 준비일정이 없습니다.'); return; }
  delete task.deadline;
  if(editingId){
    const idx=prepDraftTasks.findIndex(x=>String(x.id)===editingId);
    if(idx<0) return;
    prepDraftTasks[idx]=task;
    clearPrepMovesForTask(editingId);
    clearPrepTaskEditingState(true);
  }else{
    prepDraftTasks.push(task);
    $('#prepRepeatText').value='';
  }
  renderPrepDailyRows();
}
function checklistFromText(text, oldItems=[]){
  const lines=String(text||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const used=new Set();
  return lines.map((line,i)=>{
    let old=oldItems.find((x,idx)=>!used.has(idx)&&String(x.text||'').trim()===line);
    if(old){ const idx=oldItems.indexOf(old); used.add(idx); return {id:String(old.id||uid()),text:line}; }
    const byIndex=oldItems[i];
    if(byIndex && !used.has(i)){ used.add(i); return {id:String(byIndex.id||uid()),text:line}; }
    return {id:uid(),text:line};
  });
}
function cleanedChecklistDoneMap(map,items){
  const allowed=new Set(items.map(x=>String(x.id)));
  const out={};
  if(map&&typeof map==='object') for(const [date,ids] of Object.entries(map)){
    const kept=(Array.isArray(ids)?ids:[]).map(String).filter(id=>allowed.has(id));
    if(kept.length) out[date]=kept;
  }
  return out;
}
let eventEditorWorkPosition=null;
function openEvent(date,id,options={}){
  eventEditorWorkPosition=snapshotWorkBoardPosition();
  closeEventPopover();
  sidebarSeriesEditActive=!!options?.seriesFromSidebar;
  const e=state.events.find(x=>x.id===id);
  const recurringPreset=!e && options?.preset==='autoRecurring';
  const paymentPreset=!e && options?.preset==='payment';
  const quickPreset=!e && options?.preset==='quick';
  const commonPreset=!e && options?.preset==='common';
  const requestedCalId=!e && typeof options?.calId==='string' && state.calendars.some(c=>c.id===options.calId) ? options.calId : '';
  activeEventOccurrence=e?(date||e.date):(date||ds(cursor));
  $('#eventTitle').textContent=e?'일정 수정':(paymentPreset?'납부일정 추가':(quickPreset?'Quick 추가':(commonPreset?'공통일정 추가':(recurringPreset?'자동반복 업무 추가':'일정 등록'))));
  const occLabel=$('#eventOccurrenceDate'); if(occLabel) occLabel.textContent=e?activeEventOccurrence:'';
  eventSpanDaysDraft=e?Math.max(0,diffDays(e.date,e.endDate||e.date)):0;
  memoCategoryManuallySet=!!e;
  $('#workMorning').checked=!!e?.workMorning;$('#workMorningTime').value=e?.workMorningTime||'';
  $('#memoTaskPlacement').value=e?workMemoGroup(e):(options?.memoCategory||(quickPreset?'off':(options?.preset==='autoRecurring'||options?.preset==='payment')?'weekly':'extra'));
  $('#eid').value=e?.id||''; $('#title').value=e?.title||''; $('#important').checked=!!e?.important; $('#cal').value=e?.calId||requestedCalId||cals()[0]?.id||'';
  const editingRecurring=!!e && (e.repeat||'none')!=='none';
  $('#date').value=editingRecurring?activeEventOccurrence:(e?.date||date||ds(cursor)); $('#endDate').value=e?.endDate||e?.date||date||ds(cursor);
  // 사이드바에서는 과거 회차 날짜를 임의로 이동시키지 않습니다.
  // 수정 적용 시작일은 저장 직후 나오는 별도 날짜 선택창에서 지정합니다.
  $('#date').readOnly=sidebarSeriesEditActive && editingRecurring;
  $('#date').classList.toggle('seriesAnchorReadonly',sidebarSeriesEditActive && editingRecurring);
  $('#date').title=sidebarSeriesEditActive && editingRecurring?'기존 반복 시작일 (수정 적용일은 저장 다음 화면에서 선택)':'';
  $('#allDay').checked=e?.allDay??true; $('#start').value=e?.start||''; $('#end').value=e?.end||''; setDurationInputs(e?.hours??1); $('#noDuration').checked=paymentPreset?true:(e ? !!e.noDuration : true);
  $('#kind').value=e?.kind||(paymentPreset?'payment':(quickPreset?'todo':(commonPreset?'appointment':(recurringPreset?'todo':'event')))); $('#place').value=e?.place||''; $('#anniversaryCountEnabled').checked=!!e?.anniversaryCountEnabled; $('#repeat').value=e?.repeat||(paymentPreset?'monthly':(recurringPreset?'weekly':'none')); lastRepeatFormType=$('#repeat').value; $('#memo').value=e?.memo||'';
  // 새 일정은 이전에 열었던 일정의 준비/마감 정보를 절대 이어받지 않는다.
  if(e){
    prepDraftNotes={...(e.prepDailyNotes||{})};
    prepDraftTasks=(e.prepTasks||[]).map(x=>({...x}));
    prepDraftMoves={...(e.prepMoves||{})};
    prepDraftAutoEnabled=typeof e.prepAutoEnabled==='boolean'?e.prepAutoEnabled:e.prepMode!=='custom';
    $('#prepEnabled').checked=!!e.prepEnabled;
    $('#prepDeadline').value=e.prepDeadline||e.date||'';
    $('#prepMode').value=e.prepMode==='custom'?'custom':'auto';
    $('#prepDays').value=Math.max(1,Number(e.prepDays)||5);
    $('#prepWeekdaysOnly').checked=!!e.prepWeekdaysOnly;
    $('#prepIncludeDeadline').checked=!!e.prepIncludeDeadline;
    if($('#prepAutoEnabled')) $('#prepAutoEnabled').checked=prepDraftAutoEnabled;
  }else{
    prepDraftNotes={}; prepDraftTasks=[]; prepDraftMoves={}; prepDraftAutoEnabled=false;
    $('#prepEnabled').checked=false;
    $('#prepDeadline').value='';
    $('#prepMode').value='auto';
    $('#prepDays').value=5;
    $('#prepWeekdaysOnly').checked=false;
    $('#prepIncludeDeadline').checked=false;
    if($('#prepAutoEnabled')) $('#prepAutoEnabled').checked=false;
    if($('#prepDailyRows')) $('#prepDailyRows').innerHTML='';
    if($('#prepRuleList')) $('#prepRuleList').innerHTML='';
    if($('#prepCalcSummary')) $('#prepCalcSummary').textContent='';
  }
  clearPrepTaskEditingState(false);
  if($('#prepOneDate')) $('#prepOneDate').value='';
  if($('#prepOneText')) $('#prepOneText').value='';
  if($('#prepRepeatStartMode')) $('#prepRepeatStartMode').value='date';
  if($('#prepRepeatStartDate')) $('#prepRepeatStartDate').value='';
  if($('#prepRepeatBeforeDays')) $('#prepRepeatBeforeDays').value='5';
  if($('#prepRepeatType')) $('#prepRepeatType').value='daily';
  if($('#prepRepeatInterval')) $('#prepRepeatInterval').value='1';
  $$('#prepRepeatWeekdays input[type=checkbox]').forEach(x=>x.checked=false);
  if($('#prepRepeatEndType')) $('#prepRepeatEndType').value='deadline';
  if($('#prepRepeatEndDate')) $('#prepRepeatEndDate').value='';
  if($('#prepRepeatIncludeDeadline')) $('#prepRepeatIncludeDeadline').checked=false;
  if($('#prepRepeatText')) $('#prepRepeatText').value='';
  updatePrepRepeatRuleUI();
  $('#checklistText').value=checklistItems(e||{}).map(x=>x.text).join('\n');
  eventPhotos.reset(e?.photoAttachments||[]);
  $('#paymentAmount').value=e?.paymentAmount||''; $('#paymentMethod').value=e?.paymentMethod||'';
  $('#availabilityBlock').checked=!!e?.availabilityBlock;
  const preferredAvailabilityTarget=e?.availabilityTargetCalId||defaultAvailabilityTargetForSelectedCalendar();
  if($('#availabilityTarget') && [...$('#availabilityTarget').options].some(o=>o.value===preferredAvailabilityTarget)) $('#availabilityTarget').value=preferredAvailabilityTarget;
  $('#repeat').disabled=false;
  $('#deleteEvent').style.visibility=e?'visible':'hidden'; $('#copyEvent').style.visibility=e?'visible':'hidden';
  $('#unassignEvent')?.classList.toggle('hidden',!e || !isPlacedTaskEvent(e));
  const occurrenceView=e?{...e,_occurrenceStart:activeEventOccurrence}:null;
  const doneWrap=$('#eventDoneWrap'), doneInput=$('#eventDone'), doneText=$('#eventDoneText');
  if(doneWrap){
    const canComplete=!!e;
    doneWrap.classList.toggle('hidden',!canComplete);
    if(canComplete){ doneInput.checked=!!isDone(occurrenceView); doneText.textContent=e.kind==='payment'?'납부완료':'완료'; doneInput.disabled=false; }
  }
  const delivery=$('#eventDeliveryWrap');
  if(delivery){delivery.classList.toggle('hidden',!isTwoStagePayment(e));$('#eventDelivery').checked=!!e&&isPaymentDelivered(occurrenceView,activeEventOccurrence||e.date);}
  const skipBtn=$('#eventSkipBtn');
  skipBtn?.classList.toggle('hidden',!canSkipEvent(e));
  refreshSkipButton(skipBtn,!!e&&isSkipped(occurrenceView));
  // v2.190: 완료·안함·삭제·복사 줄은 수정 모드에서만 표시합니다(새 일정 등록에서는 숨김).
  $('#eventStateRow')?.classList.toggle('hidden',!e);
  $('#carryEvent').classList.toggle('hidden',!e || e.kind==='anniversary' || e.kind==='payment' || (occurrenceView&&isDone(occurrenceView)));
  updateAllDayUI(); updateKindUI(); setRepeatRule(e||{date:$('#date').value,repeat:$('#repeat').value,repeatRule:null}); updateDurationMode(); updatePrepUI(); updateMemoDailyOptIn();
  showRecurringDateEditHint(e,activeEventOccurrence);
  if(sidebarSeriesEditActive && editingRecurring){
    const hint=$('#eventRecurringDateHint');
    if(hint) hint.textContent=`기존 반복 시작일 ${e.date}은 그대로 유지됩니다. 저장 후 원하는 ‘적용 시작일’을 선택하세요. 그 날짜 이전의 일정·완료 기록은 수정하지 않습니다.`;
    const startLabel=$('#eventStartDateLabel');if(startLabel)startLabel.textContent='기존 반복 시작일 (유지)';
  }
  openedRecurringRuleFingerprint=editingRecurring?recurrenceRuleFormFingerprint():'';
  openedSidebarNonEndFingerprint=sidebarSeriesEditActive&&editingRecurring?sidebarNonEndFormFingerprint():'';
  openDialog($('#eventDlg'));
  if(options?.prepFocusDate){
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const target=$('#prepAutoEditor')||$('#prepFields');
      target?.classList.add('prepMissedEditFocus');
      target?.scrollIntoView({block:'center',behavior:'smooth'});
      setTimeout(()=>target?.classList.remove('prepMissedEditFocus'),2200);
    }));
  }
}
window.__newEvent=openEvent;
function openDialog(d){ if(!d.open) d.showModal(); }
function closeDialog(d){ if(d.open) d.close(); }
// v2.188: Esc는 가장 위에 열린 레이어 하나만 닫습니다. 네이티브 모달 창(dialog)이 열려 있으면
// 그 창의 cancel 이벤트가 닫기를 처리하므로, 아래 레이어(업무 보드·메뉴)의 Esc 핸들러는 쉬어야 합니다.
function anyModalDialogOpen(){ return !!document.querySelector('dialog[open]'); }
$('#eventDlg').addEventListener('close',()=>eventPhotos.close());
let closeEventAfterPhotoAbort = false;
$('#eventDlg').addEventListener('cancel',e=>{
  if (eventPhotos.isUploading()) {
    e.preventDefault();
    closeEventAfterPhotoAbort = true;
    eventPhotos.cancelUpload();
  }
});


let sidebarSeriesEditActive = false;
let openedRecurringRuleFingerprint = '';
let openedSidebarNonEndFingerprint = '';
// v2.107: Only changing the recurrence cutoff is not a new series configuration.
// Compare every other editable field; the top 'endDate' is synchronized with
// repeatEndType/repeatEndDate and is intentionally excluded from this comparison.
function sidebarNonEndFormFingerprint(){
  const excluded=new Set(['endDate','repeatEndType','repeatEndDate','repeatCount']);
  return JSON.stringify([...$('#eventForm').querySelectorAll('input,select,textarea')]
    .filter(el=>el.id&&!excluded.has(el.id))
    .map(el=>[el.id,el.type==='checkbox'||el.type==='radio'?!!el.checked:el.value]));
}
function onlyRecurrenceCutoffChanged(old,newRule){
  const original=normalizedRule(old);
  return original.endType!==newRule.endType
    || (newRule.endType==='date' && original.until!==newRule.until)
    || (newRule.endType==='count' && Number(original.count)!==Number(newRule.count));
}
function saveRecurrenceCutoffOnly(old,newRule){
  // Modify ONLY the termination rule. Never split an existing series or
  // discard its completion dates, moved occurrences, checklist records, IDs.
  const rule=structuredClone(old.repeatRule||normalizedRule(old));
  rule.endType=newRule.endType;
  rule.until=newRule.endType==='date'?newRule.until:'';
  if(newRule.endType==='count')rule.count=newRule.count;
  old.repeatRule=rule;
  activeEventOccurrence=null;
  sidebarSeriesEditActive=false;
  openedSidebarNonEndFingerprint='';
  finishEventEditorSave();
}
function recurrenceRuleFormFingerprint(){
  const checked=$$('#weeklyOptions input[type=checkbox]:checked').map(x=>x.value).sort();
  return JSON.stringify([
    $('#repeat').value,$('#repeatInterval').value,checked,
    $('#monthlyMode').value,$('#monthlyMonthEnd').checked,
    $('#yearlyCalendar').value,$('#yearlyMonth').value,$('#yearlyDay').value,
    $('#lunarMonth').value,$('#lunarDay').value,$('#lunarLeap').checked,
    $('#repeatEndType').value,$('#repeatEndDate').value,$('#repeatCount').value
  ]);
}
function showRecurringDateEditHint(old,occ){
  const isRecurring=!!old && (old.repeat||'none')!=='none';
  const hint=$('#eventRecurringDateHint');
  hint?.classList.toggle('hidden',!isRecurring);
  const startLabel=$('#eventStartDateLabel'),endLabel=$('#eventEndDateLabel');
  if(startLabel) startLabel.textContent=isRecurring?'선택한 회차 날짜':'날짜';
  if(endLabel) endLabel.textContent=isRecurring?'반복 종료일':'종료일';
  if(isRecurring && hint){
    hint.textContent=`반복 시작일 ${old.date} · 선택한 회차 ${occ} · 날짜를 변경한 뒤 저장하면 이동 범위를 선택할 수 있습니다.`;
  }
}
function applyWholeRecurringFormEdit(old,obj,occ,target,ruleEdited){
  const delta=diffDays(occ,target);
  // Dates and completion histories must move together; never overwrite shifted histories.
  if(delta) moveRecurringWholeSeries(old,target,occ);
  const movedDate=old.date,movedEndDate=old.endDate,movedRule=old.repeatRule;
  const records={
    excludedDates:old.excludedDates,doneDates:old.doneDates,paymentDeliveredDates:old.paymentDeliveredDates,skipDates:old.skipDates,
    checklistDoneByDate:cleanedChecklistDoneMap(old.checklistDoneByDate,obj.checklist),
    orderByDate:old.orderByDate,done:old.done,
    carryoverHistory:old.carryoverHistory
  };
  Object.assign(old,obj,{...records,date:movedDate,endDate:movedEndDate,
    repeatRule:ruleEdited?obj.repeatRule:movedRule});
  return {id:old.id, date:target||occ};
}
let pendingRepeatEdit=null;
function repeatEditOccurrenceOnly(old,obj,occ){
  const originalSpan=Math.max(0,diffDays(old.date,old.endDate||old.date));
  const formSpan=Math.max(0,diffDays(obj.date,obj.endDate||obj.date));
  const delta=diffDays(old.date,obj.date);
  const targetDate=shiftedDateString(occ,delta);
  const targetEnd=ds(add(parse(targetDate),formSpan));
  old.excludedDates=Array.isArray(old.excludedDates)?old.excludedDates:[];
  if(!old.excludedDates.includes(occ)) old.excludedDates.push(occ);
  const done=(old.doneDates||[]).includes(occ), skipped=(old.skipDates||[]).includes(occ);
  const delivered=isPaymentDelivered(old,occ);
  old.doneDates=(old.doneDates||[]).filter(d=>d!==occ);
  old.paymentDeliveredDates=(old.paymentDeliveredDates||[]).filter(d=>d!==occ);
  clearSkipped(old,occ);
  const doneIds=Array.isArray(obj.checklistDoneByDate?.[occ])?[...obj.checklistDoneByDate[occ]]:[];
  const detached={...structuredClone(old),...structuredClone(obj),id:uid(),date:targetDate,endDate:targetEnd,repeat:'none',repeatRule:null,excludedDates:[],done,doneDates:[],paymentDelivered:delivered,paymentDeliveredDates:[],skipDates:skipped?[targetDate]:[],checklistDoneByDate:doneIds.length?{[targetDate]:doneIds}:{},orderByDate:{},repeatOrder:0,fixedId:null,detachedFromRepeatId:old.id,detachedOccurrence:occ};
  detached.carryoverHistory=[];
  state.events.push(detached);
  return {id:detached.id, date:detached.date, isNew:false};
}
function repeatEditFuture(old,obj,occ){
  if(occ<=old.date){
    const idx=state.events.findIndex(x=>x.id===old.id);
    state.events[idx]={...old,...obj};
    return {id:old.id, date:obj.date||old.date, isNew:false};
  }
  const formSpan=Math.max(0,diffDays(obj.date,obj.endDate||obj.date));
  const delta=diffDays(old.date,obj.date);
  const targetDate=shiftedDateString(occ,delta);
  const targetEnd=ds(add(parse(targetDate),formSpan));
  const future={...structuredClone(old),...structuredClone(obj),id:uid(),date:targetDate,endDate:targetEnd,detachedFromRepeatId:'',detachedOccurrence:''};
  const oldRule=normalizedRule(old);
  if(future.repeat!=='none' && future.repeatRule?.endType==='count' && oldRule.endType==='count'){
    const beforeEnd=ds(add(parse(occ),-1));
    const beforeCount=generateOccurrenceStarts(old,old.date,beforeEnd).length;
    future.repeatRule={...future.repeatRule,count:Math.max(1,Number(future.repeatRule.count||1)-beforeCount)};
  }
  const moveDelta=diffDays(occ,targetDate);
  future.excludedDates=shiftedDateArray(old.excludedDates,moveDelta,d=>String(d)>=occ);
  future.doneDates=shiftedDateArray(old.doneDates,moveDelta,d=>String(d)>=occ);
  future.paymentDeliveredDates=shiftedDateArray(old.paymentDeliveredDates,moveDelta,d=>String(d)>=occ);
  future.skipDates=shiftedDateArray(old.skipDates,moveDelta,d=>String(d)>=occ);
  future.checklistDoneByDate=shiftedDateMap(obj.checklistDoneByDate,moveDelta,d=>String(d)>=occ);
  future.orderByDate=shiftedDateMap(old.orderByDate,moveDelta,d=>String(d)>=occ);

  const pastRule=normalizedRule(old);
  pastRule.endType='date'; pastRule.until=ds(add(parse(occ),-1));
  old.repeatRule=pastRule;
  old.excludedDates=(old.excludedDates||[]).filter(d=>String(d)<occ);
  old.doneDates=(old.doneDates||[]).filter(d=>String(d)<occ);
  old.paymentDeliveredDates=(old.paymentDeliveredDates||[]).filter(d=>String(d)<occ);
  old.skipDates=(old.skipDates||[]).filter(d=>String(d)<occ);
  old.checklistDoneByDate=Object.fromEntries(Object.entries(old.checklistDoneByDate||{}).filter(([k])=>k<occ));
  old.orderByDate=Object.fromEntries(Object.entries(old.orderByDate||{}).filter(([k])=>k<occ));
  state.events.push(future);
  return {id:future.id, date:future.date, isNew:false};
}

// v2.94: 사이드바에서 수정한 반복업무는 '지정일 이후'에만 적용합니다.
// 과거 회차의 원본 ID와 각 날짜 완료·제외·체크리스트 기록을 유지하고,
// 변경 적용일 이후에 실제로 발생하는 첫 회차부터 새 시리즈로 분리합니다.
function nextSeriesOccurrenceFromDate(old,from){
  const type=old.repeat||'none';
  const interval=normalizedRule(old).interval;
  const lookahead=type==='yearly'?Math.max(130,interval*2)*366
    :type==='monthly'?Math.max(120,interval*3)*32
    :type==='weekly'?Math.max(370,interval*25*7)
    :Math.max(370,interval*8);
  const horizon=ds(add(parse(from),lookahead));
  const dates=generateOccurrenceStarts(old,from,horizon);
  const found=dates.find(d=>ds(d)>=from && !(old.excludedDates||[]).includes(ds(d)));
  return found?ds(found):'';
}
function applySidebarSeriesEditFromDate(old,formObj,from,ruleEdited=false){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from) || ds(parse(from))!==from){
    alert('올바른 적용 시작일을 선택해 줘.');return false;
  }
  if(from<old.date){alert(`적용 시작일은 기존 반복 시작일(${old.date})보다 빠를 수 없어.`);return false;}
  // 반복 요일/주기 자체를 수정했다면 기존 요일이 아닌 새 규칙을 적용 시작일에 맞춥니다.
  // 분류/제목만 수정한 경우에는 기존 반복 주기의 다음 실제 회차에서 분리합니다.
  const first=ruleEdited?from:nextSeriesOccurrenceFromDate(old,from);
  if(!first){alert('선택한 날짜 이후에 남은 반복 회차가 없어. 반복 종료일과 적용 시작일을 확인해 줘.');return false;}
  // 원본 반복이 시작되는 날부터 적용할 때는 이력이 있는 원본을 유지합니다.
  // 날짜·완료 기록을 한 칸도 이동시키지 않으며 새 업무 ID도 만들지 않습니다.
  const clone=structuredClone(formObj);
  if(from<=old.date){
    const records={
      date:old.date,endDate:old.endDate,
      doneDates:old.doneDates||[],skipDates:old.skipDates||[],excludedDates:old.excludedDates||[],
      checklistDoneByDate:old.checklistDoneByDate||{},orderByDate:old.orderByDate||{},
      carryoverHistory:old.carryoverHistory||[]
    };
    Object.assign(old,clone,records);
    return {id:old.id, date:old.date, isNew:false};
  }
  const originalRule=normalizedRule(old);
  const beforeDate=ds(add(parse(from),-1));
  const beforeCount=originalRule.endType==='count'
    ?generateOccurrenceStarts(old,old.date,beforeDate).length:0;
  // 기존 주/월/연 반복의 위상(시작 요일/반복 간격)을 유지하는 첫 실제 회차입니다.
  const duration=Math.max(0,diffDays(old.date,old.endDate||old.date));
  const future={...structuredClone(old),...clone,id:uid(),date:first,endDate:ds(add(parse(first),duration)),detachedFromRepeatId:'',detachedOccurrence:''};
  if(future.repeat!=='none'){
    future.repeatRule=structuredClone(clone.repeatRule||originalRule);
    if(originalRule.endType==='count' && !ruleEdited && future.repeatRule?.endType==='count'){
      future.repeatRule.count=Math.max(1,Number(originalRule.count)-beforeCount);
    }
  }else future.repeatRule=null;
  if(future.repeat!=='none' && !nextSeriesOccurrenceFromDate(future,from)){
    alert('변경한 반복 규칙에 적용 시작일 이후의 일정이 없어. 반복 요일과 종료일을 확인해 줘.');
    return false;
  }
  // 같은 회차를 두 시리즈에서 동시에 표시하지 않도록 경계를 나눕니다.
  const pastRule=normalizedRule(old);
  pastRule.endType='date';pastRule.until=beforeDate;
  // 새 객체/ID 준비가 끝난 후에만 원본 수정 (validation failure = no mutation).
  future.doneDates=(old.doneDates||[]).filter(d=>d>=from);
  future.skipDates=(old.skipDates||[]).filter(d=>d>=from);
  future.excludedDates=(old.excludedDates||[]).filter(d=>d>=from);
  future.checklistDoneByDate=Object.fromEntries(Object.entries(old.checklistDoneByDate||{}).filter(([date])=>date>=from));
  future.orderByDate=Object.fromEntries(Object.entries(old.orderByDate||{}).filter(([date])=>date>=from));
  future.carryoverHistory=(old.carryoverHistory||[]).filter(x=>String(x.fromDate||'')>=from);
  old.repeatRule=pastRule;
  old.doneDates=(old.doneDates||[]).filter(d=>d<from);
  old.skipDates=(old.skipDates||[]).filter(d=>d<from);
  old.excludedDates=(old.excludedDates||[]).filter(d=>d<from);
  old.checklistDoneByDate=Object.fromEntries(Object.entries(old.checklistDoneByDate||{}).filter(([date])=>date<from));
  old.orderByDate=Object.fromEntries(Object.entries(old.orderByDate||{}).filter(([date])=>date<from));
  old.carryoverHistory=(old.carryoverHistory||[]).filter(x=>String(x.fromDate||'')<from);
  // 이월 기록/참조는 해당 날짜에 유지하면서 미래 원본 ID만 새 시리즈로 연결합니다.
  for(const [date,note] of Object.entries(state.workMemos||{})){
    if(date<from || !note || typeof note!=='object')continue;
    for(const entry of note.imports||[]){
      if(typeof entry.key==='string' && entry.key.startsWith(`ev|${old.id}|`)) entry.key=`ev|${future.id}|${entry.key.slice(`ev|${old.id}|`.length)}`;
    }
    for(const row of note.movedOut||[]){
      if(row.eventId===old.id)row.eventId=future.id;
      if(typeof row.key==='string' && row.key.startsWith(`ev|${old.id}|`))row.key=`ev|${future.id}|${row.key.slice(`ev|${old.id}|`.length)}`;
    }
  }
  state.events.push(future);
  return {id:future.id, date:future.date, isNew:false};
}
function finishRepeatEdit(target=null){
  pendingRepeatEdit=null; activeEventOccurrence=null; sidebarSeriesEditActive=false;
  const quickEdit=target&&target.id?{type:'event', id:target.id, occurrence:target.date||'', isNew:!!target.isNew}:null;
  finishEventEditorSave({repeatDialog:true, quickEdit});
}
function requestRepeatEditScope(old,obj,chosenDate,ruleEdited=false){
  const occ=activeEventOccurrence||old.date;
  pendingRepeatEdit={id:old.id,occ,obj,chosenDate:chosenDate||occ,ruleEdited,sidebar:sidebarSeriesEditActive};
  $('#repeatEditDlg').querySelector('h3').textContent=sidebarSeriesEditActive?'반복업무 적용 시작일':'반복 일정 수정';
  $('#sidebarSeriesApply').classList.toggle('hidden',!sidebarSeriesEditActive);
  $('#repeatEditDlg .scopeActions').classList.toggle('hidden',sidebarSeriesEditActive);
  if(sidebarSeriesEditActive){
    const startInput=$('#sidebarApplyStartDate');
    startInput.min=old.date;
    startInput.value=ds(new Date())<old.date?old.date:ds(new Date());
    $('#repeatEditInfo').textContent='선택한 날짜부터 새로운 설정을 적용합니다. 그 이전 일정·완료 기록·체크 내역은 그대로 유지됩니다.';
    $('#repeatEditDateChange').classList.add('hidden');
    openDialog($('#repeatEditDlg'));
    return;
  }
  $('#repeatEditInfo').textContent=`선택한 회차: ${occ} · 수정 적용 범위를 선택하세요.`;
  const target=$('#repeatEditDateChange');
  if(target){
    target.classList.toggle('hidden',!chosenDate||chosenDate===occ);
    target.textContent=chosenDate&&chosenDate!==occ?`날짜 이동: ${occ} → ${chosenDate}`:'';
  }
  openDialog($('#repeatEditDlg'));
}
// v2.155: Work-board creation/edit dialog must save on the FIRST tap/click.
// Native constraint validation may silently scroll the long dialog back to the
// title/date inputs instead of firing submit. Validate explicitly and show a
// clear explanation without browser-driven scroll/focus jumps.
function eventFormSaveReady(){
  const title=$('#title'),date=$('#date');
  const missing=!title.value.trim()?['업무/일정 제목을 입력해 줘.',title]:!date.value?['날짜를 선택해 줘.',date]:null;
  if(missing){alert(missing[0]);return false;}
  // Keep all existing HTML min/max/step constraints, but avoid the browser's
  // implicit scroll-to-first-invalid-element on the first Save press.
  const invalid=[...$('#eventForm').elements].find(el=>el.willValidate&&!el.checkValidity());
  if(invalid){
    const label=invalid.closest('label')?.textContent?.trim().slice(0,24)||'입력값';
    alert(`${label}을(를) 확인해 줘. ${invalid.validationMessage||''}`.trim());
    return false;
  }
  return true;
}
// On iOS a first tap can be consumed dismissing the keyboard or moving the
// modal viewport. Submit on touchend and suppress the synthetic click.
$('#saveEvent').addEventListener('touchend',event=>{
  if(!$('#eventDlg').open||$('#saveEvent').disabled)return;
  event.preventDefault();
  event.stopPropagation();
  $('#eventForm').requestSubmit($('#saveEvent'));
},{passive:false});
function snapshotWorkBoardPosition(){
  if(!workMemoVisible)return null;
  const board=$('#wmBoard');
  if(!board)return null;
  return {
    boardTop:board.scrollTop,boardLeft:board.scrollLeft,
    days:[...board.querySelectorAll('[data-wm-date]')].map(card=>{
      const inner=card.querySelector('.wmDayScroll');
      return {date:card.dataset.wmDate,top:inner?.scrollTop||0,left:inner?.scrollLeft||0};
    })
  };
}
function restoreWorkBoardPosition(snapshot){
  if(!snapshot)return;
  const apply=()=>{
    if(!workMemoVisible)return;
    const board=$('#wmBoard');if(!board)return;
    board.scrollTop=snapshot.boardTop;board.scrollLeft=snapshot.boardLeft;
    snapshot.days.forEach(({date,top,left})=>{
      const card=[...board.querySelectorAll('[data-wm-date]')].find(el=>el.dataset.wmDate===date);
      const inner=card?.querySelector('.wmDayScroll');
      if(inner){inner.scrollTop=top;inner.scrollLeft=left;}
    });
  };
  apply();
  requestAnimationFrame(()=>{apply();requestAnimationFrame(apply);});
}
// Use the position from before showModal (not after the browser has moved focus).
// All save paths, including repeat-scope dialogs, must go through the same finish.
function finishEventEditorSave({repeatDialog=false,write=true,quickEdit=null}={}){
  const position=eventEditorWorkPosition||snapshotWorkBoardPosition();
  eventEditorWorkPosition=null;
  if(repeatDialog)closeDialog($('#repeatEditDlg'));
  closeDialog($('#eventDlg'));
  if(position&&workMemoVisible){
    const board=$('#wmBoard');
    // The former edit/add button may be at the top of the scrolling column or
    // about to be replaced. Focus a stable element without scrolling to it.
    if(board){board.tabIndex=-1;board.focus({preventScroll:true});}
    restoreWorkBoardPosition(position);
  }
  if(write)save();
  if(write && quickEdit && quickEdit.id) showQuickEditAfterSave(quickEdit.type||'event', quickEdit.id, quickEdit);
  restoreWorkBoardPosition(position);
}
$('#eventForm').onsubmit=async e=>{
  e.preventDefault();
  if($('#saveEvent').disabled||!eventFormSaveReady())return;
  const id=$('#eid').value, old=state.events.find(x=>x.id===id);
  const repeat=$('#repeat').value;
  const isRecurringEdit=!!old && (old.repeat||'none')!=='none';
  const selectedOcc=isRecurringEdit?(activeEventOccurrence||old.date):'';
  const chosenDate=$('#date').value;
  const recurringDelta=isRecurringEdit?diffDays(selectedOcc,chosenDate):0;
  const changedRepeatRule=isRecurringEdit && openedRecurringRuleFingerprint!==recurrenceRuleFormFingerprint();
  const internalEndDate=internalEventEndDateFromForm();
  const comparisonAnchor=isRecurringEdit?old.date:chosenDate;
  if(repeat==='none' && $('#endDate').value && $('#endDate').value<$('#date').value){ alert('종료일은 시작일보다 빠를 수 없습니다.'); return; }
  if(repeat!=='none' && $('#repeatEndType').value==='date' && $('#endDate').value && $('#endDate').value<comparisonAnchor){ alert('반복 종료 날짜는 시작 날짜보다 빠를 수 없습니다.'); return; }
  if(!$('#allDay').checked && $('#start').value && $('#end').value && $('#end').value<=$('#start').value && $('#date').value===internalEndDate){ alert('종료 시간은 시작 시간보다 늦어야 합니다.'); return; }
  if($('#repeat').value!=='none' && $('#repeatEndType').value==='date' && !$('#repeatEndDate').value){ alert('반복 종료 날짜를 선택하세요.'); return; }
  if($('#repeat').value!=='none' && $('#repeatEndType').value==='date' && $('#repeatEndDate').value<comparisonAnchor){ alert('반복 종료 날짜는 시작 날짜보다 빠를 수 없습니다.'); return; }
  if($('#repeat').value==='yearly' && $('#yearlyCalendar').value==='lunar' && !lunarFormatter){ alert('현재 브라우저에서는 음력 날짜 변환을 지원하지 않습니다.'); return; }
  if($('#kind').value==='anniversary' && $('#anniversaryCountEnabled').checked && repeat!=='yearly'){ alert('주년 자동 표시는 반복을 ‘매년’으로 설정한 기념일에 사용할 수 있어.');return; }
  const prepEnabled=!!$('#prepEnabled').checked && !['anniversary','payment'].includes($('#kind').value);
  if(prepEnabled && $('#repeat').value!=='none'){ alert('준비기간이 있는 기한 일정은 반복 없음으로 등록해 주세요.'); return; }
  if(prepEnabled && !$('#prepDeadline').value){ alert('기한 날짜를 선택하세요.'); return; }
  if(prepEnabled){ $('#date').value=$('#prepDeadline').value; $('#endDate').value=$('#prepDeadline').value; }
  if(isRecurringEdit && sidebarSeriesEditActive && chosenDate===old.date
     && openedSidebarNonEndFingerprint===sidebarNonEndFormFingerprint()){
    const proposedRule=getRepeatRule();
    if(!eventPhotos.isDirty() && onlyRecurrenceCutoffChanged(old,proposedRule)){
      saveRecurrenceCutoffOnly(old,proposedRule);
      return;
    }
    // No actual edit: do not create a new series or show a scope dialog.
    if(!changedRepeatRule && !eventPhotos.isDirty()){
      activeEventOccurrence=null;
      sidebarSeriesEditActive=false;
      openedSidebarNonEndFingerprint='';
      finishEventEditorSave({write:false});
      return;
    }
  }
  const eventId = id || uid();
  const submitBtn=$('#saveEvent');
  submitBtn.disabled=true;
  const originalLabel=submitBtn.textContent;
  let photoAttachments;
  try {
    submitBtn.textContent='사진 저장 중…';
    photoAttachments=await eventPhotos.uploadPending(eventId);
  } catch (err) {
    const reason = String(err?.code||'').includes('permission-denied')
      ? '사진 저장 권한이 없어. Firebase Firestore 보안 규칙을 확인해 줘.'
      : String(err?.code||'').includes('resource-exhausted')
      ? 'Firebase 데이터베이스 저장 용량이나 사용 한도를 확인해 줘.'
      : (err?.message||'인터넷 연결이나 Firebase Firestore 설정을 확인해 줘.');
    if (err?.code !== 'photo/cancelled') {
      alert(`사진을 서버에 저장하지 못했어. 일정은 아직 저장하지 않았어.\n${reason}\n사진을 제외하고 저장하거나 다시 시도할 수 있어.`);
    }
    return;
  } finally {
    submitBtn.disabled=false;
    submitBtn.textContent=originalLabel;
    if (closeEventAfterPhotoAbort) {
      closeEventAfterPhotoAbort=false;
      activeEventOccurrence=null; sidebarSeriesEditActive=false; openedSidebarNonEndFingerprint='';
      closeDialog($('#eventDlg'));
    }
  }
  collectPrepDailyNotes();
  const checklist=checklistFromText($('#checklistText').value,checklistItems(old||{}));
  const checklistDoneByDate=cleanedChecklistDoneMap(old?.checklistDoneByDate||{},checklist);
  const obj={
    id:eventId, ...(photoAttachments.length || Array.isArray(old?.photoAttachments) ? {photoAttachments} : {}), title:$('#title').value.trim(), important:$('#important').checked, calId:$('#cal').value, date:$('#date').value,
    endDate:internalEndDate, allDay:$('#allDay').checked,
    start:$('#allDay').checked?'':$('#start').value, end:$('#allDay').checked?'':$('#end').value,
    hours:$('#kind').value==='payment'?0:(timedHoursFromForm()??getDurationInputs()), noDuration:$('#kind').value==='payment'?true:($('#noDuration').checked && timedHoursFromForm()===null), kind:$('#kind').value, place:$('#place').value.trim(),
    anniversaryCountEnabled:$('#kind').value==='anniversary' && $('#anniversaryCountEnabled').checked,
    anniversaryOriginDate:$('#kind').value==='anniversary' ? (old?.anniversaryOriginDate || old?.date || $('#date').value) : '',
    paymentAmount:$('#kind').value==='payment'?Math.max(0,Number($('#paymentAmount').value)||0):0, paymentMethod:$('#kind').value==='payment'?$('#paymentMethod').value.trim():'',
    paymentDelivered:$('#kind').value==='payment'&&!!old?.paymentDelivered, paymentDeliveredDates:$('#kind').value==='payment'?[...(old?.paymentDeliveredDates||[])]:[],
    prepEnabled, prepDeadline:prepEnabled?$('#prepDeadline').value:'', prepMode:prepEnabled&&$('#prepMode').value==='custom'?'custom':'auto', prepAutoEnabled:prepEnabled&&!!prepDraftAutoEnabled, prepDays:prepEnabled?Math.max(1,Number($('#prepDays').value)||1):5, prepWeekdaysOnly:prepEnabled&&!!$('#prepWeekdaysOnly').checked, prepIncludeDeadline:prepEnabled&&!!$('#prepIncludeDeadline').checked, prepDailyNotes:prepEnabled&&prepDraftAutoEnabled?Object.fromEntries(prepFormDates().map(d=>[d,String(prepDraftNotes[d]||'').trim()]).filter(([,v])=>v)):{}, prepTasks:prepEnabled?prepDraftTasks.map(x=>({...x})):[], prepDone:prepEnabled?{...(old?.prepDone||{})}:{}, prepMissed:prepEnabled?{...(old?.prepMissed||{})}:{}, prepMoves:prepEnabled?{...prepDraftMoves}:{},
    availabilityBlock:!['payment','anniversary'].includes($('#kind').value) && !!$('#availabilityBlock').checked,
    availabilityTargetCalId:(!['payment','anniversary'].includes($('#kind').value) && $('#availabilityBlock').checked)?($('#availabilityTarget').value||defaultAvailabilityTargetForSelectedCalendar()):'',
    repeat, repeatRule:repeat==='none'?null:getRepeatRule(), memo:$('#memo').value,
    // A new calendar task is picked up immediately by the board. For recurring
    // tasks, this explicit choice also controls daily summary grouping.
    memoCategory:isAdorableCalendar($('#cal').value) ? ($('#memoTaskPlacement').disabled ? (old?.memoCategory||'extra') : $('#memoTaskPlacement').value) : old?.memoCategory,
    memoEnabled:isAdorableCalendar($('#cal').value) ? ($('#memoTaskPlacement').disabled ? old?.memoEnabled!==false : $('#memoTaskPlacement').value!=='off') : old?.memoEnabled,
    workMorning:!$('#workMorning').disabled && $('#workMorning').checked,
    workMorningTime:!$('#workMorning').disabled && $('#workMorning').checked?$('#workMorningTime').value:'',
    memoDaily:isAdorableCalendar($('#cal').value) && !$('#memoTaskPlacement').disabled && $('#memoTaskPlacement').value==='daily',
    checklist, checklistDoneByDate, orderByDate:old?.orderByDate||{},
    done:old?.done||false, doneDates:old?.doneDates||[], skipDates:old?.skipDates||[], excludedDates:old?.excludedDates||[], fixedId:old?.fixedId||null,
    ...(old?.fixedId?{fixedPlacementMonth:manualPlacementMonth(old),fixedAssignedDate:manualOriginalPlacementDate(old)||old.date,
      ...(old?.mergedPlacementSourceIds?.length?{mergedPlacementSourceIds:[...old.mergedPlacementSourceIds],mergedPlacementMonths:[...(old.mergedPlacementMonths||[])]}:{}),
      ...(old?.mergedIntoId?{mergedIntoId:old.mergedIntoId,mergedFromDate:old.mergedFromDate,mergedAtDate:old.mergedAtDate,mergedBeforeDone:old.mergedBeforeDone,mergedCompletedOn:old.mergedCompletedOn}:{}),
    }:{})
  };
  if(old?.memoOriginalDate && !$('#memoTaskPlacement').disabled && obj.memoCategory!==workMemoGroup(old)){
    obj.memoOriginalCategory=obj.memoCategory;obj.memoFromDaily=obj.memoCategory==='daily';
  }
  if(!obj.title) return;
  if(isRecurringEdit){
    // Form date denotes clicked occurrence, NOT the recurrence's original anchor.
    // The existing scoped-edit helpers expect a shifted series anchor instead.
    obj.date=shiftedDateString(old.date,recurringDelta);
    obj.endDate=shiftedDateString(old.endDate||old.date,recurringDelta);
    if(repeat!=='none' && !changedRepeatRule){
      obj.repeatRule=recurringDelta?shiftRepeatRuleForAnchor(old,selectedOcc,chosenDate):structuredClone(old.repeatRule);
    }
  }
  if(checklist.length){
    const preview={...(old||{}),...obj};
    if(repeat==='none') obj.done=checklistProgress({...preview,_occurrenceStart:obj.date},obj.date).complete;
    else obj.doneDates=(obj.doneDates||[]).filter(date=>checklistProgress({...preview,_occurrenceStart:date},date).complete);
  }
  if(isRecurringEdit){
    if(sidebarSeriesEditActive && chosenDate!==old.date){
      alert('사이드바 수정에서는 기존 반복 시작일을 이동할 수 없어. 저장한 뒤 적용 시작일을 지정해 줘.');return;
    }
    requestRepeatEditScope(old,obj,chosenDate,changedRepeatRule);
    return;
  }
  const isNewEvent=!id;
  if(id) state.events[state.events.findIndex(x=>x.id===id)]={...old,...obj}; else state.events.push(obj);
  const savedEvent=state.events.find(x=>x.id===eventId);
  if(savedEvent?.mergedPlacementSourceIds?.length)setMergedManualCompletion(savedEvent,!!savedEvent.done);
  const savedOccurrence=savedEvent?.date||chosenDate;
  activeEventOccurrence=null; finishEventEditorSave({quickEdit:{type:'event',id:eventId,occurrence:savedOccurrence,isNew:isNewEvent}});
};
$('#sidebarApplySave').onclick=()=>{
  const p=pendingRepeatEdit, old=p&&state.events.find(x=>x.id===p.id);
  if(!p||!old||!p.sidebar)return;
  const from=$('#sidebarApplyStartDate').value;
  const target=applySidebarSeriesEditFromDate(old,p.obj,from,p.ruleEdited);
  if(target) finishRepeatEdit(target===true?null:target);
};
$('#editOccurrenceOnly').onclick=()=>{
  const p=pendingRepeatEdit, old=p&&state.events.find(x=>x.id===p.id); if(!p||!old) return;
  const target=repeatEditOccurrenceOnly(old,p.obj,p.occ); finishRepeatEdit(target);
};
$('#editFutureSeries').onclick=()=>{
  const p=pendingRepeatEdit, old=p&&state.events.find(x=>x.id===p.id); if(!p||!old) return;
  const target=p.occ<=old.date?applyWholeRecurringFormEdit(old,p.obj,p.occ,p.chosenDate,p.ruleEdited):repeatEditFuture(old,p.obj,p.occ);
  finishRepeatEdit(target);
};
$('#editWholeSeries').onclick=()=>{
  const p=pendingRepeatEdit, old=p&&state.events.find(x=>x.id===p.id); if(!p||!old) return;
  const target=applyWholeRecurringFormEdit(old,p.obj,p.occ,p.chosenDate,p.ruleEdited);
  finishRepeatEdit(target);
};
$('#cancelRepeatEdit').onclick=()=>{ pendingRepeatEdit=null; sidebarSeriesEditActive=false; closeDialog($('#repeatEditDlg')); };
$('#cancelEvent').onclick=()=>{
  if (eventPhotos.isUploading()) {
    closeEventAfterPhotoAbort=true;
    eventPhotos.cancelUpload();
    return;
  }
  activeEventOccurrence=null; sidebarSeriesEditActive=false; openedSidebarNonEndFingerprint=''; closeDialog($('#eventDlg'));
};
$('#eventSkipBtn').onclick=()=>{
  const id=$('#eid').value,ev=state.events.find(x=>x.id===id);
  if(!canSkipEvent(ev))return;
  const occ=activeEventOccurrence||ev.date;
  toggleSkip(id,occ);
  const updated={...ev,_occurrenceStart:occ};
  refreshSkipButton($('#eventSkipBtn'),isSkipped(updated));
  $('#eventDone').checked=isDone(updated);
  if(isTwoStagePayment(ev))$('#eventDelivery').checked=isPaymentDelivered(updated,occ);
};
$('#eventDelivery').onchange=()=>{
  const id=$('#eid').value, ev=state.events.find(x=>x.id===id);if(!isTwoStagePayment(ev))return;
  const occ=activeEventOccurrence||ev.date;togglePaymentDelivered(id,occ);
  $('#eventDelivery').checked=isPaymentDelivered({...ev,_occurrenceStart:occ},occ);
  $('#eventDone').checked=isDone({...ev,_occurrenceStart:occ});
  $('#eventDone').disabled=false;
};
$('#eventDone').onchange=()=>{
  const id=$('#eid').value, ev=state.events.find(x=>x.id===id); if(!ev) return;
  const occ=activeEventOccurrence||ev.date;
  const want=!!$('#eventDone').checked;
  const now=isDone({...ev,_occurrenceStart:occ});
  if(now!==want) toggleDone(id,occ);
  if($('#eventDeliveryWrap')&&!$('#eventDeliveryWrap').classList.contains('hidden')){$('#eventDelivery').checked=isPaymentDelivered({...ev,_occurrenceStart:occ},occ);$('#eventDone').disabled=false;}
  refreshSkipButton($('#eventSkipBtn'),isSkipped({...ev,_occurrenceStart:occ}));
};
$('#importMemoChecklist').onclick=()=>{
  const lines=$('#memo').value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(!lines.length){ alert('메모에 가져올 줄이 없습니다.'); return; }
  if($('#checklistText').value.trim() && !confirm('현재 체크리스트를 메모 내용으로 바꿀까요?')) return;
  $('#checklistText').value=lines.join('\n');
};
function deleteEventAndUnlink(id,{record=true}={}){
  const removed=state.events.find(x=>x.id===id);
  if(record && removed)trashLog('event',removed,removed.title,removed.date,'일정 전체');
  // 합쳐진 달의 배정은 삭제하지 않았습니다. 통합 배정 취소 시 원래 날짜로 복귀합니다.
  if(removed)unmergeManualChildren(removed);
  state.events=state.events.filter(x=>x.id!==id);
  for(const e of state.events){
    if(Array.isArray(e.carryoverHistory)) e.carryoverHistory=e.carryoverHistory.filter(r=>r.childId!==id);
  }
}
let pendingRepeatDeleteId='';
$('#deleteEvent').onclick=()=>{
  if($('#saveEvent').disabled) return;
  const id=$('#eid').value, ev=state.events.find(x=>x.id===id); if(!id||!ev) return;
  if((ev.repeat||'none')==='none'){
    if(confirm('이 일정을 삭제할까요?')){ deleteEventAndUnlink(id); activeEventOccurrence=null; closeDialog($('#eventDlg')); save(); }
    return;
  }
  pendingRepeatDeleteId=id;
  const occ=activeEventOccurrence||ev.date;
  $('#repeatDeleteInfo').textContent=`${occ} 반복 일정의 삭제 범위를 선택하세요.`;
  openDialog($('#repeatDeleteDlg'));
};
function finishRepeatDelete(){ pendingRepeatDeleteId=''; activeEventOccurrence=null; closeDialog($('#repeatDeleteDlg')); closeDialog($('#eventDlg')); save(); }
$('#deleteOccurrenceOnly').onclick=()=>{
  const ev=state.events.find(x=>x.id===pendingRepeatDeleteId); if(!ev) return;
  const occ=activeEventOccurrence||ev.date;
  ev.excludedDates=Array.isArray(ev.excludedDates)?ev.excludedDates:[];
  if(!ev.excludedDates.includes(occ)){
    trashLog('occurrence',{eventId:ev.id,date:occ,wasDone:(ev.doneDates||[]).includes(occ),wasSkipped:(ev.skipDates||[]).includes(occ)},ev.title,occ,'이 날짜만 삭제');
    ev.excludedDates.push(occ);
  }
  ev.doneDates=(ev.doneDates||[]).filter(x=>x!==occ);
  clearSkipped(ev,occ);
  finishRepeatDelete();
};
$('#deleteFuture').onclick=()=>{
  const ev=state.events.find(x=>x.id===pendingRepeatDeleteId); if(!ev) return;
  const occ=activeEventOccurrence||ev.date;
  if(occ<=ev.date){ deleteEventAndUnlink(ev.id); finishRepeatDelete(); return; }
  trashLog('future',{eventId:ev.id,repeatRule:structuredClone(ev.repeatRule)},ev.title,occ,'이후 반복 회차');
  const rule=normalizedRule(ev); rule.endType='date'; rule.until=ds(add(parse(occ),-1));
  ev.repeatRule=rule; finishRepeatDelete();
};
$('#deleteSeries').onclick=()=>{ if(pendingRepeatDeleteId){ deleteEventAndUnlink(pendingRepeatDeleteId); finishRepeatDelete(); } };
$('#cancelRepeatDelete').onclick=()=>{ pendingRepeatDeleteId=''; closeDialog($('#repeatDeleteDlg')); };

$('#copyEvent').onclick=()=>{
  if($('#saveEvent').disabled) return;
  const id=$('#eid').value, src=state.events.find(x=>x.id===id); if(!src) return;
  const copy={...structuredClone(src),id:uid(),title:`${src.title} 복사`,done:false,doneDates:[],skipDates:[],checklistDoneByDate:{},orderByDate:{},repeatOrder:0,fixedId:null,flexibleId:null,carryoverCount:0,carryoverFromDate:'',carryoverRootId:'',carryoverParentId:'',carryoverHistory:[]};
  state.events.push(copy); activeEventOccurrence=null; closeDialog($('#eventDlg')); save();
  showQuickEditAfterSave('event', copy.id, {occurrence:copy.date, isNew:true});
};

function openCarryoverDialog(){
  const id=$('#eid').value, src=state.events.find(x=>x.id===id); if(!src) return;
  const fromDate=activeEventOccurrence||src.date, toDate=ds(add(parse(fromDate),1));
  $('#carrySourceId').value=id; $('#carryOccurrence').value=fromDate; $('#carryTargetDate').textContent=toDate;
  setDurationInputs(src.hours||1,'carry');
  const skip=!!src.noDuration;
  $('#carryDurationBlock').classList.toggle('hidden',skip);
  $('#carryNoDurationNote').classList.toggle('hidden',!skip);
  openDialog($('#carryDlg'));
}
$('#carryEvent').onclick=()=>openCarryoverDialog();
$('#cancelCarry').onclick=()=>closeDialog($('#carryDlg'));
$('#carryForm').onsubmit=e=>{
  e.preventDefault();
  const sourceId=$('#carrySourceId').value, fromDate=$('#carryOccurrence').value;
  const src=state.events.find(x=>x.id===sourceId); if(!src||!fromDate) return;
  const skipDuration=!!src.noDuration;
  const remaining=skipDuration?0:getDurationInputs('carry');
  if(!skipDuration && remaining<=0){ alert('남은 예상 소요시간을 입력하세요.'); return; }
  const toDate=ds(add(parse(fromDate),1));
  const childId=uid(), nextCount=verifiedCarryoverCount({...src,_occurrenceStart:fromDate})+1;
  const carriedChecklistDone=Array.isArray(src.checklistDoneByDate?.[fromDate])?[...src.checklistDoneByDate[fromDate]]:[];
  const child={
    ...structuredClone(src), id:childId, date:toDate, endDate:toDate, repeat:'none', repeatRule:null,
    hours:remaining, noDuration:skipDuration, done:false, doneDates:[], checklistDoneByDate:carriedChecklistDone.length?{[toDate]:carriedChecklistDone}:{}, orderByDate:{}, fixedId:null,
    fixedOriginId:src.fixedOriginId||src.fixedId||'',
    fixedPlacementMonth:(src.fixedId||src.fixedOriginId)?manualPlacementMonth(src):'',
    fixedAssignedDate:(src.fixedId||src.fixedOriginId)?manualOriginalPlacementDate(src):'',
    carryoverCount:nextCount, carryoverFromDate:fromDate,
    carryoverRootId:(nextCount>1&&src.carryoverRootId)||src.id, carryoverParentId:src.id, carryoverHistory:[]
  };
  src.carryoverHistory=Array.isArray(src.carryoverHistory)?src.carryoverHistory:[];
  const old=src.carryoverHistory.find(r=>r.fromDate===fromDate);
  if(old && old.childId){ deleteEventAndUnlink(old.childId,{record:false}); src.carryoverHistory=Array.isArray(src.carryoverHistory)?src.carryoverHistory:[]; }
  src.carryoverHistory=src.carryoverHistory.filter(r=>r.fromDate!==fromDate);
  src.carryoverHistory.push({fromDate,toDate,childId,remainingHours:remaining});
  // v1.57: 다음날로 이월하는 순간, 원래 날짜의 일정은 완료 처리한다.
  // 반복일정이면 해당 발생일만 완료되고, 반복 시리즈의 다른 날짜에는 영향을 주지 않는다.
  setOccurrenceDoneState(src,fromDate,true);
  state.events.push(child);
  closeDialog($('#carryDlg')); activeEventOccurrence=null; finishEventEditorSave({quickEdit:{type:'event',id:childId,occurrence:toDate,isNew:true}});
};
$('#addPurchase').onclick=()=>openPurchase('');
let activePurchaseCompleteId='';
function openPurchaseComplete(id){
  const p=(state.purchases||[]).find(x=>x.id===id); if(!p) return;
  activePurchaseCompleteId=id;
  $('#purchaseCompleteName').textContent=purchaseDisplayTitle(p,false);
  $('#purchaseCompleteDate').value=ds(new Date());
  openDialog($('#purchaseCompleteDlg'));
}
function completePurchase(id,date){
  const p=(state.purchases||[]).find(x=>x.id===id); if(!p||!date) return;
  const calId=purchaseEventCalendarId();
  state.events.push({
    id:uid(),title:purchaseDisplayTitle(p,true),calId,date,endDate:date,allDay:true,start:'',end:'',hours:0,noDuration:true,
    kind:'todo',place:'',repeat:'none',repeatRule:null,memo:String(p.memo||''),important:false,done:true,doneDates:[],
    checklist:[],checklistDoneByDate:{},orderByDate:{},sourceType:'purchase',purchaseSourceId:String(p.id),purchaseDueDate:String(p.dueDate||'')
  });
  state.purchases=state.purchases.filter(x=>x.id!==id);
  activePurchaseCompleteId='';
  closeDialog($('#purchaseCompleteDlg'));
  save();
}
$('#purchaseCompleteForm').onsubmit=e=>{ e.preventDefault(); const date=$('#purchaseCompleteDate').value; if(!date) return; completePurchase(activePurchaseCompleteId,date); };
$('#cancelPurchaseComplete').onclick=()=>{ activePurchaseCompleteId=''; closeDialog($('#purchaseCompleteDlg')); };
$('#closePurchaseHistory').onclick=()=>closeDialog($('#purchaseHistoryDlg'));

$('#togglePurchase').onclick=()=>{ state.settings.fixedPanelsCollapsed.purchase=!state.settings.fixedPanelsCollapsed.purchase; save(); };
$('#purchaseForm').onsubmit=e=>{ e.preventDefault(); const id=$('#purchaseId').value, old=state.purchases.find(x=>x.id===id), maxOrder=(state.purchases||[]).reduce((m,p)=>Math.max(m,Number(p.order)||0),-1), obj={id:id||uid(),name:$('#purchaseName').value.trim(),qty:Math.max(1,Number($('#purchaseQty').value)||1),dueDate:$('#purchaseDueDate').value||'',memo:$('#purchaseMemo').value,done:false,createdAt:old?.createdAt||new Date().toISOString(),order:old?.order??(maxOrder+1)}; if(!obj.name) return; const isNew=!id; if(id) state.purchases[state.purchases.findIndex(x=>x.id===id)]=obj; else state.purchases.push(obj); closeDialog($('#purchaseDlg')); save(); showQuickEditAfterSave('purchase', obj.id, {isNew}); };
$('#cancelPurchase').onclick=()=>closeDialog($('#purchaseDlg'));
$('#deletePurchase').onclick=()=>{ const id=$('#purchaseId').value; if(id&&confirm('이 구매항목을 삭제할까요?')){ trashLog('purchase',state.purchases.find(x=>x.id===id),state.purchases.find(x=>x.id===id)?.name||'구매 항목'); state.purchases=state.purchases.filter(x=>x.id!==id); closeDialog($('#purchaseDlg')); save(); } };
$('#anniversaryCountEnabled').addEventListener('change',()=>{if($('#anniversaryCountEnabled').checked && $('#repeat').value==='none'){$('#repeat').value='yearly';handleRepeatTypeChange();}});
$('#workMorning').onchange=updateMemoDailyOptIn;
$('#allDay').onchange=updateAllDayUI; $('#noDuration').onchange=()=>updateDurationMode(); $('#kind').onchange=()=>{updateKindUI(); updateMemoDailyOptIn();}; $('#availabilityBlock').onchange=updateAvailabilityBlockUI; $('#cal').onchange=()=>{ updateMemoDailyOptIn(); if($('#availabilityBlock').checked){ const v=defaultAvailabilityTargetForSelectedCalendar(); if([...$('#availabilityTarget').options].some(o=>o.value===v)) $('#availabilityTarget').value=v; } }; $('#repeatInterval').addEventListener('input',updateMemoDailyOptIn); $('#memoTaskPlacement').addEventListener('change',()=>{memoCategoryManuallySet=true;updateMemoDailyOptIn();}); $('#start').onchange=updateDurationMode; $('#end').onchange=updateDurationMode; $('#endDate').onchange=()=>{ if($('#repeat').value!=='none') syncRepeatEndFromTop(); updateDurationMode(); }; $('#repeat').onchange=handleRepeatTypeChange;
$('#prepEnabled').onchange=()=>{ if($('#prepEnabled').checked){ if(!$('#eid').value){ prepDraftNotes={}; prepDraftTasks=[]; prepDraftMoves={}; prepDraftAutoEnabled=$('#prepMode')?.value!=='custom'; } $('#prepDeadline').value=$('#date').value||ds(cursor); $('#repeat').value='none'; updateRepeatUI(); } updatePrepUI(); };
$('#prepDeadline').onchange=()=>{ if($('#prepDeadline').value){ $('#date').value=$('#prepDeadline').value; $('#endDate').value=$('#prepDeadline').value; updateDurationMode(); } updatePrepRepeatRuleUI(); renderPrepDailyRows(); };
$('#prepMode').onchange=()=>{ collectPrepDailyNotes(); renderPrepDailyRows(); };
if($('#prepAutoEnabled')) $('#prepAutoEnabled').onchange=()=>{ collectPrepDailyNotes(); prepDraftAutoEnabled=!!$('#prepAutoEnabled').checked; renderPrepDailyRows(); };
$('#prepDays').oninput=()=>{ if($('#prepAutoEnabled')?.checked) prepDraftAutoEnabled=true; renderPrepDailyRows(); }; $('#prepWeekdaysOnly').onchange=renderPrepDailyRows; $('#prepIncludeDeadline').onchange=renderPrepDailyRows;
$('#addPrepOne').onclick=addPrepDateTask; $('#addPrepRepeat').onclick=addPrepRepeatTask;
$('#prepRepeatStartMode').onchange=updatePrepRepeatRuleUI; $('#prepRepeatType').onchange=updatePrepRepeatRuleUI; if($('#prepRepeatEndType')) $('#prepRepeatEndType').onchange=updatePrepRepeatRuleUI; if($('#prepRepeatStartDate')) $('#prepRepeatStartDate').onchange=updatePrepRepeatRuleUI; if($('#prepRepeatBeforeDays')) $('#prepRepeatBeforeDays').oninput=updatePrepRepeatRuleUI;
if($('#prepRuleList')) $('#prepRuleList').onclick=e=>{ const b=e.target.closest('[data-prep-rule-delete]'); if(!b) return; const id=b.dataset.prepRuleDelete; prepDraftTasks=prepDraftTasks.filter(x=>x.id!==id); renderPrepDailyRows(); };
if($('#prepDailyRows')){
  $('#prepDailyRows').onclick=e=>{
    const edit=e.target.closest('[data-prep-task-edit]');
    if(edit){ e.preventDefault(); loadPrepTaskIntoEditor(String(edit.dataset.prepTaskEdit||'')); return; }
    const b=e.target.closest('[data-prep-task-delete]'); if(!b) return;
    e.preventDefault();
    const id=String(b.dataset.prepTaskDelete||'');
    prepDraftTasks=prepDraftTasks.filter(x=>String(x.id)!==id);
    clearPrepMovesForTask(id);
    if(prepEditingTaskId===id) clearPrepTaskEditingState(true);
    renderPrepDailyRows();
  };
}

$('#date').onchange=()=>{
  const editing=state.events.find(x=>x.id===$('#eid').value);
  if(editing && (editing.repeat||'none')!=='none'){
    // Selected occurrence has its own date. Do not silently edit the repeat rule/end.
    updateDurationMode(); return;
  }
  if($('#prepEnabled').checked){ $('#prepDeadline').value=$('#date').value; $('#endDate').value=$('#date').value; renderPrepDailyRows(); }
  if(!$('#endDate').value || $('#endDate').value<$('#date').value) $('#endDate').value=$('#date').value;
  const d=parse($('#date').value), lp=lunarPartsFromSolar(d);
  $('#yearlyMonth').value=d.getMonth()+1; $('#yearlyDay').value=d.getDate();
  if($('#yearlyCalendar').value==='lunar' && lp){ $('#lunarMonth').value=lp.month; $('#lunarDay').value=lp.day; $('#lunarLeap').checked=!!lp.leap; }
  updateRepeatUI(); updateDurationMode();
}; $('#monthlyMode').onchange=updateMonthlyRepeatUI; $('#monthlyMonthEnd').onchange=updateMonthlyRepeatUI; $('#repeatEndType').onchange=updateRepeatEndUI; $('#repeatEndDate').onchange=()=>{ updateRepeatEndUI(); };
$('#yearlyCalendar').onchange=()=>{
  if($('#yearlyCalendar').value==='lunar'){
    const lp=lunarPartsFromSolar(parse($('#date').value||ds(new Date())));
    if(lp){ $('#lunarMonth').value=lp.month; $('#lunarDay').value=lp.day; $('#lunarLeap').checked=!!lp.leap; }
  }
  updateYearlyCalendarUI();
};
$('#lunarMonth').oninput=updateLunarYearlyHint; $('#lunarDay').oninput=updateLunarYearlyHint; $('#lunarLeap').onchange=updateLunarYearlyHint;

function parentOptionsFor(editId=''){
  const blocked=new Set(editId?[editId,...descendants(editId).map(c=>c.id)]:[]);
  return cals().filter(c=>!blocked.has(c.id)).map(c=>{
    const depth=calendarDepth(c.id), prefix=depth?`${'　'.repeat(Math.max(0,depth-1))}↳ `:'';
    return `<option value="${esc(c.id)}">${prefix}${esc(c.name)}</option>`;
  }).join('');
}
function updateCalColorHint(){
  const parentId=$('#cparent').value||'';
  $('#calColorHint').textContent=parentId?'상위 캘린더와 같은 색 계열에서 밝기·채도만 달리해 구분합니다.':'기본 캘린더는 원하는 색상을 직접 선택하세요.';
  $('#suggestCalColor').disabled=!parentId;
}
function applySuggestedCalendarColor(){
  const parentId=$('#cparent').value||''; if(!parentId) return;
  $('#ccolor').value=suggestSubCalendarColor(parentId,$('#cid').value||'');
}
function updateCalendarCapacityMode(){
  const shared=!!($('#cparent')?.value||'');
  const field=document.querySelector('.weekdayCapacityField');
  if(field) field.classList.toggle('sharedFromParent',shared);
  document.querySelectorAll('[data-cap-dow],[data-cap-unknown]').forEach(el=>{
    if(shared) el.disabled=true;
    else if(el.matches('[data-cap-dow]')){
      const dow=el.dataset.capDow, chk=document.querySelector(`[data-cap-unknown="${dow}"]`);
      el.disabled=!!chk?.checked;
    }else el.disabled=false;
  });
  const note=$('#sharedCapacityNote'); if(note) note.classList.toggle('hidden',!shared);
  const hint=$('#capacityOwnHint'); if(hint) hint.classList.toggle('hidden',shared);
}
function openCal(id){
  const c=state.calendars.find(x=>x.id===id);
  $('#cid').value=c?.id||''; $('#cname').value=c?.name||''; $('#ccolor').value=c?.color||'#d9d9d9';
  $('#cparent').innerHTML=`<option value="">없음 (기본 캘린더)</option>${parentOptionsFor(c?.id||'')}`;
  $('#cparent').value=c?.parentId||'';
  $('#cperiod').value=c?.period||'오전';
  $('#cpaymentTwoStage').checked=!!c?.paymentTwoStage;
  for(const dow of [1,2,3,4,5,6,0]){
    const src=c?.capacityByDay?.[dow]??c?.capacityByDay?.[String(dow)]??{hours:c?.capacity??8,unknown:!!c?.capacityUnknown};
    const inp=document.querySelector(`[data-cap-dow="${dow}"]`), chk=document.querySelector(`[data-cap-unknown="${dow}"]`);
    if(inp){ inp.value=Number(src.hours)||0; inp.disabled=!!src.unknown; }
    if(chk) chk.checked=!!src.unknown;
  }
  updateCalColorHint();
  updateCalendarCapacityMode();
  $('#deleteCal').style.visibility=c?'visible':'hidden'; openDialog($('#calDlg'));
}
$('#cparent').onchange=()=>{
  updateCalColorHint();
  updateCalendarCapacityMode();
  // 새 부속캘린더를 만들 때만 자동 적용합니다. 기존 캘린더의 수동 색상은 임의로 덮어쓰지 않습니다.
  if(!$('#cid').value && $('#cparent').value) applySuggestedCalendarColor();
};
$('#suggestCalColor').onclick=applySuggestedCalendarColor;
document.querySelectorAll('[data-cap-unknown]').forEach(chk=>chk.onchange=()=>{ if($('#cparent')?.value) return; const dow=chk.dataset.capUnknown, inp=document.querySelector(`[data-cap-dow="${dow}"]`); if(inp) inp.disabled=chk.checked; });
$('#calForm').onsubmit=e=>{
  e.preventDefault();
  const id=$('#cid').value, parentId=$('#cparent').value||'';
  if(id && (parentId===id || descendants(id).some(c=>c.id===parentId))){ alert('자기 자신 또는 자신의 부속캘린더를 상위 캘린더로 지정할 수 없습니다.'); return; }
  const capacityByDay=Object.fromEntries([0,1,2,3,4,5,6].map(d=>{ const inp=document.querySelector(`[data-cap-dow="${d}"]`), chk=document.querySelector(`[data-cap-unknown="${d}"]`); return [d,{hours:Number(inp?.value)||0,unknown:!!chk?.checked}]; }));
  const known=[0,1,2,3,4,5,6].map(d=>capacityByDay[d]).filter(x=>!x.unknown), avg=known.length?known.reduce((a,x)=>a+x.hours,0)/known.length:0;
  const previous=state.calendars.find(c=>c.id===id);
  const sameParent=previous && (previous.parentId||'')===parentId;
  const nextOrder=sameParent ? previous.order : (Math.max(0,...state.calendars.filter(c=>c.id!==id&&(c.parentId||'')===parentId).map(c=>Number(c.order)||0))+1);
  const obj={id:id||uid(),name:$('#cname').value.trim(),color:$('#ccolor').value,order:nextOrder,period:$('#cperiod').value,capacity:avg,capacityUnknown:known.length===0,capacityByDay,parentId,paymentTwoStage:!!$('#cpaymentTwoStage').checked};
  if(id) state.calendars[state.calendars.findIndex(x=>x.id===id)]=obj; else state.calendars.push(obj);
  closeDialog($('#calDlg')); save();
};
$('#cancelCal').onclick=()=>closeDialog($('#calDlg'));
$('#deleteCal').onclick=()=>{
  const id=$('#cid').value; if(!id) return;
  if(state.calendars.length<=1){ alert('캘린더는 최소 1개가 필요합니다.'); return; }
  const target=state.calendars.find(c=>c.id===id), kids=directChildren(id);
  const msg=kids.length?`이 캘린더의 일정·고정업무·시간날때 업무를 삭제할까요? 부속캘린더 ${kids.length}개는 한 단계 위로 이동되어 유지됩니다.`:'이 캘린더와 포함된 일정·고정업무·시간날때 업무를 모두 삭제할까요?';
  if(confirm(msg)){
    trashLog('calendar',{calendar:structuredClone(target),events:structuredClone(state.events.filter(x=>x.calId===id)),fixed:structuredClone(state.fixed.filter(x=>x.calId===id)),flexible:structuredClone((state.flexible||[]).filter(x=>x.calId===id)),childParents:kids.map(x=>({id:x.id,parentId:x.parentId}))},target?.name||'캘린더','','포함된 일정 및 업무');
    const newParent=target?.parentId||'';
    kids.forEach(c=>c.parentId=newParent);
    state.calendars=state.calendars.filter(x=>x.id!==id); state.events=state.events.filter(x=>x.calId!==id); state.fixed=state.fixed.filter(x=>x.calId!==id); state.flexible=(state.flexible||[]).filter(x=>x.calId!==id);
    state.settings.hiddenCalendars=(state.settings.hiddenCalendars||[]).filter(x=>x!==id); closeDialog($('#calDlg')); save();
  }
};

// v2.148: 날짜에 드래그해 배정한 업무는 원본(state.fixed / state.flexible)과
// 날짜별 일정(state.events)을 별도로 보관합니다. 배정 취소는 원본을 삭제하지 않습니다.
function isPlacedTaskEvent(e){
  return !!e && (e.repeat||'none')==='none' && !!(manualPlacementSourceId(e)||e.flexibleId);
}
function placedTasksForSource(kind,id){
  if(!id || !['fixed','flexible'].includes(kind))return [];
  return state.events.filter(e=>isPlacedTaskEvent(e)&&String(kind==='fixed'?manualPlacementSourceId(e):e.flexibleId||'')===String(id))
    .sort((a,b)=>String(b.date||'').localeCompare(String(a.date||'')) || String(a.id).localeCompare(String(b.id)));
}
function cancelPlacedTaskAssignment(eventId){
  const ev=state.events.find(e=>String(e.id)===String(eventId));
  if(!isPlacedTaskEvent(ev)){
    alert('이 일정은 드래그해서 배정한 업무가 아니거나 이미 배정이 취소되었어요.');
    return false;
  }
  const sourceKind=manualPlacementSourceId(ev)?'fixed':'flexible', sourceId=manualPlacementSourceId(ev)||ev.flexibleId;
  const source=(sourceKind==='fixed'?state.fixed:state.flexible||[]).find(x=>String(x.id)===String(sourceId));
  const done=isDone({...ev,_occurrenceStart:ev.date});
  const progress=(ev.checklistDoneByDate&&Object.values(ev.checklistDoneByDate).some(a=>Array.isArray(a)&&a.length))||done;
  const promptText=`${ev.date}에 배정한 ‘${ev.title}’ 업무를 취소할까요?\n\n${source?'왼쪽의 원본 업무는 그대로 유지됩니다.':'원본 업무가 이미 삭제되어 날짜 배정만 제거됩니다.'}${progress?'\n주의: 이 날짜에 체크한 완료·체크리스트 기록도 함께 제거됩니다.':''}`;
  if(!confirm(promptText))return false;
  // 최근 삭제 내역에서 복구할 수 있도록 배정 일정 사본만 기록합니다.
  trashLog('event',ev,ev.title,ev.date,'날짜 배정 취소 · 업무 원본 유지');
  deleteEventAndUnlink(ev.id,{record:false});
  // 해당 일정에 관한 이전 날짜의 업무 이동 참조도 정리합니다.
  for(const note of Object.values(state.workMemos||{})){
    if(!note||typeof note!=='object')continue;
    if(Array.isArray(note.imports)) note.imports=note.imports.filter(x=>!String(x?.key||'').startsWith(`ev|${ev.id}|`));
    if(Array.isArray(note.movedOut)) note.movedOut=note.movedOut.filter(x=>String(x?.eventId||'')!==String(ev.id));
  }
  save();
  return true;
}
function renderPlacedTaskAssignments(kind,id){
  const box=$(kind==='fixed'?'#fixedAssignments':'#flexibleAssignments');
  if(!box)return;
  const placed=placedTasksForSource(kind,id);
  box.hidden=!id;
  if(!id){box.innerHTML='';return;}
  box.innerHTML=`<div class="assignmentPanelTitle">배정된 날짜 <b>${placed.length}건</b></div>
    ${placed.length?`<div class="assignmentRows">${placed.map(e=>{
      const status=isDone({...e,_occurrenceStart:e.date})?'완료':isSkipped({...e,_occurrenceStart:e.date})?'안 함':'미완료';
      const isFixed=kind==='fixed';
      const assignmentMonth=isFixed?manualPlacementMonth(e):'';
      const dateInfo=isFixed?` · ${esc(assignmentMonth)} 배치`:'';
      const mergedInto=e.mergedIntoId?state.events.find(x=>String(x.id)===String(e.mergedIntoId)):null;
      const actualDate=mergedInto?.date||e.date;
      const mergedNote=mergedInto?` · ${actualDate}에 합쳐 처리${e.mergedCompletedOn?' · 완료':''}`:'';
      return `<div class="assignmentRow"><div><b>${esc(actualDate)}</b><small>${esc(e.title)} · ${status}${dateInfo}${esc(mergedNote)}</small>${isFixed?`<label class="assignmentMonthControl">배치 기준월 <input type="month" data-fixed-placement-month="${esc(e.id)}" value="${esc(assignmentMonth)}" title="이월 전 처음 배정한 달을 지정합니다. 변경해도 일정 날짜는 바뀌지 않습니다."></label>`:''}</div>${mergedInto?'<span class="manualMergeArchived">합쳐 처리 이력</span>':`<button type="button" data-unassign-source-event="${esc(e.id)}" title="원본 업무는 남기고 이 날짜의 배정만 취소">배정 취소</button>`}</div>`;
    }).join('')}</div>`:'<small class="hint">날짜에 배정된 업무가 없습니다.</small>'}
    <small class="hint">배정 취소는 해당 날짜의 일정만 제거하고, 원본 업무는 왼쪽 목록에 남겨둡니다.</small>`;
  if(kind==='fixed')box.querySelectorAll('[data-fixed-placement-month]').forEach(input=>input.addEventListener('change',()=>{
    const e=state.events.find(x=>String(x.id)===String(input.dataset.fixedPlacementMonth));
    if(!e||!/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/.test(input.value))return;
    e.fixedPlacementMonth=input.value;
    save();
    renderPlacedTaskAssignments(kind,id);
  }));
  box.querySelectorAll('[data-unassign-source-event]').forEach(btn=>btn.onclick=()=>{
    if(cancelPlacedTaskAssignment(btn.dataset.unassignSourceEvent))renderPlacedTaskAssignments(kind,id);
  });
}
$('#unassignEvent').onclick=()=>{
  const id=$('#eid').value;
  if(!id)return;
  if(cancelPlacedTaskAssignment(id)){
    activeEventOccurrence=null;
    closeDialog($('#eventDlg'));
  }
};

function openFixed(id){
  const f=state.fixed.find(x=>x.id===id);
  $('#fixedTitle').textContent=f?'날짜 지정 배치 업무 수정':'날짜 지정 배치 업무 추가';
  $('#fid').value=f?.id||''; $('#fname').value=f?.name||''; $('#fimportant').checked=!!f?.important; $('#fcal').value=f?.calId||cals()[0]?.id||'';
  setDurationInputs(f?.hours??1,'f'); $('#fnoDuration').checked=!!f?.noDuration; updateDurationUI('f'); $('#fmemo').value=f?.memo||''; $('#fchecklistText').value=(f?.checklist||[]).map(x=>x.text).join('\n');   $('#deleteFixed').style.visibility=f?'visible':'hidden'; renderPlacedTaskAssignments('fixed',f?.id||''); openDialog($('#fixedDlg'));
}
$('#fixedForm').onsubmit=e=>{
  e.preventDefault(); const id=$('#fid').value, old=state.fixed.find(x=>x.id===id), obj={id:id||uid(),name:$('#fname').value.trim(),important:$('#fimportant').checked,calId:$('#fcal').value,hours:getDurationInputs('f'),noDuration:$('#fnoDuration').checked,memo:$('#fmemo').value,checklist:checklistFromText($('#fchecklistText').value,old?.checklist||[])};
  const isNew=!id;
  if(id) state.fixed[state.fixed.findIndex(x=>x.id===id)]=obj; else state.fixed.push(obj); closeDialog($('#fixedDlg')); save();
  showQuickEditAfterSave('fixed', obj.id, {isNew});
};
$('#fnoDuration').onchange=()=>updateDurationUI('f');
$('#cancelFixed').onclick=()=>closeDialog($('#fixedDlg'));
$('#deleteFixed').onclick=()=>{ const id=$('#fid').value; if(id&&confirm('이 고정업무를 삭제할까요?')){const f=state.fixed.find(x=>x.id===id);if(f)trashLog('fixed',f,f.name);state.fixed=state.fixed.filter(x=>x.id!==id);closeDialog($('#fixedDlg'));save();} };

function openFlexible(id){
  const f=(state.flexible||[]).find(x=>x.id===id);
  $('#flexibleTitle').textContent=f?'시간날때 업무 수정':'시간날때 업무 추가';
  $('#flexid').value=f?.id||''; $('#flexname').value=f?.name||''; $('#fleximportant').checked=!!f?.important; $('#flexcal').value=f?.calId||cals()[0]?.id||'';
  setDurationInputs(f?.hours??1,'flex'); $('#flexnoDuration').checked=!!f?.noDuration; updateDurationUI('flex'); $('#flexmemo').value=f?.memo||''; $('#flexchecklistText').value=(f?.checklist||[]).map(x=>x.text).join('\n');
    $('#deleteFlexible').style.visibility=f?'visible':'hidden'; renderPlacedTaskAssignments('flexible',f?.id||''); openDialog($('#flexibleDlg'));
}
$('#flexibleForm').onsubmit=e=>{
  e.preventDefault(); const id=$('#flexid').value;
  const old=state.flexible.find(x=>x.id===id);
  const obj={id:id||uid(),name:$('#flexname').value.trim(),important:$('#fleximportant').checked,calId:$('#flexcal').value,hours:getDurationInputs('flex'),noDuration:$('#flexnoDuration').checked,memo:$('#flexmemo').value,checklist:checklistFromText($('#flexchecklistText').value,old?.checklist||[])};
  if(!obj.name) return;
  state.flexible=Array.isArray(state.flexible)?state.flexible:[];
  const isNew=!id;
  if(id) state.flexible[state.flexible.findIndex(x=>x.id===id)]=obj; else state.flexible.push(obj);
  closeDialog($('#flexibleDlg')); save();
  showQuickEditAfterSave('flexible', obj.id, {isNew});
};
$('#flexnoDuration').onchange=()=>updateDurationUI('flex');
$('#cancelFlexible').onclick=()=>closeDialog($('#flexibleDlg'));
$('#deleteFlexible').onclick=()=>{
  const id=$('#flexid').value; if(!id) return;
  if(confirm('이 시간날때 업무를 삭제할까요? 이미 달력에 배치된 일정과 완료기록은 그대로 남습니다.')){
    const f=(state.flexible||[]).find(x=>x.id===id);if(f)trashLog('flexible',f,f.name);state.flexible=(state.flexible||[]).filter(x=>x.id!==id); closeDialog($('#flexibleDlg')); save();
  }
};

function openDiary(date){
  $('#diaryDate').value=date; $('#diaryTitle').textContent=`다이어리 · ${date}`; $('#diaryText').value=state.diary[date]?.text||'';
  $('#deleteDiary').style.visibility=state.diary[date]?.text?'visible':'hidden'; openDialog($('#diaryDlg'));
}
$('#diaryForm').onsubmit=e=>{ e.preventDefault(); const date=$('#diaryDate').value,text=$('#diaryText').value.trim(),hadEntry=!!state.diary[date]; if(text) state.diary[date]={text,updatedAt:new Date().toISOString()}; else if(state.diary[date]){trashLog('diary',{date,value:structuredClone(state.diary[date])},'다이어리',date);delete state.diary[date];} closeDialog($('#diaryDlg')); save(); if(text) showQuickEditAfterSave('diary', date, {date, isNew:!hadEntry}); };
$('#cancelDiary').onclick=()=>closeDialog($('#diaryDlg'));
$('#deleteDiary').onclick=()=>{ const date=$('#diaryDate').value; if(state.diary[date]&&confirm('이 날짜의 다이어리를 삭제할까요?')){trashLog('diary',{date,value:structuredClone(state.diary[date])},'다이어리',date);delete state.diary[date];closeDialog($('#diaryDlg'));save();} };

// v2.109: 검색은 반복 일정의 원본이 아닌 실제 날짜별 발생 회차를 조회한다.
// 달력 생성과 동일한 generateOccurrenceStarts/isDone/excludedDates 기준 사용.
const SEARCH_MAX_CANDIDATES=4000;
const SEARCH_DISPLAY_LIMIT=250;
// '웨딩 꿀팁 공유'와 '웨딩꿀팁공유'처럼 띄어쓰기 차이가 있어도 찾는다.
function normalizeSearchText(value){return String(value??'').toLocaleLowerCase().replace(/[\s·._\-()\[\]{}]+/g,'');}
function initSearchDates(){
  const start=$('#searchFrom'), end=$('#searchTo');
  if(start && !start.value) start.value=ds(add(new Date(),-365));
  if(end && !end.value) end.value=ds(add(new Date(),730));
}
function updateSearchPeriodUI(){
  const custom=$('#searchPeriodMode')?.value==='custom';
  const fields=$('#searchDateFields');
  if(fields)fields.hidden=!custom;
  if(custom)initSearchDates();
}
// 전체 기간: 저장된 단일/완료 일정은 기간 제한 없이 검색.
// 종료일이 없는 반복 일정은 무한히 생성될 수 있으므로 미래 10년까지의 회차 조회.
function searchRepeatHorizon(){
  const now=new Date();
  return ds(new Date(now.getFullYear()+10,now.getMonth(),now.getDate()));
}
function collectSearchResults(query, status, from, to){
  const q=normalizeSearchText(query);
  const matches=[], active=['all','done','pending'].includes(status)?status:'all';
  const custom=!!(from||to);
  if(!q || (custom && (!from || !to || from>to))) return {results:[],limited:false};
  let limited=false;
  const today=ds(new Date());
  for(const e of state.events){
    const hay=[e.title,e.memo,e.place,calendarPath(e.calId),...checklistItems(e).map(x=>x.text),...Object.values(e.prepDailyNotes||{}),...(e.prepTasks||[]).map(x=>x.text)].join(' ');
    const normalizedHay=normalizeSearchText(hay);
    if(!normalizedHay.includes(q)) continue;
    const span=Math.max(0,diffDays(e.date,e.endDate||e.date));
    const earliest=custom?ds(add(parse(from),-span)):e.date;
    const repeat=(e.repeat||'none')!=='none';
    // 전체 검색에서는 모든 단일 일정을 조회하고, 반복은 유한한 조회 범위에서 생성한다.
    // 명시적인 반복 종료일이 있으면 그 날짜까지, 종료일이 없으면 미래 10년까지.
    const rule=repeat?normalizedRule(e):null;
    const naturalEnd=repeat && rule.endType==='date' && rule.until?rule.until:'';
    const eventTo=custom?to:(repeat?(naturalEnd||searchRepeatHorizon()):e.date);
    const starts=generateOccurrenceStarts(e,earliest,eventTo);
    for(const d of starts){
      const occ=ds(d);
      if((custom && (occ<from || occ>to)) || (e.excludedDates||[]).includes(occ)) continue;
      const occurrenceView={...e,_occurrenceStart:occ};
      const done=isDone(occurrenceView),skipped=isSkipped(occurrenceView);
      if(active==='done' && !done || active==='pending' && (done||skipped)) continue;
      const dateEnd=span?ds(add(d,span)):'';
      matches.push({type:'event',id:e.id,occ,date:occ,done,skipped,title:e.title,calendar:calendarPath(e.calId),
        meta:`${repeat?'반복 일정 · ':''}${dateEnd?`~ ${dateEnd} · `:''}${calendarPath(e.calId)}`});
      if(matches.length>=SEARCH_MAX_CANDIDATES){limited=true;break;}
    }
    if(limited) break;
  }
  // 날짜가 없는 템플릿 및 다이어리는 완료 상태 필터를 적용하지 않는다.
  if(active==='all' && !limited){
    for(const f of state.fixed){
      const hay=[f.name,f.memo,calendarPath(f.calId),...(f.checklist||[]).map(x=>x.text)].join(' ');
      if(normalizeSearchText(hay).includes(q)) matches.push({type:'fixed',id:f.id,title:f.name,meta:`날짜 지정 배치 · ${calendarPath(f.calId)}`});
    }
    for(const f of (state.flexible||[])){
      const hay=[f.name,f.memo,calendarPath(f.calId),...(f.checklist||[]).map(x=>x.text)].join(' ');
      if(normalizeSearchText(hay).includes(q)) matches.push({type:'flexible',id:f.id,title:f.name,meta:`시간날때 업무 · ${calendarPath(f.calId)}`});
    }
    for(const [date,d] of Object.entries(state.diary||{})){
      if(custom && (date<from || date>to)) continue;
      if(normalizeSearchText(d.text||'').includes(q))matches.push({type:'diary',id:date,date,title:`다이어리 ${date}`,meta:String(d.text||'').slice(0,60)});
    }
  }
  // 다가오는 일정부터, 그 다음 최근 과거, 날짜 미지정 자료 순으로 보여준다.
  const score=r=>r.date?(r.date>=today?0:1):2;
  matches.sort((a,b)=>{
    const aScore=score(a),bScore=score(b);
    if(aScore!==bScore) return aScore-bScore;
    if(aScore===0)return a.date.localeCompare(b.date)||a.title.localeCompare(b.title,'ko');
    if(aScore===1)return b.date.localeCompare(a.date)||a.title.localeCompare(b.title,'ko');
    return a.title.localeCompare(b.title,'ko');
  });
  return {results:matches,limited};
}
function jumpToSearchResult(result){
  if(!result?.date)return;
  closeDialog($('#searchDlg'));
  cursor=parse(result.date);
  mobileSelectedDate=result.date;
  view='day';lastScheduleView='day';
  calendarFocusIds.clear();
  render();
  const item=[...document.querySelectorAll('#main .item')]
    .find(x=>x.dataset.eid===result.id && x.dataset.occurrence===(result.occ||result.date));
  if(item){
    item.classList.add('searchJumpHighlight');
    item.scrollIntoView({block:'center',behavior:'auto'});
  }else if(result.type==='event'){
    // 검색한 캘린더가 숨겨졌더라도 해당 일정은 날짜 화면에서 확인할 수 있게 한다.
    const ev=state.events.find(x=>x.id===result.id);
    if(ev){
      const board=$('#main .dayResizableBoard');
      if(board){
        const panel=document.createElement('div');
        panel.className='searchJumpHiddenEvent';
        panel.innerHTML=`<b>검색한 일정 · 숨김 캘린더</b>${eventItemHtml({...ev,_occurrenceStart:result.occ||result.date,_renderDate:result.date})}`;
        board.prepend(panel);bindItems();
        panel.querySelector('.item')?.classList.add('searchJumpHighlight');
        panel.scrollIntoView({block:'center',behavior:'auto'});
      }
    }
  }
}
function renderSearch(){
  const container=$('#searchResults'), count=$('#searchCount');
  const q=$('#searchInput').value.trim();
  if(!q){container.innerHTML='<div class="empty">검색어를 입력하세요.</div>';if(count)count.textContent='';return;}
  const custom=$('#searchPeriodMode').value==='custom';
  const from=custom?$('#searchFrom').value:'',to=custom?$('#searchTo').value:'';
  if(custom && (!from || !to || from>to)){container.innerHTML='<div class="empty">검색 기간을 확인해 주세요. 시작일은 종료일보다 늦을 수 없어요.</div>';if(count)count.textContent='';return;}
  const status=$('#searchStatus').value;
  const {results,limited}=collectSearchResults(q.toLocaleLowerCase(),status,from,to);
  if(count)count.textContent=`검색 결과 ${results.length}건${limited?' 이상':''} · ${Math.min(SEARCH_DISPLAY_LIMIT,results.length)}건 표시${limited?' · 기간을 좁혀 주세요':''}`;
  container.innerHTML=results.slice(0,SEARCH_DISPLAY_LIMIT).map((r,i)=>{
    if(r.type==='event'){
      return `<div class="searchResult searchResultOccurrence">
        <div class="searchResultInfo"><b>${esc(r.title)}</b><small>${esc(r.meta)}</small></div>
        <span class="searchResultStatus ${r.skipped?'isSkipped':r.done?'isDone':'isPending'}">${r.skipped?'안 함':r.done?'완료':'미완료'}</span>
        <button type="button" class="searchDateJump" data-search-idx="${i}" title="${esc(r.date)} 날짜로 이동">${esc(r.date)} <span>이동</span></button>
        <button type="button" class="searchEdit" data-search-idx="${i}" title="${esc(r.date)} 회차 수정">수정</button>
      </div>`;
    }
    return `<div class="searchResult searchResultOther"><div class="searchResultInfo"><b>${esc(r.title)}</b><small>${esc(r.meta)}</small></div><button type="button" class="searchEdit" data-search-idx="${i}">열기</button></div>`;
  }).join('')||'<div class="empty">검색 결과가 없습니다.</div>';
  container.querySelectorAll('.searchDateJump').forEach(btn=>btn.onclick=()=>jumpToSearchResult(results[Number(btn.dataset.searchIdx)]));
  container.querySelectorAll('.searchEdit').forEach(btn=>btn.onclick=()=>{
    const r=results[Number(btn.dataset.searchIdx)];if(!r)return;
    closeDialog($('#searchDlg'));
    if(r.type==='event')openEvent(r.occ||r.date,r.id);
    else if(r.type==='fixed')openFixed(r.id);
    else if(r.type==='flexible')openFlexible(r.id);
    else openDiary(r.id);
  });
}
$('#searchBtn').onclick=()=>{ $('#searchInput').value='';$('#searchStatus').value='all';$('#searchPeriodMode').value='all';updateSearchPeriodUI();$('#searchResults').innerHTML='<div class="empty">검색어를 입력하세요.</div>';$('#searchCount').textContent='';openDialog($('#searchDlg'));setTimeout(()=>$('#searchInput').focus(),50);};
$('#searchInput').oninput=renderSearch;
['searchStatus','searchFrom','searchTo'].forEach(id=>{const el=$(`#${id}`);if(el)el.onchange=renderSearch;});
$('#searchPeriodMode').onchange=()=>{updateSearchPeriodUI();renderSearch();};
$('#closeSearch').onclick=()=>closeDialog($('#searchDlg'));$('#searchForm').onsubmit=e=>e.preventDefault();

function setFixedAddMenu(open){
  const menu=$('#fixedAddMenu'), btn=$('#addFixed'); if(!menu||!btn) return;
  const show=typeof open==='boolean'?open:menu.classList.contains('hidden');
  menu.classList.toggle('hidden',!show); btn.setAttribute('aria-expanded',show?'true':'false');
}
$('#checkAllCals').onclick=()=>{ state.settings.hiddenCalendars=[]; save(); };
$('#uncheckAllCals').onclick=()=>{ state.settings.hiddenCalendars=state.calendars.map(c=>c.id); save(); };
$('#addCal').onclick=()=>openCal();
$('#addFixed').onclick=e=>{ e.stopPropagation(); setFixedAddMenu(); };
$('#addRecurringFixed').onclick=e=>{ e.stopPropagation(); setFixedAddMenu(false); openEvent(ds(cursor),null,{preset:'autoRecurring'}); };
$('#addManualFixed').onclick=e=>{ e.stopPropagation(); setFixedAddMenu(false); openFixed(); };
$('#fixedAddMenu').onclick=e=>e.stopPropagation();
document.addEventListener('click',e=>{ if(!e.target.closest('.fixedAddWrap')) setFixedAddMenu(false); });
document.addEventListener('keydown',e=>{ if(e.key==='Escape' && !anyModalDialogOpen() && !$('#fixedAddMenu').classList.contains('hidden')) setFixedAddMenu(false); });
$('#addFlexible').onclick=()=>openFlexible();
$('#toggleFlexible').onclick=()=>{ state.settings.fixedPanelsCollapsed=state.settings.fixedPanelsCollapsed||{}; state.settings.fixedPanelsCollapsed.flexible=!state.settings.fixedPanelsCollapsed.flexible; save(); };
$('#addPayment').onclick=()=>openEvent(ds(cursor),null,{preset:'payment'});
$('#togglePayment').onclick=()=>{ state.settings.fixedPanelsCollapsed=state.settings.fixedPanelsCollapsed||{}; state.settings.fixedPanelsCollapsed.payment=!state.settings.fixedPanelsCollapsed.payment; save(); };
$('#prev').onclick=()=>{ const step=view==='week'?7:view==='2week'?14:view==='3week'?21:view==='4week'?28:1; cursor=(view==='month'||view==='diary')?new Date(cursor.getFullYear(),cursor.getMonth()-1,1):add(cursor,-step); mobileSelectedDate=''; render(); };
$('#next').onclick=()=>{ const step=view==='week'?7:view==='2week'?14:view==='3week'?21:view==='4week'?28:1; cursor=(view==='month'||view==='diary')?new Date(cursor.getFullYear(),cursor.getMonth()+1,1):add(cursor,step); mobileSelectedDate=''; render(); };
$('#today').onclick=()=>{cursor=new Date();mobileSelectedDate=ds(new Date());render();};

function renderHeaderGoals(){
  const goals=normalizeHeaderGoals(state.settings?.headerGoals);
  const colors=normalizeHeaderGoalColors(state.settings?.headerGoalColors,goals.length);
  const el=$('#headerGoals'), text=$('#headerGoalsHighlight');
  if(!el||!text)return;
  const hasGoals=goals.length>0;
  if(hasGoals){
    const fragment=document.createDocumentFragment();
    goals.forEach((goal,i)=>{
      // An outer row controls alignment. The actual highlighter is inline text,
      // so even a long goal wrapping onto a second line has no full-width stripe.
      const row=document.createElement('span');
      row.className='headerGoalRow';
      const line=document.createElement('span');
      line.className='headerGoalLine';
      line.style.setProperty('--goal-ink',HEADER_GOAL_PALETTE[colors[i]].hex);
      line.textContent=goal;
      row.appendChild(line);
      fragment.appendChild(row);
    });
    text.replaceChildren(fragment);
  }else text.textContent='＋ 목표 입력';
  el.classList.toggle('isEmpty',!hasGoals);
  el.title=hasGoals?goals.join('\n')+'\n클릭해서 목표 수정':'클릭해서 목표 입력';
  document.body.classList.toggle('hasHeaderGoals',hasGoals);
  requestAnimationFrame(syncHeaderGoalsHeight);
}

let headerGoalDraft=[];
function goalEditorRefresh(){
  const container=$('#headerGoalsList');
  if(!container)return;
  const fragment=document.createDocumentFragment();
  headerGoalDraft.forEach((goal,index)=>{
    const row=document.createElement('div');
    row.className='headerGoalEditRow';
    const head=document.createElement('div');
    head.className='headerGoalEditHead';
    const label=document.createElement('label');
    label.className='headerGoalEditLabel';
    label.htmlFor=`headerGoalEdit${index}`;
    label.textContent=`목표 ${index+1}`;
    const remove=document.createElement('button');
    remove.type='button';
    remove.className='headerGoalDelete';
    remove.textContent='×';
    remove.title=`목표 ${index+1} 삭제`;
    remove.setAttribute('aria-label',`목표 ${index+1} 삭제`);
    remove.addEventListener('click',()=>{
      headerGoalDraft.splice(index,1);
      if(!headerGoalDraft.length)headerGoalDraft.push({text:'',color:'yellow'});
      goalEditorRefresh();
      const next=Math.min(index,headerGoalDraft.length-1);
      document.getElementById(`headerGoalEdit${next}`)?.focus();
    });
    head.append(label,remove);
    const input=document.createElement('input');
    input.id=`headerGoalEdit${index}`;
    input.type='text';
    input.className='headerGoalEditInput';
    input.maxLength=120;
    input.value=goal.text;
    input.placeholder='목표를 입력해 주세요';
    const preview=document.createElement('span');
    preview.className='headerGoalEditPreview';
    const previewLine=document.createElement('span');
    previewLine.className='headerGoalLine';
    previewLine.style.setProperty('--goal-ink',HEADER_GOAL_PALETTE[goal.color].hex);
    previewLine.textContent=goal.text||'형광펜 미리보기';
    preview.appendChild(previewLine);
    input.addEventListener('input',()=>{
      goal.text=input.value;
      previewLine.textContent=goal.text||'형광펜 미리보기';
    });
    input.addEventListener('keydown',e=>{
      if(e.key==='Enter'&&!e.isComposing){
        e.preventDefault();
        if(headerGoalDraft.length<10){
          headerGoalDraft.splice(index+1,0,{text:'',color:goal.color});
          goalEditorRefresh();
          document.getElementById(`headerGoalEdit${index+1}`)?.focus();
        }else document.getElementById(`headerGoalEdit${Math.min(index+1,9)}`)?.focus();
      }
    });
    const swatches=document.createElement('div');
    swatches.className='headerGoalColorOptions';
    swatches.setAttribute('role','group');
    swatches.setAttribute('aria-label',`목표 ${index+1} 형광펜 색상`);
    HEADER_GOAL_COLOR_OPTIONS.forEach(color=>{
      const btn=document.createElement('button');
      btn.type='button';
      btn.className='headerGoalColorBtn'+(goal.color===color.key?' selected':'');
      btn.style.setProperty('--swatch-color',color.hex);
      btn.title=color.label;
      btn.setAttribute('aria-label',`${color.label} 형광펜`);
      btn.setAttribute('aria-pressed',goal.color===color.key?'true':'false');
      const swatch=document.createElement('span');
      swatch.className='headerGoalSwatch';
      const mark=document.createElement('span');
      mark.className='headerGoalSwatchMark';
      mark.textContent=goal.color===color.key?'✓':'';
      swatch.appendChild(mark);
      const name=document.createElement('span');
      name.textContent=color.label;
      btn.append(swatch,name);
      btn.addEventListener('click',()=>{
        goal.color=color.key;
        for(const other of swatches.children){
          const chosen=other===btn;
          other.classList.toggle('selected',chosen);
          other.setAttribute('aria-pressed',chosen?'true':'false');
          other.querySelector('.headerGoalSwatchMark').textContent=chosen?'✓':'';
        }
        previewLine.style.setProperty('--goal-ink',color.hex);
      });
      swatches.appendChild(btn);
    });
    row.append(head,input,swatches,preview);
    fragment.appendChild(row);
  });
  container.replaceChildren(fragment);
  const add=$('#headerGoalsAdd');
  if(add){add.disabled=headerGoalDraft.length>=10;add.textContent=headerGoalDraft.length>=10?'최대 10개까지 등록 가능':'＋ 목표 추가';}
}
function openHeaderGoalsEditor(){
  const goals=normalizeHeaderGoals(state.settings?.headerGoals);
  const colors=normalizeHeaderGoalColors(state.settings?.headerGoalColors,goals.length);
  headerGoalDraft=goals.map((text,i)=>({text,color:colors[i]}));
  if(!headerGoalDraft.length)headerGoalDraft=[{text:'',color:'yellow'}];
  goalEditorRefresh();
  openDialog($('#headerGoalsDlg'));
  $('#headerGoalEdit0')?.focus();
}
$('#headerGoals').onclick=openHeaderGoalsEditor;
$('#editHeaderGoalsSettings').onclick=()=>{closeDialog($('#settingsDlg'));openHeaderGoalsEditor();};
$('#headerGoalsCancel').onclick=()=>closeDialog($('#headerGoalsDlg'));
$('#headerGoalsAdd').onclick=()=>{
  if(headerGoalDraft.length>=10)return;
  headerGoalDraft.push({text:'',color:'yellow'});
  goalEditorRefresh();
  document.getElementById(`headerGoalEdit${headerGoalDraft.length-1}`)?.focus();
};
$('#headerGoalsClear').onclick=()=>{
  headerGoalDraft=[{text:'',color:'yellow'}];
  goalEditorRefresh();
  $('#headerGoalEdit0')?.focus();
};
$('#headerGoalsForm').onsubmit=e=>{
  e.preventDefault();
  const lines=headerGoalDraft.map(g=>({text:String(g.text||'').replace(/\s+/g,' ').trim().slice(0,120),color:g.color})).filter(g=>g.text).slice(0,10);
  const goals=lines.map(g=>g.text);
  const colors=lines.map(g=>HEADER_GOAL_PALETTE[g.color]?g.color:'yellow');
  const prevGoals=normalizeHeaderGoals(state.settings?.headerGoals);
  const prevColors=normalizeHeaderGoalColors(state.settings?.headerGoalColors,prevGoals.length);
  closeDialog($('#headerGoalsDlg'));
  if(JSON.stringify(goals)===JSON.stringify(prevGoals)&&JSON.stringify(colors)===JSON.stringify(prevColors))return;
  state.settings.headerGoals=goals;
  state.settings.headerGoalColors=colors;
  save(); // Keep original revision-checked Firebase synchronization untouched.
};


// v2.166: the date, view and work controls are a permanent DOM group.
// CSS alone changes its layout; resize never reparents controls or loses focus.
function syncHeaderGoalsHeight(){
  const header=document.querySelector('body > header.calendarHeader');
  if(!header || document.body.classList.contains('todayWorkPopup'))return;
  const height=Math.ceil(header.getBoundingClientRect().height);
  if(Number.isFinite(height) && height>0){
    const value=height+'px';
    if(document.body.style.getPropertyValue('--header-h')!==value)
      document.body.style.setProperty('--header-h',value,'important');
  }
}
if(typeof ResizeObserver!=='undefined'){
  new ResizeObserver(syncHeaderGoalsHeight).observe(document.querySelector('body > header.calendarHeader'));
}
window.addEventListener('resize',()=>requestAnimationFrame(syncHeaderGoalsHeight),{passive:true});
requestAnimationFrame(syncHeaderGoalsHeight);
$('#jumpDate').onchange=e=>{ if(e.target.value){cursor=parse(e.target.value);render();} };
$('#jumpDateBtn')?.addEventListener('click',()=>{ const input=$('#jumpDate'); if(!input) return; input.value=ds(cursor||new Date()); if(typeof input.showPicker==='function') input.showPicker(); else input.click(); });
$('#diaryMainShortcut').onclick=()=>{ if(view==='diary'){ view=lastScheduleView||'week'; } else { lastScheduleView=view; view='diary'; } render(); };
const VIEW_LABELS={week:'주','2week':'2주','3week':'3주','4week':'4주',month:'월',day:'일',list:'목록',diary:'다이어리'};
const MULTI_WEEK_VIEWS=['2week','3week','4week'];
let selectedMultiWeekView='2week';
function syncMultiWeekViewButton(){
  if(MULTI_WEEK_VIEWS.includes(view)) selectedMultiWeekView=view;
  const button=$('#multiWeekViewBtn');
  if(!button)return;
  button.dataset.view=selectedMultiWeekView;
  button.textContent=selectedMultiWeekView[0];
  // Keep the two unselected week counts available, including 2 after choosing 3 or 4.
  const alternatives=MULTI_WEEK_VIEWS.filter(v=>v!==selectedMultiWeekView);
  $$('#currentViewMenu [data-view]').forEach((item,i)=>{
    const target=alternatives[i];
    if(!target)return;
    item.dataset.view=target;
    item.textContent=target[0];
    item.title=VIEW_LABELS[target]+' 보기';
    item.setAttribute('aria-label',item.title);
  });
}
function setCurrentViewButtonLabel(){
  syncMultiWeekViewButton();
  $$('.primaryViewButtons [data-view]').forEach(btn=>{
    const target=btn.dataset.view;
    btn.classList.toggle('on',target===view);
    if(target==='week'||target==='day'){
      btn.title=`${VIEW_LABELS[target]} 보기 · 더블클릭: 구역 높이 자동맞춤 · 오른쪽 클릭: 다른 주수 선택`;
    }else{
      btn.title=`${VIEW_LABELS[target]} 보기 · 오른쪽 클릭: 다른 주수 선택`;
    }
    btn.setAttribute('aria-label',btn.title);
  });
  $$('#currentViewMenu [data-view]').forEach(btn=>btn.classList.toggle('on',btn.dataset.view===view));
  $('#extraViewMenuToggle')?.classList.remove('on');
}
function setCurrentViewMenu(open,anchor=null){
  const menu=$('#currentViewMenu'), wrap=$('#currentViewWrap');
  if(!menu||!wrap) return;
  menu.classList.toggle('hidden',!open);
  wrap.setAttribute('aria-expanded', open?'true':'false');
  $('#extraViewMenuToggle')?.setAttribute('aria-expanded',String(open));
  if(open && anchor){
    const wr=wrap.getBoundingClientRect(), ar=anchor.getBoundingClientRect();
    const center=(ar.left+ar.right)/2-wr.left;
    menu.style.setProperty('--view-menu-anchor',`${Math.max(18,Math.min(wr.width-18,center))}px`);
  }
}
function toggleCurrentViewMenu(force,anchor=null){
  const menu=$('#currentViewMenu'); if(!menu) return;
  const open=(typeof force==='boolean')?force:menu.classList.contains('hidden');
  setCurrentViewMenu(open,anchor);
}
function activateViewButton(next){
  setCurrentViewMenu(false);
  if(next==='week'){
    if(view==='week'){
      // v2.204: '주' 한 번 더 → 통합 보기(순서 변경 포함), 다시 한 번 → 주 기본화면(분류 보기)
      state.settings.unifiedCalendar=!isUnifiedCalendarView();
      state.settings.weekViewMode='detailed';
      lastScheduleView='week';
      save();
      return;
    }
    // 일·월·다른 보기에서 주로 들어올 때는 항상 주 기본화면(분류 보기)으로
    state.settings.unifiedCalendar=false;
    state.settings.weekViewMode='detailed';
    view='week'; lastScheduleView='week';
    save();
    return;
  }
  const wasUnified=!!state.settings.unifiedCalendar;
  view=next; if(view!=='diary') lastScheduleView=view;
  if(wasUnified){ state.settings.unifiedCalendar=false; save(); return; }
  render();
}
function autoFitFromViewButton(next){
  if(isUnifiedCalendarView()){
    if(next==='day'||next==='week'){view=next;lastScheduleView=next;render();}
    return;
  }
  if(isMobileSchedule()) return;
  if(next==='week'){
    if(view!=='week' || state.settings.weekViewMode==='compact'){
      view='week'; state.settings.weekViewMode='detailed'; lastScheduleView='week';
      render();
      runScheduleAutoFitAfterLayout();
    }else{
      fitAllScheduleLaneHeights();
      setTimeout(()=>fitAllScheduleLaneHeights(),90);
      setTimeout(()=>fitAllScheduleLaneHeights(),220);
    }
    return;
  }
  if(next==='day'){
    if(view!=='day'){
      view='day'; lastScheduleView='day'; render();
      requestAnimationFrame(()=>requestAnimationFrame(()=>{ fitAllDayLaneHeights(); setTimeout(()=>fitAllDayLaneHeights(),80); }));
    }else{
      fitAllDayLaneHeights();
      setTimeout(()=>fitAllDayLaneHeights(),80);
    }
  }
}
$$('.primaryViewButtons [data-view]').forEach(b=>{
  const next=b.dataset.view;
  b.addEventListener('contextmenu',e=>{ e.preventDefault(); e.stopPropagation(); toggleCurrentViewMenu(undefined,b); });
  if(next==='week'||next==='day'){
    b.onclick=e=>{
      e.preventDefault();
      if(isMobileSchedule()){ activateViewButton(next); return; }
      if(e.detail>1) return;
      clearTimeout(b.__singleViewTimer);
      b.__singleViewTimer=setTimeout(()=>{ b.__singleViewTimer=null; activateViewButton(next); },460);
    };
    b.ondblclick=e=>{
      e.preventDefault(); e.stopPropagation();
      clearTimeout(b.__singleViewTimer); b.__singleViewTimer=null;
      autoFitFromViewButton(next);
    };
  }else{
    b.onclick=e=>{ e.preventDefault(); activateViewButton(b.dataset.view); };
  }
});
$('#extraViewMenuToggle')?.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();toggleCurrentViewMenu(undefined,e.currentTarget);e.currentTarget.setAttribute('aria-expanded',String(!$('#currentViewMenu')?.classList.contains('hidden')));});
$('#currentViewWrap')?.addEventListener('contextmenu',e=>{
  if(e.target.closest('.primaryViewBtn')) return;
  e.preventDefault();
  toggleCurrentViewMenu(undefined,$('.primaryViewButtons .on')||$('.primaryViewBtn'));
});
document.addEventListener('click',e=>{ if(!e.target.closest('#currentViewWrap')) setCurrentViewMenu(false); });
document.addEventListener('keydown',e=>{ if(e.key==='Escape' && !anyModalDialogOpen()) setCurrentViewMenu(false); });
$$('#currentViewMenu [data-view]').forEach(b=>{
  b.onclick=e=>{ e.preventDefault(); activateViewButton(b.dataset.view); };
});
$('#sidebarToggle').onclick=()=>$('#sidebar').classList.toggle('open');
$('#main').addEventListener('click',()=>{ if(isMobileSidebar()) $('#sidebar').classList.remove('open'); });
initSidebarResizer();

$('#settingsBtn').onclick=()=>{ $('#accountEmail').textContent=currentUser?.email||'-'; updateSaveIndicators(); if(!syncReady) $('#syncState').textContent='연결 확인 중'; openDialog($('#settingsDlg')); };
$('#closeSettings').onclick=()=>closeDialog($('#settingsDlg'));
$('#logoutBtn').onclick=async()=>{closeDialog($('#settingsDlg')); await signOut(auth);};

function authMessage(msg,type=''){ const el=$('#authState'); el.textContent=msg; el.className=`statusText ${type}`; }
function translateAuthError(e){
  const code=e?.code||'';
  if(code.includes('invalid-credential')||code.includes('wrong-password')||code.includes('user-not-found')) return '이메일 또는 비밀번호가 맞지 않습니다.';
  if(code.includes('email-already-in-use')) return '이미 가입된 이메일입니다.';
  if(code.includes('weak-password')) return '비밀번호는 6자 이상으로 입력하세요.';
  if(code.includes('invalid-email')) return '이메일 형식을 확인하세요.';
  if(code.includes('too-many-requests')) return '시도가 너무 많습니다. 잠시 후 다시 시도하세요.';
  return e?.message||'처리 중 오류가 발생했습니다.';
}
$('#authForm').onsubmit=async e=>{
  e.preventDefault(); authMessage('로그인 중…');
  try{ await signInWithEmailAndPassword(auth,$('#authEmail').value.trim(),$('#authPassword').value); authMessage(''); }
  catch(err){ authMessage(translateAuthError(err),'error'); }
};
$('#signupBtn').onclick=async()=>{
  if(!$('#authEmail').reportValidity()||!$('#authPassword').reportValidity()) return;
  authMessage('회원가입 중…');
  try{ await createUserWithEmailAndPassword(auth,$('#authEmail').value.trim(),$('#authPassword').value); authMessage(''); }
  catch(err){ authMessage(translateAuthError(err),'error'); }
};
$('#resetPasswordBtn').onclick=async()=>{
  const email=$('#authEmail').value.trim(); if(!email){authMessage('먼저 이메일을 입력하세요.','error');return;}
  try{await sendPasswordResetEmail(auth,email);authMessage('비밀번호 재설정 메일을 보냈습니다.','ok');}
  catch(err){authMessage(translateAuthError(err),'error');}
};
$('#authDlg').addEventListener('cancel',e=>e.preventDefault());

// v2.142 · 서버 우선: 서버에서 마지막으로 확정된 revision만 원본으로 사용.
// 기기 캐시는 임시 표시용이며 이전 버전의 '동기화 확인 필요' 병합창을 표시하지 않음.
function scheduleSyncRetry(){
  clearTimeout(serverRetryTimer);
  if(!currentUser)return;
  const u=currentUser,token=activeBindId;
  serverRetryTimer=setTimeout(()=>{
    if(currentUser?.uid===u.uid&&activeBindId===token){if(document.documentElement.dataset.startupLoading)startAccount(u);else bindUser(u);}
  },12000);
}
async function applyServerAuthoritative(raw,reason='snapshot'){
  if(!currentUser||!raw)return;
  clearTimeout(saveTimer);saveTimer=null;
  // A newer committed server revision always wins. In-memory edits which were
  // not confirmed by the server are never automatically uploaded over it.
  syncConflictHold=false;conflictPending=null;queuedRemotePayload=null;
  applyCloudState(raw);
  localDirty=false;
  syncReady=true;
  updateLocalSyncReceipt(true);
  lastSyncErrorDetail='';
  setSyncStatus(`✓ 서버 ${cloudClockLabel(lastFirebaseSavedAt)}`,'saved');
}
// Bound only the initial server read; the Firestore SDK may still finish a late
// request, but that result cannot enter this binding's state or trigger a write.
async function readInitialCalendar(ref,timeoutMs=20000){
  let timer;
  try{
    return await Promise.race([getDocFromServer(ref),new Promise((_,reject)=>{
      timer=setTimeout(()=>{const e=Error('서버 응답 시간 초과');e.code='startup-timeout';reject(e);},timeoutMs);
    })]);
  }finally{clearTimeout(timer);}
}
async function bindUser(user,{startup=false}={}){
  const myBind=++activeBindId;
  clearTimeout(serverRetryTimer);serverRetryTimer=null;
  currentUser=user;syncReady=false;applyingRemote=false;writeInFlight=false;
  cloudRevision=0;cloudLegacyStamp='';syncWritePromise=null;
  syncConnectionError=false;syncConflictHold=false;conflictPending=null;
  lastFirebaseSavedAt=null;
  clearTimeout(saveTimer);saveTimer=null;
  if(unsubscribeDoc){unsubscribeDoc();unsubscribeDoc=null;}
  // On initial access, request the authoritative server document first.
  // Only deserialize the device cache if that document truly does not exist.
  // Visible reconnects retain the previous behavior.
  if(!startup){state=loadLocal();render();}
  showSafetyButton();
  $('#accountEmail').textContent=user.email||'';
  remoteRef=doc(db,'users',user.uid,'calendar','main');
  const ref=remoteRef;
  setSyncStatus('서버 최신 데이터 확인 중…','loading');
  try{
    const snap=await (startup?readInitialCalendar(ref):getDocFromServer(ref));
    if(myBind!==activeBindId||currentUser?.uid!==user.uid)return;
    if(snap.exists()){
      await applyServerAuthoritative(snap.data(),'initial');
    }else{
      // Only when there is no server document may a first-time account
      // initialize it. It still uses a conditional transaction.
      if(startup)state=loadLocal();
      syncReady=true;
      localDirty=true;
      localEditSeq++;
      const ok=await writeRemoteNow('first');
      if(myBind!==activeBindId||currentUser?.uid!==user.uid)return;
      if(!ok){syncReady=false;scheduleSyncRetry();return;}
    }
    if(myBind!==activeBindId||currentUser?.uid!==user.uid)return;
    unsubscribeDoc=onSnapshot(ref,{includeMetadataChanges:true},snap2=>{
      if(myBind!==activeBindId||currentUser?.uid!==user.uid)return;
      if(snap2.metadata.fromCache){
        if(!navigator.onLine)setSyncStatus('기기에 임시 저장 · 인터넷 연결 대기','offline');
        return;
      }
      if(!snap2.exists())return;
      if(snap2.metadata.hasPendingWrites){
        setSyncStatus('서버 저장 확인 중…','saving');return;
      }
      const payload=snap2.data();
      const incomingRev=Math.max(0,Number(payload?.revision)||0);
      if(incomingRev<cloudRevision)return;
      const changed=incomingRev!==cloudRevision || (incomingRev===0&&timestampStamp(payload.updatedAt)!==cloudLegacyStamp);
      if(writeInFlight)return;
      if(changed){
        // Another device has committed a newer copy. Do not upload an old
        // device cache over that copy, even if this device has pending edits.
        applyServerAuthoritative(payload,'snapshot');
      }else if(localDirty){
        queuePendingCloudSave();
      }else{
        setCloudVersion(payload);
        updateSaveIndicators();
      }
    },err=>{
      if(myBind!==activeBindId)return;
      console.error(err);syncReady=false;syncConnectionError=true;
      lastSyncErrorDetail=`Firebase 수신 실패 (${err?.code||err?.message||'원인 미확인'})`;
      setSyncStatus('기기 내용 표시 중 · 서버 재연결 대기','offline');
      scheduleSyncRetry();
    });
  }catch(err){
    if(myBind!==activeBindId)return;
    console.error('Firebase latest-read failed',err);
    syncReady=false;syncConnectionError=true;
    lastSyncErrorDetail=`Firebase 최신본 조회 실패 (${err?.code||err?.message||'원인 미확인'})`;
    setSyncStatus('기기 내용 표시 중 · 서버 연결 재시도','offline');
    scheduleSyncRetry();
  }
}
function queuePendingCloudSave(){
  if(!localDirty||!syncReady||syncWritePromise)return;
  clearTimeout(saveTimer);saveTimer=setTimeout(()=>writeRemoteNow('save'),250);
}
window.addEventListener('online',()=>{
  if(currentUser&&!syncReady){if(document.documentElement.dataset.startupLoading)startAccount(currentUser);else bindUser(currentUser);}
  else queuePendingCloudSave();
});
// Separate policy document: no PIN verifier in calendar backups or calendar state.
const privacyRef=u=>doc(db,'users',u.uid,'security','privacyLock');
const privacyDefault={enabled:false,revision:0};
const privacyShared={
  async read(u,legacy){
    const ref=privacyRef(u),snap=await getDocFromServer(ref);
    if(snap.exists())return snap.data();
    if(!legacy)return privacyDefault;
    return runTransaction(db,async tx=>{const current=await tx.get(ref);if(current.exists())return current.data();const next={...legacy,revision:1};tx.set(ref,{...next,updatedAt:serverTimestamp()});return next;});
  },
  async write(u,expected,policy,mutation){
    const ref=privacyRef(u);
    return runTransaction(db,async tx=>{const snap=await tx.get(ref),current=snap.exists()?snap.data():privacyDefault;const rev=Number(current.revision)||0;if(rev!==expected)throw Error('다른 기기에서 잠금 설정을 변경했습니다. 다시 확인해 주세요.');const next={...policy,revision:rev+1,mutation};tx.set(ref,{...next,updatedAt:serverTimestamp()});return next;});
  },
  watch(u,receive){return onSnapshot(privacyRef(u),{includeMetadataChanges:true},snap=>{if(snap.metadata.fromCache||snap.metadata.hasPendingWrites)return;receive(snap.exists()?snap.data():privacyDefault);},err=>console.error('공통 잠금 설정 수신 실패',err));}
};
const privacyLock=initPrivacyLock({shared:privacyShared,claimPip:uid=>{if(!isTodayWorkPopup||window.parent===window)return false;try{return window.parent.__calendarClaimPip?.(window,uid)===true;}catch{return false;}},reauthenticate:(user,password)=>reauthenticateWithCredential(user,EmailAuthProvider.credential(user.email,password))});
let startupEpoch=0, privacyReadyUid=null, startupRun=null;
const startupMask=$('#cloudLoading');
function showStartup(phase='policy'){
  document.documentElement.dataset.startupLoading='true';startupMask.classList.remove('hidden');
  $('#cloudLoadingTitle').textContent=phase==='data'?'최신 데이터 불러오는 중…':'잠금 설정 확인 중…';
  $('#cloudLoadingDetail').textContent=phase==='data'?'서버에 저장된 최신 일정과 업무를 불러오고 있어요.':'개인정보 보호를 위해 잠금 설정을 먼저 확인하고 있어요.';
  $('#cloudLoadingActions').hidden=true;
}
function finishStartup(){startupMask.classList.add('hidden');delete document.documentElement.dataset.startupLoading;}
function startAccount(user){
  if(startupRun?.uid===user.uid)return startupRun.promise;
  const ticket=++startupEpoch;
  showStartup();
  const run={uid:user.uid,promise:null};startupRun=run;
  run.promise=(async()=>{
    try{
      if(privacyReadyUid!==user.uid){
        privacyReadyUid=null;
        await privacyLock.setUser(user);
        if(ticket!==startupEpoch)return;
        privacyReadyUid=user.uid;
      }
      // Wait without reading any local calendar cache or fetching calendar data.
      // An approved PiP inherits the unlocked parent's authorization as before.
      while(!privacyLock.canLoad(user.uid)){
        if(!await privacyLock.waitForAccess(user.uid)||ticket!==startupEpoch)return;
      }
      if(ticket!==startupEpoch||auth.currentUser?.uid!==user.uid)return;
      showStartup('data');
      const slowTimer=setTimeout(()=>{
        if(ticket===startupEpoch)$('#cloudLoadingDetail').textContent='서버 응답이 평소보다 늦어지고 있어요. 최신본을 확인한 후 화면을 표시합니다.';
      },5000);
      try{await bindUser(user,{startup:true});}finally{clearTimeout(slowTimer);}
      if(ticket!==startupEpoch)return;
      if(!syncReady)throw Error('최신 일정 확인 실패');
      // If the device locked again during the network read, keep the mask until unlocked.
      while(!privacyLock.canLoad(user.uid)){
        if(!await privacyLock.waitForAccess(user.uid)||ticket!==startupEpoch)return;
      }
      if(ticket===startupEpoch){render(true);finishStartup();}
    }catch(err){
      if(ticket!==startupEpoch)return;
      console.error('초기 잠금/데이터 확인 실패',err);
      $('#cloudLoadingTitle').textContent='최신 데이터 또는 잠금 설정을 확인하지 못했어요.';
      $('#cloudLoadingDetail').textContent='개인정보 보호를 위해 화면을 숨겼습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.';
      $('#cloudLoadingActions').hidden=false;
    }finally{if(startupRun===run)startupRun=null;}
  })();
  return run.promise;
}
$('#cloudLoadingRetry').onclick=()=>{if(auth.currentUser)startAccount(auth.currentUser);};
$('#cloudLoadingLogout').onclick=()=>signOut(auth).catch(console.error);
onAuthStateChanged(auth,async user=>{
  if(user){
    showStartup();closeDialog($('#authDlg'));$('#authPassword').value='';
    if(currentUser&&currentUser.uid!==user.uid){
      clearTimeout(serverRetryTimer);clearTimeout(saveTimer);++activeBindId;
      if(unsubscribeDoc){unsubscribeDoc();unsubscribeDoc=null;}
      currentUser=null;syncReady=false;remoteRef=null;state=defaultState();
    }
    await startAccount(user);
  }else{
    const ticket=++startupEpoch;startupRun=null;privacyReadyUid=null;showStartup();
    clearTimeout(serverRetryTimer);clearTimeout(saveTimer);++activeBindId;currentUser=null;syncReady=false;remoteRef=null;lastFirebaseSavedAt=null;lastLocalSavedAt=null;localDirty=false;writeInFlight=false;cloudRevision=0;cloudLegacyStamp='';syncWritePromise=null;syncConflictHold=false;confirmedBase=null;conflictPending=null;lastSyncErrorDetail='';
    if(unsubscribeDoc){unsubscribeDoc();unsubscribeDoc=null;}
    await privacyLock.setUser(null);
    if(ticket!==startupEpoch)return;
    state=defaultState();render(true);authMessage('');setSyncStatus('로그인 필요','offline');openDialog($('#authDlg'));finishStartup();
  }
});


async function manualSaveNow(){
  if(!currentUser){ alert('먼저 로그인하세요.'); return; }
  saveLocal();
  const btn=$('#manualSaveBtn'), original=btn.innerHTML;
  btn.disabled=true; btn.textContent='…';
  try{
    if(!navigator.onLine){ setSyncStatus('오프라인 · 기기 저장완료','offline'); alert('인터넷 연결이 없어 서버에 저장하지 못했습니다. 온라인 상태에서 💾 저장을 다시 눌러주세요.'); return; }
    if(!remoteRef || !syncReady){ alert('현재 서버 연결을 확인할 수 없어 💾 서버 저장이 완료되지 않았습니다. 연결 후 다시 저장해 주세요.'); return; }
    const ok=await writeRemoteNow('manual');
    if(ok && localDirty){await writeRemoteNow('manual');}
    if(ok && !localDirty){ btn.textContent='✓'; setTimeout(()=>{btn.innerHTML=original;},1200); }
    else alert('서버 저장이 완료되지 않았습니다. 상단의 초록색 서버 저장 완료 표시를 확인해 주세요.');
  }finally{
    btn.disabled=false;
    if(btn.textContent==='…') btn.innerHTML=original;
  }
}
$('#manualSaveBtn').onclick=manualSaveNow;

function downloadBackup(){
  if(!currentUser) return;
  const now=new Date();
  const payload={
    type:'my-calendar-backup',
    appVersion:'2.204',
    exportedAt:now.toISOString(),
    accountEmail:currentUser.email||'',
    state
  };
  const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;
  a.download=`캘린더_백업_${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function restoreBackupFile(file){
  if(!file) return;
  try{
    const raw=JSON.parse(await file.text());
    const candidate=raw?.state ?? raw?.data ?? raw;
    if(!candidate || typeof candidate!=='object' || !Array.isArray(candidate.calendars) || !Array.isArray(candidate.events)) throw new Error('invalid backup');
    const restored=normalizeState(candidate);
    if(!confirm('이 JSON 백업을 복원할까요? 서버 저장에 성공한 경우에만 다른 기기에도 반영됩니다. 저장이 실패하거나 서버에 더 최신 자료가 있으면 서버 최신본을 우선합니다.')) return;
    applyingRemote=true; state=restored; saveLocal(); render(); applyingRemote=false;
    localDirty=true;localEditSeq++;
    // The restored snapshot is local until Firebase confirms receipt.
    saveLocal();
    if(syncReady && remoteRef){
      const ok=await writeRemoteNow('restore');
      if(ok) alert('백업을 복원하고 Firebase에 저장했습니다.');
      else alert('기기에는 복원했지만 Firebase 저장에 실패했습니다. 인터넷 연결을 확인하세요.');
    }else{
      localDirty=true;
      alert('기기에는 복원했습니다. Firebase가 다시 연결되면 저장 상태를 확인하세요.');
    }
  }catch(err){
    console.error(err); alert('올바른 캘린더 백업 파일이 아닙니다.');
  }finally{
    $('#restoreFile').value='';
  }
}
$('#downloadSafetyCopyBtn').onclick=()=>{
  const key=localStorage.getItem(`myCalendarSafetyLatest:${currentUser?.uid||'guest'}`);
  const raw=key?localStorage.getItem(key):null;
  if(!raw){alert('보관된 기기 이전본이 없습니다.');return;}
  const blob=new Blob([raw],{type:'application/json'});
  const url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=`캘린더_기기이전본_${ds(new Date())}.json`;
  document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
$('#downloadBackupBtn').onclick=downloadBackup;
$('#restoreBackupBtn').onclick=()=>$('#restoreFile').click();
$('#restoreFile').onchange=e=>restoreBackupFile(e.target.files?.[0]);

// Native dialog cancel/ESC never saves. Explicit cancel buttons above only close dialogs.
['eventDlg','repeatEditDlg','repeatDeleteDlg','repeatMoveDlg','carryDlg','calDlg','fixedDlg','diaryDlg','searchDlg','settingsDlg','recurringPreviewDlg'].forEach(id=>{
  const d=$(`#${id}`); d.addEventListener('cancel',()=>{});
});

const timetableFeature=createTimetableFeature({getState:()=>state,save:()=>save(),buildOccurrenceMap,getCursorDate:()=>ds(cursor),onTrash:trashLog});
timetableFeature.init();
loadHolidayData();
