(() => {
"use strict";

const $ = (s) => document.querySelector(s);
const uid = () => crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);
const clamp = (v,min,max) => Math.min(max,Math.max(min,v));
const fmt = (sec) => {
  sec = Math.max(0, Number(sec)||0);
  const m = Math.floor(sec/60);
  const s = sec - m*60;
  return `${String(m).padStart(2,"0")}:${s.toFixed(1).padStart(4,"0")}`;
};
const deepClone = (x) => JSON.parse(JSON.stringify(x));

const DB_NAME = "pocketcut-db-v1";
const DB_VERSION = 1;
const BACKUP_STORE = "backups";
const MEDIA_STORE = "media";
let dbPromise;

function safeLocalGet(key){
  try{return window.localStorage?.getItem(key)||null;}catch{return null;}
}
function safeLocalSet(key,value){
  try{window.localStorage?.setItem(key,value);}catch{}
}

function openDB(){
  if(dbPromise) return dbPromise;
  dbPromise = new Promise((resolve)=>{
    try{
      if(!("indexedDB" in window) || !window.indexedDB){resolve(null);return;}
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if(!db.objectStoreNames.contains(BACKUP_STORE)){
          const s = db.createObjectStore(BACKUP_STORE,{keyPath:"id"});
          s.createIndex("createdAt","createdAt");
        }
        if(!db.objectStoreNames.contains(MEDIA_STORE)){
          db.createObjectStore(MEDIA_STORE,{keyPath:"id"});
        }
      };
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>resolve(null);
      req.onblocked=()=>resolve(null);
    }catch{
      resolve(null);
    }
  });
  return dbPromise;
}
async function dbPut(store, value){
  const db = await openDB();
  if(!db) return;
  return new Promise((resolve)=>{
    try{
      const tx=db.transaction(store,"readwrite");
      tx.objectStore(store).put(value);
      tx.oncomplete=()=>resolve();
      tx.onerror=()=>resolve();
      tx.onabort=()=>resolve();
    }catch{resolve();}
  });
}
async function dbGet(store, key){
  const db=await openDB();
  if(!db) return undefined;
  return new Promise((resolve)=>{
    try{
      const req=db.transaction(store).objectStore(store).get(key);
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>resolve(undefined);
    }catch{resolve(undefined);}
  });
}
async function dbDelete(store,key){
  const db=await openDB();
  if(!db) return;
  return new Promise((resolve)=>{
    try{
      const tx=db.transaction(store,"readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete=()=>resolve();
      tx.onerror=()=>resolve();
      tx.onabort=()=>resolve();
    }catch{resolve();}
  });
}
async function dbAll(store){
  const db=await openDB();
  if(!db) return [];
  return new Promise((resolve)=>{
    try{
      const req=db.transaction(store).objectStore(store).getAll();
      req.onsuccess=()=>resolve(req.result||[]);
      req.onerror=()=>resolve([]);
    }catch{resolve([]);}
  });
}

const state = {
  project: {
    id: safeLocalGet("pc-project-id") || uid(),
    name: "Untitled project",
    aspect: "16:9",
    backupInterval: 15,
    tracks: [
      {id:uid(), type:"video", name:"Video 1", clips:[]},
      {id:uid(), type:"audio", name:"Audio 1", clips:[]},
      {id:uid(), type:"subtitle", name:"Subtitles", clips:[]},
    ]
  },
  media: [],
  mediaRuntime: new Map(),
  clipRuntime: new Map(),
  selectedClipId: null,selectionIds:new Set(),selectedGap:null,multiMode:false,
  currentTime: 0,
  isPlaying: false,
  pixelsPerSecond: 90,
  history: [],
  future: [],
  drag: null,
  raf: 0,
  lastTick: 0,
  lastPreviewFrame: 0,
  isExporting: false,
  exportRenderLongSide: 0,
  autosaveTimer: null,
};
safeLocalSet("pc-project-id",state.project.id);

const els = {
  canvas: $("#previewCanvas"), emptyPreview: $("#emptyPreview"), playBtn: $("#playBtn"), previewPlayBtn: $("#previewPlayBtn"), previewPanel: $("#previewPanel"),
  timeLabel: $("#timeLabel"), tracks: $("#tracks"), trackHeaders: $("#trackHeaders"),
  ruler: $("#ruler"), playhead: $("#playhead"), mediaBin: $("#mediaBin"),
  fileInput: $("#fileInput"), dropZone: $("#dropZone"), inspector: $("#inspectorBody"),
  inspectorHint: $("#inspectorHint"), projectNameLabel: $("#projectNameLabel"),
  zoom: $("#zoomRange"), fullscreenBtn: $("#fullscreenBtn"), previewStage: $("#previewStage"), subtitleDialog: $("#subtitleDialog"),
  backupDialog: $("#backupDialog"), settingsDialog: $("#settingsDialog"),
  exportDialog: $("#exportDialog")
};
const ctx = els.canvas.getContext("2d",{alpha:true});

function projectDuration(){
  let max=0;
  for(const t of state.project.tracks){
    for(const c of t.clips) max=Math.max(max,c.start+c.duration);
  }
  return max;
}
function selectedClip(){
  for(const t of state.project.tracks){
    const c=t.clips.find(x=>x.id===state.selectedClipId);
    if(c) return {clip:c,track:t};
  }
  return null;
}
function snapshotForHistory(mediaId){
  const snap=deepClone({project:state.project,selectedClipId:state.selectedClipId,currentTime:state.currentTime,selectedIds:[...state.selectionIds]});
  if(mediaId){const index=state.media.findIndex(m=>m.id===mediaId);snap.mediaChange={id:mediaId,index,media:index>=0?{...state.media[index]}:null};}
  return snap;
}
function commitHistory(mediaId){
  state.history.push(snapshotForHistory(mediaId));
  if(state.history.length>50) state.history.shift();
  state.future.length=0;
}
function restoreHistory(s){
  if(state.isPlaying) pause();
  if(s.mediaChange){
    const {id,index,media}=s.mediaChange;
    releaseMediaFromProject(id);
    if(media){const restored={...media};if(restored.blob)restored.url=URL.createObjectURL(restored.blob);state.media.splice(Math.max(0,index),0,restored);}
  }
  state.project=s.project;
  state.selectionIds=new Set(s.selectedIds||[]);state.selectedGap=null;state.selectedClipId=s.selectedClipId;
  state.currentTime=s.currentTime;
  syncSettingsUI();
  renderAll();
}
function undo(){
  if(!state.history.length||state.isExporting) return;
  const previous=state.history.pop();
  state.future.push(snapshotForHistory(previous.mediaChange?.id));
  restoreHistory(previous);
}
function redo(){
  if(!state.future.length||state.isExporting) return;
  const next=state.future.pop();
  state.history.push(snapshotForHistory(next.mediaChange?.id));
  restoreHistory(next);
}

function baseProjectData(){
  return deepClone(state.project);
}
function serializeProject(){
  return {
    version:1,
    project:baseProjectData(),
    media:state.media.map(m=>({
      id:m.id,name:m.name,type:m.type,mime:m.mime,duration:m.duration,width:m.width,height:m.height,size:m.size
    })),
    note:"Media binaries are stored locally in this browser. Re-import missing media after moving this project to another device."
  };
}
function applyProjectData(data){
  if(!data?.project?.tracks) throw new Error("Invalid project file");
  commitHistory();
  state.project=data.project;state.selectionIds.clear();state.selectedGap=null;
  state.media = Array.isArray(data.media)?data.media:[];
  state.selectedClipId=null;
  state.currentTime=0;
  safeLocalSet("pc-project-id",state.project.id);
  loadMediaFromDB().then(renderAll);
  syncSettingsUI();
  scheduleAutosave();
}

function getAspect(){
  if(state.project.aspect==="custom")return projectSize()[0]/projectSize()[1];
  const [w,h]=(state.project.aspect||"16:9").split(":").map(Number);
  return w/h;
}
function preferredPreviewLongSide(){
  if(state.exportRenderLongSide>0) return state.exportRenderLongSide;
  const quality=state.previewQuality||"auto";if(quality==="low")return window.matchMedia?.("(max-width: 800px)")?.matches?420:480;if(quality==="medium")return 960;if(quality==="high")return 1920;
  const mobile=window.matchMedia?.("(max-width: 800px)")?.matches;
  const memory=Number(navigator.deviceMemory)||0;
  if(memory && memory<=2) return 420;
  if(mobile) return 540;
  return 720;
}
function configureCanvas(){
  const aspect=getAspect();
  const long=preferredPreviewLongSide();
  let width, height;
  if(aspect>=1){
    width=long;
    height=Math.round(long/aspect);
  }else{
    height=long;
    width=Math.round(long*aspect);
  }
  if(state.exportSize){[width,height]=state.exportSize;}
  if(els.canvas.width!==width) els.canvas.width=width;
  if(els.canvas.height!==height) els.canvas.height=height;
}
function createRuntime(media){
  if(state.mediaRuntime.has(media.id)) return state.mediaRuntime.get(media.id);
  const url=media.url;
  let el=null;
  if(media.type==="video"){
    el=document.createElement("video");
    el.src=url; el.preload="metadata"; el.muted=true; el.playsInline=true;
  }else if(media.type==="audio"){
    el=document.createElement("audio");
    el.src=url; el.preload="auto";
  }else if(media.type==="image"){
    el=new Image();el.onload=()=>requestPreviewRefresh();el.src=url;
  }
  const runtime={el,url};
  state.mediaRuntime.set(media.id,runtime);
  return runtime;
}
function mediaById(id){ return state.media.find(m=>m.id===id); }
function clipSpeed(c){
  return clamp(Number(c.speed)||1,.25,100);
}
function clipSourceSpan(c){
  return Math.max(0,(Number(c.duration)||0)*clipSpeed(c));
}
function clipLocalTime(c,t){
  const trim=Number(c.trimIn)||0;
  const speed=clipSpeed(c);
  const rel=clamp(t-c.start,0,c.duration);
  const sourceSpan=clipSourceSpan(c);
  return c.reverse
    ? trim + Math.max(0,sourceSpan-rel*speed)
    : trim + rel*speed;
}
function clipIsActive(c,t){ return t>=c.start && t<c.start+c.duration; }


function maxClipDuration(c){
  if(c.type==="image" || c.type==="subtitle" || c.type==="text" || c.type==="mask") return 24*60*60;
  const media=mediaById(c.mediaId);
  if(!media || !Number.isFinite(media.duration)) return 24*60*60;
  const remaining=Math.max(0,media.duration-(Number(c.trimIn)||0));
  return Math.max(.05,remaining/clipSpeed(c));
}
function setClipDuration(c,newDuration){
  const oldDuration=Math.max(.05,Number(c.duration)||.05);
  const limit=maxClipDuration(c);
  newDuration=clamp(Number(newDuration)||oldDuration,.05,limit);
  c.duration=newDuration;

  c.fadeIn=Math.min(Number(c.fadeIn)||0,newDuration);
  c.fadeOut=Math.min(Number(c.fadeOut)||0,newDuration);

  if(Array.isArray(c.keyframes)){
    for(const k of c.keyframes){
      k.time=clamp(Number(k.time)||0,0,newDuration);
    }
    c.keyframes.sort((a,b)=>a.time-b.time);
  }

  if(state.currentTime>c.start+c.duration){
    state.currentTime=c.start+c.duration;
  }
}

function setClipSpeed(c,newSpeed){
  const oldSpeed=clipSpeed(c);
  newSpeed=clamp(Number(newSpeed)||1,.25,100);
  if(Math.abs(oldSpeed-newSpeed)<.0001){ c.speed=newSpeed; return; }

  const oldDuration=Math.max(.1,Number(c.duration)||.1);
  const newDuration=Math.max(.05,oldDuration*oldSpeed/newSpeed);
  const ratio=newDuration/oldDuration;

  c.speed=newSpeed;
  c.duration=newDuration;

  // Keep fades and transform keyframes at the same relative place in the clip.
  c.fadeIn=Math.min(newDuration,Math.max(0,Number(c.fadeIn)||0)*ratio);
  c.fadeOut=Math.min(newDuration,Math.max(0,Number(c.fadeOut)||0)*ratio);
  if(Array.isArray(c.keyframes)){
    for(const k of c.keyframes) k.time=clamp((Number(k.time)||0)*ratio,0,newDuration);
  }

  if(state.currentTime>c.start+c.duration) state.currentTime=c.start+c.duration;
  const runtime=state.clipRuntime.get(c.id);
  if(runtime?.el){
    try{ runtime.el.pause(); }catch{}
    try{ runtime.el.playbackRate=newSpeed; }catch{}
  }
}

function createClipRuntime(c, media){
  const key=c.id;
  if(state.clipRuntime.has(key)) return state.clipRuntime.get(key);
  let el;
  if(c.type==="audio"){
    el=document.createElement("audio");
    el.src=media.url;
    el.preload="auto";
  }else if(media.type==="video"){
    el=document.createElement("video");
    el.src=media.url;
    el.preload="auto";
    el.playsInline=true;
  }else{
    return null;
  }
  el.addEventListener("seeked",()=>{ if(!state.isPlaying && !state.isExporting) requestAnimationFrame(()=>{if(!state.isExporting)renderPreview();}); });
  el.addEventListener("loadeddata",()=>{if(!state.isExporting)requestAnimationFrame(()=>{if(!state.isExporting)renderPreview();});});
  const runtime={el,url:media.url,clipId:c.id};
  state.clipRuntime.set(key,runtime);
  return runtime;
}
function previewGain(c,t){
  let gain=clamp(Number(visualPropsAt(c,t).volume ?? c.volume ?? 1),0,MAX_VOLUME);
  const local=t-c.start;
  const fadeIn=Math.max(0,Number(c.fadeIn)||0);
  const fadeOut=Math.max(0,Number(c.fadeOut)||0);
  if(fadeIn>0) gain*=clamp(local/fadeIn,0,1);
  if(fadeOut>0) gain*=clamp((c.duration-local)/fadeOut,0,1);
  return clamp(gain,0,MAX_VOLUME);
}
function syncPreviewPlayback(){
  const activeIds=new Set();
  for(const track of state.project.tracks){
    for(const c of track.clips){
      if(!clipIsActive(c,state.currentTime)) continue;
      const media=mediaById(c.mediaId);
      if(!media || !["audio","video"].includes(media.type)) continue;
      if(!(track.type==="audio" || c.type==="audio" || c.type==="video")) continue;

      const runtime=createClipRuntime(c,media);
      if(!runtime) continue;
      const el=runtime.el;
      const speed=clipSpeed(c);
      try{
        el.playbackRate=speed;
        el.defaultPlaybackRate=speed;
        if("preservesPitch" in el) el.preservesPitch=false;
        if("webkitPreservesPitch" in el) el.webkitPreservesPitch=false;
      }catch{}
      activeIds.add(c.id);
      const target=clamp(clipLocalTime(c,state.currentTime),0,Math.max(0,(media.duration||0)-.01));
      const tolerance=state.isPlaying ? .35 : .035;

      if(!state.isExporting && el.readyState>=1 && Math.abs((el.currentTime||0)-target)>tolerance){
        try{ el.currentTime=target; }catch{}
      }

      const gain=previewGain(c,state.currentTime);
      if(state.previewAudio && state.isPlaying) updatePreviewAudio(runtime,c,track,gain);
      else {el.volume=track.muted||c.muted?0:Math.min(1,gain);el.muted=c.reverse||gain<=0||!!track.muted||!!c.muted;}


      if(state.isPlaying || state.isExporting){
        if(c.reverse||Math.abs(el.playbackRate-speed)>.001||speed>16){
          if(!el.paused) el.pause();
          el.muted=true;
          if(el.readyState>=1 && Math.abs((el.currentTime||0)-target)>.025){
            try{el.currentTime=target;}catch{}
          }
        }else{
          if(el.paused){
            const p=el.play();
            if(p?.catch) p.catch(()=>{});
          }
          if(!state.isExporting && el.readyState>=1 && Math.abs((el.currentTime||0)-target)>.20){
            try{el.currentTime=target;}catch{}
          }
        }
      }else if(!el.paused){
        el.pause();
      }
    }
  }

  for(const [clipId,runtime] of state.clipRuntime){
    if(!activeIds.has(clipId) && !runtime.el.paused) runtime.el.pause();
  }
}
function pausePreviewPlayback(){
  for(const runtime of state.clipRuntime.values()){
    try{ runtime.el.pause(); }catch{}
  }
}

function activeSubtitle(t){
  const subs=[];
  for(const tr of state.project.tracks.filter(x=>x.type==="subtitle"&&!x.hidden)){
    for(const c of tr.clips) if(clipIsActive(c,t)) subs.push(c);
  }
  return subs;
}
function activeTextOverlays(t){
  const items=[];
  for(const tr of state.project.tracks.filter(x=>x.type==="text"&&!x.hidden)){
    for(const c of tr.clips) if(clipIsActive(c,t)) items.push(c);
  }
  return items;
}
function hexToRgba(hex,alpha=1){
  const clean=String(hex||"#000000").replace("#","");
  const full=clean.length===3?clean.split("").map(x=>x+x).join(""):clean.padEnd(6,"0").slice(0,6);
  const n=parseInt(full,16);
  const r=(n>>16)&255,g=(n>>8)&255,b=n&255;
  return `rgba(${r},${g},${b},${clamp(Number(alpha)||0,0,1)})`;
}
function wrapCanvasText(ctx,text,maxWidth){
  const paragraphs=String(text||"").split(/\n/);
  const lines=[];
  for(const paragraph of paragraphs){
    const words=paragraph.split(/\s+/).filter(Boolean);
    if(!words.length){lines.push("");continue;}
    let line="";
    for(const word of words){
      const test=(line+" "+word).trim();
      if(line && ctx.measureText(test).width>maxWidth){
        lines.push(line);
        line=word;
      }else line=test;
    }
    if(line) lines.push(line);
  }
  return lines;
}

const VISUAL_KEYS=["opacity","scale","x","y","rotation","stretchX","stretchY","rotationX","rotationY"];
const MAX_VOLUME=10;
const AUDIO_ANIM={volume:1,pitch:0,pan:0,stereoWidth:100,outputDb:0};
const FILTER_ANIM={filterPreset:'none',filterStrength:100,brightness:100,contrast:100,saturation:100,hue:0,gray:0,sepia:0,invertAmount:0,blur:0,blurType:'gaussian'};
const VIDEO_ANIM={...FILTER_ANIM,vignette:0,pixelate:0,shadowBlur:0,shadowX:0,shadowY:0,shadowColor:'#000000',keyTolerance:28,keySoftness:15,keySpill:65,keyColor:'#00ff00',cropL:0,cropR:0,cropT:0,cropB:0,rounding:0};
const MASK_ANIM={...FILTER_ANIM,maskWidth:28,maskHeight:28,maskFeather:8,maskStrength:100};
const TEXT_ANIM={fontScale:.06,textWidth:.55,color:'#ffffff',bgColor:'#000000',bgOpacity:0,textOpacity:1,textRotation:0,textLineHeight:1.22,textPadding:.28,textRadius:0,textOutline:0,textOutlineColor:'#000000',textShadow:0,textShadowColor:'#000000',textShadowX:0,textShadowY:0};
function animationDefaults(c){
 if(c.type==='audio')return AUDIO_ANIM;
 if(c.type==='text'||c.type==='subtitle')return {...TEXT_ANIM,...(c.type==='subtitle'?{fontScale:.045,textWidth:.86,textLineHeight:1.25,textOutline:12}:{})};
 if(c.type==='mask')return {...MASK_ANIM,blur:35,filterPreset:'sepia'};
 if(c.type==='image'&&c.maskMode)return {...VIDEO_ANIM,...MASK_ANIM,blur:35,filterPreset:'sepia'};
 return c.type==='video'?{...VIDEO_ANIM,...AUDIO_ANIM}:VIDEO_ANIM;
}
function effectBase(c){const o=animationDefaults(c);return Object.fromEntries(Object.entries(o).map(([k,v])=>[k,c[k]??v]));}
function keyframeable(c,k){return (c.type!=='audio'&&VISUAL_KEYS.includes(k))||Object.hasOwn(animationDefaults(c),k);}
function interpolateProperty(a,b,f){
 if(typeof a==='number'&&typeof b==='number')return a+(b-a)*f;
 if(typeof a==='string'&&typeof b==='string'&&/^#[0-9a-f]{6}$/i.test(a)&&/^#[0-9a-f]{6}$/i.test(b))return '#'+[1,3,5].map(i=>Math.round(parseInt(a.slice(i,i+2),16)*(1-f)+parseInt(b.slice(i,i+2),16)*f).toString(16).padStart(2,'0')).join('');
 return f>=1?b:a;
}
function animatedClip(c,t){if(!c.keyframes?.length)return c;const pose=visualPropsAt(c,t),out={...c,keyframes:undefined},keys=new Set(VISUAL_KEYS);for(const f of c.keyframes)for(const k of Object.keys(f))if(f[k]!=null)keys.add(k);for(const k of keys)if(Object.hasOwn(pose,k))out[k]=pose[k];return out;}
function writeAnimated(c,key,value){
 if(keyframeable(c,key)&&c.keyframes?.length){
  if(state.currentTime<c.start||state.currentTime>c.start+c.duration){state.currentTime=c.start;updatePlayhead();}
  upsertKeyframe(c,state.currentTime-c.start,{[key]:value});
 }else c[key]=value;
}
function refreshKeyframePanel(c){const box=els.inspector.querySelector('.keyframe-editor');if(box){box.remove();renderKeyframeEditor(c);}$('#undoBtn').disabled=!state.history.length;$('#redoBtn').disabled=!state.future.length;}
function peakVolume(c){return Math.max(0,Number(c.volume??1)||0,...(c.keyframes||[]).map(k=>Number(k.volume??c.volume??1)||0));}

const KEYFRAME_EASINGS=[
  ["linear","Linear"],
  ["ease-in","Ease In"],
  ["ease-out","Ease Out"],
  ["ease-in-out","Ease In/Out"],
  ["hold","Hold"]
];
function applyKeyframeEasing(name,t){
  t=clamp(t,0,1);
  switch(name){
    case "ease-in": return t*t*t;
    case "ease-out": return 1-Math.pow(1-t,3);
    case "ease-in-out":
      return t<.5 ? 4*t*t*t : 1-Math.pow(-2*t+2,3)/2;
    case "hold": return t>=1 ? 1 : 0;
    default: return t;
  }
}
function baseVisualProps(c){
  return {
    ...effectBase(c), opacity:c.opacity ?? 1, scale:c.scale ?? 1, x:c.x ?? .5, y:c.y ?? (c.type==="subtitle"?.90:.5), rotation:c.rotation ?? 0, stretchX:c.stretchX ?? 1, stretchY:c.stretchY ?? 1, rotationX:c.rotationX ?? 0, rotationY:c.rotationY ?? 0
  };
}
function visualPropsAt(c,t){
  const base=baseVisualProps(c);
  const frames=(c.keyframes||[]).slice().sort((a,b)=>a.time-b.time);
  if(!frames.length) return base;
  const local=clamp(t-c.start,0,c.duration);
  const endpoint=k=>Object.fromEntries(Object.keys(base).map(key=>[key,k[key]??base[key]]));
  if(local<=frames[0].time) return endpoint(frames[0]);
  if(local>=frames[frames.length-1].time) return endpoint(frames[frames.length-1]);
  let a=frames[0], b=frames[frames.length-1];
  for(let i=0;i<frames.length-1;i++){
    if(local>=frames[i].time && local<=frames[i+1].time){a=frames[i];b=frames[i+1];break;}
  }
  const span=Math.max(.0001,b.time-a.time);
  const rawF=clamp((local-a.time)/span,0,1);
  const f=applyKeyframeEasing(a.easing||"linear",rawF);
  const out={};
  for(const k of Object.keys(base)){
    const av=a[k]??base[k],bv=b[k]??base[k];
    out[k]=interpolateProperty(av,bv,f);
  }
  return out;
}
function upsertKeyframe(c,local,overrides={}){
  local=clamp(local,0,c.duration);
  c.keyframes=c.keyframes||[];
  if(!c.keyframes.length && local>.02) c.keyframes.push({time:0,...baseVisualProps(c),easing:"linear"});
  const found=c.keyframes.find(k=>Math.abs(k.time-local)<.035);
  const values={
    ...visualPropsAt(c,c.start+local),
    ...overrides,
    time:local,
    easing:overrides.easing ?? found?.easing ?? "linear"
  };
  if(found) Object.assign(found,values); else c.keyframes.push(values);
  c.keyframes.sort((a,b)=>a.time-b.time);
}
// Orthographic projection of a flat plane rotated around local X then Y, then Z.
function axisTransform(ctx,p){
 const a=(p.rotationX||0)*Math.PI/180,b=(p.rotationY||0)*Math.PI/180;
 ctx.transform(Math.cos(b)*(p.stretchX??1),0,Math.sin(b)*Math.sin(a)*(p.stretchY??1),Math.cos(a)*(p.stretchY??1),0,0);
}
function clipOpacity(c,t){
  let op=visualPropsAt(c,t).opacity;
  const local=t-c.start;
  if(c.fadeIn>0) op*=clamp(local/c.fadeIn,0,1);
  if(c.fadeOut>0) op*=clamp((c.duration-local)/c.fadeOut,0,1);
  return op;
}
function oldDrawFit(el,c,canvas,ctx){
  const cw=canvas.width,ch=canvas.height;
  const sourceW=el.videoWidth||el.naturalWidth||cw;
  const sourceH=el.videoHeight||el.naturalHeight||ch;
  const baseScale=Math.min(cw/sourceW,ch/sourceH);
  const props=visualPropsAt(c,state.currentTime);
  const scale=baseScale*props.scale;
  const w=sourceW*scale,h=sourceH*scale;
  const cx=props.x*cw, cy=props.y*ch;
  ctx.save();
  ctx.globalAlpha=clamp(clipOpacity(c,state.currentTime),0,1);
  ctx.translate(cx,cy);
  ctx.rotate(props.rotation*Math.PI/180);
  ctx.drawImage(el,-w/2,-h/2,w,h);
  ctx.restore();
}

// V10.1: multilingual typography. Remote font faces are loaded only when selected.
const PC_FONTS=[{"name":"Roboto","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Open Sans","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Inter","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Noto Sans","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Noto Serif","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"IBM Plex Sans","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Fira Sans","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Source Sans 3","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"EB Garamond","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Source Serif 4","group":"Greek / Ελληνικά","bold":true,"italic":true,"boldItalic":true,"sample":"Ελληνικό κείμενο — Καλημέρα"},{"name":"Cairo","group":"Arabic / العربية","bold":true,"italic":false,"boldItalic":false,"sample":"نص عربي — مرحبًا"},{"name":"Tajawal","group":"Arabic / العربية","bold":true,"italic":false,"boldItalic":false,"sample":"نص عربي — مرحبًا"},{"name":"Amiri","group":"Arabic / العربية","bold":true,"italic":true,"boldItalic":true,"sample":"نص عربي — مرحبًا"},{"name":"Noto Sans Arabic","group":"Arabic / العربية","bold":true,"italic":false,"boldItalic":false,"sample":"نص عربي — مرحبًا"},{"name":"Noto Naskh Arabic","group":"Arabic / العربية","bold":true,"italic":false,"boldItalic":false,"sample":"نص عربي — مرحبًا"},{"name":"Montserrat","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Poppins","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Lato","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Raleway","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Oswald","group":"General purpose / Latin","bold":true,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Merriweather","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Playfair Display","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Libre Baskerville","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Lora","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Nunito","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Quicksand","group":"General purpose / Latin","bold":true,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Rubik","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Barlow","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Work Sans","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"DM Sans","group":"General purpose / Latin","bold":true,"italic":true,"boldItalic":true,"sample":"The quick brown fox"},{"name":"Space Grotesk","group":"General purpose / Latin","bold":true,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Bebas Neue","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Anton","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Pacifico","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Dancing Script","group":"General purpose / Latin","bold":true,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Caveat","group":"General purpose / Latin","bold":true,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Lobster","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Archivo Black","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Abril Fatface","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"},{"name":"Righteous","group":"General purpose / Latin","bold":false,"italic":false,"boldItalic":false,"sample":"The quick brown fox"}];

const PC_SYSTEM_FONT={name:'',bold:true,italic:true,boldItalic:true,sample:'PocketCut — Ελληνικά — العربية'};
const fontStylesheets=new Map(),fontLoads=new Map();
const typographyKeys=['fontFamily','fontWeight','fontItalic','textUnderline','textStrike','textAlign','textDirection','textLineHeight','textPadding','textRadius','textOutline','textOutlineColor','textShadow','textShadowColor','textShadowX','textShadowY','textOpacity','textRotation','textCase'];
let copiedTypography=null;
const localFonts=new Map();
function textFontInfo(c){return localFonts.get(c.fontFamily)||PC_FONTS.find(f=>f.name===c.fontFamily)||(String(c.fontFamily||'').startsWith('PC Local ')?{name:c.fontFamily,label:'Missing imported font',local:true,bold:false,italic:false,boldItalic:false,sample:'PocketCut'}:PC_SYSTEM_FONT);}
async function registerLocalFont(row){
 const info={name:row.family,label:row.label,group:'Imported fonts',local:true,bold:false,italic:false,boldItalic:false,sample:'PocketCut — Ελληνικά — العربية',faces:new Set()};
 for(const [key,file] of Object.entries(row.faces||{})){
  if(!file)continue;
  try{const face=new FontFace(row.family,await file.arrayBuffer(),{weight:key.includes('bold')?'700':'400',style:key.includes('italic')?'italic':'normal'});await face.load();document.fonts.add(face);info.faces.add(key);}catch(e){if(key==='regular')throw e;console.warn('Optional font face failed',e);}
 }
 if(!info.faces.has('regular'))throw Error('Regular font file required');
 info.bold=info.faces.has('bold');info.italic=info.faces.has('italic');info.boldItalic=info.faces.has('bolditalic');localFonts.set(row.family,info);return info;
}
async function restoreLocalFonts(){for(const row of await dbAll(MEDIA_STORE)){if(row?.kind==='pc-local-font')try{await registerLocalFont(row);}catch(e){console.warn('Imported font unavailable',e);}}}
function renderLocalFontTools(c){
 const d=document.createElement('details');d.className='pc-section';const s=document.createElement('summary');s.textContent='Import your own font';d.append(s);const panel=document.createElement('div');panel.className='pc-field-grid';
 const name=document.createElement('input');name.placeholder='Family display name';name.maxLength=80;const nameLabel=document.createElement('label');nameLabel.textContent='Font name (optional)';nameLabel.append(name);panel.append(nameLabel);
 const files={};for(const [key,label] of [['regular','Regular font (required)'],['bold','Bold face (optional)'],['italic','Italic face (optional)'],['bolditalic','Bold italic face (optional)']]){const l=document.createElement('label');l.textContent=label;const i=document.createElement('input');i.type='file';i.accept='.ttf,.otf,.woff,.woff2';files[key]=i;l.append(i);panel.append(l);}
 const btn=document.createElement('button');btn.type='button';btn.textContent='Import & use font';const status=document.createElement('div');status.className='muted pc-font-wide';status.textContent='TTF, OTF, WOFF or WOFF2. Use fonts you have permission to use. Stored on this device only.';panel.append(btn,status);d.append(panel);els.inspector.append(d);
 btn.onclick=async()=>{if(state.isExporting)return;const faces=Object.fromEntries(Object.entries(files).filter(([k,i])=>i.files[0]).map(([k,i])=>[k,i.files[0]]));if(!faces.regular){status.textContent='Choose a regular font file first.';return;}if(Object.values(faces).some(f=>f.size>20*1024*1024)){status.textContent='Maximum 20 MB per font face.';return;}btn.disabled=true;try{const family='PC Local '+uid(),row={id:'font:'+family,kind:'pc-local-font',family,label:name.value.trim()||faces.regular.name.replace(/\.[^.]+$/,''),faces};const info=await registerLocalFont(row);await dbPut(MEDIA_STORE,row);const saved=!!(await dbGet(MEDIA_STORE,row.id));if(selectedClip()?.clip===c&&!selectedClip().track.locked&&!state.isExporting){commitHistory();c.fontFamily=family;c.fontWeight=400;c.fontItalic=false;renderAll();}if(!saved)alert('Font imported for this session, but local storage could not save it. Re-import after reloading.');else if(Object.keys(faces).length!==info.faces.size)alert('Regular face imported, but one or more optional faces could not be loaded.');}catch(e){status.textContent='Font import failed: '+e.message;}finally{btn.disabled=false;}};
}
function textFontStyle(c,size){
 const f=textFontInfo(c), requestedItalic=!!c.fontItalic&&f.italic;
 const bold=(Number(c.fontWeight??700)>=600)&&f.bold;
 const italic=requestedItalic&&(!bold||f.boldItalic);
 return {f,bold,italic,weight:bold?700:400,css:`${italic?'italic':'normal'} ${bold?700:400} ${size}px ${f.name?'"'+f.name+'", ':''}system-ui, sans-serif`,face:`${italic?'italic':'normal'} ${bold?700:400} 24px "${f.name}"`};
}
function fontTimeout(p,ms){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Font loading timed out')),ms);p.then(v=>{clearTimeout(timer);resolve(v);},e=>{clearTimeout(timer);reject(e);});});}
function fontSheet(spec){
 const key=spec.f.name+'|'+spec.weight+'|'+spec.italic;
 if(fontStylesheets.has(key))return fontStylesheets.get(key);
 const promise=new Promise((resolve,reject)=>{const link=document.createElement('link');link.rel='stylesheet';link.referrerPolicy='no-referrer';link.dataset.pcFont=spec.f.name;
 const axis=spec.italic?':ital,wght@1,'+spec.weight:':wght@'+spec.weight;
 link.href='https://fonts.googleapis.com/css2?family='+encodeURIComponent(spec.f.name).replace(/%20/g,'+')+axis+'&display=swap';
 link.onload=resolve;link.onerror=()=>reject(Error('Could not load font stylesheet'));document.head.append(link);});
 const job=fontTimeout(promise,10000);fontStylesheets.set(key,job);job.catch(()=>{});return job;
}
function textContentFor(c){const t=String(c.text??(c.type==='text'?'Text':''));return c.textCase==='upper'?t.toUpperCase():c.textCase==='lower'?t.toLowerCase():t;}
function ensureTextFont(c){
 const spec=textFontStyle(c,24);if(!spec.f.name)return Promise.resolve(true);
 if(spec.f.local)return Promise.resolve(localFonts.has(spec.f.name));
 const text=textContentFor(c)+' '+spec.f.sample;
 // Never transmit the clip text: it is used only by the local FontFaceSet to choose unicode subsets.
 const key=spec.face+'|'+text;const known=fontLoads.get(key);if(known)return known;
 const job=(async()=>{try{if(!document.fonts?.load)throw Error('Font loading unsupported');await fontSheet(spec);const faces=await fontTimeout(document.fonts.load(spec.face,text),10000);if(!faces.length)throw Error('Font face unavailable');return true;}catch(err){console.warn('PocketCut font:',spec.f.name,err.message);return false;}})();
 fontLoads.set(key,job);if(fontLoads.size>256)fontLoads.delete(fontLoads.keys().next().value);
 job.then(ok=>{if(ok&&!state.isExporting&&!state.isPlaying)renderPreview();});return job;
}
async function prepareProjectFonts(t=null){
 const clips=state.project.tracks.filter(tr=>!tr.hidden).flatMap(tr=>tr.clips).filter(c=>['text','subtitle'].includes(c.type)&&(t===null||clipIsActive(c,t))&&textFontInfo(c).name);
 const results=await Promise.all(clips.map(async c=>({name:textFontInfo(c).name,ok:await ensureTextFont(c)})));
 return [...new Set(results.filter(r=>!r.ok).map(r=>r.name))];
}
function textDirectionFor(s,c){if(c.textDirection==='rtl'||c.textDirection==='ltr')return c.textDirection;
 // Resolve the first strong letter, ignoring numbers and punctuation. Preserve Arabic shaping and bidi runs.
 for(const ch of s){if(!/\p{L}/u.test(ch))continue;return /[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(ch)?'rtl':'ltr';}return 'ltr';}
function renderTypographyInspector(c){
 const panel=document.createElement('div');panel.className='pc-field-grid pc-typography';
 const sample=document.createElement('div');sample.className='pc-font-sample';sample.dir='auto';
 const status=document.createElement('div');status.className='muted pc-font-status';status.setAttribute('aria-live','polite');
 const controls={};
 const update=()=>{const info=textFontInfo(c),style=textFontStyle(c,24);controls.fontWeight.disabled=!info.bold;controls.fontItalic.disabled=!info.italic||(style.bold&&!info.boldItalic);controls.fontWeight.checked=style.bold;controls.fontItalic.checked=style.italic;sample.style.font=style.css;sample.textContent=textContentFor(c).slice(0,160)||info.sample;sample.style.textDecoration=[c.textUnderline?'underline':'',c.textStrike?'line-through':''].filter(Boolean).join(' ')||'none';sample.style.textAlign=c.textAlign||'center';sample.dir=c.textDirection==='rtl'||c.textDirection==='ltr'?c.textDirection:'auto';status.textContent=info.name?'Loading '+info.name+'…':'System font (offline).';const token=++update.token;ensureTextFont(c).then(ok=>{if(token!==update.token||!status.isConnected)return;status.textContent=info.name?(ok?'Font ready · '+(info.label||info.name):'Font unavailable — using system fallback. Re-import or check your connection.'):'System font (offline).';});};update.token=0;
 const apply=(key,val)=>{commitHistory();writeAnimated(c,key,val);if(key==='fontFamily'||key==='fontWeight'){const f=textFontInfo(c);if(!f.bold)c.fontWeight=400;if(!f.italic||((c.fontWeight??700)>=600&&!f.boldItalic))c.fontItalic=false;}refreshClipUI();refreshKeyframePanel(c);update();$('#undoBtn').disabled=!state.history.length;$('#redoBtn').disabled=!state.future.length;};
 const field=(label,key,type,def,min,max,step)=>{const l=document.createElement('label');l.textContent=label;const e=document.createElement(type==='select'?'select':'input');e.dataset.typography=key;controls[key]=e;
 if(type==='select'){for(const [v,t] of Object.entries(min)){const o=document.createElement('option');o.value=v;o.textContent=t;e.append(o);}e.value=c[key]??def;}
 else{e.type=type;if(type==='checkbox')e.checked=key==='fontWeight'?(c.fontWeight??700)>=600:!!(c[key]??def);else{e.value=keyframeable(c,key)?visualPropsAt(c,state.currentTime)[key]:(c[key]??def);if(type==='number'){e.min=min;e.max=max;e.step=step;}}}
 e.onchange=()=>{if(type==='number'&&!Number.isFinite(e.valueAsNumber))return;const val=type==='number'?clamp(e.valueAsNumber,min,max):type==='checkbox'?(key==='fontWeight'?(e.checked?700:400):e.checked):e.value;if(type==='number')e.value=val;apply(key,val);};l.append(e);panel.append(l);return e;};
 const label=document.createElement('label');label.textContent='Font family (40 built-in + imported)';label.className='pc-font-wide';const picker=document.createElement('select');picker.dataset.typography='fontFamily';controls.fontFamily=picker;picker.add(new Option('System default (offline)',''));for(const group of [...new Set(PC_FONTS.map(f=>f.group))]){const optgroup=document.createElement('optgroup');optgroup.label=group;for(const f of PC_FONTS.filter(f=>f.group===group))optgroup.append(new Option(f.name,f.name));picker.append(optgroup);}if(localFonts.size){const g=document.createElement('optgroup');g.label='Imported fonts';for(const f of localFonts.values())g.append(new Option(f.label,f.name));picker.append(g);}if(textFontInfo(c).local&&!localFonts.has(c.fontFamily))picker.add(new Option('Missing imported font',c.fontFamily));picker.value=textFontInfo(c).name;picker.onchange=()=>apply('fontFamily',picker.value);label.append(picker);panel.append(label,sample,status);
 field('Bold','fontWeight','checkbox',true);field('Italic','fontItalic','checkbox',false);field('Underline','textUnderline','checkbox',false);field('Strikethrough','textStrike','checkbox',false);
 field('Alignment','textAlign','select','center',{left:'Left',center:'Center',right:'Right'});field('Reading direction','textDirection','select','auto',{auto:'Automatic',ltr:'Left to right',rtl:'Right to left'});
 field('Letter case','textCase','select','original',{original:'Original',upper:'Uppercase',lower:'Lowercase'});field('Line spacing','textLineHeight','number',c.type==='subtitle'?1.25:1.22,.7,3,.05);
 field('Box padding (em)','textPadding','number',.28,0,2,.05);field('Box corner radius (em)','textRadius','number',0,0,2,.05);
 field('Outline (% of font size)','textOutline','number',c.type==='subtitle'?12:0,0,30,1);field('Outline colour','textOutlineColor','color','#000000');
 field('Shadow blur (em)','textShadow','number',0,0,2,.05);field('Shadow colour','textShadowColor','color','#000000');field('Shadow X (em)','textShadowX','number',0,-2,2,.05);field('Shadow Y (em)','textShadowY','number',0,-2,2,.05);
 field('Text & box opacity','textOpacity','number',1,0,1,.05);field('Rotation (°)','textRotation','number',0,-360,360,1);
 const row=document.createElement('div');row.className='pc-font-wide pc-font-actions';const retry=document.createElement('button');retry.type='button';retry.textContent='Retry font loading';retry.onclick=()=>{const name=textFontInfo(c).name;if(!name)return;for(const k of fontStylesheets.keys())if(k.startsWith(name+'|'))fontStylesheets.delete(k);for(const k of fontLoads.keys())if(k.includes('"'+name+'"|'))fontLoads.delete(k);for(const link of document.querySelectorAll('link[data-pc-font]'))if(link.dataset.pcFont===name)link.remove();update();};const copy=document.createElement('button');copy.type='button';copy.textContent='Copy typography';copy.onclick=()=>{const pose=animatedClip(c,state.currentTime);copiedTypography=Object.fromEntries(typographyKeys.filter(k=>pose[k]!==undefined).map(k=>[k,pose[k]]));copiedTypography.fontWeight=c.fontWeight??700;copiedTypography.textLineHeight=c.textLineHeight??(c.type==='subtitle'?1.25:1.22);copiedTypography.textOutline=c.textOutline??(c.type==='subtitle'?12:0);paste.disabled=false;};const paste=document.createElement('button');paste.type='button';paste.textContent='Paste typography';paste.disabled=!copiedTypography;paste.onclick=()=>{if(!copiedTypography)return;commitHistory();for(const k of typographyKeys){delete c[k];for(const f of c.keyframes||[])delete f[k];}Object.assign(c,copiedTypography);renderAll();};const reset=document.createElement('button');reset.type='button';reset.textContent='Reset typography';reset.onclick=()=>{commitHistory();for(const k of typographyKeys){delete c[k];for(const f of c.keyframes||[])delete f[k];}renderAll();};row.append(copy,paste,reset,retry);panel.append(row);
 const note=document.createElement('div');note.className='muted pc-font-wide';note.textContent='Font files load from Google Fonts when used. Unavailable styles are disabled. Mixed scripts may use a fallback for unsupported characters.';panel.append(note);
 panel.addEventListener('pc-text-change',update);els.inspector.append(makeSection('Typography • fonts & styling',panel,true));update();renderLocalFontTools(c);
}
function drawTextLayer(c,canvas,ctx){
 const sub=c.type==='subtitle',fontSize=Math.max(10,Math.round(canvas.height*(c.fontScale||(sub?.045:.06))));
 const style=textFontStyle(state.fontFallbackNames?.has(textFontInfo(c).name)?{...c,fontFamily:''}:c,fontSize);if(!state.isExporting)ensureTextFont(c);
 ctx.save();ctx.font=style.css;ctx.textBaseline='middle';
 const align=['left','center','right'].includes(c.textAlign)?c.textAlign:'center';ctx.textAlign=align;
 const maxW=canvas.width*clamp(nval(c,'textWidth',sub?.86:.55),.08,.98);
 const lineH=fontSize*clamp(nval(c,'textLineHeight',sub?1.25:1.22),.7,3);
 const lines=[];for(const paragraph of textContentFor(c).split(/\r?\n/)){const dir=textDirectionFor(paragraph,c);ctx.direction=dir;for(const text of wrapCanvasText(ctx,paragraph,maxW))lines.push({text,dir});}
 const textH=Math.max(lineH,lines.length*lineH),padding=c.textPadding==null?Math.max(6,fontSize*.28):fontSize*clamp(nval(c,'textPadding',.28),0,2);
 const p=visualPropsAt(c,state.currentTime);const x=canvas.width*p.x,y=canvas.height*p.y;
 ctx.translate(x,y);ctx.rotate(nval(c,'textRotation',0)*Math.PI/180+visualPropsAt(c,state.currentTime).rotation*Math.PI/180);axisTransform(ctx,visualPropsAt(c,state.currentTime));ctx.scale(p.scale,p.scale);ctx.globalAlpha=clamp(nval(c,'textOpacity',1)*p.opacity,0,1);
 const bgOpacity=clamp(nval(c,'bgOpacity',0),0,1);if(bgOpacity>0){ctx.fillStyle=hexToRgba(c.bgColor||'#000000',bgOpacity);const bw=maxW+padding*2,bh=textH+padding*2,r=Math.min(bw/2,bh/2,fontSize*clamp(nval(c,'textRadius',0),0,2));if(r&&ctx.roundRect){ctx.beginPath();ctx.roundRect(-bw/2,-bh/2,bw,bh,r);ctx.fill();}else ctx.fillRect(-bw/2,-bh/2,bw,bh);}
 const ax=align==='left'?-maxW/2:align==='right'?maxW/2:0;
 for(let i=0;i<lines.length;i++){const {text,dir}=lines[i],ly=-textH/2+(i+.5)*lineH;ctx.direction=dir;ctx.save();
 const shadow=nval(c,'textShadow',0),sx=nval(c,'textShadowX',0),sy=nval(c,'textShadowY',0);if(shadow||sx||sy){ctx.shadowColor=c.textShadowColor||'#000000';ctx.shadowBlur=fontSize*clamp(shadow,0,2);ctx.shadowOffsetX=fontSize*sx;ctx.shadowOffsetY=fontSize*sy;}
 const outline=clamp(nval(c,'textOutline',sub?12:0),0,30);if(outline){ctx.lineWidth=sub&&c.textOutline==null?Math.max(3,fontSize*.12):Math.max(.5,fontSize*outline/100);ctx.lineJoin='round';ctx.strokeStyle=c.textOutlineColor||(sub?'rgba(0,0,0,.78)':'#000000');ctx.strokeText(text,ax,ly,maxW);}
 ctx.fillStyle=c.color||'#ffffff';ctx.fillText(text,ax,ly,maxW);ctx.restore();
 if(c.textUnderline||c.textStrike){const width=Math.min(maxW,ctx.measureText(text).width),left=align==='left'?ax:align==='right'?ax-width:ax-width/2;ctx.fillStyle=c.color||'#ffffff';const thick=Math.max(1,fontSize*.055);if(c.textUnderline)ctx.fillRect(left,ly+fontSize*.43,width,thick);if(c.textStrike)ctx.fillRect(left,ly-fontSize*.04,width,thick);}
 }
 ctx.restore();
}
function renderPreview(){
 configureCanvas();if(!state.isExporting)syncPreviewPlayback();const canvas=els.canvas,w=canvas.width,h=canvas.height;
 ctx.clearRect(0,0,w,h);if(!state.project.transparent){ctx.fillStyle=state.project.backgroundColor||'#000000';ctx.fillRect(0,0,w,h);}
 const rows=state.project.tracks.filter(t=>!t.hidden);const items=[];for(const track of rows)for(const c of track.clips)if(clipIsActive(c,state.currentTime))items.push({track,c});
 const masks=items.filter(o=>isMask(o.c)).map(o=>({...o,c: animatedClip(o.c,state.currentTime),original:o.c}));let drawn=false;
 // Preserve legacy caption stacking; adjustment targets are selected by actual row position.
 const ordinary=items.filter(o=>!isMask(o.c)&&o.c.type!=='audio').sort((a,b)=>Number(['text','subtitle'].includes(a.c.type))-Number(['text','subtitle'].includes(b.c.type)));
 for(const {track,c:original} of ordinary){const c=animatedClip(original,state.currentTime);let source=null;const text=['text','subtitle'].includes(c.type);
  if(!text){const m=mediaById(c.mediaId);if(!m)continue;if(m.type==='video')source=state.exportVideoFrames?state.exportVideoFrames.get(c.id):stableVideoFrame(createClipRuntime(c,m),canvas);else if(m.type==='image')source=imageFrame(m,createRuntime(m),c,state.currentTime);if(!source)continue;}
  const applicable=track.filterLocked||c.filterLocked?[]:masks.filter(o=>rows.indexOf(o.track)>rows.indexOf(track)||o.track===track&&track.clips.indexOf(o.original)>track.clips.indexOf(original));
  const customBlur=!text&&c.blurType&&c.blurType!=='gaussian'&&nval(c,'blur',0)>0;
  if(!applicable.length&&!customBlur){if(text)drawTextLayer(c,canvas,ctx);else drawFit(source,c,canvas,ctx);}
  else{const layer=surface('layer',w,h),lc=layer.getContext('2d');lc.clearRect(0,0,w,h);if(text)drawTextLayer(c,layer,lc);else drawFit(source,{...c,blend:'source-over'},layer,lc);
   if(customBlur){const fx=blurSurface(layer,c.blurType,nval(c,'blur',0));lc.clearRect(0,0,w,h);lc.drawImage(fx,0,0);}
   for(const mask of applicable)applyMaskToLayer(layer,mask.c);
   ctx.save();ctx.globalCompositeOperation=BLENDS[c.blend]?c.blend:'source-over';ctx.drawImage(layer,0,0);ctx.restore();}
  drawn=true;
 }
 // Editing outline is drawn in a separate DOM overlay, not in the export canvas.
 if(state.isExporting)return;
 const sg=$('#safeGuide');if(sg&&els.previewStage.classList.contains('safe-guides')){const r=canvas.getBoundingClientRect(),a=els.previewStage.getBoundingClientRect();Object.assign(sg.style,{inset:'auto',left:(r.left-a.left+r.width*.1)+'px',top:(r.top-a.top+r.height*.1)+'px',width:r.width*.8+'px',height:r.height*.8+'px'});}
 const selected=selectedClip();if(!state.isExporting&&selected&&isMask(selected.clip)&&clipIsActive(selected.clip,state.currentTime))showMaskGuide(animatedClip(selected.clip,state.currentTime));else hideMaskGuide();
 els.emptyPreview.style.display=drawn||masks.length?'none':'flex';
}

// Removing media affects this project only; retained backups still reference the stored original.
function releaseMediaFromProject(id){
  const media=mediaById(id);
  if(!media)return;
  for(const t of state.project.tracks)for(const c of t.clips)if(c.mediaId===id){
    const r=state.clipRuntime.get(c.id);
    if(r){try{r.el.pause();r.audioFx?.dispose();r.audioSource?.disconnect();r.el.removeAttribute('src');r.el.load();}catch{}state.clipRuntime.delete(c.id);}
  }
  const runtime=state.mediaRuntime.get(id);
  if(runtime){try{runtime.el?.pause?.();runtime.el?.removeAttribute('src');if(runtime.el?.load)runtime.el.load();}catch{}state.mediaRuntime.delete(id);}
  if(media.blob&&media.url?.startsWith('blob:'))URL.revokeObjectURL(media.url);
  state.media=state.media.filter(m=>m.id!==id);
}
function removeMedia(id){
  if(state.isExporting)return;
  const m=mediaById(id);if(!m)return;
  const used=state.project.tracks.flatMap(t=>t.clips.filter(c=>c.mediaId===id));
  if(state.project.tracks.some(t=>t.locked&&t.clips.some(c=>c.mediaId===id))){alert('Unlock the tracks using this media before removing it.');return;}
  const message=used.length?`Remove ${m.name} and its ${used.length} timeline clip(s)? This includes detached audio. Undo can restore them.`:`Remove ${m.name} from this project? Undo can restore it.`;
  if(!confirm(message))return;
  if(state.isPlaying)pause();
  commitHistory(id);
  releaseMediaFromProject(id);
  for(const t of state.project.tracks)t.clips=t.clips.filter(c=>c.mediaId!==id);
  if(!selectedClip())state.selectedClipId=null;
  state.currentTime=clamp(state.currentTime,0,projectDuration());
  renderAll();
}
function renderMediaBin(){
  const sig=JSON.stringify([state.media.map(m=>[m.id,m.name,m.url,m.duration]),state.project.tracks.map(t=>[t.id,t.name,t.type,t.locked]),selectedClip()?.track.id]);
  if(sig===state.mediaBinSignature)return;state.mediaBinSignature=sig;
  els.mediaBin.innerHTML="";
  if(!state.media.length){
    const p=document.createElement("div");
    p.className="placeholder"; p.textContent="Imported media appears here.";
    els.mediaBin.appendChild(p); return;
  }
  for(const m of state.media){
    const card=document.createElement("div");
    card.className="media-card";
    card.draggable=true;
    card.dataset.mediaId=m.id;
    card.addEventListener("dragstart",(e)=>{
      state.dragMediaId=m.id;
      e.dataTransfer.effectAllowed="copy";
      e.dataTransfer.setData("text/pocketcut-media-id",m.id);
      e.dataTransfer.setData("text/plain",m.id);
      card.classList.add("dragging-media");
    });
    card.addEventListener("dragend",()=>{state.dragMediaId=null;card.classList.remove("dragging-media");document.querySelectorAll(".media-drop-target").forEach(x=>x.classList.remove("media-drop-target"));});
    const thumb=document.createElement("div"); thumb.className="media-thumb";
    if(m.type==="image"){
      const img=document.createElement("img"); img.src=m.url; thumb.appendChild(img);
    } else if(m.type==="video"){
      const v=document.createElement("video"); v.src=m.url; v.muted=true; v.preload="metadata"; thumb.appendChild(v);
    } else thumb.textContent="AUDIO";
    const name=document.createElement("div"); name.className="media-name"; name.textContent=m.name;
    const meta=document.createElement("div"); meta.className="media-meta";
    meta.textContent=`${m.type}${m.duration?` • ${fmt(m.duration)}`:""}`;
    const add=document.createElement("button"); add.textContent="Add to timeline";
    const target=document.createElement("select");target.className="pc-media-target";target.setAttribute("aria-label","Target track for "+m.name);
    const opt=document.createElement("option");opt.value="";opt.textContent="Auto track";target.append(opt);
    for(const t of state.project.tracks.filter(t=>trackAcceptsMedia(t,m))){const o=document.createElement("option");o.value=t.id;o.textContent=t.name;target.append(o);}
    const selected=selectedClip();if(selected&&trackAcceptsMedia(selected.track,m))target.value=selected.track.id;
    add.onclick=()=>{const t=state.project.tracks.find(t=>t.id===target.value);if(t&&trackAcceptsMedia(t,m))addMediaToTrack(m.id,t,state.currentTime);else addMediaToTimeline(m.id);};
    const remove=document.createElement('button');remove.type='button';remove.textContent='Remove media';remove.title='Remove from this project (undoable)';remove.setAttribute('aria-label','Remove '+m.name);remove.style.color='#f0a3a3';remove.onclick=()=>removeMedia(m.id);
    card.append(thumb,name,meta,target,add,remove);
    els.mediaBin.appendChild(card);
  }
}
function timelineWidth(){
  return Math.max(800,(projectDuration()+10)*state.pixelsPerSecond);
}
function renderRuler(){
  const width=timelineWidth(); els.ruler.style.width=width+"px";
  els.ruler.innerHTML="";
  const dur=width/state.pixelsPerSecond;
  const raw=75/state.pixelsPerSecond;
  const step=[.1,.2,.5,1,2,5,10,15,30,60,120,300,600,1800,3600].find(x=>x>=raw && dur/x<1500)||3600;
  const marker=document.createElement("div");marker.id="rulerPlayhead";els.ruler.append(marker);
  for(let t=0;t<=dur;t+=step){
    const mark=document.createElement("div"); mark.className="ruler-mark";
    mark.style.left=(t*state.pixelsPerSecond)+"px";
    mark.textContent=fmt(t);
    els.ruler.appendChild(mark);
  }
  updatePlayhead();
}
function renderTracks(){
  normalizeSelection();const main=$('.timeline-main'),sx=main.scrollLeft,sy=main.scrollTop;
  els.tracks.innerHTML=""; els.trackHeaders.innerHTML="";
  const width=timelineWidth(); els.tracks.style.width=width+"px";
  for(const track of state.project.tracks){
    const header=document.createElement("div"); header.className="track-header";
    const label=document.createElement("span"); label.textContent=track.name;
    const del=document.createElement("button"); del.textContent="×"; del.title="Delete track";
    del.onclick=()=>deleteTrack(track.id);
    const controls=document.createElement("div"); controls.className="pc-track-controls";
    const btn=(text,title,action,on=false)=>{const b=document.createElement("button");b.type="button";b.textContent=text;b.title=title;b.setAttribute("aria-label",title);b.classList.toggle("active",on);b.onclick=()=>{commitHistory();action();renderAll();};controls.append(b);};
    btn("↑","Move track up",()=>moveTrack(track,-1));btn("↓","Move track down",()=>moveTrack(track,1));
    btn("V","Hide/show track",()=>track.hidden=!track.hidden,track.hidden);
    btn("M","Mute/unmute track",()=>track.muted=!track.muted,track.muted);
    btn("L","Lock/unlock track",()=>track.locked=!track.locked,track.locked);
    btn("F","Filter lock: exclude from adjustment masks",()=>track.filterLocked=!track.filterLocked,track.filterLocked);
    label.title="Double-click to rename track";label.ondblclick=()=>{const name=prompt("Track name",track.name);if(name?.trim()){commitHistory();track.name=name.trim();renderAll();}};
    header.append(label,controls,del); els.trackHeaders.appendChild(header);

    const row=document.createElement("div"); row.className="track-row"; row.dataset.trackId=track.id;
    row.style.width=width+"px";row.classList.toggle("pc-hidden",!!track.hidden);row.classList.toggle("pc-locked",!!track.locked);
    row.addEventListener("pointerdown",(e)=>onTimelinePointerDown(e,track));
    for(const [a,b] of timelineGaps([track])){const g=document.createElement('div');g.className='pc-gap';g.style.left=a*state.pixelsPerSecond+'px';g.style.width=(b-a)*state.pixelsPerSecond+'px';g.dataset.gapStart=a;g.dataset.gapEnd=b;g.title='Select gap';g.classList.toggle('selected',state.selectedGap?.trackId===track.id&&Math.abs(state.selectedGap.a-a)<.0001&&Math.abs(state.selectedGap.b-b)<.0001);if(b-a>0&&((b-a)*state.pixelsPerSecond)>45)g.textContent='Gap';row.append(g);}
    row.addEventListener("dragover",(e)=>{
      const mediaId=state.dragMediaId;
      const media=mediaById(mediaId);
      if(!trackAcceptsMedia(track,media)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect="copy";
      row.classList.add("media-drop-target");
    });
    row.addEventListener("dragleave",(e)=>{
      if(!row.contains(e.relatedTarget)) row.classList.remove("media-drop-target");
    });
    row.addEventListener("drop",(e)=>{
      e.preventDefault();
      row.classList.remove("media-drop-target");
      const mediaId=e.dataTransfer.getData("text/pocketcut-media-id")||e.dataTransfer.getData("text/plain");
      const media=mediaById(mediaId);
      if(!trackAcceptsMedia(track,media)) return;
      const rect=row.getBoundingClientRect();
      const x=e.clientX-rect.left;
      const startTime=snapTime(x/state.pixelsPerSecond,null,media.type==="image"?5:media.duration||0);
      addMediaToTrack(mediaId,track,startTime);
    });
    for(const c of track.clips){
      const div=document.createElement("div");
      div.className=`clip ${c.type||track.type}${c.reverse?" reverse":""}${state.selectionIds.has(c.id)?" selected":""}`;
      div.dataset.clipId=c.id;
      div.style.left=(c.start*state.pixelsPerSecond)+"px";
      div.style.width=Math.max(8,c.duration*state.pixelsPerSecond)+"px";
      if(c.transitionIn && c.transitionIn!=="none")div.classList.add("pc-trans-in");if(c.transitionOut && c.transitionOut!=="none")div.classList.add("pc-trans-out");
      const title=document.createElement("div"); title.className="clip-title";
      title.textContent=c.type==="mask"?`${SHAPES[c.shape]||"Ellipse"} mask`:(c.type==="subtitle"||c.type==="text")?(c.text||(c.type==="text"?"Text":"Subtitle")):(mediaById(c.mediaId)?.name||"Missing media");
      const meta=document.createElement("div"); meta.className="clip-meta";
      meta.textContent=`${fmt(c.start)} • ${fmt(c.duration)}${(["video","audio"].includes(c.type) && Math.abs(clipSpeed(c)-1)>.001)?` • ${clipSpeed(c)}×`:""}`;
      div.append(title,meta);
      if((c.keyframes||[]).length){
        for(const k of c.keyframes){
          const marker=document.createElement("span"); marker.className="keyframe-marker";
          marker.style.left=`${clamp(k.time/c.duration,0,1)*100}%`; marker.title=`Keyframe ${fmt(k.time)} • ${k.easing||"linear"}`;
          div.appendChild(marker);
        }
      }
      const resizeHandle=document.createElement("span");
      resizeHandle.className="clip-resize-handle";
      resizeHandle.title=c.type==="image"?"Drag to change how long this image stays on screen":"Drag to change clip duration";
      resizeHandle.addEventListener("pointerdown",(e)=>startClipResize(e,c,track));
      div.appendChild(resizeHandle);
      div.addEventListener("pointerdown",(e)=>handleClipPointer(e,c,track));
      row.appendChild(div);
    }
    els.tracks.appendChild(row);
  }
  renderMarkers();main.scrollLeft=sx;main.scrollTop=sy;syncTimelineScroll();updatePlayhead();updateSelectionStatus();
}
function renderInspector(){
  const sel=selectedClip();
  els.inspector.innerHTML="";
  if(state.selectedGap&&!sel){els.inspectorHint.textContent='Gap selected';const g=state.selectedGap;const info=document.createElement('p');info.textContent=fmt(g.a)+' – '+fmt(g.b)+' · '+fmt(g.b-g.a);const b=document.createElement('button');b.textContent='Delete gap';b.onclick=()=>runGapTool('one');els.inspector.append(info,b);return;}
  if(state.selectionIds?.size>1&&sel){els.inspectorHint.textContent='Multiple clips selected';const p=document.createElement('p');p.textContent=state.selectionIds.size+' clips';els.inspector.append(p);for(const [label,fn] of [['Delete',deleteSelected],['Duplicate',duplicateSelected],['Copy',copySelection],['Clear selection',clearSelection]]){const b=document.createElement('button');b.textContent=label;b.onclick=fn;els.inspector.append(b);}return;}
  if(!sel){
    els.inspectorHint.textContent="Select a clip";
    const p=document.createElement("div"); p.className="placeholder"; p.textContent="Clip controls will appear here.";
    els.inspector.appendChild(p); return;
  }
  const {clip:c}=sel;
  if(sel.track.locked){els.inspectorHint.textContent="Track locked";els.inspector.textContent="Unlock the track to edit this clip.";return;}
  els.inspectorHint.textContent=c.type==="subtitle"?"Subtitle selected":c.type==="text"?"Text selected":"Clip selected";
  const visualNow=visualPropsAt(c,state.currentTime);
  const textFields = [
    ["Text","text","text"],["Start","start","number"],["Duration","duration","number"],
    ["Text size","fontScale","number"],["Width","textWidth","number"],
    ["X position","x","number"],["Y position","y","number"],
    ["Text color","color","color"],["Box color","bgColor","color"],["Box opacity","bgOpacity","number"]
  ];
  const fields = c.type==="mask" ? [["Start","start","number"],["Duration","duration","number"],["Opacity","opacity","number"],["Scale","scale","number"],["X position","x","number"],["Y position","y","number"],["Rotation","rotation","number"]] : c.type==="subtitle" ? textFields : c.type==="text" ? textFields : [
    ["Start","start","number"],["Duration","duration","number"],
    ...(["video","audio"].includes(c.type) ? [["Speed ×","speed","number"]] : []),
    ["Trim in","trimIn","number"],
    ["Fade in","fadeIn","number"],["Fade out","fadeOut","number"],["Opacity","opacity","number"],
    ["Scale","scale","number"],["X position","x","number"],["Y position","y","number"],
    ["Rotation","rotation","number"],["Volume","volume","number"]
  ];
  if(c.type!=="audio"){
    fields.push(["Stretch X ×","stretchX","number"],["Stretch Y ×","stretchY","number"],["Rotate X (°)","rotationX","number"],["Rotate Y (°)","rotationY","number"]);
    if(["text","subtitle"].includes(c.type))fields.push(["Rotate Z (°)","rotation","number"],["Scale","scale","number"],["Opacity","opacity","number"]);
    else{const z=fields.find(f=>f[1]==="rotation");if(z)z[0]="Rotate Z (°)";}
  }
  const basic=document.createElement("div");basic.className="pc-field-grid";els.inspector.append(makeSection("Clip properties",basic,true));
  for(const [label,key,type] of fields.filter(f=>c.type!=="audio" || !["opacity","scale","x","y","rotation"].includes(f[1]))){
    const lab=document.createElement("label"); lab.textContent=label;
    const input=document.createElement(type==="text"?"textarea":"input");
    if(type!=="text") input.type=type;
    if(type==="number"){
      input.step=(["start","duration","trimIn","fadeIn","fadeOut"].includes(key))?"0.1":"0.01";
      if(["opacity","bgOpacity"].includes(key)){input.min="0";input.max="1";} if(["x","y"].includes(key)){input.min="-100";input.max="100";input.step=".1";lab.textContent=label+" (% from center)";}
      if(key==="textWidth"){input.min=".08";input.max=".98";input.step=".01";}
      if(["scale","stretchX","stretchY"].includes(key)){input.min=".05";input.max="10";}
      if(["rotation","rotationX","rotationY"].includes(key)){input.min="-36000";input.max="36000";input.step="1";}
      if(key==="volume"){input.min="0";input.max=String(MAX_VOLUME);lab.textContent="Volume × (1 = original)";}
      if(key==="speed"){input.min=".25";input.max="100";input.step=".25";}
      if(key==="fontScale"){input.min=".015";input.max=".20";input.step=".005";}
    }
    input.value=keyframeable(c,key) ? visualNow[key] : (c[key] ?? defaultClipValue(key));
    if(["x","y"].includes(key))input.value=Number(((Number(input.value)-.5)*100).toFixed(3));
    input.onchange=()=>{
      commitHistory();
      let value=type==="number"?Number(input.value):input.value;
      if(type==="number"){if(!Number.isFinite(value))return; if(input.min!=="")value=Math.max(Number(input.min),value);if(input.max!=="")value=Math.min(Number(input.max),value);if(["start","trimIn","fadeIn","fadeOut"].includes(key))value=Math.max(0,value);}
      if(key==="x"||key==="y")value=.5+value/100;
      if(key==="speed"){
        setClipSpeed(c,value);
      }else if(key==="duration"){
        setClipDuration(c,value);
      }else writeAnimated(c,key,value);
      refreshClipUI();refreshKeyframePanel(c);
      if(key==='text')els.inspector.querySelector('.pc-typography')?.dispatchEvent(new Event('pc-text-change'));
    };
    lab.appendChild(input); basic.appendChild(lab);
  }
  if(c.type==="image"){
    const durationTools=document.createElement("div");
    durationTools.className="duration-tools";

    const minus=document.createElement("button");
    minus.type="button";
    minus.textContent="−1s";
    minus.onclick=()=>{commitHistory();setClipDuration(c,c.duration-1);renderAll();};

    const plus=document.createElement("button");
    plus.type="button";
    plus.textContent="+1s";
    plus.onclick=()=>{commitHistory();setClipDuration(c,c.duration+1);renderAll();};

    const plusFive=document.createElement("button");
    plusFive.type="button";
    plusFive.textContent="+5s";
    plusFive.onclick=()=>{commitHistory();setClipDuration(c,c.duration+5);renderAll();};

    durationTools.append(minus,plus,plusFive);
    els.inspector.appendChild(durationTools);
  }

  if(["text","subtitle"].includes(c.type))renderTypographyInspector(c);
  renderEffectInspector(c,sel.track);
  renderKeyframeEditor(c);
}
function renderKeyframeEditor(c){
  const box=document.createElement("div"); box.className="keyframe-editor";
  const head=document.createElement("div"); head.className="keyframe-head";
  const titleWrap=document.createElement("div");
  const title=document.createElement("strong"); title.textContent="Keyframes";
  const hint=document.createElement("span"); hint.textContent="Transforms • filters • blur • audio • text • easing";
  titleWrap.append(title,hint);
  const add=document.createElement("button"); add.textContent="◇ Add/update at playhead";
  add.onclick=()=>{
    if(state.currentTime<c.start || state.currentTime>c.start+c.duration) state.currentTime=c.start;
    commitHistory(); upsertKeyframe(c,state.currentTime-c.start); renderAll();
  };
  head.append(titleWrap,add); box.appendChild(head);
  const dragHelp=document.createElement("div"); dragHelp.className="keyframe-drag-help";
  dragHelp.textContent="Add a keyframe first, move the playhead within the clip, then change any supported property (including filters, blur or audio). Changes create or update a keyframe automatically. Type/preset switches are stepped; numeric values and colours interpolate.";
  box.appendChild(dragHelp);
  const list=document.createElement("div"); list.className="keyframe-list";
  const frames=(c.keyframes||[]).slice().sort((a,b)=>a.time-b.time);
  if(!frames.length){
    const empty=document.createElement("span"); empty.className="muted";
    empty.textContent="No keyframes yet. Set the initial values, then add a keyframe to start animating."; list.appendChild(empty);
  }else{
    frames.forEach((k,index)=>{
      const row=document.createElement("div"); row.className="keyframe-row";
      const jump=document.createElement("button"); jump.textContent=`◇ ${fmt(k.time)}`;
      jump.onclick=()=>{state.currentTime=c.start+k.time;renderAll();};

      const easing=document.createElement("select");
      easing.className="keyframe-easing";
      easing.title=index===frames.length-1 ? "Easing is used when another keyframe follows this one." : "Transition from this keyframe to the next.";
      for(const [value,label] of KEYFRAME_EASINGS){
        const option=document.createElement("option");
        option.value=value; option.textContent=label;
        easing.appendChild(option);
      }
      easing.value=k.easing||"linear";
      easing.onchange=()=>{
        commitHistory();
        k.easing=easing.value;
        renderPreview();
        renderTracks();
      };

      const del=document.createElement("button"); del.textContent="Delete";
      del.onclick=()=>{commitHistory();c.keyframes.splice(c.keyframes.indexOf(k),1);renderAll();};
      row.append(jump,easing,del); list.appendChild(row);
    });
  }
  box.appendChild(list); els.inspector.appendChild(box);
}
function defaultClipValue(k){
  return ({trimIn:0,fadeIn:0,fadeOut:0,opacity:1,scale:1,x:.5,y:.5,rotation:0,volume:1,speed:1,fontScale:.045,textWidth:.7,color:"#ffffff",bgColor:"#000000",bgOpacity:0}[k] ?? 0);
}
function renderAll(){
  if(state.isExporting)return;
  normalizeSelection();if(state.isPlaying)state.playDuration=projectDuration();
  const live=new Set(state.project.tracks.flatMap(t=>t.clips.map(c=>c.id)));for(const [id,r] of state.clipRuntime)if(!live.has(id)){r.el.pause();r.audioFx?.dispose();state.clipRuntime.delete(id);}
  els.projectNameLabel.textContent=state.project.name;
  const sel=selectedClip();
  els.previewStage?.classList.toggle("position-edit",!!sel && ["video","image","text","subtitle","mask"].includes(sel.clip.type) && !state.isPlaying);
  renderMediaBin(); renderRuler(); renderTracks(); renderInspector(); renderPreview(); updateTimeLabel();
  $("#undoBtn").disabled=!state.history.length; $("#redoBtn").disabled=!state.future.length;
}
function updatePlayhead(){
  const x=state.currentTime*state.pixelsPerSecond;els.playhead.style.left=x+'px';
  const head=$('#rulerPlayhead');if(head)head.style.left=x+'px';
}
function syncTimelineScroll(){const main=$('.timeline-main'),side=$('.timeline-side');const pad=Math.max(0,main.offsetHeight-main.clientHeight);side.style.paddingBottom=pad+'px';side.scrollTop=main.scrollTop;els.playhead.style.height=Math.max(main.clientHeight,els.ruler.offsetHeight+els.tracks.offsetHeight)+'px';}

function updateTimeLabel(){const text=`${fmt(state.currentTime)} / ${fmt(state.playDuration??projectDuration())}`;if(els.timeLabel.textContent!==text)els.timeLabel.textContent=text; }

async function readMediaMeta(file,url,type){
  if(type==="image"){
    return await new Promise(resolve=>{
      const img=new Image();
      img.onload=()=>resolve({duration:5,width:img.naturalWidth,height:img.naturalHeight});
      img.onerror=()=>resolve({duration:5,width:0,height:0});
      img.src=url;
    });
  }
  const el=document.createElement(type==="video"?"video":"audio");
  el.preload="metadata"; el.src=url;
  return await new Promise(resolve=>{
    el.onloadedmetadata=()=>resolve({duration:Number.isFinite(el.duration)?el.duration:10,width:el.videoWidth||0,height:el.videoHeight||0});
    el.onerror=()=>resolve({duration:10,width:0,height:0});
  });
}
function detectType(file){
  if(file.type.startsWith("video/")) return "video";
  if(file.type.startsWith("audio/")) return "audio";
  if(file.type.startsWith("image/")||/\.(gif|png|jpe?g|webp|svg|bmp|avif)$/i.test(file.name)) return "image";
  return null;
}
async function importFiles(files){
  for(const file of files){
    const type=detectType(file); if(!type) continue;
    const id=uid(); const url=URL.createObjectURL(file);
    const meta=await readMediaMeta(file,url,type);
    const media={id,name:file.name,type,mime:file.type,size:file.size,url,blob:file,...meta};
    state.media.push(media);
    try{
      await dbPut(MEDIA_STORE,{id,blob:file,meta:{name:file.name,type,mime:file.type,size:file.size,...meta}});
    }catch{}
  }
  renderAll();
}
async function loadMediaFromDB(){
  pausePreviewPlayback();
  for(const r of state.clipRuntime.values())r.audioFx?.dispose();
  state.clipRuntime.clear();
  state.mediaRuntime.forEach(r=>{try{URL.revokeObjectURL(r.url)}catch{}});
  state.mediaRuntime.clear();
  const loaded=[];
  for(const m of state.media){
    const row=await dbGet(MEDIA_STORE,m.id);
    if(row?.blob){
      loaded.push({...m,...row.meta,blob:row.blob,url:URL.createObjectURL(row.blob)});
    }else loaded.push({...m,url:""});
  }
  state.media=loaded;
}

function preferredTrackForMedia(m){
  if(m.type==="audio") return state.project.tracks.find(t=>t.type==="audio"&&!t.locked);
  return state.project.tracks.find(t=>m.type==="image"&&t.type==="image"&&!t.locked)||state.project.tracks.find(t=>t.type==="video"&&!t.locked);
}
function trackAcceptsMedia(track,m){
  if(!track||!m||track.locked) return false;
  if(m.type==="audio") return track.type==="audio";
  if(m.type==="image")return ["video","overlay","image"].includes(track.type);
  if(m.type==="video") return track.type==="video"||track.type==="overlay";
  return false;
}
function addMediaToTrack(mediaId,track,startTime){
  const m=mediaById(mediaId); if(!m||!trackAcceptsMedia(track,m)) return false;
  commitHistory();
  const c={
    id:uid(),
    type:m.type==="audio"?"audio":m.type==="image"?"image":"video",
    mediaId:m.id,
    start:Math.max(0,Number(startTime)||0),
    duration:m.type==="image"?5:Math.max(.1,m.duration||5),
    trimIn:0,
    speed:1,
    fadeIn:0,
    fadeOut:0,
    opacity:1,
    scale:1,
    x:.5,
    y:.5,
    rotation:0,
    volume:1
  };
  track.clips.push(c);
  state.selectedClipId=c.id;
  state.currentTime=c.start;
  renderAll();
  return true;
}
function addMediaToTimeline(mediaId){
  const m=mediaById(mediaId); if(!m) return;
  let track=preferredTrackForMedia(m);
  if(!track){
    track={id:uid(),type:m.type==="audio"?"audio":"video",name:m.type==="audio"?"Audio":"Video",clips:[]};
    state.project.tracks.push(track);
  }
  addMediaToTrack(mediaId,track,state.currentTime);
}
function addTrack(type){
  commitHistory();
  const count=state.project.tracks.filter(t=>t.type===type).length+1;
  state.project.tracks.push({id:uid(),type,name:`${type[0].toUpperCase()+type.slice(1)} ${count}`,clips:[]});
  renderAll();
}
function deleteTrack(id){
  const t=state.project.tracks.find(x=>x.id===id); if(!t||t.locked) return;
  if(t.clips.length && !confirm("Delete this track and all clips on it?")) return;
  commitHistory();
  state.project.tracks=state.project.tracks.filter(x=>x.id!==id);
  if(t.clips.some(c=>c.id===state.selectedClipId)) state.selectedClipId=null;
  renderAll();
}
function splitSelected(){if(state.isExporting)return;const entries=selectedEntries().filter(({clip:c})=>state.currentTime>c.start+.05&&state.currentTime<c.start+c.duration-.05);if(!entries.length||entries.some(o=>o.track.locked))return;commitHistory();const ids=entries.map(o=>splitClipAt(o.clip,o.track,state.currentTime));state.selectionIds=new Set(ids);state.selectedClipId=ids.at(-1);renderAll();}
function splitClipAt(c,track,at){
  const originalDuration=c.duration;
  const originalTrim=Number(c.trimIn)||0;
  const speed=clipSpeed(c);
  const leftDur=at-c.start;
  const right=deepClone(c); right.id=uid(); right.start=at; right.duration=originalDuration-leftDur;
  delete c.transitionOut;delete right.transitionIn;
  if(c.type==="video"||c.type==="audio"){
    if(c.reverse){
      c.trimIn=originalTrim+(originalDuration-leftDur)*speed;
      right.trimIn=originalTrim;
    }else{
      right.trimIn=originalTrim+leftDur*speed;
    }
  }
  if(c.type==="image"&&/gif/i.test(mediaById(c.mediaId)?.mime||""))right.trimIn=originalTrim+leftDur;
  const splitPose=visualPropsAt(c,at);
  c.duration=leftDur;
  if(Array.isArray(c.keyframes)&&c.keyframes.length){
    const originalFrames=deepClone(c.keyframes);
    c.keyframes=originalFrames.filter(k=>k.time<=leftDur+.0001).map(k=>({...k,time:clamp(k.time,0,leftDur)}));
    right.keyframes=originalFrames.filter(k=>k.time>=leftDur-.0001).map(k=>({...k,time:clamp(k.time-leftDur,0,right.duration)}));
    if(!c.keyframes.some(k=>Math.abs(k.time-leftDur)<.0001))c.keyframes.push({...splitPose,time:leftDur,easing:'linear'});
    if(!right.keyframes.some(k=>k.time<.0001))right.keyframes.unshift({...splitPose,time:0,easing:originalFrames.filter(k=>k.time<leftDur).at(-1)?.easing||'linear'});
  }
  track.clips.push(right);return right.id;
}
function duplicateSelected(){if(state.isExporting)return;const entries=selectedEntries();if(!entries.length||entries.some(o=>o.track.locked))return;commitHistory();const first=Math.min(...entries.map(o=>o.clip.start)),end=Math.max(...entries.map(o=>o.clip.start+o.clip.duration));const ids=[];for(const {clip,track} of entries){const c=deepClone(clip);c.id=uid();c.start+=end-first;track.clips.push(c);ids.push(c.id);}state.selectionIds=new Set(ids);state.selectedClipId=ids.at(-1);renderAll();}
function deleteSelected(){if(state.isExporting)return;if(state.selectedGap&&!state.selectedClipId){runGapTool('one');return;}const entries=selectedEntries();if(!entries.length||entries.some(o=>o.track.locked))return;commitHistory();for(const t of state.project.tracks)t.clips=t.clips.filter(c=>!state.selectionIds.has(c.id));state.selectedClipId=null;state.selectionIds.clear();renderAll();}
function detachAudio(){
  if(selectedClip()?.track.locked||state.isExporting)return;
  const sel=selectedClip(); if(!sel || sel.clip.type!=="video") return;
  const audioTrack=state.project.tracks.find(t=>t.type==="audio"&&!t.locked) || {id:uid(),type:"audio",name:"Audio",clips:[]};
  if(!state.project.tracks.includes(audioTrack)) state.project.tracks.push(audioTrack);
  commitHistory();
  const c=sel.clip;
  audioTrack.clips.push({
    id:uid(),type:"audio",mediaId:c.mediaId,start:c.start,duration:c.duration,trimIn:c.trimIn||0,
    fadeIn:c.fadeIn||0,fadeOut:c.fadeOut||0,volume:1,speed:clipSpeed(c),reverse:!!c.reverse,detachedFrom:c.id
  });
  const detached=audioTrack.clips[audioTrack.clips.length-1];
  for(const key of ['voiceEffect','voiceStrength','pitch','pan','bass','mid','treble','highpass','lowpass','compress','threshold','echo','echoTime','muted','channelMode','stereoWidth','outputDb','notch','presence','tremolo','tremoloRate','distortion','chorus','compRatio','compAttack','compRelease','limiter'])if(c[key]!==undefined)detached[key]=c[key];
  detached.volume=c.volume??1;
  if(c.keyframes?.length)detached.keyframes=c.keyframes.map(k=>({time:k.time,easing:k.easing,...Object.fromEntries(Object.keys(AUDIO_ANIM).filter(key=>k[key]!=null).map(key=>[key,k[key]]))}));
  c.volume=0;for(const k of c.keyframes||[])k.volume=0;
  renderAll();
}
function reverseSelected(){
  if(selectedClip()?.track.locked||state.isExporting)return;
  const sel=selectedClip();
  if(!sel || !["video","audio"].includes(sel.clip.type)) return;
  commitHistory();
  sel.clip.reverse=!sel.clip.reverse;
  pausePreviewPlayback();
  state.clipRuntime.get(sel.clip.id)?.audioFx?.dispose();state.clipRuntime.delete(sel.clip.id);
  renderAll();
}
function addTextOverlay(){
  commitHistory();
  let track=state.project.tracks.find(t=>t.type==="text"&&!t.locked);
  if(!track){
    track={id:uid(),type:"text",name:"Text",clips:[]};
    // Keep text above subtitles in the visual stack/order.
    const subIndex=state.project.tracks.findIndex(t=>t.type==="subtitle");
    if(subIndex>=0) state.project.tracks.splice(subIndex,0,track);
    else state.project.tracks.push(track);
  }
  const c={
    id:uid(),
    type:"text",
    text:"Text",
    start:state.currentTime,
    duration:5,
    fontScale:.06,
    textWidth:.55,
    x:.5,
    y:.5,
    color:"#ffffff",
    bgColor:"#000000",
    bgOpacity:0
  };
  track.clips.push(c);
  state.selectedClipId=c.id;
  renderAll();
}
function addSubtitle(){
  $("#subtitleStart").value=state.currentTime.toFixed(1);
  $("#subtitleText").value="";
  els.subtitleDialog.showModal();
}
function saveSubtitle(){
  const text=$("#subtitleText").value.trim(); if(!text) return;
  const start=Math.max(0,Number($("#subtitleStart").value)||0);
  const duration=Math.max(.1,Number($("#subtitleDuration").value)||3);
  commitHistory();
  let t=state.project.tracks.find(x=>x.type==="subtitle"&&!x.locked);
  if(!t){t={id:uid(),type:"subtitle",name:"Subtitles",clips:[]};state.project.tracks.push(t);}
  const c={id:uid(),type:"subtitle",text,start,duration,fontScale:.045,textWidth:.86,x:.5,y:.90,color:"#ffffff",bgColor:"#000000",bgOpacity:0};
  t.clips.push(c); state.selectedClipId=c.id;
  els.subtitleDialog.close(); renderAll();
}

function onTimelinePointerDown(e,track){
  if(e.target.closest(".clip")||state.isExporting) return;
  if(e.button!==0)return;$('.timeline-main').focus({preventScroll:true});
  state.gapTrackId=track.id;
  state.selectedClipId=null;state.selectionIds.clear();state.selectedGap=null;
  const rect=e.currentTarget.getBoundingClientRect();
  const x=e.clientX-rect.left;
  state.currentTime=clamp(x/state.pixelsPerSecond,0,projectDuration()+10);
  const gap=timelineGaps([track]).find(([a,b])=>state.currentTime>=a&&state.currentTime<b);if(gap)state.selectedGap={trackId:track.id,a:gap[0],b:gap[1]};
  renderAll();
}

function startClipResize(e,c,track){
  if(track.locked||state.isExporting)return;
  e.preventDefault();
  e.stopPropagation();
  state.selectedGap=null;state.selectionIds=new Set([c.id]);state.selectedClipId=c.id;
  commitHistory();

  const startX=e.clientX;
  const originalDuration=Math.max(.05,Number(c.duration)||.05);
  const original=deepClone(c);

  const move=(ev)=>{
    const dx=ev.clientX-startX;
    const proposed=snapTime(c.start+originalDuration+dx/state.pixelsPerSecond,c.id,0)-c.start;
    Object.assign(c,deepClone(original));setClipDuration(c,proposed);
    const node=els.tracks.querySelector(`[data-clip-id="${CSS.escape(c.id)}"]`);if(node){node.style.width=Math.max(8,c.duration*state.pixelsPerSecond)+'px';const meta=node.querySelector('.clip-meta');if(meta)meta.textContent=`${fmt(c.start)} • ${fmt(c.duration)}`;}
    if(state.isPlaying)state.playDuration=projectDuration();requestPreviewRefresh();updatePlayhead();updateTimeLabel();
  };

  const up=()=>{
    window.removeEventListener("pointermove",move);
    window.removeEventListener("pointerup",up);window.removeEventListener("pointercancel",up);
    renderAll();
  };

  window.addEventListener("pointermove",move);
  window.addEventListener("pointerup",up);window.addEventListener("pointercancel",up);
}

function handleClipPointer(e,c,track){
 if(e.button!==0||state.isExporting)return;e.stopPropagation();$('.timeline-main').focus({preventScroll:true});state.selectedGap=null;state.gapTrackId=track.id;
 if(e.ctrlKey||e.metaKey||e.shiftKey||state.multiMode){
  if(e.shiftKey&&state.selectedClipId){const ordered=state.project.tracks.flatMap(t=>t.clips.slice().sort((a,b)=>a.start-b.start));const a=ordered.findIndex(x=>x.id===state.selectedClipId),b=ordered.findIndex(x=>x.id===c.id);if(a>=0&&b>=0)for(const x of ordered.slice(Math.min(a,b),Math.max(a,b)+1))state.selectionIds.add(x.id);}
  else if(state.selectionIds.has(c.id))state.selectionIds.delete(c.id);else state.selectionIds.add(c.id);
  state.selectedClipId=state.selectionIds.has(c.id)?c.id:[...state.selectionIds].at(-1)||null;renderAll();return;
 }
 if(!state.selectionIds.has(c.id)){state.selectionIds=new Set([c.id]);}state.selectedClipId=c.id;startClipDrag(e,c,track);
}
function startClipDrag(e,c,track){
 const group=selectedEntries();if(group.some(o=>o.track.locked)){renderAll();return;}
 const startX=e.clientX,startY=e.clientY,main=$('.timeline-main'),scrollX=main.scrollLeft,original=group.map(o=>({...o,start:o.clip.start}));let moved=false,delta=0;
 const compatible=t=>t&&!t.locked&&(c.type==='audio'?t.type==='audio':c.type==='subtitle'?t.type==='subtitle':c.type==='text'?t.type==='text':c.type==='mask'?t.type==='mask':c.type==='image'?['image','video','overlay'].includes(t.type):['video','overlay'].includes(t.type));
 const move=ev=>{if(!moved&&Math.hypot(ev.clientX-startX,ev.clientY-startY)<4)return;if(!moved){commitHistory();moved=true;}const dx=ev.clientX-startX+main.scrollLeft-scrollX;const anchor=original.find(o=>o.clip.id===c.id);delta=snapTime(anchor.start+dx/state.pixelsPerSecond,c.id,c.duration,ev.altKey)-anchor.start;delta=Math.max(delta,-Math.min(...original.map(o=>o.start)));for(const o of original){o.clip.start=o.start+delta;const node=els.tracks.querySelector(`[data-clip-id="${CSS.escape(o.clip.id)}"]`);if(node)node.style.left=o.clip.start*state.pixelsPerSecond+'px';}document.querySelectorAll('.track-drop-target').forEach(x=>x.classList.remove('track-drop-target'));if(group.length===1){const row=document.elementFromPoint(ev.clientX,ev.clientY)?.closest('.track-row'),target=state.project.tracks.find(t=>t.id===row?.dataset.trackId);if(compatible(target))row.classList.add('track-drop-target');}requestPreviewRefresh();};
 const up=ev=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up);window.removeEventListener('pointercancel',up);if(moved&&ev.type!=='pointercancel'&&group.length===1){const row=document.elementFromPoint(ev.clientX,ev.clientY)?.closest('.track-row'),target=state.project.tracks.find(t=>t.id===row?.dataset.trackId);if(target!==track&&compatible(target)){track.clips=track.clips.filter(x=>x!==c);target.clips.push(c);}}if(!moved&&group.length>1){state.selectionIds=new Set([c.id]);}renderAll();};
 window.addEventListener('pointermove',move);window.addEventListener('pointerup',up);window.addEventListener('pointercancel',up);
}

function tick(ts){
  if(!state.isPlaying) return;
  if(!state.lastTick) state.lastTick=ts;
  const dt=(ts-state.lastTick)/1000; state.lastTick=ts;
  state.currentTime+=dt;
  const dur=state.playDuration??projectDuration();
  if(state.currentTime>=dur){state.currentTime=dur;pause();return;}

  const mobile=window.matchMedia?.("(max-width: 800px)")?.matches;
  const targetFps=state.previewQuality==="low"?20:mobile?24:30;
  const interval=1000/targetFps;
  if(!state.lastPreviewFrame || ts-state.lastPreviewFrame>=interval-.75){
    state.lastPreviewFrame=ts;
    renderPreview();
    updatePlayhead();
    updateTimeLabel();
  }
  updatePlayhead();
  state.raf=requestAnimationFrame(tick);
}
function syncPlayButtons(){
  if(state.isPlaying){
    els.playBtn.textContent="❚❚ Pause";
    if(els.previewPlayBtn){
      els.previewPlayBtn.classList.add("is-playing");
      els.previewPlayBtn.setAttribute("aria-label","Video is playing");
    }
  }else{
    els.playBtn.textContent="▶ Play";
    if(els.previewPlayBtn){
      els.previewPlayBtn.classList.remove("is-playing");
      els.previewPlayBtn.innerHTML='<span class="preview-play-icon">▶</span><span class="preview-play-label">Play</span>';
      els.previewPlayBtn.setAttribute("aria-label","Play video");
    }
  }
}
function play(){
  if(state.isExporting)return;
  ensurePreviewAudio();
  if(projectDuration()<=0) return;
  if(state.currentTime>=projectDuration()) state.currentTime=0;
  state.playDuration=projectDuration();
  state.isPlaying=true;
  state.lastTick=0;
  state.lastPreviewFrame=0;
  syncPlayButtons();
  // Start media immediately from the user gesture so mobile browsers allow playback.
  syncPreviewPlayback();
  state.raf=requestAnimationFrame(tick);
}
function pause(){
  state.isPlaying=false;state.playDuration=null;
  pausePreviewPlayback();
  syncPlayButtons();
  cancelAnimationFrame(state.raf);
  renderPreview();updatePlayhead();updateTimeLabel();
}
function togglePlay(){state.isPlaying?pause():play();}
function seekBy(delta){
  state.currentTime=clamp(state.currentTime+delta,0,projectDuration());
  renderPreview();updatePlayhead();updateTimeLabel();renderInspector();
}

async function createBackup(kind="auto"){
  const entry={id:uid(),projectId:state.project.id,kind,createdAt:Date.now(),data:serializeProject()};
  await dbPut(BACKUP_STORE,entry);
  const all=(await dbAll(BACKUP_STORE)).filter(x=>x.projectId===state.project.id).sort((a,b)=>b.createdAt-a.createdAt);
  for(const old of all.slice(5)) await dbDelete(BACKUP_STORE,old.id);
  if(els.backupDialog.open) renderBackupList();
}
async function renderBackupList(){
  const list=$("#backupList"); list.innerHTML="";
  const all=(await dbAll(BACKUP_STORE)).filter(x=>x.projectId===state.project.id).sort((a,b)=>b.createdAt-a.createdAt);
  if(!all.length){list.innerHTML='<div class="placeholder">No backups yet.</div>';return;}
  for(const b of all){
    const item=document.createElement("div"); item.className="backup-item";
    const info=document.createElement("div");
    const title=document.createElement("strong"); title.textContent=b.kind==="auto"?"Autosave":"Manual backup";
    const small=document.createElement("small");
    const d=new Date(b.createdAt);
    const dur=Math.max(...b.data.project.tracks.flatMap(t=>t.clips.map(c=>c.start+c.duration)),0);
    small.textContent=`${d.toLocaleString()} • ${fmt(dur)} project`;
    info.append(title,small);
    const acts=document.createElement("div"); acts.className="backup-item-actions";
    const restore=document.createElement("button"); restore.textContent="Restore";
    restore.onclick=()=>{if(confirm("Restore this backup? Current unsaved changes will be replaced.")){applyProjectData(b.data);els.backupDialog.close();}};
    const del=document.createElement("button"); del.textContent="Delete"; del.onclick=async()=>{await dbDelete(BACKUP_STORE,b.id);renderBackupList();};
    acts.append(restore,del); item.append(info,acts); list.appendChild(item);
  }
}
function scheduleAutosave(){
  if(state.autosaveTimer) clearInterval(state.autosaveTimer);
  const mins=Number(state.project.backupInterval)||0;
  if(mins>0) state.autosaveTimer=setInterval(()=>createBackup("auto"),mins*60*1000);
  updateBackupWindowText();
}
function updateBackupWindowText(){
  const mins=Number(state.project.backupInterval)||0;
  $("#backupWindowText").textContent=mins?`Up to approximately ${mins*5} minutes of autosave history (5 backups total).`:"Automatic backups are disabled.";
}
function syncSettingsUI(){
  $("#projectNameInput").value=state.project.name;$("#projectNotes").value=state.project.notes||"";
  $("#backupIntervalSelect").value=String(state.project.backupInterval??15);
  $("#aspectSelect").value=state.project.aspect||"16:9";
  $("#customWidth").value=state.project.customWidth||1920;$("#customHeight").value=state.project.customHeight||1080;
  $("#transparentBackground").checked=!!state.project.transparent;
  $("#backgroundColor").value=state.project.backgroundColor||'#000000';
  $("#customSizeFields").hidden=$("#aspectSelect").value!=="custom";
  updateBackupWindowText();
}
function saveSettings(){
  commitHistory();
  state.project.name=$("#projectNameInput").value.trim()||"Untitled project";state.project.notes=$("#projectNotes").value;
  state.project.backupInterval=Number($("#backupIntervalSelect").value);
  state.project.aspect=$("#aspectSelect").value;
  state.project.customWidth=evenDimension($("#customWidth").value,1920);state.project.customHeight=evenDimension($("#customHeight").value,1080);
  state.project.transparent=$("#transparentBackground").checked;state.project.backgroundColor=$("#backgroundColor").value;
  els.settingsDialog.close();
  scheduleAutosave(); renderAll();
}
function downloadJSON(){
  const blob=new Blob([JSON.stringify(serializeProject(),null,2)],{type:"application/json"});
  const a=document.createElement("a");
  a.href=URL.createObjectURL(blob); a.download=`${state.project.name.replace(/[^\w-]+/g,"_")||"pocketcut"}.json`; a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
async function importProjectFile(file){
  const text=await file.text(); applyProjectData(JSON.parse(text));
}
async function restoreLatestSession(){
  const all=(await dbAll(BACKUP_STORE)).filter(x=>x.projectId===state.project.id).sort((a,b)=>b.createdAt-a.createdAt);
  if(all.length){
    state.project=all[0].data.project;
    state.media=all[0].data.media||[];
    await loadMediaFromDB();
  }
}

async function syncVideoFramesForTime(t){
  const jobs=[];
  for(const track of state.project.tracks){
    if(!(track.type==="video" || track.type==="overlay")) continue;
    for(const c of track.clips){
      if(c.type!=="video" || !clipIsActive(c,t)) continue;
      const media=mediaById(c.mediaId);
      if(!media) continue;
      const runtime=createClipRuntime(c,media);
      const el=runtime?.el;
      if(!el || el.readyState<1) continue;
      const target=clamp(clipLocalTime(c,t),0,Math.max(0,(media.duration||0)-.01));
      if(Math.abs((el.currentTime||0)-target)<=.018) continue;
      jobs.push(new Promise(resolve=>{
        const done=()=>{el.removeEventListener("seeked",done);resolve();};
        el.addEventListener("seeked",done,{once:true});
        try{el.currentTime=target;}catch{done();}
        setTimeout(done,180);
      }));
    }
  }
  if(jobs.length) await Promise.all(jobs);
}

async function decodeMediaAudio(mediaId,audioContext,cache){
  if(cache.has(mediaId)) return cache.get(mediaId);
  const blob=mediaById(mediaId)?.blob || (await dbGet(MEDIA_STORE,mediaId))?.blob;
  if(!blob){cache.set(mediaId,null);return null;}
  try{
    const bytes=await blob.arrayBuffer();
    const decoded=await audioContext.decodeAudioData(bytes);
    cache.set(mediaId,decoded); return decoded;
  }catch(err){
    console.warn("Could not decode audio",err); cache.set(mediaId,null); return null;
  }
}

function reversedAudioSegment(ctx,buffer,offset,duration){
  const frames=Math.max(1,Math.floor(duration*buffer.sampleRate));
  const out=ctx.createBuffer(buffer.numberOfChannels,frames,buffer.sampleRate);
  const start=Math.max(0,Math.floor(offset*buffer.sampleRate));
  for(let ch=0;ch<buffer.numberOfChannels;ch++){
    const src=buffer.getChannelData(ch);
    const dst=out.getChannelData(ch);
    for(let i=0;i<frames;i++){
      const sourceIndex=start+(frames-1-i);
      dst[i]=(sourceIndex>=0 && sourceIndex<src.length)?src[sourceIndex]:0;
    }
  }
  return out;
}

async function renderAudioMix(duration,status,sampleRate=44100){
  const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;
  if(!Offline) return {buffer:null,skipped:["Audio mixing is unavailable in this browser"]};
  const offline=new Offline($('#exportAudioChannels')?.value==='mono'?1:2,Math.max(1,Math.ceil(duration*sampleRate)),sampleRate);
  const cache=new Map(), skipped=[];
  const candidates=[];
  for(const track of state.project.tracks){
    if(track.muted)continue;
    for(const c of track.clips){
      const media=mediaById(c.mediaId);
      if(c.muted||!media || !["audio","video"].includes(media.type)) continue;
      if(track.type==="audio" || c.type==="audio" || c.type==="video") candidates.push(c);
    }
  }
  let n=0;
  for(const c of candidates){
    if(state.isExporting)exportCheck();
    n++; if(status) status.textContent=`Preparing audio ${n}/${candidates.length}…`;
    if(peakVolume(c)<=0) continue;
    const buffer=await decodeMediaAudio(c.mediaId,offline,cache);
    if(!buffer){skipped.push(mediaById(c.mediaId)?.name||"Unknown media");continue;}
    const offset=Math.max(0,Number(c.trimIn)||0);
    const speed=clipSpeed(c);
    const wantedTimeline=Math.max(0,Math.min(Number(c.duration)||0,duration-c.start));
    const wantedSource=wantedTimeline*speed;
    const sourceAvailable=Math.max(0,Math.min(wantedSource,buffer.duration-offset));
    const available=sourceAvailable/speed;
    if(available<=.001 || c.start>=duration) continue;
    const src=offline.createBufferSource();
    src.buffer=c.reverse?reversedAudioSegment(offline,buffer,offset,sourceAvailable):buffer;
    src.playbackRate.setValueAtTime(speed,0);
    const fx=makeAudioEffects(offline,src,c);fx.output.connect(offline.destination);
    const start=Math.max(0,c.start),end=start+available;
    scheduleAudioAutomation(fx,c,start,end);
    try{src.start(start,c.reverse?0:offset,sourceAvailable);}catch(err){console.warn(err);}
  }
  return {buffer:await offline.startRendering(),skipped:[...new Set(skipped)]};
}

/* upgraded export implementation below */

function startPreviewPositionDrag(e){
  if(state.isPlaying) return;
  const sel=selectedClip();
  if(!sel || sel.track.locked || state.isExporting || !["video","image","text","subtitle","mask"].includes(sel.clip.type)) return;
  const c=sel.clip;
  if(state.currentTime<c.start || state.currentTime>c.start+c.duration) state.currentTime=c.start;

  const rect=els.canvas.getBoundingClientRect();
  if(!rect.width || !rect.height) return;
  e.preventDefault();
  commitHistory();
  els.previewStage?.classList.add("dragging-position");

  const setPosition=(ev)=>{
    const x=clamp((ev.clientX-rect.left)/rect.width,0,1);
    const y=clamp((ev.clientY-rect.top)/rect.height,0,1);
    if((c.keyframes||[]).length){
      upsertKeyframe(c,state.currentTime-c.start,{x,y});
    }else{
      c.x=x; c.y=y;
    }
    renderPreview();
    renderInspector();
  };

  setPosition(e);
  const move=(ev)=>setPosition(ev);
  const up=()=>{
    els.previewStage?.classList.remove("dragging-position");
    window.removeEventListener("pointermove",move);
    window.removeEventListener("pointerup",up);
    renderAll();
  };
  window.addEventListener("pointermove",move);
  window.addEventListener("pointerup",up);
}

function fullscreenElement(){
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
function syncFullscreenButton(){
  const active = fullscreenElement()===els.previewPanel || els.previewPanel?.classList.contains("fallback-fullscreen");
  if(els.fullscreenBtn){
    els.fullscreenBtn.textContent = active ? "⛶ Exit fullscreen" : "⛶ Fullscreen";
    els.fullscreenBtn.setAttribute("aria-label", active ? "Exit fullscreen preview" : "Enter fullscreen preview");
  }
}
async function toggleFullscreen(){
  if(!els.previewPanel) return;
  const active = fullscreenElement()===els.previewPanel;
  if(active){
    if(document.exitFullscreen) await document.exitFullscreen();
    else if(document.webkitExitFullscreen) document.webkitExitFullscreen();
    syncFullscreenButton();
    return;
  }
  if(els.previewPanel.classList.contains("fallback-fullscreen")){
    els.previewPanel.classList.remove("fallback-fullscreen");
    document.body.classList.remove("preview-fallback-fullscreen");
    syncFullscreenButton();
    return;
  }
  try{
    if(els.previewPanel.requestFullscreen){
      await els.previewPanel.requestFullscreen();
    }else if(els.previewPanel.webkitRequestFullscreen){
      els.previewPanel.webkitRequestFullscreen();
    }else{
      els.previewPanel.classList.add("fallback-fullscreen");
      document.body.classList.add("preview-fallback-fullscreen");
    }
  }catch{
    els.previewPanel.classList.add("fallback-fullscreen");
    document.body.classList.add("preview-fallback-fullscreen");
  }
  syncFullscreenButton();
}


function installDurationStyles(){
  if(document.getElementById("pc-duration-styles")) return;
  const style=document.createElement("style");
  style.id="pc-duration-styles";
  style.textContent=`
    .clip-resize-handle{
      position:absolute;
      top:0;
      right:0;
      width:14px;
      height:100%;
      cursor:ew-resize;
      touch-action:none;
      z-index:9;
    }
    .clip-resize-handle::after{
      content:"";
      position:absolute;
      right:3px;
      top:8px;
      bottom:8px;
      width:3px;
      border-radius:3px;
      background:rgba(255,255,255,.78);
    }
    .duration-tools{
      grid-column:1/-1;
      display:flex;
      gap:7px;
      flex-wrap:wrap;
    }
    .duration-tools button{
      min-width:64px;
    }
    @media(max-width:640px){
      .clip-resize-handle{width:20px}
      .clip-resize-handle::after{right:5px;width:4px}
    }
  `;
  document.head.appendChild(style);
}


function installMediaDragStyles(){
  if(document.getElementById("pc-media-drag-styles")) return;
  const style=document.createElement("style");
  style.id="pc-media-drag-styles";
  style.textContent=`
    .media-card[draggable="true"]{cursor:grab}
    .media-card.dragging-media{opacity:.55;cursor:grabbing}
    .track-row.media-drop-target{
      background:rgba(124,156,255,.14)!important;
      box-shadow:inset 0 0 0 2px rgba(124,156,255,.55);
    }
  `;
  document.head.appendChild(style);
}


function installTextOverlayControls(){
  if(document.getElementById("addTextBtn")) return;
  const subtitleBtn=document.getElementById("addSubtitleBtn");
  if(!subtitleBtn) return;
  const btn=document.createElement("button");
  btn.id="addTextBtn";
  btn.type="button";
  btn.textContent="Text";
  btn.title="Add a separate text box";
  subtitleBtn.insertAdjacentElement("afterend",btn);

  const style=document.createElement("style");
  style.id="pc-text-overlay-styles";
  style.textContent=`
    .clip.text{background:linear-gradient(135deg,#446274,#293e4a)}
    .clip.subtitle{background:linear-gradient(135deg,#7a5c2e,#4d391f)}
  `;
  document.head.appendChild(style);
}

const TRANSITIONS={none:'None',fade:'Dissolve / fade',left:'Slide left',right:'Slide right',up:'Slide up',down:'Slide down',wipeL:'Wipe left',wipeR:'Wipe right',wipeU:'Wipe up',wipeD:'Wipe down',iris:'Circle reveal',zoom:'Zoom',spin:'Spin',blur:'Blur dissolve',pixel:'Pixelate',white:'White flash',diag:'Diagonal wipe',diamond:'Diamond reveal',splitH:'Center horizontal',splitV:'Center vertical',blindsH:'Horizontal blinds',blindsV:'Vertical blinds',checker:'Checkerboard',shrink:'Zoom out',tilt:'Tilt in',bounce:'Bounce',black:'Black fade',squeeze:'Squeeze'};
const VOICE_EFFECTS={none:'Original / off',robot:'Robot',squeaky:'Squeaky / chipmunk',deep:'Deep voice',radio:'Vintage radio',telephone:'Telephone',alien:'Alien',cave:'Cave / reverb',underwater:'Underwater'};
const FILTERS={none:'Original',mono:'Black & white',sepia:'Sepia',warm:'Warm',cool:'Cool',vivid:'Vivid',muted:'Muted',noir:'Noir',vintage:'Vintage',invert:'Negative'};
const FILTER_CSS={none:'',mono:'grayscale(1)',sepia:'sepia(.9)',warm:'sepia(.25) saturate(1.25)',cool:'hue-rotate(15deg) saturate(.85)',vivid:'saturate(1.65) contrast(1.15)',muted:'saturate(.55) contrast(.9)',noir:'grayscale(1) contrast(1.45)',vintage:'sepia(.45) contrast(.85) saturate(.8)',invert:'invert(1)'};
const BLENDS={ 'source-over':'Normal',multiply:'Multiply',screen:'Screen',overlay:'Overlay',darken:'Darken',lighten:'Lighten',difference:'Difference','hard-light':'Hard light','soft-light':'Soft light','color-dodge':'Color dodge','color-burn':'Color burn'};
const nval=(c,k,d)=>Number.isFinite(Number(c[k]))&&c[k]!=null?Number(c[k]):d;
const isVisual=c=>['video','image'].includes(c.type);
const isMask=c=>c.type==='mask'||c.type==='image'&&!!c.maskMode;
function makeSection(title,content,open=false){const d=document.createElement('details');d.className='pc-section';d.open=open;const h=document.createElement('summary');h.textContent=title;d.append(h,content);return d;}
function refreshClipUI(){renderRuler();renderTracks();renderPreview();updateTimeLabel();}
function moveTrack(t,dir){const a=state.project.tracks,i=a.indexOf(t),j=i+dir;if(j>=0&&j<a.length)[a[i],a[j]]=[a[j],a[i]];}
function renderEffectInspector(c,track){
 const pose=visualPropsAt(c,state.currentTime);
 const group=(title,defs,open=false)=>{const box=document.createElement('div');box.className='pc-field-grid';for(const [label,key,kind,def,a,b,step] of defs){const l=document.createElement('label');l.textContent=label;const e=document.createElement(kind==='select'?'select':'input');e.dataset.effect=key;const anim=keyframeable(c,key),value=anim?pose[key]:(c[key]??def);if(anim)l.title='Keyframeable: add a keyframe, move the playhead and change this value';if(kind==='select'){for(const [v,t] of Object.entries(a)){const o=document.createElement('option');o.value=v;o.textContent=t;e.append(o);}e.value=value;}else{e.type=kind;if(kind==='checkbox')e.checked=!!value;else{e.value=value;if(kind==='number'){e.min=a;e.max=b;e.step=step;}}}e.onchange=()=>{if(kind==='number'&&!Number.isFinite(e.valueAsNumber))return;commitHistory();const next=kind==='checkbox'?e.checked:kind==='number'?clamp(e.valueAsNumber,a,b):e.value;writeAnimated(c,key,next);if(kind==='number')e.value=next;refreshClipUI();refreshKeyframePanel(c);};l.append(e);box.append(l);}els.inspector.append(makeSection(title,box,open));};
 const N=(label,key,d,a,b,step=.1)=>[label,key,'number',d,a,b,step];const S=(label,key,d,opts)=>[label,key,'select',d,opts];const C=(label,key,d=false)=>[label,key,'checkbox',d];const color=(label,key,d)=>[label,key,'color',d];
 if(isVisual(c)){
 group('Transitions • entry / exit',[S('Transition in','transitionIn','none',TRANSITIONS),S('Transition out','transitionOut','none',TRANSITIONS),N('Entry time (s)','transitionInTime',.5,.05,30,.05),N('Exit time (s)','transitionOutTime',.5,.05,30,.05)],true);
 group('Filters & colour',[S('Filter preset','filterPreset','none',FILTERS),N('Preset strength %','filterStrength',100,0,100,1),N('Brightness %','brightness',100,0,250,1),N('Contrast %','contrast',100,0,250,1),N('Saturation %','saturation',100,0,300,1),N('Hue (°)','hue',0,-180,180,1),N('Grayscale %','gray',0,0,100,1),N('Sepia %','sepia',0,0,100,1),N('Vignette %','vignette',0,0,100,1),N('Invert %','invertAmount',0,0,100,1),C('Filter lock (this clip)','filterLocked')]);
 group('Blur & pixel effects',[S('Blur type','blurType','gaussian',BLUR_TYPES),N('Blur strength (px at 1080p)','blur',0,0,100,1),N('Pixel block size','pixelate',0,0,80,1),N('Shadow blur','shadowBlur',0,0,60,1),color('Shadow colour','shadowColor','#000000'),N('Shadow X','shadowX',0,-100,100,1),N('Shadow Y','shadowY',0,-100,100,1)]);
 group('Green screen / chroma key',[C('Enable colour removal','chroma'),color('Key colour','keyColor','#00ff00'),N('Tolerance %','keyTolerance',28,0,100,1),N('Edge softness %','keySoftness',15,0,100,1),N('Spill suppression %','keySpill',65,0,100,1)]);
 group('Layers, crop & transform',[S('Blend mode','blend','source-over',BLENDS),S('Fit','fit','contain',{contain:'Fit',cover:'Fill',stretch:'Stretch'}),C('Flip horizontal','flipX'),C('Flip vertical','flipY'),N('Crop left %','cropL',0,0,90,1),N('Crop right %','cropR',0,0,90,1),N('Crop top %','cropT',0,0,90,1),N('Crop bottom %','cropB',0,0,90,1),N('Corner radius %','rounding',0,0,50,1)]);
 }
 if(c.type==='image'){const box=document.createElement('div');box.className='pc-field-grid';for(const [mode,label] of [['blur','Convert to blur mask'],['filter','Convert to filter mask'],['','Restore normal image']]){const b=document.createElement('button');b.textContent=label;b.onclick=()=>{commitHistory();c.maskMode=mode;if(mode==='blur'&&!c.blur)c.blur=35;if(mode==='filter'&&(!c.filterPreset||c.filterPreset==='none'))c.filterPreset='sepia';renderAll();};box.append(b);}els.inspector.append(makeSection('Image → adjustment mask',box,true));}
 if(isMask(c)){group('Mask controls',[...(c.type==='mask'?[S('Shape','shape','ellipse',SHAPES),S('Mask mode','maskMode','blur',{blur:'Blur mask',filter:'Filter mask'}),N('Width %','maskWidth',28,1,200,1),N('Height %','maskHeight',28,1,200,1)]:[]),N('Feather (px)','maskFeather',8,0,100,1),C('Invert mask','maskInvert'),N('Mask strength %','maskStrength',100,0,100,1),S('Filter preset','filterPreset','sepia',FILTERS),N('Preset strength %','filterStrength',100,0,100,1),N('Brightness %','brightness',100,0,250,1),N('Contrast %','contrast',100,0,250,1),N('Saturation %','saturation',100,0,300,1),N('Hue °','hue',0,-180,180,1),N('Grayscale %','gray',0,0,100,1),N('Sepia %','sepia',0,0,100,1),N('Invert %','invertAmount',0,0,100,1),S('Blur type','blurType','gaussian',BLUR_TYPES),N('Blur strength','blur',35,0,100,1)],true);}
 if(isVisual(c)||isMask(c))renderCustomFilterTools(c);
 if(['text','subtitle'].includes(c.type))group('Adjustment masks',[C('Filter lock (this clip)','filterLocked')]);
 if(c.type==='audio'||c.type==='video')group('Audio channels',[S('Channel mode','channelMode','stereo',{stereo:'Stereo',mono:'Mono',left:'Left only',right:'Right only',swap:'Swap channels'}),N('Stereo width %','stereoWidth',100,0,200,1)],true);
 if(c.type==='audio'||c.type==='video')group('Audio effects',[S('Voice effect','voiceEffect','none',VOICE_EFFECTS),N('Voice effect strength %','voiceStrength',100,0,100,1),C('Mute clip','muted'),N('Pitch shift (semitones, approximate)','pitch',0,-12,12,.1),N('Stereo pan','pan',0,-1,1,.05),N('Bass gain (dB)','bass',0,-18,18,1),N('Mid gain (dB)','mid',0,-18,18,1),N('Treble gain (dB)','treble',0,-18,18,1),N('High-pass (Hz; 0=off)','highpass',0,0,2000,10),N('Low-pass (Hz)','lowpass',20000,200,20000,100),C('Compressor','compress'),N('Threshold (dB)','threshold',-24,-60,0,1),N('Echo mix %','echo',0,0,80,1),N('Echo delay (s)','echoTime',.25,.04,1,.01)]);
 if(c.type==='audio'||c.type==='video')group('Audio processing',[N('Output gain (dB)','outputDb',0,-24,18,1),N('Notch frequency (Hz; 0=off)','notch',0,0,12000,10),N('Presence (dB)','presence',0,-18,18,1),N('Tremolo depth %','tremolo',0,0,100,1),N('Tremolo rate (Hz)','tremoloRate',5,.1,20,.1),N('Distortion %','distortion',0,0,100,1),N('Chorus mix %','chorus',0,0,100,1),N('Compressor ratio','compRatio',4,1,20,.5),N('Compressor attack (ms)','compAttack',3,0,100,1),N('Compressor release (ms)','compRelease',250,10,1000,10),C('Limiter','limiter')]);
 const tools=document.createElement('div');tools.className='pc-field-grid';const l=document.createElement('label');l.textContent='Move to track';const select=document.createElement('select');for(const t of state.project.tracks.filter(t=>!t.locked&&(c.type==='text'?t.type==='text':c.type==='subtitle'?t.type==='subtitle':c.type==='audio'?t.type==='audio':c.type==='mask'?t.type==='mask':c.type==='image'?['video','overlay','image'].includes(t.type):['video','overlay'].includes(t.type)))){const o=document.createElement('option');o.value=t.id;o.textContent=t.name;select.append(o);}select.value=track.id;select.onchange=()=>{const t=state.project.tracks.find(t=>t.id===select.value);if(!t||t===track)return;commitHistory();track.clips=track.clips.filter(x=>x.id!==c.id);t.clips.push(c);renderAll();};l.append(select);tools.append(l);const b=document.createElement('button');b.textContent='Reset effects';b.onclick=()=>{commitHistory();for(const key of ['transitionIn','transitionOut','transitionInTime','transitionOutTime','filterPreset','filterStrength','brightness','contrast','saturation','hue','gray','sepia','vignette','blur','pixelate','shadowBlur','shadowColor','shadowX','shadowY','chroma','keyColor','keyTolerance','keySoftness','keySpill','blend','fit','flipX','flipY','cropL','cropR','cropT','cropB','rounding','muted','voiceEffect','voiceStrength','pitch','pan','bass','mid','treble','highpass','lowpass','compress','threshold','echo','echoTime','blurType','invertAmount','filterLocked','outputDb','notch','presence','tremolo','tremoloRate','distortion','chorus','compRatio','compAttack','compRelease','limiter','channelMode','stereoWidth']){delete c[key];for(const k of c.keyframes||[])delete k[key];}renderAll();};tools.append(b);els.inspector.append(makeSection('Layer assignment & reset',tools));
}
function snapTime(time,exclude,duration=0,bypass=false){time=Math.max(0,time);if(state.snap===false||bypass)return time;const tolerance=9/state.pixelsPerSecond;let best=time,dist=tolerance;const targets=[0,state.currentTime,...(state.project.markers||[])];for(const t of state.project.tracks)for(const c of t.clips)if(c.id!==exclude)targets.push(c.start,c.start+c.duration);for(const target of targets)for(const offset of [0,duration]){const v=target-offset,d=Math.abs(v-time);if(v>=0&&d<dist){best=v;dist=d;}}return dist<tolerance?best:Math.round(time*30)/30;}
function renderMarkers(){els.tracks.querySelectorAll('.pc-marker').forEach(x=>x.remove());for(const t of state.project.markers||[]){const e=document.createElement('div');e.className='pc-marker';e.style.left=t*state.pixelsPerSecond+'px';e.title='Marker '+fmt(t);els.tracks.append(e);}}
// Gap operations use interval unions; all-track operations never cut through another clip.
function timelineGaps(tracks){
 const intervals=tracks.flatMap(t=>t.clips).map(c=>[c.start,c.start+c.duration]).sort((a,b)=>a[0]-b[0]);const gaps=[];let end=0;
 for(const [a,b] of intervals){if(a>end+.0001)gaps.push([end,a]);end=Math.max(end,b);}return gaps;
}
function gapScope(){const all=$('#gapScope').value==='all';const track=selectedClip()?.track||state.project.tracks.find(t=>t.id===state.gapTrackId);return all?{all,tracks:state.project.tracks}:{all,tracks:track?[track]:[]};}
function validateGap(a,b,tracks,ignore){return !tracks.some(t=>t.clips.some(c=>c.id!==ignore&&((t.locked&&c.start>=b-.0001)||(c.start<b-.0001&&c.start+c.duration>a+.0001))));}
function shiftGap(a,b,scope,ignore){for(const t of scope.tracks)for(const c of t.clips)if(c.id!==ignore&&c.start>=b-.0001)c.start=Math.max(0,c.start-(b-a));if(scope.all){state.project.markers=(state.project.markers||[]).map(t=>t>=b?t-(b-a):t>a?a:t);state.currentTime=state.currentTime>=b?state.currentTime-(b-a):Math.min(state.currentTime,a);}}
function runGapTool(kind){
 if(state.isExporting)return;const scope=gapScope();if(!scope.tracks.length){alert('Select a clip or click the target track first.');return;}if(!scope.all&&scope.tracks[0].locked){alert('Unlock the track first.');return;}
 const sel=selectedClip();if(kind==='ripple'){
  if(state.selectionIds.size>1){alert('Ripple delete requires one clip.');return;}
  if(!sel||sel.track.locked||!scope.tracks.includes(sel.track)){alert('Select a clip on an unlocked target track.');return;}
  const a=sel.clip.start,b=a+sel.clip.duration;if(!validateGap(a,b,scope.tracks,sel.clip.id)){alert('Ripple delete would overlap another clip or move a locked track. Use selected-track scope or normal Delete.');return;}
  if(state.isPlaying)pause();commitHistory();sel.track.clips=sel.track.clips.filter(c=>c.id!==sel.clip.id);shiftGap(a,b,scope);state.selectedClipId=null;state.selectionIds.clear();state.selectedGap=null;state.currentTime=a;renderAll();return;
 }
 let gaps=timelineGaps(scope.tracks);if(kind==='one'){const t=state.selectedGap?(state.selectedGap.a+state.selectedGap.b)/2:state.currentTime;gaps=gaps.filter(([a,b])=>t>=a-.0001&&t<b-.0001);}
 gaps=gaps.filter(([a,b])=>validateGap(a,b,scope.tracks));if(!gaps.length){alert('No removable gap here. Place the playhead inside an empty gap. Locked tracks are protected.');return;}
 if(state.isPlaying)pause();commitHistory();for(const [a,b] of gaps.reverse())shiftGap(a,b,scope);state.currentTime=Math.min(state.currentTime,projectDuration());state.selectedGap=null;renderAll();
}
function bindGapTools(){for(const [id,kind] of [['deleteGapBtn','one'],['removeGapsBtn','all'],['rippleDeleteBtn','ripple']])$('#'+id).onclick=()=>runGapTool(kind);}
function bindUpgrade(){
 state.snap=true;const main=document.querySelector('.timeline-main');const side=document.querySelector('.timeline-side');main.addEventListener('scroll',syncTimelineScroll,{passive:true});side.addEventListener('wheel',e=>{if(e.deltaY){main.scrollTop+=e.deltaY;e.preventDefault();}},{passive:false});new ResizeObserver(syncTimelineScroll).observe(main);
 $('#snapBtn').onclick=()=>{state.snap=!state.snap;$('#snapBtn').setAttribute('aria-pressed',String(state.snap));};
 $('#markerBtn').onclick=()=>{commitHistory();const m=state.project.markers??=[];const i=m.findIndex(t=>Math.abs(t-state.currentTime)<.05);if(i<0)m.push(state.currentTime);else m.splice(i,1);renderTracks();};
 $('#fitTimelineBtn').onclick=()=>{const z=clamp((main.clientWidth-30)/Math.max(projectDuration()+1,1),.1,300);state.pixelsPerSecond=z;els.zoom.value=Math.round(Math.log10(z)*100);renderRuler();renderTracks();};
 els.zoom.min=-100;els.zoom.max=248;els.zoom.value=Math.round(Math.log10(state.pixelsPerSecond)*100);els.zoom.oninput=()=>{state.pixelsPerSecond=10**(Number(els.zoom.value)/100);renderRuler();renderTracks();};
 els.ruler.addEventListener('pointerdown',e=>{if(state.isExporting)return;$('.timeline-main').focus({preventScroll:true});const seek=ev=>{state.currentTime=clamp((ev.clientX-els.ruler.getBoundingClientRect().left)/state.pixelsPerSecond,0,projectDuration());requestPreviewRefresh();updatePlayhead();updateTimeLabel();};seek(e);const up=()=>{window.removeEventListener('pointermove',seek);window.removeEventListener('pointerup',up);window.removeEventListener('pointercancel',up);renderInspector();};window.addEventListener('pointermove',seek);window.addEventListener('pointerup',up);window.addEventListener('pointercancel',up);});
 $('#prevFrameBtn').onclick=()=>seekBy(-1/30);$('#nextFrameBtn').onclick=()=>seekBy(1/30);
 $('#cancelExportBtn').onclick=()=>{state.cancelExport=true;};
 $('#exportDialog').addEventListener('cancel',e=>{if(state.isExporting)e.preventDefault();});
 $('#closeExportDialog').onclick=()=>{if(!state.isExporting)els.exportDialog.close();};
}
// Freeze the last decoded frame while a video is seeking; never clear a layer because its decoder is busy.
function stableVideoFrame(runtime,canvas){if(!runtime)return null;const el=runtime.el;if(!el)return null;if(el.readyState>=2&&!el.seeking&&el.videoWidth){const ratio=Math.min(1,Math.max(canvas.width,canvas.height)/Math.max(el.videoWidth,el.videoHeight));const w=Math.max(1,Math.round(el.videoWidth*ratio)),h=Math.max(1,Math.round(el.videoHeight*ratio));let f=runtime.frame;if(!f){f=runtime.frame=document.createElement('canvas');}if(f.width!==w||f.height!==h){f.width=w;f.height=h;runtime.frameValid=false;}if(!runtime.frameValid||runtime.frameTime!==el.currentTime){try{f.getContext('2d').drawImage(el,0,0,w,h);runtime.frameValid=true;runtime.frameTime=el.currentTime;}catch{}}}return runtime.frameValid?runtime.frame:null;}
const effectCanvas=document.createElement('canvas');const effectCtx=effectCanvas.getContext('2d',{willReadFrequently:true});
function chromaSource(el,c,sw,sh,limit){if(!c.chroma)return el;const scale=Math.min(1,limit/Math.max(sw,sh));const w=Math.max(1,Math.round(sw*scale)),h=Math.max(1,Math.round(sh*scale));if(effectCanvas.width!==w)effectCanvas.width=w;if(effectCanvas.height!==h)effectCanvas.height=h;effectCtx.clearRect(0,0,w,h);effectCtx.drawImage(el,0,0,w,h);const image=effectCtx.getImageData(0,0,w,h),d=image.data;const key=parseInt(String(c.keyColor||'#00ff00').slice(1),16);const kr=(key>>16)&255,kg=(key>>8)&255,kb=key&255;const tolerance=nval(c,'keyTolerance',28)/100*.8,soft=Math.max(.001,nval(c,'keySoftness',15)/100*.6),spill=nval(c,'keySpill',65)/100;const channel=kg>=kr&&kg>=kb?1:kr>=kb?0:2;
 for(let i=0;i<d.length;i+=4){const r=d[i],g=d[i+1],b=d[i+2];const sum=Math.max(1,r+g+b),ks=Math.max(1,kr+kg+kb);const dist=Math.hypot(r/sum-kr/ks,g/sum-kg/ks,b/sum-kb/ks);const a=clamp((dist-tolerance)/soft,0,1);d[i+3]*=a;const other=Math.max(d[i+(channel+1)%3],d[i+(channel+2)%3]);d[i+channel]-=Math.max(0,d[i+channel]-other)*spill*(1-clamp((dist-tolerance)/(soft*2),0,1));}effectCtx.putImageData(image,0,0);return effectCanvas;}
const pixelCanvas=document.createElement('canvas');
function drawFit(el,c,canvas,ctx){
 const cw=canvas.width,ch=canvas.height,sw=el.videoWidth||el.naturalWidth||el.width,sh=el.videoHeight||el.naturalHeight||el.height;if(!sw||!sh)return;
 const p=visualPropsAt(c,state.currentTime),cropL=clamp(nval(c,'cropL',0)/100,0,.9),cropT=clamp(nval(c,'cropT',0)/100,0,.9),cropR=clamp(nval(c,'cropR',0)/100,0,.95-cropL),cropB=clamp(nval(c,'cropB',0)/100,0,.95-cropT);
 let source=chromaSource(el,c,sw,sh,Math.max(cw,ch)),sW=source.videoWidth||source.naturalWidth||source.width,sH=source.videoHeight||source.naturalHeight||source.height;const cropW=sw*(1-cropL-cropR),cropH=sh*(1-cropT-cropB);
 const base=c.fit==='cover'?Math.max(cw/cropW,ch/cropH):Math.min(cw/cropW,ch/cropH);let w=(c.fit==='stretch'?cw:cropW*base)*p.scale,h=(c.fit==='stretch'?ch:cropH*base)*p.scale;
 let squeeze=1;let dx=0,dy=0,alpha=clipOpacity(c,state.currentTime),zoom=1,angle=0,blur=nval(c,'blur',0),pixel=nval(c,'pixelate',0),flash=0,blackFlash=0;const local=state.currentTime-c.start;
 ctx.save();
 const apply=(kind,progress,out)=>{if(!kind||kind==='none'||progress>=1)return;const q=clamp(progress,0,1),f=1-q;switch(kind){case'fade':alpha*=q;break;case'left':dx+=(out?-1:1)*cw*f;break;case'right':dx+=(out?1:-1)*cw*f;break;case'up':dy+=(out?-1:1)*ch*f;break;case'down':dy+=(out?1:-1)*ch*f;break;case'zoom':zoom*=.2+.8*q;alpha*=q;break;case'spin':angle+=f*Math.PI*(out?-1:1);zoom*=.3+.7*q;alpha*=q;break;case'blur':blur+=40*f;alpha*=q;break;case'pixel':pixel+=60*f;alpha*=q;break;case'white':flash=Math.max(flash,Math.sin(f*Math.PI/2));break;case'shrink':zoom*=1+f;alpha*=q;break;case'tilt':angle+=f*.45;dx+=cw*f*.2;alpha*=q;break;case'bounce':dy-=ch*f*Math.abs(Math.cos(q*8));alpha*=q;break;case'black':blackFlash=Math.max(blackFlash,f);break;case'squeeze':squeeze*=Math.max(.001,q);break;default:ctx.beginPath();if(kind==='diag'){ctx.moveTo(0,0);ctx.lineTo(cw*2*q,0);ctx.lineTo(0,ch*2*q);ctx.closePath();}else if(kind==='diamond'){ctx.moveTo(cw/2,-ch*q+ch/2);ctx.lineTo(cw/2+cw*q,ch/2);ctx.lineTo(cw/2,ch/2+ch*q);ctx.lineTo(cw/2-cw*q,ch/2);ctx.closePath();}else if(kind==='splitH')ctx.rect(cw*(1-q)/2,0,cw*q,ch);else if(kind==='splitV')ctx.rect(0,ch*(1-q)/2,cw,ch*q);else if(kind==='blindsH'){for(let i=0;i<8;i++)ctx.rect(0,i*ch/8,cw,ch*q/8);}else if(kind==='blindsV'){for(let i=0;i<8;i++)ctx.rect(i*cw/8,0,cw*q/8,ch);}else if(kind==='checker'){for(let i=0;i<8;i++)for(let j=0;j<6;j++){let v=clamp(q*2-(i+j)%2,0,1);ctx.rect(i*cw/8,j*ch/6,cw*v/8,ch*v/6);}}else if(kind==='iris')ctx.arc(cw/2,ch/2,Math.hypot(cw,ch)/2*q,0,Math.PI*2);else if(kind==='wipeL')ctx.rect(cw*(1-q),0,cw*q,ch);else if(kind==='wipeR')ctx.rect(0,0,cw*q,ch);else if(kind==='wipeU')ctx.rect(0,ch*(1-q),cw,ch*q);else if(kind==='wipeD')ctx.rect(0,0,cw,ch*q);else ctx.rect(0,0,cw,ch);ctx.clip();}};
 apply(c.transitionIn,local/Math.min(c.duration,nval(c,'transitionInTime',.5)),false);apply(c.transitionOut,(c.duration-local)/Math.min(c.duration,nval(c,'transitionOutTime',.5)),true);
 ctx.globalAlpha=clamp(alpha,0,1);ctx.globalCompositeOperation=BLENDS[c.blend]?c.blend:'source-over';ctx.translate(p.x*cw+dx,p.y*ch+dy);ctx.rotate(p.rotation*Math.PI/180+angle);axisTransform(ctx,p);ctx.scale((c.flipX?-1:1)*zoom*squeeze,(c.flipY?-1:1)*zoom);
 const k=Math.max(cw,ch)/1920;ctx.filter=[presetFilter(c),`brightness(${nval(c,'brightness',100)}%) contrast(${nval(c,'contrast',100)}%) saturate(${nval(c,'saturation',100)}%) hue-rotate(${nval(c,'hue',0)}deg) grayscale(${nval(c,'gray',0)}%) sepia(${nval(c,'sepia',0)}%) invert(${nval(c,'invertAmount',0)}%) blur(${Math.max(0,(blur-(c.blurType&&c.blurType!=='gaussian'?nval(c,'blur',0):0))*k)}px)`].join(' ').trim();if(!c.filterPreset&&nval(c,'brightness',100)===100&&nval(c,'contrast',100)===100&&nval(c,'saturation',100)===100&&!nval(c,'hue',0)&&!nval(c,'gray',0)&&!nval(c,'sepia',0)&&!nval(c,'invertAmount',0)&&!blur)ctx.filter='none';ctx.shadowBlur=nval(c,'shadowBlur',0)*k;ctx.shadowColor=c.shadowColor||'#000000';ctx.shadowOffsetX=nval(c,'shadowX',0)*k;ctx.shadowOffsetY=nval(c,'shadowY',0)*k;
 if(nval(c,'rounding',0)>0&&ctx.roundRect){ctx.beginPath();ctx.roundRect(-w/2,-h/2,w,h,Math.min(w,h)*nval(c,'rounding',0)/100);ctx.clip();}
 if(pixel>0){const block=Math.max(1,pixel*k);pixelCanvas.width=clamp(Math.round(w/block),1,cw);pixelCanvas.height=clamp(Math.round(h/block),1,ch);pixelCanvas.getContext('2d').drawImage(source,sW*cropL,sH*cropT,sW*(1-cropL-cropR),sH*(1-cropT-cropB),0,0,pixelCanvas.width,pixelCanvas.height);source=pixelCanvas;ctx.imageSmoothingEnabled=false;ctx.drawImage(source,-w/2,-h/2,w,h);}else ctx.drawImage(source,sW*cropL,sH*cropT,sW*(1-cropL-cropR),sH*(1-cropT-cropB),-w/2,-h/2,w,h);
 ctx.filter='none';ctx.shadowBlur=0;ctx.shadowColor='transparent';if(nval(c,'vignette',0)>0){const r=Math.hypot(w,h)/2,g=ctx.createRadialGradient(0,0,Math.min(w,h)*.15,0,0,r);g.addColorStop(0,'transparent');g.addColorStop(1,`rgba(0,0,0,${nval(c,'vignette',0)/100})`);ctx.fillStyle=g;ctx.fillRect(-w/2,-h/2,w,h);}if(flash){ctx.fillStyle=`rgba(255,255,255,${flash})`;ctx.fillRect(-w/2,-h/2,w,h);}if(blackFlash){ctx.fillStyle=`rgba(0,0,0,${blackFlash})`;ctx.fillRect(-w/2,-h/2,w,h);}ctx.restore();
}
// Audio effect chain. Pitch is a two-grain modulated delay, preserving clip duration (approximate, not studio grade).
function makeAudioEffects(ac,input,c){
 const nodes=[],mods=[],automated=[];let last=input;
 const own=node=>{nodes.push(node);return node;};
 const gain=v=>{const n=own(ac.createGain());n.gain.value=v;return n;};
 const filter=(type,hz,q=.707)=>{const n=own(ac.createBiquadFilter());n.type=type;n.frequency.value=hz;n.Q.value=q;return n;};
 const link=node=>{last.connect(node);if(!nodes.includes(node))nodes.push(node);last=node;};
 const osc=(hz,amp,param,type='sine')=>{const o=ac.createOscillator(),g=gain(amp);o.type=type;o.frequency.value=hz;o.connect(g).connect(param);o.start();mods.push(o);};
 const shift=(source,pitch)=>{
   if(!pitch)return source;
   const ratio=2**(pitch/12),period=.085,depth=Math.abs(ratio-1)*period,merge=gain(1);
   for(let j=0;j<2;j++){
     const delay=own(ac.createDelay(.3)),g=gain(0),len=Math.round(ac.sampleRate*period),db=ac.createBuffer(1,len,ac.sampleRate),gb=ac.createBuffer(1,len,ac.sampleRate),dd=db.getChannelData(0),gg=gb.getChannelData(0);
     for(let i=0;i<len;i++){const f=(i/len+j*.5)%1;dd[i]=.005+depth*(ratio>1?1-f:f);gg[i]=Math.sin(Math.PI*f)**2;}
     const ds=ac.createBufferSource(),gs=ac.createBufferSource();ds.buffer=db;gs.buffer=gb;ds.loop=gs.loop=true;delay.delayTime.value=0;ds.connect(delay.delayTime);gs.connect(g.gain);source.connect(delay).connect(g).connect(merge);ds.start();gs.start();mods.push(ds,gs);
   }return merge;
 };
 const band=(source,lo,hi)=>{const hp=filter('highpass',lo),lp=filter('lowpass',hi);source.connect(hp).connect(lp);return lp;};
 const modulation=(source,hz,base,amount)=>{const g=gain(base);source.connect(g);osc(hz,amount,g.gain);return g;};
 const preset=c.voiceEffect||'none',mix=clamp(nval(c,'voiceStrength',100)/100,0,1);
 if(preset!=='none'&&mix>0&&Object.hasOwn(VOICE_EFFECTS,preset)){
   let wet=input;
   switch(preset){
     case 'robot':wet=modulation(band(input,120,4200),42,.15,.85);break;
     case 'squeaky':wet=shift(input,10);break;
     case 'deep':wet=shift(input,-7);break;
     case 'telephone':wet=band(input,350,3000);break;
     case 'radio':{
       const sh=own(ac.createWaveShaper()),curve=new Float32Array(2048);for(let i=0;i<curve.length;i++){const x=i/(curve.length-1)*2-1;curve[i]=Math.tanh(3*x)/Math.tanh(3);}
       sh.curve=curve;sh.oversample='2x';band(input,250,3800).connect(sh);wet=band(sh,300,3300);const level=gain(.65);wet.connect(level);wet=level;break;
     }
     case 'alien':wet=modulation(shift(input,4),13,.55,.45);break;
     case 'cave':{
       const sum=gain(1),direct=gain(.65);input.connect(direct).connect(sum);
       for(const [seconds,level] of [[.09,.20],[.17,.16],[.27,.12],[.41,.08],[.57,.05]]){const delay=own(ac.createDelay(1));delay.delayTime.value=seconds;input.connect(delay).connect(filter('lowpass',2800)).connect(gain(level)).connect(sum);}wet=sum;break;
     }
     case 'underwater':{const lp=filter('lowpass',550,1.3);input.connect(lp);wet=modulation(lp,2.1,.76,.20);break;}
   }
   const sum=gain(1),dryGain=gain(1-mix),wetGain=gain(mix);input.connect(dryGain).connect(sum);wet.connect(wetGain).connect(sum);last=sum;
 }
 // Keep a continuous modulated-delay graph for changing pitch, instead of restarting it per frame.
 const animatedPitch=(c.keyframes||[]).some(k=>k.pitch!=null&&k.pitch!==nval(c,'pitch',0));
 if(animatedPitch){
   const source=last,merge=gain(1),period=.085,len=Math.round(ac.sampleRate*period);
   for(let j=0;j<2;j++){
     const delay=own(ac.createDelay(.3)),g=gain(0),scale=gain(0),db=ac.createBuffer(1,len,ac.sampleRate),gb=ac.createBuffer(1,len,ac.sampleRate),dd=db.getChannelData(0),gg=gb.getChannelData(0);
     for(let i=0;i<len;i++){const f=(i/len+j*.5)%1;dd[i]=f-.5;gg[i]=Math.sin(Math.PI*f)**2;}
     const ds=ac.createBufferSource(),gs=ac.createBufferSource();ds.buffer=db;gs.buffer=gb;ds.loop=gs.loop=true;delay.delayTime.value=.005;ds.connect(scale).connect(delay.delayTime);gs.connect(g.gain);source.connect(delay).connect(g).connect(merge);ds.start();gs.start();mods.push(ds,gs);
     const depth=p=>(1-2**(clamp(p.pitch,-12,12)/12))*period;
     automated.push([scale.gain,depth],[delay.delayTime,p=>.005+Math.abs(depth(p))/2]);
   }last=merge;
 }else last=shift(last,clamp(nval(c,'pitch',0),-12,12));
 for(const [type,freq,key] of [['lowshelf',180,'bass'],['peaking',1200,'mid'],['highshelf',5000,'treble']]){const db=nval(c,key,0);if(db){const n=ac.createBiquadFilter();n.type=type;n.frequency.value=freq;n.gain.value=db;link(n);}}
 for(const [type,key,def] of [['highpass','highpass',0],['lowpass','lowpass',20000]]){const hz=nval(c,key,def);if(hz!==def){const n=ac.createBiquadFilter();n.type=type;n.frequency.value=hz;link(n);}}
 if(c.compress){const n=ac.createDynamicsCompressor();n.threshold.value=nval(c,'threshold',-24);n.ratio.value=nval(c,'compRatio',4);n.attack.value=nval(c,'compAttack',3)/1000;n.release.value=nval(c,'compRelease',250)/1000;link(n);}
 const mode=c.channelMode||'stereo',width=clamp(nval(c,'stereoWidth',100)/100,0,2);
 if(mode!=='stereo'||width!==1||(c.keyframes||[]).some(k=>k.stereoWidth!=null&&k.stereoWidth!==100)){
   // Explicit speaker upmix gives mono inputs the same signal on both channels.
   const stereo=own(ac.createGain());stereo.channelCount=2;stereo.channelCountMode='explicit';stereo.channelInterpretation='speakers';last.connect(stereo);
   const split=own(ac.createChannelSplitter(2)),merge=own(ac.createChannelMerger(2));stereo.connect(split);
   const a=(1+width)/2,b=(1-width)/2;
   const matrix=mode==='mono'?[[.5,.5],[.5,.5]]:mode==='left'?[[1,0],[1,0]]:mode==='right'?[[0,1],[0,1]]:mode==='swap'?[[b,a],[a,b]]:[[a,b],[b,a]];
   for(let out=0;out<2;out++)for(let src=0;src<2;src++){const g=gain(matrix[out][src]);split.connect(g,src);g.connect(merge,0,out);if(mode==='stereo'||mode==='swap')automated.push([g.gain,p=>{const w=clamp(p.stereoWidth/100,0,2);return (1+((out===src)!==(mode==='swap')?w:-w))/2;}]);}
   last=merge;
 }
 if(ac.createStereoPanner&&(nval(c,'pan',0)||(c.keyframes||[]).some(k=>k.pan))){const n=ac.createStereoPanner();n.pan.value=nval(c,'pan',0);link(n);automated.push([n.pan,p=>clamp(p.pan,-1,1)]);}
 if(nval(c,'echo',0)>0){const dry=ac.createGain(),delay=ac.createDelay(1.1),wet=ac.createGain();delay.delayTime.value=nval(c,'echoTime',.25);wet.gain.value=nval(c,'echo',0)/100;last.connect(dry);last.connect(delay).connect(wet).connect(dry);nodes.push(dry,delay,wet);last=dry;}
 if(nval(c,'notch',0)>0)link(filter('notch',nval(c,'notch',0),12));
 if(nval(c,'presence',0)){const f=filter('peaking',3200,1);f.gain.value=nval(c,'presence',0);link(f);}
 if(nval(c,'tremolo',0)>0){const d=nval(c,'tremolo',0)/200,g=gain(1-d);osc(nval(c,'tremoloRate',5),d,g.gain);link(g);}
 if(nval(c,'distortion',0)>0){const sh=own(ac.createWaveShaper()),curve=new Float32Array(2048),k=1+nval(c,'distortion',0)/8;for(let i=0;i<curve.length;i++)curve[i]=Math.tanh(k*(2*i/(curve.length-1)-1))/Math.tanh(k);sh.curve=curve;link(sh);}
 if(nval(c,'chorus',0)>0){const sum=gain(1),d=own(ac.createDelay(.1)),wet=gain(nval(c,'chorus',0)/150);d.delayTime.value=.025;osc(.8,.006,d.delayTime);last.connect(sum);last.connect(d).connect(wet).connect(sum);last=sum;}
 const outputBoost=gain(10**(nval(c,'outputDb',0)/20));link(outputBoost);automated.push([outputBoost.gain,p=>10**(clamp(p.outputDb,-24,18)/20)]);
 const volumeStage=gain(1);link(volumeStage);
 if(c.limiter){const lim=own(ac.createDynamicsCompressor());lim.threshold.value=-2;lim.knee.value=0;lim.ratio.value=20;lim.attack.value=.001;lim.release.value=.08;link(lim);}
 const out=ac.createGain();link(out);return {output:out,volume:volumeStage.gain,automated,dispose:()=>{try{input.disconnect();}catch{}for(const m of mods){try{m.stop();m.disconnect();}catch{}}for(const n of nodes){try{n.disconnect();}catch{}}}};
}
function ensurePreviewAudio(){try{const AC=window.AudioContext||window.webkitAudioContext;if(!AC)return;state.previewAudio??=new AC();state.previewAudio.resume().catch(()=>{});}catch{}}
function audioPose(c,t){return visualPropsAt(c,t);}
function applyAudioAutomation(fx,c,t,at,gain,ramp=false,first=false){
 const pose=audioPose(c,t);
 const set=(param,value)=>{if(!Number.isFinite(value))return;if(ramp&&!first)param.linearRampToValueAtTime(value,at);else if(ramp)param.setValueAtTime(value,at);else param.setTargetAtTime(value,at,.008);};
 set(fx.volume,clamp(gain,0,MAX_VOLUME));for(const [param,compute] of fx.automated)set(param,compute(pose));
}
function scheduleAudioAutomation(fx,c,start,end){
 const frames=c.keyframes||[],keys=Object.keys(AUDIO_ANIM);
 const varies=keys.some(k=>frames.some(f=>(f[k]??c[k]??AUDIO_ANIM[k])!==(frames[0]?.[k]??c[k]??AUDIO_ANIM[k])));
 const times=new Set([start,end]),boundaries=new Set([start,end]);
 // Include exact keyframe/fade boundaries, and a sample just before a step.
 if(varies)for(const k of frames){const t=c.start+k.time;if(t>start&&t<=end){boundaries.add(t);times.add(t);times.add(Math.max(start,t-.0001));}}
 const fi=Math.max(0,Number(c.fadeIn)||0),fo=Math.max(0,Number(c.fadeOut)||0);
 for(const t of [c.start+fi,c.start+c.duration-fo])if(t>start&&t<end){times.add(t);boundaries.add(t);}
 // Static audio needs only its fade endpoints. Sample animated or overlapping fade curves locally.
 if(varies||fi+fo>c.duration){const b=[...boundaries].sort((a,b)=>a-b);const limit=Math.max(2,Math.min(120,Math.floor(12000/Math.max(1,b.length-1))));for(let j=1;j<b.length;j++){const a=b[j-1],z=b[j],count=Math.min(limit,Math.max(1,Math.ceil((z-a)*30)));for(let i=1;i<count;i++)times.add(a+(z-a)*i/count);}}
 const sorted=[...times].sort((a,b)=>a-b);for(let i=0;i<sorted.length;i++){const t=sorted[i];applyAudioAutomation(fx,c,t,t,previewGain(c,t),true,i===0);}
}
function updatePreviewAudio(r,c,t,gain){const ac=state.previewAudio;try{r.audioSource??=ac.createMediaElementSource(r.el);const signature=JSON.stringify(['voiceEffect','voiceStrength','pitch','pan','bass','mid','treble','highpass','lowpass','compress','threshold','echo','echoTime','outputDb','notch','presence','tremolo','tremoloRate','distortion','chorus','compRatio','compAttack','compRelease','limiter','channelMode','stereoWidth'].map(k=>c[k]).concat((c.keyframes||[]).map(k=>[k.time,k.pitch,k.pan,k.stereoWidth])));if(r.audioSignature!==signature){r.audioFx?.dispose();r.audioFx=makeAudioEffects(ac,r.audioSource,c);r.audioFx.output.connect(ac.destination);r.audioSignature=signature;}r.el.volume=1;r.el.muted=false;applyAudioAutomation(r.audioFx,c,state.currentTime,ac.currentTime,t.muted||c.muted||c.reverse?0:gain);}catch(err){console.warn('Preview audio fallback',err);r.el.volume=t.muted||c.muted?0:Math.min(1,gain);r.el.muted=!!c.reverse;}}

// V10.4.1: timestamped export. No wall-clock time in the accurate encoder.
function exportCheck(){if(state.cancelExport)throw Error('Export cancelled');}
function releaseExportSlot(slot){try{slot.el.pause();slot.el.removeAttribute('src');slot.el.load();}catch{}}
function newExportSlot(media){const el=document.createElement('video');el.preload='auto';el.muted=true;el.playsInline=true;el.src=media.url;return {el,mediaId:media.id,clipId:null,lastTarget:null};}
function waitExportMedia(el,ready,description,action){return new Promise((resolve,reject)=>{
 let timer,poll,finished=false;const events=['loadedmetadata','loadeddata','canplay','seeked','error','abort'];
 const finish=err=>{if(finished)return;finished=true;clearTimeout(timer);clearInterval(poll);for(const name of events)el.removeEventListener(name,check);err?reject(err):resolve();};
 const check=()=>{if(state.cancelExport)return finish(Error('Export cancelled'));if(el.error)return finish(Error(description+': media decoding failed'));if(ready())finish();};
 for(const name of events)el.addEventListener(name,check);timer=setTimeout(()=>finish(Error(description+': decoder timed out. Try lower export resolution or re-encode the source.')),15000);poll=setInterval(check,50);
 try{if(action)action();check();}catch(e){finish(e);}
});}
async function exactExportSeek(slot,c,media,t){const el=slot.el;await waitExportMedia(el,()=>el.readyState>=1&&Number.isFinite(el.duration),'Opening '+media.name);exportCheck();
 const end=Number.isFinite(el.duration)?el.duration:Number(media.duration);const target=clamp(clipLocalTime(c,t),0,Math.max(0,end-.0001));
 // A previously issued seek may still be pending even when currentTime reports the target.
 if(slot.lastTarget===null||Math.abs(slot.lastTarget-target)>1e-7||el.seeking||el.readyState<2){
  await waitExportMedia(el,()=>!el.seeking&&el.readyState>=2&&Math.abs(el.currentTime-target)<.002,'Seeking '+media.name+' at '+target.toFixed(3)+'s',()=>{el.pause();if(Math.abs(el.currentTime-target)>1e-7||el.seeking)el.currentTime=target;});
  slot.lastTarget=target;
 }
 if(!el.videoWidth||!el.videoHeight)throw Error('No decoded frame: '+media.name);return el;
}
function makeExportDecoderPool(){const active=new Map(),idle=[];return {
 async prepare(t,realtime=false){exportCheck();const wanted=[];for(const track of state.project.tracks){if(track.hidden)continue;for(const c of track.clips){if(c.type!=='video'||!clipIsActive(c,t))continue;const m=mediaById(c.mediaId);if(!m||m.type!=='video')throw Error('Missing video source: '+(c.mediaId||c.id));wanted.push({c,m});}}
  const ids=new Set(wanted.map(o=>o.c.id));for(const [id,s] of active)if(!ids.has(id)){active.delete(id);s.el.pause();s.clipId=null;s.lastTarget=null;s.entering=true;idle.push(s);}
  for(const {c,m} of wanted){if(active.has(c.id))continue;const i=idle.findIndex(s=>s.mediaId===m.id);const s=i>=0?idle.splice(i,1)[0]:newExportSlot(m);s.clipId=c.id;s.entering=true;active.set(c.id,s);}
  // Reuse a few adjacent-source decoders, not every clip in the project.
  while(idle.length>1)releaseExportSlot(idle.shift());
  const frames=new Map();await Promise.all(wanted.map(async({c,m})=>{const s=active.get(c.id),el=s.el,speed=clipSpeed(c);let continuous=realtime&&!c.reverse&&speed<=16;
   if(continuous){try{el.playbackRate=speed;continuous=Math.abs(el.playbackRate-speed)<.001;}catch{continuous=false;}}
   if(!continuous||s.entering||el.seeking||el.readyState<2||Math.abs(el.currentTime-clipLocalTime(c,t))>.12){if(realtime)s.lastTarget=null;await exactExportSeek(s,c,m,t);}
   if(continuous&&el.paused){try{el.play().catch(()=>{});}catch{}}
   s.entering=false;frames.set(c.id,el);
  }));exportCheck();return frames;
 },close(){for(const s of [...active.values(),...idle])releaseExportSlot(s);active.clear();idle.length=0;}};}
async function prepareAccurateImages(t){const jobs=[];for(const track of state.project.tracks){if(track.hidden)continue;for(const c of track.clips){if(c.type!=='image'||!clipIsActive(c,t))continue;const m=mediaById(c.mediaId);if(!m)throw Error('Missing image source: '+c.mediaId);jobs.push((async()=>{const r=createRuntime(m),g=gifInfo(m);if(g){await requestGif(m,c,t);if(g.failed||!g.frames.get(c.id)?.canvas)throw Error('Cannot decode GIF: '+m.name);}else{if(!r.el.complete||!r.el.naturalWidth)await r.el.decode();if(!r.el.naturalWidth)throw Error('Cannot decode image: '+m.name);}})());}}await Promise.all(jobs);exportCheck();}
// Small WebM muxer: EBML sizes, timestamped blocks, duration, Opus delay and seekable cues.
function pcBytes(...items){const size=items.reduce((n,a)=>n+a.length,0),out=new Uint8Array(size);let p=0;for(const a of items){out.set(a,p);p+=a.length;}return out;}
function pcId(id){let hex=id.toString(16);if(hex.length%2)hex='0'+hex;return Uint8Array.from(hex.match(/../g),x=>parseInt(x,16));}
function pcUInt(value,width=0){let n=BigInt(Math.round(value));if(!width){width=1;while(n>=1n<<BigInt(8*width))width++;}const a=new Uint8Array(width);for(let i=width-1;i>=0;i--){a[i]=Number(n&255n);n>>=8n;}return a;}
function pcSize(n){let w=1,v=BigInt(n);while(v>=(1n<<BigInt(7*w))-1n)w++;if(w>8)throw Error('WebM size limit');return pcUInt(Number(v|(1n<<BigInt(7*w))),w);}
function pcElement(id,...parts){const size=parts.reduce((n,a)=>n+a.length,0);return pcBytes(pcId(id),pcSize(size),...parts);}
function pcU(id,n,w){return pcElement(id,pcUInt(n,w));}
function pcS(id,s){return pcElement(id,new TextEncoder().encode(s));}
function pcF(id,n){const a=new Uint8Array(8);new DataView(a.buffer).setFloat64(0,n);return pcElement(id,a);}
function pcOpusHead(ch){const a=new Uint8Array(19);a.set(new TextEncoder().encode('OpusHead'));a[8]=1;a[9]=ch;const d=new DataView(a.buffer);d.setUint16(10,312,true);d.setUint32(12,48000,true);return a;}
function pcBlock(packet,base){const h=new Uint8Array(4);h[0]=0x80|packet.track;new DataView(h.buffer).setInt16(1,packet.ms-base);h[3]=packet.key?0x80:0;if(packet.discard>0){h[3]=0;const blockHeader=pcBytes(pcId(0xa1),pcSize(4+packet.data.length),h),tail=pcU(0x75a2,packet.discard,8);return [pcBytes(pcId(0xa0),pcSize(blockHeader.length+packet.data.length+tail.length),blockHeader),packet.data,tail];}return [pcBytes(pcId(0xa3),pcSize(4+packet.data.length),h),packet.data];}
function muxPocketWebM({video,audio,opusHead,width,height,fps,duration,channels}){
 const header=pcElement(0x1a45dfa3,pcU(0x4286,1),pcU(0x42f7,1),pcU(0x42f2,4),pcU(0x42f3,8),pcS(0x4282,'webm'),pcU(0x4287,4),pcU(0x4285,2));
 const info=pcElement(0x1549a966,pcU(0x2ad7b1,1000000),pcF(0x4489,duration*1000),pcS(0x4d80,'PocketCut'),pcS(0x5741,'PocketCut'));
 const entries=[pcElement(0xae,pcU(0xd7,1),pcU(0x73c5,1),pcU(0x83,1),pcU(0x9c,0),pcS(0x86,'V_VP8'),pcU(0x23e383,Math.round(1e9/fps)),pcElement(0xe0,pcU(0xb0,width),pcU(0xba,height)))];
 const packets=video.map(p=>({...p,track:1,ms:Math.round(p.timestamp/1000)}));
 if(audio.length){const head=opusHead&&opusHead.length>=19&&new TextDecoder().decode(opusHead.subarray(0,8))==='OpusHead'?opusHead:pcOpusHead(channels),delay=new DataView(head.buffer,head.byteOffset,head.byteLength).getUint16(10,true)*1e9/48000;entries.push(pcElement(0xae,pcU(0xd7,2),pcU(0x73c5,2),pcU(0x83,2),pcU(0x9c,0),pcS(0x86,'A_OPUS'),pcElement(0x63a2,head),pcU(0x56aa,Math.round(delay)),pcU(0x56bb,80000000),pcElement(0xe1,pcF(0xb5,48000),pcU(0x9f,channels))));
  // Normalize encoder-specific initial timestamp; Opus pre-skip is described in the track.
  const first=audio[0].timestamp,endUs=duration*1e6+delay/1000;let last=null;for(const p of audio){const us=p.timestamp-first;if(us>=endUs)break;last={...p,track:2,key:true,ms:Math.round(us/1000),discard:Math.max(0,Math.round((us+(p.duration||20000)-endUs)*1000))};packets.push(last);}
 }
 const tracks=pcElement(0x1654ae6b,...entries);packets.sort((a,b)=>a.ms-b.ms||a.track-b.track);const clusters=[],cueRows=[];let base=0,blocks=[],position=0,clusterKey=false;
 const finish=()=>{if(!blocks.length)return;const time=pcU(0xe7,base),size=time.length+blocks.reduce((n,b)=>n+b.length,0),prefix=pcBytes(pcId(0x1f43b675),pcSize(size),time);if(clusterKey)cueRows.push({time:base,position});clusters.push(prefix,...blocks);position+=prefix.length+size-time.length;blocks=[];clusterKey=false;};
 for(const p of packets){if(!blocks.length||p.track===1&&p.key||p.ms-base>=5000){finish();base=p.ms;clusterKey=p.track===1&&p.key;}blocks.push(...pcBlock(p,base));}finish();
 // Put the index before the media so players can seek immediately.
 return indexedWebM(header,info,tracks,clusters,position,cueRows);

}
// Segment offsets are relative to the Segment payload, not the file header.
function indexedWebM(header,info,tracks,clusters,clusterBytes,cueRows){
 const seek=(id,pos)=>pcElement(0x4dbb,pcElement(0x53ab,pcId(id)),pcU(0x53ac,pos,8));
 const seekHead=(a,b,c,d)=>pcElement(0x114d9b74,seek(0x1549a966,a),seek(0x1654ae6b,b),seek(0x1c53bb6b,c),seek(0x1f43b675,d));
 const shSize=seekHead(0,0,0,0).length,cueStart=shSize+info.length+tracks.length;
 const cuesAt=offset=>pcElement(0x1c53bb6b,...cueRows.map(r=>pcElement(0xbb,pcU(0xb3,r.time),pcElement(0xb7,pcU(0xf7,r.track||1),pcU(0xf1,offset+r.position,8),...(r.relative===undefined?[]:[pcU(0xf0,r.relative,8)])))));
 const cueSize=cuesAt(0).length,clusterStart=cueStart+cueSize,cues=cuesAt(clusterStart),sh=seekHead(shSize,shSize+info.length,cueStart,clusterStart);
 return new Blob([header,pcId(0x18538067),pcSize(clusterStart+clusterBytes),sh,info,tracks,cues,...clusters],{type:'video/webm'});
}
// MediaRecorder often writes an unknown-length Segment and omits Duration/Cues.
// Rebuild the metadata without re-encoding the compressed audio/video blocks.
function webmReadElement(bytes,at,limit){
 function vint(p,keepMarker){if(p>=limit)throw Error('Truncated EBML');let w=1,mask=128;while(w<=8&&!(bytes[p]&mask)){w++;mask>>=1;}if(w>8||p+w>limit)throw Error('Invalid EBML integer');let n=BigInt(keepMarker?bytes[p]:bytes[p]& (mask-1));for(let j=1;j<w;j++)n=(n<<8n)|BigInt(bytes[p+j]);return {w,n,unknown:!keepMarker&&n===(1n<<BigInt(7*w))-1n};}
 const id=vint(at,true),size=vint(at+id.w,false),data=at+id.w+size.w,end=size.unknown?limit:data+Number(size.n);if(end>limit||end<data)throw Error('Invalid EBML element length');return {id:Number(id.n),at,data,end,unknown:size.unknown};
}
function webmChildren(bytes,start,end){const out=[];for(let p=start;p<end;){const e=webmReadElement(bytes,p,end);if(e.unknown)throw Error('Unexpected unknown-size EBML child');out.push(e);p=e.end;}return out;}
function webmUInt(bytes,e){let n=0;for(let p=e.data;p<e.end;p++)n=n*256+bytes[p];return n;}
async function indexRecordedWebM(blob,duration,fps){
 const bytes=new Uint8Array(await blob.arrayBuffer()),header=webmReadElement(bytes,0,bytes.length),segment=webmReadElement(bytes,header.end,bytes.length);
 if(header.id!==0x1a45dfa3||segment.id!==0x18538067)throw Error('Not a WebM recording');
 const level1=new Set([0x114d9b74,0x1549a966,0x1654ae6b,0x1f43b675,0x1c53bb6b,0x1254c367,0x1043a770,0x1941a469]);
 let info,tracks,scale=1000000,videoTrack=0,lastTime=0,position=0;const clusters=[],cueRows=[];
 for(let p=segment.data;p<segment.end;){const e=webmReadElement(bytes,p,segment.end);let children;
  if(e.id===0x1f43b675){children=[];let q=e.data;while(q<e.end){const c=webmReadElement(bytes,q,e.end);if(e.unknown&&level1.has(c.id))break;if(c.unknown)throw Error('Unknown-size cluster child');children.push(c);q=c.end;}if(e.unknown)e.end=q;
   if(!videoTrack)throw Error('WebM video track not found');const tc=children.find(x=>x.id===0xe7),base=tc?webmUInt(bytes,tc):0;const keys=[];
   for(const c of children){let b=c,key=false;if(c.id===0xa0){const group=webmChildren(bytes,c.data,c.end);b=group.find(x=>x.id===0xa1);if(!b)continue;key=!group.some(x=>x.id===0xfb);}else if(c.id!==0xa3)continue;
    let mask=128,w=1;while(w<=8&&!(bytes[b.data]&mask)){mask>>=1;w++;}if(w>8||b.data+w+3>b.end)continue;let track=bytes[b.data]&(mask-1);for(let j=1;j<w;j++)track=track*256+bytes[b.data+j];const offset=new DataView(bytes.buffer,bytes.byteOffset+b.data+w,2).getInt16(0),time=base+offset;lastTime=Math.max(lastTime,time);if(c.id===0xa3)key=!!(bytes[b.data+w+2]&128);if(track===videoTrack&&key)keys.push({time:Math.max(0,time),position,track,relative:c.at-e.data});
   }
   // Rewrite unknown-length clusters as finite elements; retain every original block.
   const payload=bytes.subarray(e.data,e.end),prefix=pcBytes(pcId(e.id),pcSize(payload.length));for(const key of keys)cueRows.push(key);clusters.push(prefix,payload);position+=prefix.length+payload.length;
  }else if(e.id===0x1549a966){info=webmChildren(bytes,e.data,e.end);const sc=info.find(x=>x.id===0x2ad7b1);if(sc)scale=webmUInt(bytes,sc);}
  else if(e.id===0x1654ae6b){tracks=bytes.subarray(e.at,e.end);for(const tr of webmChildren(bytes,e.data,e.end).filter(x=>x.id===0xae)){const fields=webmChildren(bytes,tr.data,tr.end),kind=fields.find(x=>x.id===0x83),num=fields.find(x=>x.id===0xd7);if(kind&&num&&webmUInt(bytes,kind)===1)videoTrack=webmUInt(bytes,num);}}
  else if(e.unknown)throw Error('Unsupported unknown-length WebM element');
  p=e.end;
 }
 if(!info||!tracks||!cueRows.length)throw Error('Cannot build WebM seek index');
 // A CRC over the old Info would be invalid after changing Duration.
 const infoNew=pcElement(0x1549a966,...info.filter(e=>e.id!==0x4489&&e.id!==0xbf).map(e=>bytes.subarray(e.at,e.end)),pcF(0x4489,Math.max(duration*1e9/scale,lastTime+1e9/(fps*scale))));
 return indexedWebM(bytes.subarray(0,header.end),infoNew,tracks,clusters,position,cueRows);
}
// ISO BMFF / MP4: AVC and AAC samples from WebCodecs, without real-time recording.
function mp4Box(type,...parts){const n=8+parts.reduce((a,b)=>a+b.length,0);if(n>0xffffffff)throw Error('MP4 metadata box too large');return pcBytes(pcUInt(n,4),new TextEncoder().encode(type),...parts);}
const mp4U32=n=>pcUInt(n,4),mp4U16=n=>pcUInt(n,2),mp4Zero=n=>new Uint8Array(n);
function mp4Full(type,version,flags,...parts){return mp4Box(type,Uint8Array.of(version,(flags>>>16)&255,(flags>>>8)&255,flags&255),...parts);}
function mp4Descriptor(tag,...parts){const n=parts.reduce((a,b)=>a+b.length,0);let v=n,sz=[v&127];while((v>>>=7))sz.unshift((v&127)|128);return pcBytes(Uint8Array.of(tag,...sz),...parts);}
function muxPocketMP4({video,audio,avc,aac,width,height,fps,duration,channels}){
 if(!video.length||!avc?.length||avc[0]!==1||!video[0].key)throw Error('AVC configuration or initial keyframe missing.');if(audio.length&&!aac?.length)throw Error('AAC configuration missing.');
 const time=90000,at=48000,movieTime=1000,md=Math.ceil(duration*movieTime),matrix=pcBytes(mp4U32(65536),mp4U32(0),mp4U32(0),mp4U32(0),mp4U32(65536),mp4U32(0),mp4U32(0),mp4U32(0),mp4U32(0x40000000));
 const lang=mp4U16(0x55c4),ftyp=mp4Box('ftyp',new TextEncoder().encode('isom'),mp4U32(512),new TextEncoder().encode('isomiso2avc1mp41'));
 function makeTrack(samples,id,isAudio,offset){const scale=isAudio?at:time;let prev=-Infinity;for(const p of samples){if(p.timestamp<=prev)throw Error('Encoder reordered or duplicated samples. Use WebM or a different browser.');prev=p.timestamp;}
 const first=samples[0].timestamp;const starts=samples.map(p=>Math.round((p.timestamp-first)*scale/1e6));const desired=Math.round(duration*scale);const lengths=starts.map((v,i)=>Math.max(1,i+1<starts.length?starts[i+1]-v:Math.max(1,Math.round((samples[i].duration||(isAudio?1024/at*1e6:1e6/fps))*scale/1e6))));
 const trackDuration=lengths.reduce((a,b)=>a+b,0),runs=[];for(const n of lengths){const r=runs.at(-1);if(r&&r[1]===n)r[0]++;else runs.push([1,n]);}
 const stts=mp4Full('stts',0,0,mp4U32(runs.length),...runs.map(r=>pcBytes(mp4U32(r[0]),mp4U32(r[1]))));
 const stsc=mp4Full('stsc',0,0,mp4U32(1),mp4U32(1),mp4U32(samples.length),mp4U32(1));
 const sizes=new Uint8Array(samples.length*4),sd=new DataView(sizes.buffer);samples.forEach((p,i)=>sd.setUint32(i*4,p.data.length));const stsz=mp4Full('stsz',0,0,mp4U32(0),mp4U32(samples.length),sizes),co64=mp4Full('co64',0,0,mp4U32(1),pcUInt(offset,8));
 let entry;if(isAudio){const ds=mp4Descriptor(5,aac),dc=mp4Descriptor(4,Uint8Array.of(0x40,0x15,0,0,0),mp4U32(192000),mp4U32(192000),ds),es=mp4Descriptor(3,mp4U16(id),Uint8Array.of(0),dc,mp4Descriptor(6,Uint8Array.of(2)));entry=mp4Box('mp4a',mp4Zero(6),mp4U16(1),mp4Zero(8),mp4U16(channels),mp4U16(16),mp4Zero(4),mp4U32(at*65536),mp4Full('esds',0,0,es));}
 else{entry=mp4Box('avc1',mp4Zero(6),mp4U16(1),mp4Zero(16),mp4U16(width),mp4U16(height),mp4U32(0x00480000),mp4U32(0x00480000),mp4U32(0),mp4U16(1),mp4Zero(32),mp4U16(24),mp4U16(65535),mp4Box('avcC',avc));}
 const stsd=mp4Full('stsd',0,0,mp4U32(1),entry);const keys=samples.flatMap((p,i)=>p.key?[mp4U32(i+1)]:[]);const stbl=mp4Box('stbl',stsd,stts,stsc,stsz,co64,...(isAudio?[]:[mp4Full('stss',0,0,mp4U32(keys.length),...keys)]));
 const dref=mp4Full('dref',0,0,mp4U32(1),mp4Full('url ',0,1));const minf=mp4Box('minf',isAudio?mp4Full('smhd',0,0,mp4Zero(4)):mp4Full('vmhd',0,1,mp4Zero(8)),mp4Box('dinf',dref),stbl);
 const mdhd=mp4Full('mdhd',1,0,mp4Zero(16),mp4U32(scale),pcUInt(trackDuration,8),lang,mp4Zero(2));const hdlr=mp4Full('hdlr',0,0,mp4Zero(4),new TextEncoder().encode(isAudio?'soun':'vide'),mp4Zero(12),new TextEncoder().encode(isAudio?'SoundHandler\0':'VideoHandler\0'));
 const tkhd=mp4Full('tkhd',1,7,mp4Zero(16),mp4U32(id),mp4Zero(4),pcUInt(md,8),mp4Zero(12),mp4U16(isAudio?256:0),mp4Zero(2),matrix,mp4U32(isAudio?0:width*65536),mp4U32(isAudio?0:height*65536));
 // The edit list limits encoder padding to the intended timeline duration.
 const elst=mp4Full('elst',1,0,mp4U32(1),pcUInt(md,8),pcUInt(isAudio?Math.max(0,Math.round(-first*scale/1e6)):0,8),mp4U16(1),mp4U16(0));return mp4Box('trak',tkhd,mp4Box('edts',elst),mp4Box('mdia',mdhd,hdlr,minf));}
 const mvhd=mp4Full('mvhd',1,0,mp4Zero(16),mp4U32(movieTime),pcUInt(md,8),mp4U32(65536),mp4U16(256),mp4Zero(10),matrix,mp4Zero(24),mp4U32(audio.length?3:2));
 const moovAt=(v,a)=>mp4Box('moov',mvhd,makeTrack(video,1,false,v),...(audio.length?[makeTrack(audio,2,true,a)]:[]));const vsize=video.reduce((n,p)=>n+p.data.length,0),asize=audio.reduce((n,p)=>n+p.data.length,0),mdatSize=16+vsize+asize;
 const moovSize=moovAt(0,0).length,start=ftyp.length+moovSize+16,moov=moovAt(start,start+vsize);return new Blob([ftyp,moov,mp4U32(1),new TextEncoder().encode('mdat'),pcUInt(mdatSize,8),...video.map(p=>p.data),...audio.map(p=>p.data)],{type:'video/mp4'});
}
function accurateExportPossible(){return typeof VideoEncoder==='function'&&typeof VideoFrame==='function'&&typeof AudioEncoder==='function'&&typeof AudioData==='function';}
async function encodeAccurateWebM(status,duration,dims,fps,hasAudio,format="webm"){
 const [width,height]=dims,video=[],audio=[],channels=$('#exportAudioChannels').value==='mono'?1:2;let encoder,ae,opusHead,avc,aac,problem=null;const pool=makeExportDecoderPool();const mp4=format==="mp4";const desc=d=>d?new Uint8Array(d instanceof ArrayBuffer?d:d.buffer.slice(d.byteOffset,d.byteOffset+d.byteLength)):null;
 const config={codec:mp4?'avc1.420034':'vp8',width,height,bitrate:height>=1080?6500000:height>=720?3500000:1800000,framerate:fps,latencyMode:mp4?'realtime':'quality',...(mp4?{avc:{format:'avc'}}:{})};
 const acfg={codec:mp4?'mp4a.40.2':'opus',sampleRate:48000,numberOfChannels:channels,bitrate:channels===1?96000:192000};
 if(!(await VideoEncoder.isConfigSupported(config)).supported)throw Error('Frame-accurate '+format.toUpperCase()+' encoding unavailable at this resolution. Try WebM or a lower resolution.');if(hasAudio&&!(await AudioEncoder.isConfigSupported(acfg)).supported)throw Error('The required audio encoder is unavailable. Try frame-accurate WebM or another browser.');
 const fail=e=>{problem=e;};const check=()=>{exportCheck();if(problem)throw problem;};const save=(arr,chunk)=>{const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);arr.push({data,timestamp:chunk.timestamp,duration:chunk.duration,key:chunk.type==='key'});};
 try{
  const mix=hasAudio?await renderAudioMix(duration,status,48000):{buffer:null,skipped:[]};check();
  if(mix.buffer){ae=new AudioEncoder({output:(chunk,meta)=>{save(audio,chunk);const d=meta?.decoderConfig?.description;if(d){if(mp4)aac=desc(d);else opusHead=desc(d);}},error:fail});ae.configure(acfg);
   const b=mix.buffer,packet=mp4?1024:960,total=Math.ceil((b.length+(mp4?0:312))/packet)*packet;for(let i=0;i<total;i+=packet){check();const pcm=new Float32Array(packet*channels),n=Math.max(0,Math.min(packet,b.length-i));if(n)for(let ch=0;ch<channels;ch++)pcm.set(b.getChannelData(ch).subarray(i,i+n),ch*packet);const ad=new AudioData({format:'f32-planar',sampleRate:48000,numberOfFrames:packet,numberOfChannels:channels,timestamp:Math.round(i*1e6/48000),data:pcm});try{ae.encode(ad);}finally{ad.close();}while(ae.encodeQueueSize>12){await new Promise(r=>setTimeout(r,5));check();}if(i%(packet*100)===0){status.textContent=`Encoding audio ${Math.min(100,Math.floor(i/total*100))}%`;await new Promise(r=>setTimeout(r,0));}}await ae.flush();check();if(!audio.length)throw Error('Audio encoder returned no packets.');ae.close();ae=null;
  }
  encoder=new VideoEncoder({output:(chunk,meta)=>{save(video,chunk);if(mp4&&meta?.decoderConfig?.description)avc=desc(meta.decoderConfig.description);},error:fail});encoder.configure(config);const count=Math.max(1,Math.ceil(duration*fps-1e-7));let previousPct=-1;
  for(let i=0;i<count;i++){check();const frameTime=i/fps,t=Math.min(duration-1e-12,frameTime+1e-9);state.currentTime=t;state.exportVideoFrames=await pool.prepare(t);await prepareAccurateImages(t);check();renderPreview();const ts=Math.round(frameTime*1e6),end=Math.round(Math.min(duration,(i+1)/fps)*1e6);const vf=new VideoFrame(els.canvas,{timestamp:ts,duration:Math.max(1,end-ts),alpha:'discard'});try{encoder.encode(vf,{keyFrame:i%fps===0});}finally{vf.close();}while(encoder.encodeQueueSize>4){await new Promise(r=>setTimeout(r,5));check();}const pct=Math.floor((i+1)/count*100);if(pct!==previousPct){status.textContent=`Frame-accurate export ${pct}% · ${i+1}/${count} frames`;previousPct=pct;}if(i%4===0)await new Promise(r=>setTimeout(r,0));}
  await encoder.flush();check();if(video.length!==count)throw Error(`Encoder returned ${video.length} of ${count} requested frames.`);status.textContent='Finalizing '+format.toUpperCase()+'…';const blob=mp4?muxPocketMP4({video,audio,avc,aac,width,height,fps,duration,channels}):muxPocketWebM({video,audio,opusHead,width,height,fps,duration,channels});return {blob,skipped:mix.skipped};
 }finally{state.exportVideoFrames=null;pool.close();try{encoder?.close();}catch{}try{ae?.close();}catch{}}
}

async function exportWebM(){
 if(state.isExporting)return;if(state.project.transparent&&!['webm','mov'].includes($('#exportFormat').value)&&!confirm('This project may contain transparent areas. This format will flatten transparency to the background colour. Continue?'))return;const status=$('#exportStatus'),duration=projectDuration();if(!duration){status.textContent='Nothing to export.';return;}if(!accurateExportPossible()&&(!window.MediaRecorder||!HTMLCanvasElement.prototype.captureStream)){status.textContent='Video encoding is unavailable in this browser.';return;}
 const oldTime=state.currentTime,oldPlaying=state.isPlaying,oldSide=state.exportRenderLongSide;pause();state.isExporting=true;state.cancelExport=false;for(const [id,r] of state.clipRuntime){try{r.el.pause();r.audioFx?.dispose();r.audioSource?.disconnect();r.el.removeAttribute('src');r.el.load();}catch{}state.clipRuntime.delete(id);}$('#startExportBtn').disabled=true;$('#cancelExportBtn').disabled=false;let ac,source,stream,rec,fallbackPool;const chunks=[];
 try{status.textContent='Loading project fonts…';const failedFonts=await prepareProjectFonts();if(state.cancelExport)return;if(failedFonts.length&&!confirm('These fonts could not load: '+failedFonts.join(', ')+'. Export using system fallback fonts?')){status.textContent='Export stopped: selected fonts unavailable.';return;}state.fontFallbackNames=new Set(failedFonts);const quality=$('#exportQuality').value,q=Number(quality)||1080,aspect=getAspect(),fps=Number($('#exportFps').value)||30,format=$('#exportFormat').value;const dims=quality==='project'?projectSize():aspect>=1?[evenDimension(q*aspect,q),q]:[q,evenDimension(q/aspect,q)];state.exportSize=dims;state.exportRenderLongSide=Math.max(...dims);const hasAudio=state.project.tracks.some(t=>!t.muted&&t.clips.some(c=>['audio','video'].includes(c.type)&&!c.muted&&peakVolume(c)>0));
 if(['webm','mp4'].includes(format)&&!state.project.transparent&&accurateExportPossible()&&$('#exportMode')?.value!=='realtime'){
  const result=await encodeAccurateWebM(status,duration,dims,fps,hasAudio,format);exportCheck();downloadFile(result.blob,format);status.textContent=result.skipped.length?'Frame-accurate export complete; some source audio could not be decoded.':'Frame-accurate export complete.';return;
 }
 if($('#exportMode')?.value!=='realtime'){throw Error('Frame-accurate export requires opaque WebM or MP4 and a browser with WebCodecs. Choose desktop Chrome/Edge or explicitly select real-time compatibility mode.');}
 if(!confirm('This format or browser requires real-time export. Slow decoding can drop frames or affect synchronization. For frame-accurate export, use opaque MP4 or WebM in a browser with WebCodecs (e.g. desktop Chrome/Edge). Continue with real-time export?')){status.textContent='Export stopped.';return;}
 if(!window.MediaRecorder||!HTMLCanvasElement.prototype.captureStream)throw Error('Real-time recording is unavailable.');
 const out=document.createElement('canvas');[out.width,out.height]=dims;const oc=out.getContext('2d',{alpha:true});
 const mix=hasAudio?await renderAudioMix(duration,status):{buffer:null,skipped:[]};if(state.cancelExport)return;
 const vs=out.captureStream(fps);const tracks=[...vs.getVideoTracks()];if(mix.buffer){const AC=window.AudioContext||window.webkitAudioContext;ac=new AC();await ac.resume();const dest=ac.createMediaStreamDestination();if($('#exportAudioChannels').value==='mono'){try{dest.channelCount=1;}catch{}}source=ac.createBufferSource();source.buffer=mix.buffer;source.connect(dest);tracks.push(...dest.stream.getAudioTracks());}
 stream=new MediaStream(tracks);const mime=formatMime(format);if(!mime)throw Error('Selected format is not supported by this browser');rec=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:q>=1080?10000000:q>=720?6000000:3000000,audioBitsPerSecond:192000});rec.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};const stopped=new Promise((resolve,reject)=>{rec.onstop=resolve;rec.onerror=e=>reject(e.error||Error('Recording failed'));});stopped.catch(()=>{});
 fallbackPool=makeExportDecoderPool();async function draw(t){state.currentTime=t;state.exportVideoFrames=await fallbackPool.prepare(t,true);await prepareAccurateImages(t);renderPreview();oc.clearRect(0,0,out.width,out.height);if(format!=='webm'&&format!=='mov'){oc.fillStyle=state.project.backgroundColor||'#000000';oc.fillRect(0,0,out.width,out.height);}oc.drawImage(els.canvas,0,0,out.width,out.height);}
 await draw(0);rec.start(1000);if(source)source.start();const start=performance.now(),audioStart=ac?.currentTime||0;let next=1/fps,lastPct=-1,dropped=0;while(!state.cancelExport){if(rec.state==='inactive')throw Error('Recorder stopped unexpectedly');const elapsed=ac?ac.currentTime-audioStart:(performance.now()-start)/1000;if(elapsed>=duration)break;if(elapsed>=next){dropped+=Math.max(0,Math.floor(elapsed*fps+1e-6)-Math.round(next*fps));await draw(Math.min(duration-.0001,elapsed));next=(Math.floor(elapsed*fps)+1)/fps;const pct=Math.floor(elapsed/duration*100);if(pct!==lastPct){status.textContent=`Rendering ${pct}% · ${fps} fps target`;lastPct=pct;}}await new Promise(r=>setTimeout(r,Math.max(1,Math.min(10,(next-(performance.now()-start)/1000)*1000))));}
 if(rec.state!=='inactive')rec.stop();await stopped;if(state.cancelExport){status.textContent='Export cancelled.';return;}let blob=new Blob(chunks,{type:rec.mimeType||mime}),indexWarning='';if(format==='webm'){status.textContent='Building video seek index…';try{blob=await indexRecordedWebM(blob,duration,fps);}catch(err){console.warn('WebM indexing failed',err);indexWarning=' Seek index could not be rebuilt; some players may not allow seeking.';}if(state.cancelExport)return;}const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=(state.project.name.replace(/[^\w-]+/g,'_')||'pocketcut')+'.'+format;a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);status.textContent='Real-time export complete.'+indexWarning+(dropped?' '+dropped+' scheduled frames missed; use frame-accurate WebM for reliable timing.':'')+(mix.skipped.length?' Some audio could not be decoded.':'');
 }catch(e){console.error(e);status.textContent='Export failed: '+(e.message||e);}finally{state.exportVideoFrames=null;fallbackPool?.close();if(rec&&rec.state!=='inactive')try{rec.stop();}catch{}try{source?.stop();}catch{}stream?.getTracks().forEach(t=>t.stop());if(ac)try{await ac.close();}catch{}pausePreviewPlayback();state.exportRenderLongSide=oldSide;state.exportSize=null;state.fontFallbackNames=null;state.isExporting=false;state.currentTime=oldTime;$('#startExportBtn').disabled=false;$('#cancelExportBtn').disabled=true;if(state.cancelExport)status.textContent='Export cancelled.';renderAll();if(oldPlaying&&!state.cancelExport)play();}
}

