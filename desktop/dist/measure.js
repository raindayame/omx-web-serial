// OMX 量測模式 v1.1（預覽，待 Gemini 審查）：倒數結束自動推進，主按鈕供提前推進
(function(){
'use strict';
const $=id=>document.getElementById(id);
const btn=$('btnMeasureMode'),card=$('measureCard');
const replaced=[$('measCard'),$('adcCard'),$('ruleCard')].filter(Boolean);
let active=false,state='setup',timer=null,remain=0,planned=0,paused=false,deadline=0;
let recipe={gas:'H2',concs:[],bg:10,gasSec:180,purgeSec:180};
let seg=0,segments=[],cur=null;
const ML100={H2:55.0427,NO2:180.15,NH3:53.81,H2S:178.82,CO:8.9689};
function concLabel(gas,conc){const ml=ML100[gas];return ml?`${conc} ppm/${(ml*conc/100).toFixed(2)} ml`:`${conc} ppm/c.c.`;}
let saved=null;try{saved=JSON.parse(localStorage.getItem('omxMeasureRecipe2')||'null');}catch(e){}
if(saved){$('mmGas').value=saved.gas??'H2';$('mmConcs').value=saved.concs??'';$('mmBg').value=saved.bg??10;$('mmGasSec').value=saved.gasSec??180;$('mmPurgeSec').value=saved.purgeSec??180;}
function fmt(s){const sign=s<0?'+':'';s=Math.abs(s);return sign+String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');}
function now(){return new Date().toTimeString().slice(0,8);}
function stamp(){return{at:now(),iso:new Date().toISOString()};}
function sec(v,d){const n=Math.round(+v);return Number.isFinite(n)&&n>=1?n:d;}
function render(){
  const conc=recipe.concs[seg],next=recipe.concs[seg+1];
  $('mmProgress').textContent=state==='setup'?'量測模式':`第 ${Math.min(seg+1,recipe.concs.length)} / ${recipe.concs.length} 段`;
  $('mmBar').style.width=(recipe.concs.length?Math.min(100,(seg)/recipe.concs.length*100):0)+'%';
  const titles={setup:'設置 Recipe',background:'設置背景值',wait_gas:`${recipe.gas} ${concLabel(recipe.gas,conc)}`,wait_purge:'開槍體',done:'完成'};
  const mains={setup:'開始量測',background:'下一步',wait_gas:'開槍體（提前）',wait_purge:next!==undefined?'下一濃度（提前）':'完成（提前）',done:'結束紀錄'};
  $('mmTitle').textContent=titles[state];
  $('mmMain').textContent=mains[state];
  const nextStage={background:`下一階段：${recipe.gas} ${concLabel(recipe.gas,conc)}`,wait_gas:'下一階段：開槍體',
    wait_purge:next!==undefined?`下一階段：設置背景值（${concLabel(recipe.gas,next)}）`:'下一階段：完成'};
  $('mmNext').textContent=nextStage[state]||'';
  $('mmSetup').style.display=state==='setup'?'block':'none';
  $('mmCount').textContent=state==='setup'||state==='done'?'--:--':fmt(remain);
  $('mmCount').style.color=remain<0?'var(--amber)':'';
  $('mmPause').textContent=paused?'繼續':'暫停';
  $('mmLog').innerHTML=segments.map(s=>`<div class="mm-log-row"><span>${s.conc} ppm</span><span>${s.gasAt||'—'} → ${s.purgeAt||'—'}</span><span>${s.status}</span></div>`).join('');
}
function startCount(s){planned=s;remain=s;paused=false;deadline=Date.now()+s*1000;clearInterval(timer);
  timer=setInterval(()=>{if(paused)return;
    remain=Math.ceil((deadline-Date.now())/1000);render();
    if(remain<=0)advance();},250);}
function beginSeg(){cur={conc:recipe.concs[seg],gasAt:null,gasAtIso:null,purgeAt:null,purgeAtIso:null,status:'進行中'};segments.push(cur);}
function advance(){
  if(state==='setup'){
    recipe={gas:$('mmGas').value.trim()||'氣體',concs:$('mmConcs').value.split(/[,，\s]+/).map(Number).filter(x=>Number.isFinite(x)&&x>0),
      bg:sec($('mmBg').value,10),gasSec:sec($('mmGasSec').value,180),purgeSec:sec($('mmPurgeSec').value,180)};
    if(!recipe.concs.length){alert('請輸入濃度序列');return;}
    localStorage.setItem('omxMeasureRecipe2',JSON.stringify({gas:recipe.gas,concs:$('mmConcs').value,bg:recipe.bg,gasSec:recipe.gasSec,purgeSec:recipe.purgeSec}));
    seg=0;segments=[];beginSeg();state='background';startCount(recipe.bg);
    if(window.__omxMeasure){window.__omxMeasure.set(recipe.gas,0);window.__omxMeasure.startRecord();}
  }else if(state==='background'){if(window.__omxMeasure){window.__omxMeasure.setRair();window.__omxMeasure.set(recipe.gas,recipe.concs[seg]);}const t=stamp();cur.gasAt=t.at;cur.gasAtIso=t.iso;state='wait_gas';startCount(recipe.gasSec);}
  else if(state==='wait_gas'){if(window.__omxMeasure)window.__omxMeasure.set(recipe.gas,0);const t=stamp();cur.purgeAt=t.at;cur.purgeAtIso=t.iso;state='wait_purge';startCount(recipe.purgeSec);}
  else if(state==='wait_purge'){if(window.__omxMeasure)window.__omxMeasure.set(recipe.gas,0);cur.endAt=stamp().at;cur.endAtIso=stamp().iso;cur.status='完成';seg++;
    if(seg>=recipe.concs.length){state='done';clearInterval(timer);}
    else{beginSeg();state='background';startCount(recipe.bg);}}
  else if(state==='done'){if(window.__omxMeasure){window.__omxMeasure.stopRecord();window.__omxMeasure.clear();}state='setup';render();return;}
  render();
}
$('mmMain').onclick=advance;
$('mmPause').onclick=()=>{if(state==='setup'||state==='done')return;paused=!paused;if(paused){remain=Math.max(0,Math.ceil((deadline-Date.now())/1000));}else{deadline=Date.now()+remain*1000;}render();};
$('mmPlus').onclick=()=>{if(state==='setup'||state==='done')return;remain+=30;deadline+=30000;render();};
$('mmRedo').onclick=()=>{if(state==='setup'||state==='done')return;
  if(cur)cur.status='作廢（重打）';beginSeg();const t=stamp();cur.gasAt=t.at;cur.gasAtIso=t.iso;state='wait_gas';startCount(recipe.gasSec);render();};
$('mmSkip').onclick=()=>{if(state==='setup'||state==='done')return;
  if(cur)cur.status='跳過';if(window.__omxMeasure)window.__omxMeasure.set(recipe.gas,0);seg++;
  if(seg>=recipe.concs.length){state='done';clearInterval(timer);}
  else{beginSeg();state='background';startCount(recipe.bg);}render();};
$('mmEnd').onclick=()=>{if(state==='setup')return;
  if(state==='done'){state='setup';paused=false;render();return;}
  if(!confirm('結束量測？'))return;
  clearInterval(timer);if(cur&&cur.status==='進行中')cur.status='中止';state='done';paused=false;render();};
document.addEventListener('keydown',e=>{
  if(!active)return;
  if(e.repeat)return;
  if(e.code==='Space'||e.code==='Enter'){
    const tag=(e.target.tagName||'').toLowerCase();
    if(tag==='input'||tag==='select'||tag==='textarea')return;
    e.preventDefault();advance();}
});
btn.onclick=()=>{
  const running=state!=='setup'&&state!=='done';
  if(active&&running&&!paused){
    if(!confirm('量測進行中，離開將暫停計時。確定離開？'))return;
    paused=true;remain=Math.max(0,Math.ceil((deadline-Date.now())/1000));
  }
  active=!active;
  btn.classList.toggle('on',active);
  card.style.display=active?'block':'none';
  replaced.forEach(el=>el.style.display=active?'none':'');
  render();
};
render();
})();