// V10: adjustment masks, extended processing, project canvas and output controls.
const SHAPES={ellipse:'Ellipse',circle:'Circle',rect:'Rectangle',square:'Square',round:'Rounded rectangle',triangle:'Triangle',triangleDown:'Inverted triangle',diamond:'Diamond',pentagon:'Pentagon',hexagon:'Hexagon',octagon:'Octagon',star:'Five-point star',star8:'Eight-point star',heart:'Heart',cross:'Cross',arrow:'Arrow',capsule:'Capsule',trapezoid:'Trapezoid',crescent:'Crescent',ring:'Ring'};
const BLUR_TYPES={gaussian:'Gaussian',box:'Box blur',horizontal:'Horizontal motion',vertical:'Vertical motion',diagonal:'Diagonal motion',zoom:'Zoom blur',spin:'Radial spin',mosaic:'Mosaic / pixel blur'};
Object.assign(FILTERS,{custom:'Custom (manual controls)',faded:'Faded',highkey:'High key',night:'Night',duotone:'Amber tint'});
Object.assign(FILTER_CSS,{custom:'',faded:'contrast(.75) brightness(1.13) saturate(.75)',highkey:'brightness(1.25) contrast(.9)',night:'brightness(.65) saturate(.75)',duotone:'grayscale(1) sepia(1) saturate(1.4)'});
const surfaces=new Map();
function surface(name,w,h){let c=surfaces.get(name);if(!c){c=document.createElement('canvas');surfaces.set(name,c);}if(c.width!==w)c.width=w;if(c.height!==h)c.height=h;return c;}
function evenDimension(v,d){const n=Number(v);return Math.round(clamp(Number.isFinite(n)&&n>0?n:d,64,4096)/2)*2;}
function projectSize(){if(state.project.aspect==='custom')return [evenDimension(state.project.customWidth,1920),evenDimension(state.project.customHeight,1080)];const a=getAspect();return a>=1?[evenDimension(1080*a,1920),1080]:[1080,evenDimension(1080/a,1920)];}
function addMaskTrack(){if(state.isExporting)return;commitHistory();const track={id:uid(),type:'mask',name:'Masks '+(state.project.tracks.filter(t=>t.type==='mask').length+1),clips:[]};const c={id:uid(),type:'mask',shape:'ellipse',maskMode:'blur',maskWidth:28,maskHeight:28,maskFeather:8,maskStrength:100,blur:45,blurType:'gaussian',filterPreset:'sepia',x:.5,y:.5,scale:1,rotation:0,opacity:1,start:state.currentTime,duration:Math.min(5,Math.max(1,projectDuration()-state.currentTime))};track.clips.push(c);state.project.tracks.push(track);state.selectedClipId=c.id;renderAll();}
function pathShape(ctx,kind,w,h){const x=w/2,y=h/2;const poly=pts=>{pts.forEach(([a,b],i)=>i?ctx.lineTo(a*x,b*y):ctx.moveTo(a*x,b*y));ctx.closePath();};const radial=(n,star=false)=>{const a=[];for(let i=0;i<n;i++){const t=i*2*Math.PI/n-Math.PI/2,r=star&&i%2?.42:1;a.push([Math.cos(t)*r,Math.sin(t)*r]);}poly(a);};ctx.beginPath();switch(kind){case'circle':ctx.arc(0,0,Math.min(x,y),0,2*Math.PI);break;case'square':{let v=Math.min(x,y);ctx.rect(-v,-v,v*2,v*2);break;}case'rect':ctx.rect(-x,-y,w,h);break;case'round':case'capsule':ctx.roundRect(-x,-y,w,h,Math.min(x,y)*(kind==='round'?.45:1));break;case'triangle':poly([[0,-1],[1,1],[-1,1]]);break;case'triangleDown':poly([[-1,-1],[1,-1],[0,1]]);break;case'diamond':poly([[0,-1],[1,0],[0,1],[-1,0]]);break;case'pentagon':radial(5);break;case'hexagon':radial(6);break;case'octagon':radial(8);break;case'star':radial(10,true);break;case'star8':radial(16,true);break;case'heart':ctx.moveTo(0,y);ctx.bezierCurveTo(-x*1.6,-y*.15,-x,-y*1.55,0,-y*.35);ctx.bezierCurveTo(x,-y*1.55,x*1.6,-y*.15,0,y);ctx.closePath();break;case'cross':poly([[-.3,-1],[.3,-1],[.3,-.3],[1,-.3],[1,.3],[.3,.3],[.3,1],[-.3,1],[-.3,.3],[-1,.3],[-1,-.3],[-.3,-.3]]);break;case'arrow':poly([[-1,-.35],[.15,-.35],[.15,-1],[1,0],[.15,1],[.15,.35],[-1,.35]]);break;case'trapezoid':poly([[-.55,-1],[.55,-1],[1,1],[-1,1]]);break;case'crescent':ctx.ellipse(0,0,x,y,0,0,2*Math.PI);ctx.ellipse(x*.5,-y*.1,x*.8,y*.83,0,0,2*Math.PI);break;case'ring':ctx.ellipse(0,0,x,y,0,0,2*Math.PI);ctx.ellipse(0,0,x*.55,y*.55,0,0,2*Math.PI);break;default:ctx.ellipse(0,0,x,y,0,0,2*Math.PI);}}
function maskMatte(c,w,h){const m=surface('matte',w,h),mc=m.getContext('2d');mc.clearRect(0,0,w,h);const p=visualPropsAt(c,state.currentTime);mc.save();mc.filter=`blur(${nval(c,'maskFeather',8)*Math.max(w,h)/1920}px)`;
 if(c.type==='mask'){mc.translate(p.x*w,p.y*h);mc.rotate(p.rotation*Math.PI/180);axisTransform(mc,p);pathShape(mc,c.shape||'ellipse',w*nval(c,'maskWidth',28)/100*p.scale,h*nval(c,'maskHeight',28)/100*p.scale);mc.fillStyle='#fff';mc.fill('evenodd');}
 else{const media=mediaById(c.mediaId),el=media&&imageFrame(media,createRuntime(media),c,state.currentTime);if(el){const sw=el.naturalWidth||el.width,sh=el.naturalHeight||el.height,scale=Math.min(w/sw,h/sh)*p.scale;mc.translate(p.x*w,p.y*h);mc.rotate(p.rotation*Math.PI/180);axisTransform(mc,p);mc.scale(c.flipX?-1:1,c.flipY?-1:1);mc.drawImage(el,-sw*scale/2,-sh*scale/2,sw*scale,sh*scale);}}
 mc.restore();if(c.maskInvert){const inv=surface('inverse',w,h),ic=inv.getContext('2d');ic.clearRect(0,0,w,h);ic.fillStyle='#fff';ic.fillRect(0,0,w,h);ic.globalCompositeOperation='destination-out';ic.drawImage(m,0,0);ic.globalCompositeOperation='source-over';mc.clearRect(0,0,w,h);mc.drawImage(inv,0,0);}
 const amount=clamp(p.opacity*nval(c,'maskStrength',100)/100,0,1);if(amount<1){mc.globalCompositeOperation='destination-in';mc.fillStyle=`rgba(0,0,0,${amount})`;mc.fillRect(0,0,w,h);mc.globalCompositeOperation='source-over';}return m;}
function blurSurface(source,type,strength){const w=source.width,h=source.height,fx=surface('blur',w,h),fc=fx.getContext('2d');fc.clearRect(0,0,w,h);const r=Math.max(0,strength*Math.max(w,h)/1920);if(!r){fc.drawImage(source,0,0);return fx;}fc.save();
 if(type==='gaussian'||!type){fc.filter=`blur(${r}px)`;fc.drawImage(source,0,0);}else if(type==='mosaic'){const a=surface('mosaic',Math.max(1,Math.round(w/Math.max(2,r))),Math.max(1,Math.round(h/Math.max(2,r))));const ac=a.getContext('2d');ac.clearRect(0,0,a.width,a.height);ac.drawImage(source,0,0,a.width,a.height);fc.imageSmoothingEnabled=false;fc.drawImage(a,0,0,w,h);}else{const steps=type==='box'?25:11;fc.globalCompositeOperation='lighter';fc.globalAlpha=1/steps;for(let i=0;i<steps;i++){const v=2*i/(steps-1)-1;fc.save();if(type==='zoom'||type==='spin'){fc.translate(w/2,h/2);if(type==='zoom')fc.scale(1+v*r/Math.max(w,h)*2,1+v*r/Math.max(w,h)*2);else fc.rotate(v*r/Math.max(w,h)*2);fc.translate(-w/2,-h/2);fc.drawImage(source,0,0);}else if(type==='box')fc.drawImage(source,((i%5)-2)*r/2,(Math.floor(i/5)-2)*r/2);else fc.drawImage(source,type==='vertical'?0:v*r,type==='horizontal'?0:v*r);fc.restore();}}fc.restore();return fx;}
function presetFilter(c,fallback='none'){
 const raw=FILTER_CSS[c.filterPreset||fallback]||'',mix=clamp(nval(c,'filterStrength',100)/100,0,1);
 if(mix===1)return raw;if(mix===0)return '';
 return raw.replace(/([a-z-]+)\((-?[\d.]+)(%|deg|rad|turn|px)?\)/gi,(_,name,num,unit='')=>{const neutral=['brightness','contrast','saturate','opacity'].includes(name)?(unit==='%'?100:1):0;return `${name}(${neutral+(Number(num)-neutral)*mix}${unit})`;});
}
function filterExpression(c){return [presetFilter(c,'sepia'),`brightness(${nval(c,'brightness',100)}%) contrast(${nval(c,'contrast',100)}%) saturate(${nval(c,'saturation',100)}%) hue-rotate(${nval(c,'hue',0)}deg) grayscale(${nval(c,'gray',0)}%) sepia(${nval(c,'sepia',0)}%) invert(${nval(c,'invertAmount',0)}%)`].join(' ').trim();}
function applyMaskToLayer(layer,c){const w=layer.width,h=layer.height,lc=layer.getContext('2d'),matte=maskMatte(c,w,h),fx=surface('filtered',w,h),fc=fx.getContext('2d');fc.clearRect(0,0,w,h);if((c.maskMode||'blur')==='blur')fc.drawImage(blurSurface(layer,c.blurType||'gaussian',nval(c,'blur',35)),0,0);else{fc.filter=filterExpression(c);fc.drawImage(layer,0,0);fc.filter='none';}
 // Replace only the selected fraction of this layer; other layers and the canvas background stay untouched.
 fc.globalCompositeOperation='destination-in';fc.drawImage(matte,0,0);fc.globalCompositeOperation='source-over';lc.save();lc.globalCompositeOperation='destination-out';lc.drawImage(matte,0,0);lc.globalCompositeOperation='lighter';lc.drawImage(fx,0,0);lc.restore();}
function hideMaskGuide(){const g=$('#maskGuide');if(g)g.hidden=true;}
function showMaskGuide(c){if(state.isPlaying){hideMaskGuide();return;}const g=$('#maskGuide');if(!g)return;const w=els.canvas.width,h=els.canvas.height,rect=els.canvas.getBoundingClientRect(),stage=els.previewStage.getBoundingClientRect(),p=visualPropsAt(c,state.currentTime);g.hidden=false;g.style.left=rect.left-stage.left+p.x*rect.width+'px';g.style.top=rect.top-stage.top+p.y*rect.height+'px';g.style.width=rect.width*(c.type==='mask'?nval(c,'maskWidth',28)/100:.7)*p.scale+'px';g.style.height=rect.height*(c.type==='mask'?nval(c,'maskHeight',28)/100:.7)*p.scale+'px';g.style.transform=`translate(-50%,-50%) rotate(${p.rotation}deg)`;g.style.borderRadius=['ellipse','circle','ring'].includes(c.shape)?'50%':'3px';}
// GIF frame timing: use the browser's local ImageDecoder where available. Retain at most one decoded frame per active clip.
// Local GIF parser and LZW fallback for browsers without ImageDecoder.
function parseGifBytes(bytes){let i=0;const byte=()=>{if(i>=bytes.length)throw Error('Truncated GIF');return bytes[i++];},word=()=>byte()|byte()<<8,skip=n=>{if(i+n>bytes.length)throw Error('Truncated GIF');i+=n;},palette=n=>{const a=bytes.slice(i,i+n*3);skip(n*3);return a;};const header=String.fromCharCode(...bytes.slice(0,6));if(!/^GIF8[79]a$/.test(header))throw Error('Invalid GIF');i=6;const w=word(),h=word(),flags=byte(),bg=byte();byte();if(!w||!h||w*h>8000000)throw Error('GIF canvas too large');const global=flags&128?palette(2**((flags&7)+1)):null;const frames=[];let gce={delay:.1,disposal:0,transparent:-1};const blocks=()=>{const parts=[];let total=0;for(let n=byte();n;n=byte()){parts.push(bytes.subarray(i,i+n));skip(n);total+=n;}const a=new Uint8Array(total);let at=0;for(const p of parts){a.set(p,at);at+=p.length;}return a;};while(i<bytes.length){const tag=byte();if(tag===59)break;if(tag===33){const label=byte();if(label===249){const n=byte();if(n!==4)throw Error('Invalid GIF control');const f=byte(),delay=word(),trans=byte();byte();gce={delay:Math.max(.02,delay/100||.1),disposal:(f>>2)&7,transparent:f&1?trans:-1};}else blocks();}else if(tag===44){const x=word(),y=word(),fw=word(),fh=word(),p=byte(),colors=p&128?palette(2**((p&7)+1)):global,min=byte(),data=blocks();if(!colors||!fw||!fh||fw*fh>8000000||frames.length>=1200)throw Error('GIF frame limit');frames.push({x,y,w:fw,h:fh,interlace:!!(p&64),colors,min,data,...gce});gce={delay:.1,disposal:0,transparent:-1};}else if(tag!==0)throw Error('Unsupported GIF block');}if(!frames.length)throw Error('Empty GIF');return {w,h,bg,global,frames};}
function gifLzw(data,min,count){if(min<2||min>8)throw Error('Invalid GIF LZW');const clear=1<<min,end=clear+1,prefix=new Int16Array(4096),suffix=new Uint8Array(4096),stack=new Uint8Array(4097),out=new Uint8Array(count);for(let n=0;n<clear;n++)suffix[n]=n;let size=min+1,next=end+1,old=-1,first=0,bit=0,pos=0;const read=()=>{let code=0;for(let k=0;k<size;k++,bit++){if(bit>=data.length*8)return -1;code|=((data[bit>>3]>>(bit&7))&1)<<k;}return code;};while(pos<count){let code=read();if(code<0||code===end)break;if(code===clear){size=min+1;next=end+1;old=-1;continue;}if(old<0){if(code>=clear)throw Error('Invalid GIF code');out[pos++]=first=suffix[code];old=code;continue;}const original=code;let n=0;if(code===next){stack[n++]=first;code=old;}else if(code>next)throw Error('Invalid GIF dictionary');while(code>=clear){if(code>=next||n>=4096)throw Error('Invalid GIF chain');stack[n++]=suffix[code];code=prefix[code];}first=suffix[code];stack[n++]=first;while(n&&pos<count)out[pos++]=stack[--n];if(next<4096){prefix[next]=old;suffix[next]=first;next++;if(next===(1<<size)&&size<12)size++;}old=original;}if(pos<count)throw Error('Incomplete GIF frame');return out;}
function gifFallbackFrame(g,f,index){const gif=g.fallback;if(!f.canvas||f.index>index){f.canvas=document.createElement('canvas');f.canvas.width=gif.w;f.canvas.height=gif.h;f.index=-1;f.previous=null;f.restore=null;}const ctx=f.canvas.getContext('2d',{willReadFrequently:true});for(let i=f.index+1;i<=index;i++){const prev=f.previous;if(prev?.disposal===2){ctx.clearRect(prev.x,prev.y,prev.w,prev.h);if(prev.transparent<0&&gif.global&&gif.bg*3+2<gif.global.length){const j=gif.bg*3;ctx.fillStyle=`rgb(${gif.global[j]},${gif.global[j+1]},${gif.global[j+2]})`;ctx.fillRect(prev.x,prev.y,prev.w,prev.h);}}else if(prev?.disposal===3&&f.restore){ctx.putImageData(f.restore,0,0);}const fr=gif.frames[i];f.restore=fr.disposal===3?ctx.getImageData(0,0,gif.w,gif.h):null;const indices=gifLzw(fr.data,fr.min,fr.w*fr.h);const image=ctx.createImageData(fr.w,fr.h),d=image.data;let n=0;const rows=[];if(fr.interlace){for(const [start,step] of [[0,8],[4,8],[2,4],[1,2]])for(let y=start;y<fr.h;y+=step)rows.push(y);}else for(let y=0;y<fr.h;y++)rows.push(y);for(const y of rows)for(let x=0;x<fr.w;x++){const c=indices[n++],j=(y*fr.w+x)*4,k=c*3;if(c===fr.transparent||k+2>=fr.colors.length)continue;d[j]=fr.colors[k];d[j+1]=fr.colors[k+1];d[j+2]=fr.colors[k+2];d[j+3]=255;}const tile=surface('gifTile',fr.w,fr.h);tile.getContext('2d').putImageData(image,0,0);ctx.drawImage(tile,fr.x,fr.y);f.previous=fr;f.index=i;}}

const gifStates=new WeakMap();
function gifInfo(m){if(!/gif/i.test(m.mime||m.name)||!m.blob)return null;let g=gifStates.get(m);if(g)return g;g={frames:new Map(),times:[],total:0,ready:false,failed:false};gifStates.set(m,g);g.init=(async()=>{try{const bytes=await m.blob.arrayBuffer();if(window.ImageDecoder){try{g.decoder=new ImageDecoder({data:bytes,type:'image/gif'});await g.decoder.tracks.ready;const count=g.decoder.tracks.selectedTrack.frameCount;if(!count||count>1200)throw Error('GIF too long');for(let i=0;i<count;i++){const {image}=await g.decoder.decode({frameIndex:i});g.times.push(g.total);g.total+=Math.max(.02,(image.duration||100000)/1e6);image.close();}g.ready=true;return;}catch(e){try{g.decoder?.close();}catch{}g.decoder=null;g.times=[];g.total=0;}}g.fallback=parseGifBytes(new Uint8Array(bytes));for(const fr of g.fallback.frames){g.times.push(g.total);g.total+=fr.delay;}g.ready=true;}catch(e){g.failed=true;console.warn('GIF animation fallback:',e.message);}})();return g;}
async function requestGif(m,c,t){const g=gifInfo(m);if(!g)return;await g.init;if(g.failed||!g.ready)return;const sec=((Math.max(0,t-c.start)+(c.trimIn||0))%g.total+g.total)%g.total;let lo=0,hi=g.times.length-1;while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(g.times[mid]<=sec)lo=mid;else hi=mid-1;}let f=g.frames.get(c.id);if(!f){f={index:-1};g.frames.set(c.id,f);}if(f.index===lo)return;if(f.pending){await f.pending;if(f.index===lo)return;}f.pending=(async()=>{try{if(g.fallback){gifFallbackFrame(g,f,lo);return;}const {image}=await g.decoder.decode({frameIndex:lo});const cv=f.canvas||document.createElement('canvas');cv.width=image.displayWidth;cv.height=image.displayHeight;cv.getContext('2d').drawImage(image,0,0);image.close();f.canvas=cv;f.index=lo;}catch(e){g.failed=true;console.warn('GIF frame decode',e);}})();await f.pending;f.pending=null;}
function imageFrame(m,r,c,t){const g=gifInfo(m);if(g){if(!state.isExporting&&!g.failed){g.previewBusy??=new Set();if(!g.previewBusy.has(c.id)){g.previewBusy.add(c.id);requestGif(m,c,t).catch(()=>{}).finally(()=>g.previewBusy.delete(c.id));}}const f=g.frames.get(c.id);if(f?.canvas)return f.canvas;}return r.el?.complete&&r.el.naturalWidth?r.el:null;}
async function prepareGifFrames(t){const tasks=[];for(const track of state.project.tracks){if(track.hidden)continue;for(const c of track.clips){if(c.type!=='image'||!clipIsActive(c,t))continue;const m=mediaById(c.mediaId);if(m&&gifInfo(m))tasks.push(requestGif(m,c,t));else if(m){const el=createRuntime(m).el;if(el&&!el.complete)tasks.push(el.decode().catch(()=>{}));}}}await Promise.all(tasks);}
function formatMime(format){const list={webm:['video/webm;codecs=vp8,opus','video/webm;codecs=vp9,opus','video/webm'],mp4:['video/mp4;codecs=avc1.420034,mp4a.40.2','video/mp4'],mov:['video/quicktime'],ogg:['video/ogg']}[format]||[];return window.MediaRecorder&&list.find(x=>MediaRecorder.isTypeSupported(x));}
function refreshExportWarning(){const format=$('#exportFormat').value;$('#exportWarning').textContent=state.project.transparent?(['webm','mov'].includes(format)?'Transparent background enabled. Alpha preservation depends on your browser encoder; verify the exported file.':'Warning: this project may contain transparent areas. This format will flatten them to the background colour.'):'Background is opaque. Only formats supported by your browser are enabled.';$('#exportWarning').textContent+=' '+(['webm','mp4'].includes(format)&&!state.project.transparent&&accurateExportPossible()&&$('#exportMode')?.value!=='realtime'?'Frame-accurate export: fixed timestamps and a seek index. MP4 requires native AVC/AAC encoding; WebM is an alternative.':($('#exportMode')?.value==='realtime'?'Real-time export can drop frames or desynchronize.':'Frame-accurate mode unavailable for this format, transparent project, or browser. Use an opaque MP4/WebM in a supported browser, or explicitly select compatibility mode.'));}
function downloadFile(blob,extension){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=(state.project.name.replace(/[^\w-]+/g,'_')||'pocketcut')+'.'+extension;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);}
function exportSrt(){const clips=state.project.tracks.filter(t=>t.type==='subtitle'&&!t.hidden).flatMap(t=>t.clips).sort((a,b)=>a.start-b.start);if(!clips.length){alert('No subtitles to export.');return;}const stamp=t=>{const ms=Math.max(0,Math.round(t*1000));return new Date(ms).toISOString().slice(11,23).replace('.',',');};downloadFile(new Blob([clips.map((c,i)=>`${i+1}\n${stamp(c.start)} --> ${stamp(c.start+c.duration)}\n${c.text||''}\n`).join('\n')],{type:'text/plain;charset=utf-8'}),'srt');}
async function snapshotPNG(){if(state.isExporting)return;const t=state.currentTime,failed=await prepareProjectFonts(t);if(state.isExporting)return;if(failed.length&&!confirm('Fonts unavailable: '+failed.join(', ')+'. Save with system fallback fonts?'))return;const saved=state.exportSize,oldTime=state.currentTime;try{state.fontFallbackNames=new Set(failed);state.currentTime=t;state.exportSize=projectSize();renderPreview();els.canvas.toBlob(b=>{if(b)downloadFile(b,'png');},'image/png');}finally{state.fontFallbackNames=null;state.currentTime=oldTime;state.exportSize=saved;renderPreview();}}
const CUSTOM_FILTER_KEYS=['filterPreset','filterStrength','brightness','contrast','saturation','hue','gray','sepia','invertAmount','vignette','blur','blurType','pixelate'];
let customFilters=(()=>{try{const p=JSON.parse(safeLocalGet('pc-custom-filters')||'{}');return p&&typeof p==='object'&&!Array.isArray(p)?p:{};}catch{return {};}})();
function renderCustomFilterTools(c){const box=document.createElement('div');box.className='pc-field-grid';const select=document.createElement('select');select.setAttribute('aria-label','Saved custom filter');const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Select saved filter';select.append(placeholder);for(const name of Object.keys(customFilters)){const o=document.createElement('option');o.value=name;o.textContent=name;select.append(o);}const save=document.createElement('button');save.textContent='Save current as preset';save.onclick=()=>{const name=prompt('Custom filter name')?.trim().slice(0,60);if(!name||['__proto__','constructor','prototype'].includes(name))return;if(Object.hasOwn(customFilters,name)&&!confirm('Overwrite this preset?'))return;customFilters[name]=Object.fromEntries(CUSTOM_FILTER_KEYS.map(k=>[k,animatedClip(c,state.currentTime)[k]]).filter(([,v])=>v!=null));safeLocalSet('pc-custom-filters',JSON.stringify(customFilters));renderInspector();};const apply=document.createElement('button');apply.textContent='Apply preset';apply.onclick=()=>{if(!Object.hasOwn(customFilters,select.value))return;commitHistory();for(const k of CUSTOM_FILTER_KEYS){const v=customFilters[select.value][k]??animationDefaults(c)[k];if(v!=null)writeAnimated(c,k,v);else delete c[k];}renderAll();};const del=document.createElement('button');del.textContent='Delete preset';del.onclick=()=>{if(!Object.hasOwn(customFilters,select.value))return;delete customFilters[select.value];safeLocalSet('pc-custom-filters',JSON.stringify(customFilters));renderInspector();};box.append(select,save,apply,del);els.inspector.append(makeSection('Saved custom filters',box));}
async function importSrt(file){if(state.isExporting)return;const str=(await file.text()).replace(/^\uFEFF/,'').replace(/\r/g,'');const parse=t=>{const a=t.replace(',','.').split(':').map(Number);return a[0]*3600+a[1]*60+a[2];};const clips=[];for(const block of str.split(/\n\s*\n/)){const lines=block.trim().split('\n'),i=lines.findIndex(x=>x.includes('-->'));if(i<0)continue;const match=lines[i].match(/(\d{1,3}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,3}:\d{2}:\d{2}[,.]\d{1,3})/);if(!match)continue;const start=parse(match[1]),end=parse(match[2]);if(!Number.isFinite(start)||end<=start)continue;clips.push({id:uid(),type:'subtitle',text:lines.slice(i+1).join('\n'),start,duration:end-start,fontScale:.045,textWidth:.86,x:.5,y:.90,color:'#ffffff',bgColor:'#000000',bgOpacity:0});}if(!clips.length)throw Error('No valid subtitle cues found');commitHistory();state.project.tracks.push({id:uid(),type:'subtitle',name:'Imported subtitles',clips});state.selectedClipId=clips[0].id;state.currentTime=clips[0].start;renderAll();}
function bindV10(){const theme=safeLocalGet('pc-theme')==='light'?'light':'dark';const applyTheme=v=>{document.documentElement.dataset.theme=v;$('#themeBtn').textContent=v==='dark'?'Light mode':'Dark mode';safeLocalSet('pc-theme',v);};applyTheme(theme);$('#themeBtn').onclick=()=>applyTheme(document.documentElement.dataset.theme==='dark'?'light':'dark');$('#addMaskTrackBtn').onclick=addMaskTrack;$('#addImageTrackBtn').onclick=()=>addTrack('image');$('#aspectSelect').addEventListener('change',()=>$('#customSizeFields').hidden=$('#aspectSelect').value!=='custom');$('#snapshotBtn').onclick=snapshotPNG;$('#srtBtn').onclick=exportSrt;$('#importSrt').onchange=async e=>{try{if(e.target.files[0])await importSrt(e.target.files[0]);}catch(err){alert('Subtitle import failed: '+err.message);}finally{e.target.value='';}};$('#guideBtn').onclick=()=>{const on=els.previewStage.classList.toggle('safe-guides');$('#guideBtn').setAttribute('aria-pressed',String(on));renderPreview();};for(const o of $('#exportFormat').options){o.disabled=!(['webm','mp4'].includes(o.value)&&accurateExportPossible())&&!formatMime(o.value);if(o.disabled)o.textContent+=' (unavailable)';}const available=[...$('#exportFormat').options].find(o=>!o.disabled);if(available)$('#exportFormat').value=available.value;$('#startExportBtn').disabled=!available;$('#exportFormat').onchange=refreshExportWarning;$('#exportMode').onchange=refreshExportWarning;$('#exportBtn').addEventListener('click',refreshExportWarning);}

function bind(){
  els.fileInput.onchange=e=>importFiles([...e.target.files]);
  ["dragenter","dragover"].forEach(ev=>els.dropZone.addEventListener(ev,e=>{e.preventDefault();els.dropZone.classList.add("drag")}));
  ["dragleave","drop"].forEach(ev=>els.dropZone.addEventListener(ev,e=>{e.preventDefault();els.dropZone.classList.remove("drag")}));
  els.dropZone.addEventListener("drop",e=>importFiles([...e.dataTransfer.files]));
  els.playBtn.onclick=togglePlay; if(els.previewPlayBtn) els.previewPlayBtn.onclick=togglePlay; els.canvas.onclick=()=>{if(state.isPlaying) togglePlay();}; els.canvas.addEventListener("pointerdown",(e)=>startPreviewPositionDrag(e)); $("#rewindBtn").onclick=()=>seekBy(-5); $("#forwardBtn").onclick=()=>seekBy(5);
  $("#splitBtn").onclick=splitSelected; $("#duplicateBtn").onclick=duplicateSelected; $("#deleteBtn").onclick=deleteSelected;
  $("#detachAudioBtn").onclick=detachAudio; $("#reverseBtn").onclick=reverseSelected; $("#addSubtitleBtn").onclick=addSubtitle; $("#addTextBtn")?.addEventListener("click",addTextOverlay);
  $("#addVideoTrackBtn").onclick=()=>addTrack("video"); $("#addAudioTrackBtn").onclick=()=>addTrack("audio");
  $("#undoBtn").onclick=undo; $("#redoBtn").onclick=redo;
  els.zoom.oninput=()=>{state.pixelsPerSecond=Number(els.zoom.value);renderRuler();renderTracks();};
  if(els.fullscreenBtn) els.fullscreenBtn.onclick=toggleFullscreen;
  document.addEventListener("fullscreenchange",syncFullscreenButton);
  document.addEventListener("webkitfullscreenchange",syncFullscreenButton);
  $("#saveSubtitleBtn").addEventListener("click",(e)=>{e.preventDefault();saveSubtitle();});
  $("#backupBtn").onclick=()=>{renderBackupList();els.backupDialog.showModal();};
  $("#closeBackupDialog").onclick=()=>els.backupDialog.close();
  $("#createBackupNow").onclick=async()=>{await createBackup("manual");renderBackupList();};
  $("#downloadProjectBtn").onclick=downloadJSON;
  $("#projectFileInput").onchange=e=>e.target.files[0]&&importProjectFile(e.target.files[0]);
  $("#settingsBtn").onclick=()=>{syncSettingsUI();els.settingsDialog.showModal();};
  $("#closeSettingsDialog").onclick=()=>els.settingsDialog.close();
  $("#saveSettingsBtn").onclick=saveSettings;
  $("#backupIntervalSelect").onchange=updateBackupWindowText;
  $("#exportBtn").onclick=()=>els.exportDialog.showModal();
  $("#closeExportDialog").onclick=()=>els.exportDialog.close();
  $("#startExportBtn").onclick=exportWebM;
  window.addEventListener("keydown",handleShortcut);
  window.addEventListener("resize",()=>renderPreview());
  window.addEventListener("beforeunload",()=>createBackup("auto"));
}

// V10.3 selection and UI controls. Project data stays backward-compatible.
function normalizeSelection(){const live=new Set(state.project.tracks.flatMap(t=>t.clips.map(c=>c.id)));for(const id of state.selectionIds)if(!live.has(id))state.selectionIds.delete(id);if(!state.selectedClipId||!live.has(state.selectedClipId)){state.selectedClipId=null;state.selectionIds.clear();}else if(!state.selectionIds.has(state.selectedClipId)){state.selectionIds=new Set([state.selectedClipId]);state.selectedGap=null;}if(state.selectedGap&&!state.project.tracks.some(t=>t.id===state.selectedGap.trackId))state.selectedGap=null;}
function selectedEntries(){normalizeSelection();return state.project.tracks.flatMap(track=>track.clips.filter(clip=>state.selectionIds.has(clip.id)).map(clip=>({track,clip})));}
function selectAll(){if(state.isExporting)return;const ids=state.project.tracks.filter(t=>!t.locked).flatMap(t=>t.clips.map(c=>c.id));state.selectionIds=new Set(ids);state.selectedClipId=ids.at(-1)||null;state.selectedGap=null;renderAll();}
function clearSelection(){state.selectionIds.clear();state.selectedClipId=null;state.selectedGap=null;renderAll();}
function updateSelectionStatus(){const n=state.selectionIds.size;$('#selectionStatus').textContent=state.selectedGap?'Gap selected':n?`${n} ${tr('selected')}`:'';}
function copySelection(){const entries=selectedEntries();if(!entries.length)return;const first=Math.min(...entries.map(o=>o.clip.start));state.clipboard=entries.map(o=>({trackId:o.track.id,clip:deepClone(o.clip),offset:o.clip.start-first}));}
function pasteSelection(){if(state.isExporting||!state.clipboard?.length)return;const entries=state.clipboard.map(o=>({...o,track:state.project.tracks.find(t=>t.id===o.trackId&&!t.locked)}));if(entries.some(o=>!o.track)){alert(tr('Original tracks are missing or locked.'));return;}commitHistory();const ids=[];for(const o of entries){const c=deepClone(o.clip);c.id=uid();c.start=state.currentTime+o.offset;o.track.clips.push(c);ids.push(c.id);}state.selectionIds=new Set(ids);state.selectedClipId=ids.at(-1);state.selectedGap=null;renderAll();}
function handleShortcut(e){if(state.isExporting||e.defaultPrevented||e.isComposing||e.target?.closest?.('input,textarea,select,[contenteditable=true]')||document.querySelector('dialog[open]'))return;const key=/^Key[A-Z]$/.test(e.code)?e.code.slice(3).toLowerCase():e.key.toLowerCase(),mod=e.ctrlKey||e.metaKey;let fn;if(mod){fn=({z:e.shiftKey?redo:undo,y:redo,c:copySelection,v:pasteSelection,d:duplicateSelected,a:selectAll})[key];}else if(!e.altKey){fn=({s:splitSelected,delete:e.shiftKey?()=>runGapTool('ripple'):deleteSelected,backspace:deleteSelected,arrowleft:()=>seekBy(e.shiftKey?-5:-1/30),arrowright:()=>seekBy(e.shiftKey?5:1/30),home:()=>seekBy(-projectDuration()-10),end:()=>seekBy(projectDuration()+10),m:()=>$('#markerBtn').click(),n:()=>$('#snapBtn').click(),f:()=>$('#fitTimelineBtn').click(),escape:()=>{if(els.previewPanel.classList.contains('fallback-fullscreen')){els.previewPanel.classList.remove('fallback-fullscreen');document.body.classList.remove('preview-fallback-fullscreen');syncFullscreenButton();}else clearSelection();}})[key];if(e.code==='Space'&&!e.target?.closest?.('button'))fn=togglePlay;}if(fn){e.preventDefault();fn();}}
let previewRefreshPending=false;
function requestPreviewRefresh(){if(previewRefreshPending||state.isExporting)return;previewRefreshPending=true;requestAnimationFrame(()=>{previewRefreshPending=false;if(!state.isExporting&&!state.isPlaying){try{renderPreview();}catch(e){console.warn(e);}}});}

const UI_STRINGS={"el":{"Settings":"Ρυθμίσεις","Backups":"Αντίγραφα ασφαλείας","Export":"Εξαγωγή","Light mode":"Φωτεινή λειτουργία","Dark mode":"Σκοτεινή λειτουργία","Media":"Πολυμέσα","Add media":"Προσθήκη πολυμέσων","Video, audio and images":"Βίντεο, ήχος και εικόνες","Drop files here":"Σύρετε αρχεία εδώ","Add to timeline":"Προσθήκη στη γραμμή χρόνου","Remove media":"Αφαίρεση πολυμέσων","Tracks":"Κανάλια","Inspector":"Ιδιότητες","Select a clip":"Επιλέξτε ένα κλιπ","Split":"Διαίρεση","Duplicate":"Διπλασιασμός","Delete":"Διαγραφή","Delete gap":"Διαγραφή κενού","Ripple delete":"Διαγραφή και σύμπτυξη","Remove all gaps":"Αφαίρεση όλων των κενών","Selected track":"Επιλεγμένο κανάλι","All tracks":"Όλα τα κανάλια","Detach audio":"Αποσύνδεση ήχου","Reverse":"Αντιστροφή","Subtitle":"Υπότιτλος","Text":"Κείμενο","Import SRT":"Εισαγωγή SRT","+ Video track":"+ Κανάλι βίντεο","+ Audio track":"+ Κανάλι ήχου","+ Image track":"+ Κανάλι εικόνας","+ Masks track":"+ Κανάλι μασκών","Snap":"Προσκόλληση","Marker":"Δείκτης","Fit timeline":"Προσαρμογή γραμμής χρόνου","Undo":"Αναίρεση","Redo":"Επανάληψη","Multiselect":"Πολλαπλή επιλογή","Select all":"Επιλογή όλων","Shortcuts":"Συντομεύσεις","Keyboard shortcuts":"Συντομεύσεις πληκτρολογίου","Gap":"Κενό","Gap selected":"Επιλεγμένο κενό","selected":"επιλεγμένα","Multiple clips selected":"Πολλαπλά επιλεγμένα κλιπ","Copy":"Αντιγραφή","Clear selection":"Εκκαθάριση επιλογής","Language":"Γλώσσα","Automatic (device)":"Αυτόματα (συσκευή)","Preview quality":"Ποιότητα προεπισκόπησης","Automatic":"Αυτόματα","Performance (low)":"Απόδοση (χαμηλή)","Balanced (540p)":"Ισορροπημένη (540p)","High (1080p)":"Υψηλή (1080p)","Project name":"Όνομα έργου","Project notes":"Σημειώσεις έργου","Save settings":"Αποθήκευση ρυθμίσεων","File type":"Τύπος αρχείου","Quality":"Ποιότητα","Export audio channels":"Κανάλια ήχου εξαγωγής","Audio channels":"Κανάλια ήχου","Channel mode":"Λειτουργία καναλιών","Stereo":"Στερεοφωνικό","Mono":"Μονοφωνικό","Left only":"Μόνο αριστερό","Right only":"Μόνο δεξί","Swap channels":"Εναλλαγή καναλιών","Stereo width %":"Στερεοφωνικό εύρος %","Start export":"Έναρξη εξαγωγής","Cancel export":"Ακύρωση εξαγωγής","Play":"Αναπαραγωγή","▶ Play":"▶ Αναπαραγωγή","❚❚ Pause":"❚❚ Παύση","Cancel":"Ακύρωση","Clip properties":"Ιδιότητες κλιπ","Audio effects":"Εφέ ήχου","Audio processing":"Επεξεργασία ήχου","Start":"Έναρξη","Duration":"Διάρκεια","Volume":"Ένταση","Scale":"Κλίμακα","Opacity":"Αδιαφάνεια","Keyframes":"Καρέ-κλειδιά","Filters & colour":"Φίλτρα και χρώμα","Mask controls":"Ρυθμίσεις μάσκας","Typography • fonts & styling":"Τυπογραφία • γραμματοσειρές και μορφοποίηση","Add media to start editing":"Προσθέστε πολυμέσα για επεξεργασία","Your files stay on this device.":"Τα αρχεία σας παραμένουν σε αυτήν τη συσκευή.","Imported media appears here.":"Τα εισαγόμενα πολυμέσα εμφανίζονται εδώ.","Clip controls will appear here.":"Οι ρυθμίσεις του κλιπ εμφανίζονται εδώ.","Clip selected":"Επιλεγμένο κλιπ","Text selected":"Επιλεγμένο κείμενο","Subtitle selected":"Επιλεγμένος υπότιτλος","Track locked":"Κλειδωμένο κανάλι","Unlock the track to edit this clip.":"Ξεκλειδώστε το κανάλι για να επεξεργαστείτε το κλιπ.","Add subtitle":"Προσθήκη υποτίτλου","Start (seconds)":"Έναρξη (δευτερόλεπτα)","Duration (seconds)":"Διάρκεια (δευτερόλεπτα)","Up to 5 backups total are retained.":"Διατηρούνται έως 5 αντίγραφα ασφαλείας.","Create backup now":"Δημιουργία αντιγράφου τώρα","Download project file":"Λήψη αρχείου έργου","Import project":"Εισαγωγή έργου","Autosave backup interval":"Διάστημα αυτόματης αποθήκευσης","Off":"Ανενεργό","Every 1 minute":"Κάθε 1 λεπτό","Every 5 minutes":"Κάθε 5 λεπτά","Every 10 minutes":"Κάθε 10 λεπτά","Every 15 minutes":"Κάθε 15 λεπτά","Every 30 minutes":"Κάθε 30 λεπτά","Preview aspect ratio":"Αναλογία προεπισκόπησης","Custom dimensions":"Προσαρμοσμένες διαστάσεις","Width (px)":"Πλάτος (px)","Height (px)":"Ύψος (px)","Transparent project background":"Διαφανές φόντο έργου","Background / flatten colour":"Χρώμα φόντου","Download subtitles (.srt)":"Λήψη υποτίτλων (.srt)","Project dimensions":"Διαστάσεις έργου","Frame rate (target)":"Ρυθμός καρέ (στόχος)","Guides":"Οδηγοί","Zoom":"Μεγέθυνση","⛶ Fullscreen":"⛶ Πλήρης οθόνη","Auto track":"Αυτόματο κανάλι","Text size":"Μέγεθος κειμένου","Width":"Πλάτος","X position (% from center)":"Θέση X (% από το κέντρο)","Y position (% from center)":"Θέση Y (% από το κέντρο)","Text color":"Χρώμα κειμένου","Box color":"Χρώμα πλαισίου","Box opacity":"Αδιαφάνεια πλαισίου","Speed ×":"Ταχύτητα ×","Trim in":"Περικοπή αρχής","Fade in":"Σταδιακή εμφάνιση","Fade out":"Σταδιακή εξαφάνιση","Stretch X ×":"Οριζόντια επιμήκυνση ×","Stretch Y ×":"Κατακόρυφη επιμήκυνση ×","Rotate X (°)":"Περιστροφή X (°)","Rotate Y (°)":"Περιστροφή Y (°)","Rotate Z (°)":"Περιστροφή Z (°)","Transitions • entry / exit":"Μεταβάσεις • είσοδος / έξοδος","Transition in":"Μετάβαση εισόδου","Transition out":"Μετάβαση εξόδου","Entry time (s)":"Χρόνος εισόδου (s)","Exit time (s)":"Χρόνος εξόδου (s)","Filter preset":"Προεπιλογή φίλτρου","Brightness %":"Φωτεινότητα %","Contrast %":"Αντίθεση %","Saturation %":"Κορεσμός %","Hue (°)":"Απόχρωση (°)","Grayscale %":"Αποχρώσεις του γκρι %","Sepia %":"Σέπια %","Vignette %":"Βινιέτα %","Invert %":"Αντιστροφή %","Filter lock (this clip)":"Κλείδωμα φίλτρων (αυτό το κλιπ)","Blur & pixel effects":"Θόλωση και εφέ pixel","Blur type":"Τύπος θόλωσης","Blur strength":"Ένταση θόλωσης","Green screen / chroma key":"Πράσινη οθόνη / χρωματικό κλειδί","Enable colour removal":"Ενεργοποίηση αφαίρεσης χρώματος","Key colour":"Χρώμα κλειδιού","Tolerance %":"Ανοχή %","Edge softness %":"Απαλότητα άκρων %","Layers, crop & transform":"Επίπεδα, περικοπή και μετασχηματισμός","Blend mode":"Λειτουργία ανάμειξης","Fit":"Προσαρμογή","Fill":"Γέμισμα","Stretch":"Επιμήκυνση","Flip horizontal":"Οριζόντια αναστροφή","Flip vertical":"Κατακόρυφη αναστροφή","Crop left %":"Περικοπή αριστερά %","Crop right %":"Περικοπή δεξιά %","Crop top %":"Περικοπή επάνω %","Crop bottom %":"Περικοπή κάτω %","Corner radius %":"Ακτίνα γωνίας %","Voice effect":"Φωνητικό εφέ","Voice effect strength %":"Ένταση φωνητικού εφέ %","Mute clip":"Σίγαση κλιπ","Pitch shift (semitones, approximate)":"Μετατόπιση τόνου (ημιτόνια, κατά προσέγγιση)","Stereo pan":"Στερεοφωνική θέση","Bass gain (dB)":"Ενίσχυση μπάσων (dB)","Mid gain (dB)":"Ενίσχυση μεσαίων (dB)","Treble gain (dB)":"Ενίσχυση πρίμων (dB)","Compressor":"Συμπιεστής","Echo mix %":"Ανάμειξη ηχούς %","Echo delay (s)":"Καθυστέρηση ηχούς (s)","Limiter":"Περιοριστής","Move to track":"Μετακίνηση σε κανάλι","Reset effects":"Επαναφορά εφέ","Layer assignment & reset":"Αντιστοίχιση επιπέδου και επαναφορά","Import your own font":"Εισαγωγή δικής σας γραμματοσειράς","Saved custom filters":"Αποθηκευμένα προσαρμοσμένα φίλτρα","Adjustment masks":"Μάσκες προσαρμογής","Convert to blur mask":"Μετατροπή σε μάσκα θόλωσης","Convert to filter mask":"Μετατροπή σε μάσκα φίλτρου","Restore normal image":"Επαναφορά κανονικής εικόνας","Image → adjustment mask":"Εικόνα → μάσκα προσαρμογής","Shape":"Σχήμα","Mask mode":"Λειτουργία μάσκας","Blur mask":"Μάσκα θόλωσης","Filter mask":"Μάσκα φίλτρου","Width %":"Πλάτος %","Height %":"Ύψος %","Invert mask":"Αντιστροφή μάσκας","Mask strength %":"Ένταση μάσκας %","Play / pause":"Αναπαραγωγή / παύση","Split at playhead":"Διαίρεση στη θέση αναπαραγωγής","Delete clips / gap":"Διαγραφή κλιπ / κενού","Undo / redo":"Αναίρεση / επανάληψη","Copy / paste / duplicate":"Αντιγραφή / επικόλληση / διπλασιασμός","Toggle selection":"Εναλλαγή επιλογής","Select range":"Επιλογή εύρους","Previous / next frame":"Προηγούμενο / επόμενο καρέ","Seek five seconds":"Μετακίνηση πέντε δευτερολέπτων","Start / end":"Αρχή / τέλος","Add marker":"Προσθήκη δείκτη","Toggle snapping":"Εναλλαγή προσκόλλησης","Export complete.":"Η εξαγωγή ολοκληρώθηκε.","Export cancelled.":"Η εξαγωγή ακυρώθηκε."},"es":{"Settings":"Ajustes","Backups":"Copias de seguridad","Export":"Exportar","Light mode":"Modo claro","Dark mode":"Modo oscuro","Media":"Medios","Add media":"Añadir medios","Video, audio and images":"Vídeo, audio e imágenes","Drop files here":"Suelta archivos aquí","Add to timeline":"Añadir a la línea de tiempo","Remove media":"Eliminar medio","Tracks":"Pistas","Inspector":"Inspector","Select a clip":"Selecciona un clip","Split":"Dividir","Duplicate":"Duplicar","Delete":"Eliminar","Delete gap":"Eliminar espacio","Ripple delete":"Eliminar y cerrar","Remove all gaps":"Eliminar todos los espacios","Selected track":"Pista seleccionada","All tracks":"Todas las pistas","Detach audio":"Separar audio","Reverse":"Invertir","Subtitle":"Subtítulo","Text":"Texto","Import SRT":"Importar SRT","+ Video track":"+ Pista de vídeo","+ Audio track":"+ Pista de audio","+ Image track":"+ Pista de imagen","+ Masks track":"+ Pista de máscaras","Snap":"Ajuste","Marker":"Marcador","Fit timeline":"Ajustar línea de tiempo","Undo":"Deshacer","Redo":"Rehacer","Multiselect":"Selección múltiple","Select all":"Seleccionar todo","Shortcuts":"Atajos","Keyboard shortcuts":"Atajos de teclado","Gap":"Espacio","Gap selected":"Espacio seleccionado","selected":"seleccionados","Multiple clips selected":"Varios clips seleccionados","Copy":"Copiar","Clear selection":"Borrar selección","Language":"Idioma","Automatic (device)":"Automático (dispositivo)","Preview quality":"Calidad de vista previa","Automatic":"Automático","Performance (low)":"Rendimiento (bajo)","Balanced (540p)":"Equilibrado (540p)","High (1080p)":"Alta (1080p)","Project name":"Nombre del proyecto","Project notes":"Notas del proyecto","Save settings":"Guardar ajustes","File type":"Tipo de archivo","Quality":"Calidad","Export audio channels":"Canales de audio de exportación","Audio channels":"Canales de audio","Channel mode":"Modo de canales","Stereo":"Estéreo","Mono":"Mono","Left only":"Solo izquierda","Right only":"Solo derecha","Swap channels":"Intercambiar canales","Stereo width %":"Anchura estéreo %","Start export":"Iniciar exportación","Cancel export":"Cancelar exportación","Play":"Reproducir","▶ Play":"▶ Reproducir","❚❚ Pause":"❚❚ Pausa","Cancel":"Cancelar","Clip properties":"Propiedades del clip","Audio effects":"Efectos de audio","Audio processing":"Procesamiento de audio","Start":"Inicio","Duration":"Duración","Volume":"Volumen","Scale":"Escala","Opacity":"Opacidad","Keyframes":"Fotogramas clave","Filters & colour":"Filtros y color","Mask controls":"Controles de máscara","Typography • fonts & styling":"Tipografía • fuentes y estilo"},"fr":{"Settings":"Paramètres","Backups":"Sauvegardes","Export":"Exporter","Light mode":"Mode clair","Dark mode":"Mode sombre","Media":"Médias","Add media":"Ajouter des médias","Video, audio and images":"Vidéo, audio et images","Drop files here":"Déposez des fichiers ici","Add to timeline":"Ajouter à la chronologie","Remove media":"Retirer le média","Tracks":"Pistes","Inspector":"Inspecteur","Select a clip":"Sélectionnez un clip","Split":"Scinder","Duplicate":"Dupliquer","Delete":"Supprimer","Delete gap":"Supprimer le vide","Ripple delete":"Suppression avec raccord","Remove all gaps":"Supprimer tous les vides","Selected track":"Piste sélectionnée","All tracks":"Toutes les pistes","Detach audio":"Détacher l’audio","Reverse":"Inverser","Subtitle":"Sous-titre","Text":"Texte","Import SRT":"Importer SRT","+ Video track":"+ Piste vidéo","+ Audio track":"+ Piste audio","+ Image track":"+ Piste image","+ Masks track":"+ Piste de masques","Snap":"Aimantation","Marker":"Marqueur","Fit timeline":"Ajuster la chronologie","Undo":"Annuler","Redo":"Rétablir","Multiselect":"Sélection multiple","Select all":"Tout sélectionner","Shortcuts":"Raccourcis","Keyboard shortcuts":"Raccourcis clavier","Gap":"Vide","Gap selected":"Vide sélectionné","selected":"sélectionnés","Multiple clips selected":"Plusieurs clips sélectionnés","Copy":"Copier","Clear selection":"Effacer la sélection","Language":"Langue","Automatic (device)":"Automatique (appareil)","Preview quality":"Qualité d’aperçu","Automatic":"Automatique","Performance (low)":"Performance (low)","Balanced (540p)":"Équilibré (540p)","High (1080p)":"Haute (1080p)","Project name":"Nom du projet","Project notes":"Notes du projet","Save settings":"Enregistrer les paramètres","File type":"Type de fichier","Quality":"Qualité","Export audio channels":"Canaux audio d’export","Audio channels":"Canaux audio","Channel mode":"Mode des canaux","Stereo":"Stéréo","Mono":"Mono","Left only":"Gauche seulement","Right only":"Droite seulement","Swap channels":"Permuter les canaux","Stereo width %":"Largeur stéréo %","Start export":"Lancer l’export","Cancel export":"Annuler l’export","Play":"Lire","▶ Play":"▶ Lire","❚❚ Pause":"❚❚ Pause","Cancel":"Annuler","Clip properties":"Propriétés du clip","Audio effects":"Effets audio","Audio processing":"Traitement audio","Start":"Début","Duration":"Durée","Volume":"Volume","Scale":"Échelle","Opacity":"Opacité","Keyframes":"Images clés","Filters & colour":"Filtres et couleur","Mask controls":"Réglages du masque","Typography • fonts & styling":"Typographie • polices et style"},"de":{"Settings":"Einstellungen","Backups":"Sicherungen","Export":"Exportieren","Light mode":"Heller Modus","Dark mode":"Dunkler Modus","Media":"Medien","Add media":"Medien hinzufügen","Video, audio and images":"Video, Audio und Bilder","Drop files here":"Dateien hier ablegen","Add to timeline":"Zur Zeitleiste hinzufügen","Remove media":"Medium entfernen","Tracks":"Spuren","Inspector":"Inspektor","Select a clip":"Clip auswählen","Split":"Teilen","Duplicate":"Duplizieren","Delete":"Löschen","Delete gap":"Lücke löschen","Ripple delete":"Löschen mit Lückenschluss","Remove all gaps":"Alle Lücken schließen","Selected track":"Ausgewählte Spur","All tracks":"Alle Spuren","Detach audio":"Audio trennen","Reverse":"Umkehren","Subtitle":"Untertitel","Text":"Text","Import SRT":"SRT importieren","+ Video track":"+ Videospur","+ Audio track":"+ Audiospur","+ Image track":"+ Bildspur","+ Masks track":"+ Maskenspur","Snap":"Einrasten","Marker":"Markierung","Fit timeline":"Zeitleiste einpassen","Undo":"Rückgängig","Redo":"Wiederholen","Multiselect":"Mehrfachauswahl","Select all":"Alles auswählen","Shortcuts":"Tastenkürzel","Keyboard shortcuts":"Tastenkürzel","Gap":"Lücke","Gap selected":"Lücke ausgewählt","selected":"ausgewählt","Multiple clips selected":"Mehrere Clips ausgewählt","Copy":"Kopieren","Clear selection":"Auswahl aufheben","Language":"Sprache","Automatic (device)":"Automatisch (Gerät)","Preview quality":"Vorschauqualität","Automatic":"Automatisch","Performance (low)":"Leistung (niedrig)","Balanced (540p)":"Ausgewogen (540p)","High (1080p)":"Hoch (1080p)","Project name":"Projektname","Project notes":"Projektnotizen","Save settings":"Einstellungen speichern","File type":"Dateityp","Quality":"Qualität","Export audio channels":"Export-Audiokanäle","Audio channels":"Audiokanäle","Channel mode":"Kanalmodus","Stereo":"Stereo","Mono":"Mono","Left only":"Nur links","Right only":"Nur rechts","Swap channels":"Kanäle tauschen","Stereo width %":"Stereobreite %","Start export":"Export starten","Cancel export":"Export abbrechen","Play":"Abspielen","▶ Play":"▶ Abspielen","❚❚ Pause":"❚❚ Pause","Cancel":"Abbrechen","Clip properties":"Clip-Eigenschaften","Audio effects":"Audioeffekte","Audio processing":"Audioverarbeitung","Start":"Start","Duration":"Dauer","Volume":"Lautstärke","Scale":"Skalierung","Opacity":"Deckkraft","Keyframes":"Keyframes","Filters & colour":"Filter und Farbe","Mask controls":"Maskensteuerung","Typography • fonts & styling":"Typografie • Schriften und Stil"},"it":{"Settings":"Impostazioni","Backups":"Backup","Export":"Esporta","Light mode":"Tema chiaro","Dark mode":"Tema scuro","Media":"Media","Add media":"Aggiungi media","Video, audio and images":"Video, audio e immagini","Drop files here":"Trascina file qui","Add to timeline":"Aggiungi alla timeline","Remove media":"Rimuovi media","Tracks":"Tracce","Inspector":"Ispettore","Select a clip":"Seleziona un clip","Split":"Dividi","Duplicate":"Duplica","Delete":"Elimina","Delete gap":"Elimina spazio","Ripple delete":"Elimina e chiudi","Remove all gaps":"Rimuovi tutti gli spazi","Selected track":"Traccia selezionata","All tracks":"Tutte le tracce","Detach audio":"Separa audio","Reverse":"Inverti","Subtitle":"Sottotitolo","Text":"Testo","Import SRT":"Importa SRT","+ Video track":"+ Traccia video","+ Audio track":"+ Traccia audio","+ Image track":"+ Traccia immagine","+ Masks track":"+ Traccia maschere","Snap":"Aggancio","Marker":"Marcatore","Fit timeline":"Adatta timeline","Undo":"Annulla","Redo":"Ripeti","Multiselect":"Selezione multipla","Select all":"Seleziona tutto","Shortcuts":"Scorciatoie","Keyboard shortcuts":"Scorciatoie da tastiera","Gap":"Spazio","Gap selected":"Spazio selezionato","selected":"selezionati","Multiple clips selected":"Più clip selezionate","Copy":"Copia","Clear selection":"Deseleziona","Language":"Lingua","Automatic (device)":"Automatico (dispositivo)","Preview quality":"Qualità anteprima","Automatic":"Automatico","Performance (low)":"Prestazioni (bassa)","Balanced (540p)":"Bilanciato (540p)","High (1080p)":"Alta (1080p)","Project name":"Nome progetto","Project notes":"Note progetto","Save settings":"Salva impostazioni","File type":"Tipo di file","Quality":"Qualità","Export audio channels":"Canali audio di esportazione","Audio channels":"Canali audio","Channel mode":"Modalità canali","Stereo":"Stereo","Mono":"Mono","Left only":"Solo sinistra","Right only":"Solo destra","Swap channels":"Scambia canali","Stereo width %":"Ampiezza stereo %","Start export":"Avvia esportazione","Cancel export":"Annulla esportazione","Play":"Riproduci","▶ Play":"▶ Riproduci","❚❚ Pause":"❚❚ Pausa","Cancel":"Annulla","Clip properties":"Proprietà clip","Audio effects":"Effetti audio","Audio processing":"Elaborazione audio","Start":"Inizio","Duration":"Durata","Volume":"Volume","Scale":"Scala","Opacity":"Opacità","Keyframes":"Fotogrammi chiave","Filters & colour":"Filtri e colore","Mask controls":"Controlli maschera","Typography • fonts & styling":"Tipografia • caratteri e stile"},"pt":{"Settings":"Configurações","Backups":"Cópias de segurança","Export":"Exportar","Light mode":"Modo claro","Dark mode":"Modo escuro","Media":"Mídia","Add media":"Adicionar mídia","Video, audio and images":"Vídeo, áudio e imagens","Drop files here":"Solte arquivos aqui","Add to timeline":"Adicionar à linha do tempo","Remove media":"Remover mídia","Tracks":"Faixas","Inspector":"Inspetor","Select a clip":"Selecione um clipe","Split":"Dividir","Duplicate":"Duplicar","Delete":"Excluir","Delete gap":"Excluir lacuna","Ripple delete":"Excluir e fechar","Remove all gaps":"Remover todas as lacunas","Selected track":"Faixa selecionada","All tracks":"Todas as faixas","Detach audio":"Separar áudio","Reverse":"Inverter","Subtitle":"Legenda","Text":"Texto","Import SRT":"Importar SRT","+ Video track":"+ Faixa de vídeo","+ Audio track":"+ Faixa de áudio","+ Image track":"+ Faixa de imagem","+ Masks track":"+ Faixa de máscaras","Snap":"Encaixe","Marker":"Marcador","Fit timeline":"Ajustar linha do tempo","Undo":"Desfazer","Redo":"Refazer","Multiselect":"Seleção múltipla","Select all":"Selecionar tudo","Shortcuts":"Atalhos","Keyboard shortcuts":"Atalhos de teclado","Gap":"Lacuna","Gap selected":"Lacuna selecionada","selected":"selecionados","Multiple clips selected":"Vários clipes selecionados","Copy":"Copiar","Clear selection":"Limpar seleção","Language":"Idioma","Automatic (device)":"Automático (dispositivo)","Preview quality":"Qualidade da prévia","Automatic":"Automático","Performance (low)":"Desempenho (baixo)","Balanced (540p)":"Equilibrado (540p)","High (1080p)":"Alta (1080p)","Project name":"Nome do projeto","Project notes":"Notas do projeto","Save settings":"Salvar configurações","File type":"Tipo de arquivo","Quality":"Qualidade","Export audio channels":"Canais de áudio de exportação","Audio channels":"Canais de áudio","Channel mode":"Modo de canais","Stereo":"Estéreo","Mono":"Mono","Left only":"Só esquerdo","Right only":"Só direito","Swap channels":"Trocar canais","Stereo width %":"Largura estéreo %","Start export":"Iniciar exportação","Cancel export":"Cancelar exportação","Play":"Reproduzir","▶ Play":"▶ Reproduzir","❚❚ Pause":"❚❚ Pausar","Cancel":"Cancelar","Clip properties":"Propriedades do clipe","Audio effects":"Efeitos de áudio","Audio processing":"Processamento de áudio","Start":"Início","Duration":"Duração","Volume":"Volume","Scale":"Escala","Opacity":"Opacidade","Keyframes":"Quadros-chave","Filters & colour":"Filtros e cor","Mask controls":"Controles de máscara","Typography • fonts & styling":"Tipografia • fontes e estilo"},"ar":{"Settings":"الإعدادات","Backups":"النسخ الاحتياطية","Export":"تصدير","Light mode":"الوضع الفاتح","Dark mode":"الوضع الداكن","Media":"الوسائط","Add media":"إضافة وسائط","Video, audio and images":"فيديو وصوت وصور","Drop files here":"أفلت الملفات هنا","Add to timeline":"إضافة إلى الخط الزمني","Remove media":"إزالة الوسائط","Tracks":"المسارات","Inspector":"الخصائص","Select a clip":"حدد مقطعًا","Split":"تقسيم","Duplicate":"تكرار","Delete":"حذف","Delete gap":"حذف الفراغ","Ripple delete":"حذف وإغلاق الفراغ","Remove all gaps":"إزالة جميع الفراغات","Selected track":"المسار المحدد","All tracks":"كل المسارات","Detach audio":"فصل الصوت","Reverse":"عكس","Subtitle":"ترجمة","Text":"نص","Import SRT":"استيراد SRT","+ Video track":"+ مسار فيديو","+ Audio track":"+ مسار صوتي","+ Image track":"+ مسار صور","+ Masks track":"+ مسار أقنعة","Snap":"محاذاة","Marker":"علامة","Fit timeline":"ملاءمة الخط الزمني","Undo":"تراجع","Redo":"إعادة","Multiselect":"تحديد متعدد","Select all":"تحديد الكل","Shortcuts":"الاختصارات","Keyboard shortcuts":"اختصارات لوحة المفاتيح","Gap":"فراغ","Gap selected":"تم تحديد الفراغ","selected":"محدد","Multiple clips selected":"تم تحديد عدة مقاطع","Copy":"نسخ","Clear selection":"إلغاء التحديد","Language":"اللغة","Automatic (device)":"تلقائي (الجهاز)","Preview quality":"جودة المعاينة","Automatic":"تلقائي","Performance (low)":"الأداء (منخفض)","Balanced (540p)":"متوازن (540p)","High (1080p)":"عالية (1080p)","Project name":"اسم المشروع","Project notes":"ملاحظات المشروع","Save settings":"حفظ الإعدادات","File type":"نوع الملف","Quality":"الجودة","Export audio channels":"قنوات صوت التصدير","Audio channels":"قنوات الصوت","Channel mode":"وضع القنوات","Stereo":"ستيريو","Mono":"أحادي","Left only":"اليسار فقط","Right only":"اليمين فقط","Swap channels":"تبديل القنوات","Stereo width %":"عرض الستيريو %","Start export":"بدء التصدير","Cancel export":"إلغاء التصدير","Play":"تشغيل","▶ Play":"▶ تشغيل","❚❚ Pause":"❚❚ إيقاف مؤقت","Cancel":"إلغاء","Clip properties":"خصائص المقطع","Audio effects":"مؤثرات صوتية","Audio processing":"معالجة الصوت","Start":"البداية","Duration":"المدة","Volume":"مستوى الصوت","Scale":"المقياس","Opacity":"العتامة","Keyframes":"الإطارات المفتاحية","Filters & colour":"الفلاتر والألوان","Mask controls":"عناصر تحكم القناع","Typography • fonts & styling":"الخطوط والتنسيق"},"tr":{"Settings":"Ayarlar","Backups":"Yedekler","Export":"Dışa aktar","Light mode":"Açık mod","Dark mode":"Koyu mod","Media":"Medya","Add media":"Medya ekle","Video, audio and images":"Video, ses ve görseller","Drop files here":"Dosyaları buraya bırakın","Add to timeline":"Zaman çizelgesine ekle","Remove media":"Medyayı kaldır","Tracks":"Parçalar","Inspector":"Özellikler","Select a clip":"Bir klip seçin","Split":"Böl","Duplicate":"Çoğalt","Delete":"Sil","Delete gap":"Boşluğu sil","Ripple delete":"Sil ve boşluğu kapat","Remove all gaps":"Tüm boşlukları kaldır","Selected track":"Seçili parça","All tracks":"Tüm parçalar","Detach audio":"Sesi ayır","Reverse":"Ters çevir","Subtitle":"Altyazı","Text":"Metin","Import SRT":"SRT içe aktar","+ Video track":"+ Video parçası","+ Audio track":"+ Ses parçası","+ Image track":"+ Görsel parçası","+ Masks track":"+ Maske parçası","Snap":"Hizala","Marker":"İşaretçi","Fit timeline":"Zaman çizelgesini sığdır","Undo":"Geri al","Redo":"Yinele","Multiselect":"Çoklu seçim","Select all":"Tümünü seç","Shortcuts":"Kısayollar","Keyboard shortcuts":"Klavye kısayolları","Gap":"Boşluk","Gap selected":"Boşluk seçildi","selected":"seçili","Multiple clips selected":"Birden fazla klip seçildi","Copy":"Kopyala","Clear selection":"Seçimi temizle","Language":"Dil","Automatic (device)":"Otomatik (cihaz)","Preview quality":"Önizleme kalitesi","Automatic":"Otomatik","Performance (low)":"Performans (düşük)","Balanced (540p)":"Dengeli (540p)","High (1080p)":"Yüksek (1080p)","Project name":"Proje adı","Project notes":"Proje notları","Save settings":"Ayarları kaydet","File type":"Dosya türü","Quality":"Kalite","Export audio channels":"Dışa aktarma ses kanalları","Audio channels":"Ses kanalları","Channel mode":"Kanal modu","Stereo":"Stereo","Mono":"Mono","Left only":"Yalnız sol","Right only":"Yalnız sağ","Swap channels":"Kanalları değiştir","Stereo width %":"Stereo genişliği %","Start export":"Dışa aktarmayı başlat","Cancel export":"Dışa aktarmayı iptal et","Play":"Oynat","▶ Play":"▶ Oynat","❚❚ Pause":"❚❚ Duraklat","Cancel":"İptal","Clip properties":"Klip özellikleri","Audio effects":"Ses efektleri","Audio processing":"Ses işleme","Start":"Başlangıç","Duration":"Süre","Volume":"Ses seviyesi","Scale":"Ölçek","Opacity":"Opaklık","Keyframes":"Anahtar kareler","Filters & colour":"Filtreler ve renk","Mask controls":"Maske kontrolleri","Typography • fonts & styling":"Tipografi • yazı tipleri ve stil"}};

let uiLanguage='en';const originalUI=new WeakMap();
function tr(text){return UI_STRINGS[uiLanguage]?.[text]||text;}
function translateNode(node){if(node.nodeType!==3)return;const parent=node.parentElement;if(!parent||parent.closest('script,style,textarea,input,.clip-title,.media-name,.track-header span,#projectNameLabel,#timeLabel,kbd,.pc-font-sample,.pc-media-target option:not([value=""])'))return;const raw=originalUI.get(node)??node.nodeValue;if(!raw?.trim())return;const k=raw.trim();const value=tr(k);const result=raw.replace(k,value);if(result!==node.nodeValue){originalUI.set(node,raw);node.nodeValue=result;}}
function translateTree(root){if(!root)return;if(root.nodeType===3){translateNode(root);return;}if(root.nodeType!==1&&root.nodeType!==9)return;const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);while(walker.nextNode())translateNode(walker.currentNode);}
function initLanguage(){const select=$('#languageSelect');const supported=['en',...Object.keys(UI_STRINGS)];let pref=safeLocalGet('pc-language')||'auto';if(pref!=='auto'&&!supported.includes(pref))pref='auto';select.value=pref;
 const apply=()=>{const chosen=select.value;const device=(navigator.languages||[navigator.language]).map(s=>s.split('-')[0].toLowerCase()).find(l=>supported.includes(l));uiLanguage=chosen==='auto'?(device||'en'):chosen;document.documentElement.lang=uiLanguage;document.documentElement.dataset.uiLang=uiLanguage;safeLocalSet('pc-language',chosen);$('#languageStatus').textContent=uiLanguage==='en'?'English · unsupported languages use English.':uiLanguage==='el'?'Ελληνικά · ορισμένες προηγμένες ρυθμίσεις παραμένουν στα Αγγλικά.':'Interface translation · advanced controls may remain in English.';if(safeLocalGet('pc-language')!==chosen)$('#languageStatus').textContent+=' · '+(uiLanguage==='el'?'Η αποθήκευση ρυθμίσεων δεν είναι διαθέσιμη.':'Storage unavailable; preference cannot persist.');translateTree(document.body);updateSelectionStatus();};
 select.onchange=apply;apply();const observer=new MutationObserver(records=>{for(const r of records){if(r.target.parentElement?.closest?.('#timeLabel,.clip-title,.media-name,#projectNameLabel'))continue;for(const node of r.addedNodes)translateTree(node);}});observer.observe(document.body,{childList:true,subtree:true});
}

function bindV103(){
 $('#multiSelectBtn').onclick=()=>{state.multiMode=!state.multiMode;$('#multiSelectBtn').setAttribute('aria-pressed',String(state.multiMode));};$('#selectAllBtn').onclick=selectAll;$('#shortcutBtn').onclick=()=>$('#shortcutDialog').showModal();$('#closeShortcutBtn').onclick=()=>$('#shortcutDialog').close();
 const quality=$('#previewQuality');quality.value=safeLocalGet('pc-preview-quality')||'auto';state.previewQuality=quality.value;quality.onchange=()=>{state.previewQuality=quality.value;safeLocalSet('pc-preview-quality',quality.value);renderPreview();};
 const channels=$('#exportAudioChannels');channels.value=safeLocalGet('pc-export-channels')==='mono'?'mono':'stereo';channels.onchange=()=>safeLocalSet('pc-export-channels',channels.value);
 initLanguage();document.fonts?.addEventListener?.('loadingdone',requestPreviewRefresh);
}

async function init(){
  installDurationStyles();
  installMediaDragStyles();
  installTextOverlayControls();
  bind();
  bindUpgrade();
  bindV10();
  bindGapTools();bindV103();
  renderAll();
  try{await restoreLocalFonts();}catch(err){console.warn("Local font restore unavailable",err);}

  try{
    await restoreLatestSession();
  }catch(err){
    console.warn("PocketCut storage restore unavailable; continuing without local restore.",err);
  }

  syncSettingsUI();
  scheduleAutosave();
  renderAll();

  setInterval(()=>{if(!state.isPlaying&&!state.isExporting&&state.project.tracks.some(t=>!t.hidden&&t.clips.some(c=>clipIsActive(c,state.currentTime)&&c.type==='image'&&/gif/i.test(mediaById(c.mediaId)?.mime||''))))requestPreviewRefresh();},500);
}
init().catch(err=>{
  console.error("PocketCut startup error",err);
});
})();