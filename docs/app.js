const video = document.getElementById("video");
const canvas = document.getElementById("overlay");
const ctx = canvas.getContext("2d");

const btnStart = document.getElementById("btnStart");
const btnStop = document.getElementById("btnStop");
const btnReset = document.getElementById("btnReset");
const stateLabel = document.getElementById("stateLabel");
const gestureLabel = document.getElementById("gestureLabel");
const countLabel = document.getElementById("countLabel");
const fpsLabel = document.getElementById("fpsLabel");
const logBanner = document.getElementById("logBanner");
const commandLabel = document.getElementById("commandLabel");
const zoomLabel = document.getElementById("zoomLabel");
const scrollLabel = document.getElementById("scrollLabel");

let stream = null;
let rafId = null;
let isProcessing = false;

let state = "IDLE";
let triggerCount = 0;
let armStartTime = 0;
let cooldownEndTime = 0;
let lastActiveTime = 0;
let prevTwoHandsDist = null;
let smoothOkDist = null;    // 雙手 OK 距離 EMA
let okZoomActive = false;   // 雙手 OK 縮放進行中
let zoomScale = 1.0;
let scrollOffset = 0;
let pinchWasActive = false;
let lastCommand = "—";
let lastCommandTime = 0;
// 動作隔離：兩種模式用不同手勢組合，互斥不搶，同一隻右手不再同時判左右＋上下
// 捲動模式：左手張掌（開關）＋右手 OK 上下移，只捲動、左右位移完全不切卡
// 切卡模式：左手 OK（開關）＋右手張掌左右移，只切卡、上下位移完全不捲動
let scrollSince = 0, scrollOn = false, scrollLostAt = 0; // 左張掌開關
let cardSince = 0, cardOn = false, cardLostAt = 0;       // 左 OK 開關
let horizSmooth = null, horizPrev = null, horizAccum = 0, horizLastMoveAt = 0; // 只屬切卡模式
let vertSmooth = null, vertPrev = null, vertLastMoveAt = 0;                    // 只屬捲動模式
let rightMoving = false;    // 右手正在移動（捲動或切卡模式其一）
let movingMode = null;      // "scroll" | "card" | null，目前生效的隔離模式
let swipeOn = false;        // （舊切卡模式旗標，保留相容 reset）
let smoothSwipePalm = null; let prevSwipePalm = null;
let lastDelta = {x:0,y:0};
const MODIFIER_HOLD_MS = 250;
const HORIZ_EMA = 0.28, HORIZ_DEADZONE = 2.5, HORIZ_PAUSE_MS = 600; // 左右獨立參數
const VERT_EMA = 0.28, VERT_DEADZONE = 2.5; // 上下獨立參數
const SCROLL_GAIN = 2.0;
const MAX_SCROLL_PER_FRAME = 26;
const CARD_SWITCH_PX = 110;
let focusIndex = 0;
let confirmCount = 0;
const demoCards = () => Array.from(document.querySelectorAll(".demo-card"));
function selectCard(i) {
  const cards = demoCards(); if (!cards.length) return;
  focusIndex = (i + cards.length) % cards.length;
  cards.forEach((c, idx) => c.classList.toggle("selected", idx === focusIndex));
  const label = document.getElementById("focusLabel");
  if (label) label.textContent = cards[focusIndex].dataset.title;
  // 只捲卡片列本身，不 scrollIntoView，避免整頁跟著跳動抖動
  const row = document.getElementById("cardRow");
  if (row) row.scrollTo({ left: cards[focusIndex].offsetLeft - 16, behavior: "smooth" });
}
function applyWebCommand(cmd) {
  const cards = demoCards();
  if (cmd === "PINCH" && cards[focusIndex]) {
    confirmCount += 1;
    cards[focusIndex].classList.add("confirmed");
    const btn = cards[focusIndex].querySelector(".card-btn");
    if (btn) btn.click();
    const cl = document.getElementById("confirmLabel");
    if (cl) cl.textContent = String(confirmCount);
  } else if (cmd === "SWIPE_RIGHT") selectCard(focusIndex + 1); // 往右移切下一張
  else if (cmd === "SWIPE_LEFT") selectCard(focusIndex - 1); // 往左移切上一張
  else if (cmd === "POINT_SCROLL_DOWN" || cmd === "POINT_SCROLL_UP") {
    const box = document.getElementById("scrollBox");
    const dy = cmd.endsWith("DOWN") ? 160 : -160;
    if (box) box.scrollBy({ top: dy, behavior: "smooth" }); // 不捲整頁，避免畫面抖動
  } else if (cmd === "TWO_HAND_SPREAD" || cmd === "TWO_HAND_CLOSE") {
    const z = document.getElementById("zoomContent");
    if (z) z.style.transform = `scale(${zoomScale})`;
  }
}
document.querySelectorAll(".demo-card").forEach((card, idx) => {
  card.addEventListener("click", () => selectCard(idx));
  const btn = card.querySelector(".card-btn");
  if (btn) btn.addEventListener("click", (e) => { e.stopPropagation(); selectCard(idx); card.classList.add("confirmed"); });
});
selectCard(0);

const ARM_HOLD_MS = 600;
const COOLDOWN_MS = 800;
const IDLE_TIMEOUT_MS = 6000;

const STATE_COLOR = {
  IDLE: "#9ca3af",
  ARMING: "#facc15",
  ACTIVE: "#22c55e",
  COOLDOWN: "#38bdf8",
};

// ROI 可調整（攝影機小視訊上操作）：正規化座標存 localStorage，換顯示尺寸不跑位
const ROI_DEFAULT = { type: "rect", rect: { x: 0.25, y: 120/720, w: 0.5, h: 480/720 }, polygon: [] };
let roiData = loadRoi();
let roiMode = "rect"; // "rect" | "polygon"
let roiDrag = null;   // {start:{x,y}, current:{x,y}} 正規化
let roiDraft = [];    // 多邊形草稿頂點（正規化）
let roiHover = null;
function clamp01(v){ return Math.max(0, Math.min(1, v)); }
function loadRoi(){
  try{
    const raw = localStorage.getItem("no2-demo-roi");
    if(!raw) return JSON.parse(JSON.stringify(ROI_DEFAULT));
    const d = JSON.parse(raw);
    if(d && d.type === "polygon" && Array.isArray(d.polygon) && d.polygon.length >= 3)
      return { type:"polygon", rect:{...ROI_DEFAULT.rect}, polygon:d.polygon.map(pt=>({x:clamp01(pt.x),y:clamp01(pt.y)})) };
    if(d && d.rect && d.rect.w > 0.02 && d.rect.h > 0.02)
      return { type:"rect", rect:{x:clamp01(d.rect.x),y:clamp01(d.rect.y),w:clamp01(d.rect.w),h:clamp01(d.rect.h)}, polygon:[] };
  }catch(e){}
  return JSON.parse(JSON.stringify(ROI_DEFAULT));
}
function saveRoi(){ try{ localStorage.setItem("no2-demo-roi", JSON.stringify(roiData)); }catch(e){} }
function roiRectPx(){ const r=roiData.rect; return {x:r.x*canvas.width,y:r.y*canvas.height,w:r.w*canvas.width,h:r.h*canvas.height}; }
function roiBBoxPx(){
  if(roiData.type==="polygon" && roiData.polygon.length>=3){
    const xs=roiData.polygon.map(pt=>pt.x*canvas.width), ys=roiData.polygon.map(pt=>pt.y*canvas.height);
    return {x:Math.min(...xs),y:Math.min(...ys),w:Math.max(...xs)-Math.min(...xs),h:Math.max(...ys)-Math.min(...ys)};
  }
  return roiRectPx();
}
function pointInPolygon(x,y,pts){
  let inside=false;
  for(let i=0,j=pts.length-1;i<pts.length;j=i++){
    const xi=pts[i].x*canvas.width, yi=pts[i].y*canvas.height;
    const xj=pts[j].x*canvas.width, yj=pts[j].y*canvas.height;
    if(((yi>y)!==(yj>y)) && (x < (xj-xi)*(y-yi)/(yj-yi)+xi)) inside=!inside;
  }
  return inside;
}
// 掌心中心（手腕0＋中指根9中點）在 ROI 內才觸發，手指壓線不失效
function palmInsideRoi(palmX,palmY){
  if(roiData.type==="polygon" && roiData.polygon.length>=3) return pointInPolygon(palmX,palmY,roiData.polygon);
  const r=roiRectPx();
  return palmX>=r.x && palmX<=r.x+r.w && palmY>=r.y && palmY<=r.y+r.h;
}
function drawRoi(){
  ctx.save();
  ctx.strokeStyle = STATE_COLOR[state] || "#9ca3af";
  ctx.lineWidth = state === "ACTIVE" ? 4 : 2.5;
  if(roiData.type==="polygon" && roiData.polygon.length>=3){
    ctx.beginPath();
    roiData.polygon.forEach((pt,i)=>{ const x=pt.x*canvas.width,y=pt.y*canvas.height; i?ctx.lineTo(x,y):ctx.moveTo(x,y); });
    ctx.closePath(); ctx.stroke();
    ctx.fillStyle="#facc15";
    roiData.polygon.forEach(pt=>{ ctx.beginPath(); ctx.arc(pt.x*canvas.width,pt.y*canvas.height,4,0,2*Math.PI); ctx.fill(); });
  } else {
    const r=roiRectPx(); ctx.strokeRect(r.x,r.y,r.w,r.h);
  }
  // 拖曳預覽（黃框＋尺寸，寬高至少 40px 才套用）
  if(roiDrag){
    const x1=Math.min(roiDrag.start.x,roiDrag.current.x)*canvas.width, x2=Math.max(roiDrag.start.x,roiDrag.current.x)*canvas.width;
    const y1=Math.min(roiDrag.start.y,roiDrag.current.y)*canvas.height, y2=Math.max(roiDrag.start.y,roiDrag.current.y)*canvas.height;
    ctx.strokeStyle="#facc15"; ctx.lineWidth=2; ctx.setLineDash([6,4]); ctx.strokeRect(x1,y1,x2-x1,y2-y1); ctx.setLineDash([]);
    ctx.fillStyle="#facc15"; ctx.font="13px sans-serif";
    ctx.fillText(`ROI ${Math.round(x2-x1)}x${Math.round(y2-y1)}${(x2-x1<40||y2-y1<40)?" (min 40)":""}`, x1+4, Math.max(14,y1-6));
  }
  // 多邊形草稿預覽（黃點連線＋游標輔助線）
  if(roiMode==="polygon" && roiDraft.length){
    ctx.strokeStyle="#facc15"; ctx.lineWidth=2; ctx.beginPath();
    roiDraft.forEach((pt,i)=>{ const x=pt.x*canvas.width,y=pt.y*canvas.height; i?ctx.lineTo(x,y):ctx.moveTo(x,y); });
    if(roiDraft.length>=3) ctx.closePath();
    ctx.stroke();
    if(roiHover){ const last=roiDraft[roiDraft.length-1]; ctx.strokeStyle="#22d3ee"; ctx.beginPath(); ctx.moveTo(last.x*canvas.width,last.y*canvas.height); ctx.lineTo(roiHover.x*canvas.width,roiHover.y*canvas.height); ctx.stroke(); }
    ctx.fillStyle="#facc15";
    roiDraft.forEach(pt=>{ ctx.beginPath(); ctx.arc(pt.x*canvas.width,pt.y*canvas.height,5,0,2*Math.PI); ctx.fill(); });
    ctx.font="13px sans-serif"; ctx.fillText(`多邊形 ${roiDraft.length} 點，Enter/雙擊確認`, 10, canvas.height-12);
  }
  ctx.fillStyle="rgba(9,12,16,.72)"; ctx.fillRect(canvas.width-168, canvas.height-30, 160, 22);
  ctx.fillStyle="#cbd5e1"; ctx.font="12px sans-serif";
  ctx.fillText(roiMode==="polygon" ? "ROI: POLYGON (P切換)" : "ROI: RECT 拖曳調整", canvas.width-160, canvas.height-15);
  ctx.restore();
}
function drawRoiOnly(){ if(!stream){ ctx.clearRect(0,0,canvas.width,canvas.height); ctx.fillStyle="#090c10"; ctx.fillRect(0,0,canvas.width,canvas.height); drawRoi(); } }
function canvasNormPoint(e){
  const rect=canvas.getBoundingClientRect();
  return { x:clamp01((e.clientX-rect.left)/rect.width), y:clamp01((e.clientY-rect.top)/rect.height) };
}
function resetRoi(){
  roiData=JSON.parse(JSON.stringify(ROI_DEFAULT)); roiMode="rect"; roiDraft=[]; roiDrag=null; roiHover=null;
  saveRoi(); drawRoiOnly();
  logBanner.textContent="ROI 已重設為預設矩形並存檔（localStorage）。";
}
function confirmPolygon(){
  if(roiDraft.length<3){ logBanner.textContent="多邊形需要至少 3 個點，請繼續點選。"; return; }
  roiData={type:"polygon",rect:{...ROI_DEFAULT.rect},polygon:[...roiDraft]};
  roiDraft=[]; saveRoi(); drawRoiOnly();
  logBanner.textContent="ROI 多邊形已套用並存檔（localStorage），掌心中心在框內才觸發。";
}
canvas.addEventListener("pointerdown",(e)=>{
  const pt=canvasNormPoint(e);
  if(e.button===2){ resetRoi(); return; }
  if(e.button!==0) return;
  canvas.setPointerCapture && e.pointerId!==undefined && canvas.setPointerCapture(e.pointerId);
  if(roiMode==="polygon"){ roiDraft.push(pt); drawRoiOnly(); }
  else roiDrag={start:pt,current:pt};
});
canvas.addEventListener("pointermove",(e)=>{
  const pt=canvasNormPoint(e); roiHover=pt;
  if(roiDrag){ roiDrag.current=pt; drawRoiOnly(); }
  else if(roiMode==="polygon" && roiDraft.length) drawRoiOnly();
});
canvas.addEventListener("pointerup",(e)=>{
  if(!roiDrag) return;
  const pt=canvasNormPoint(e); roiDrag.current=pt;
  const x1=Math.min(roiDrag.start.x,pt.x), x2=Math.max(roiDrag.start.x,pt.x);
  const y1=Math.min(roiDrag.start.y,pt.y), y2=Math.max(roiDrag.start.y,pt.y);
  roiDrag=null;
  if((x2-x1)*canvas.width>=40 && (y2-y1)*canvas.height>=40){
    roiData={type:"rect",rect:{x:x1,y:y1,w:x2-x1,h:y2-y1},polygon:[]};
    saveRoi(); logBanner.textContent="ROI 矩形已套用並存檔（localStorage），掌心中心在框內才觸發。";
  } else logBanner.textContent="ROI 太小（寬高至少 40px），未套用。";
  drawRoiOnly();
});
canvas.addEventListener("dblclick",(e)=>{ if(roiMode==="polygon"){ e.preventDefault(); confirmPolygon(); } });
canvas.addEventListener("contextmenu",(e)=>{ e.preventDefault(); resetRoi(); });
window.addEventListener("keydown",(e)=>{
  if(e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
  const k=e.key.toLowerCase();
  if(k==="p"){ roiMode = roiMode==="polygon" ? "rect" : "polygon"; roiDraft=[]; roiDrag=null; drawRoiOnly(); logBanner.textContent = roiMode==="polygon" ? "ROI 多邊形模式：在小視訊逐點點選，Enter 或雙擊確認，右鍵/C 重設。" : "ROI 矩形模式：在小視訊拖曳畫框，右鍵/C 重設。"; }
  else if(k==="c") resetRoi();
  else if(e.key==="Enter" && roiMode==="polygon") confirmPolygon();
});
drawRoiOnly();

// 攝影機小視窗大小：拖曳左上角縮放（右下錨定、維持 16:9），存 localStorage
// ROI 為正規化座標且 canvas 內部解析度固定 960x540，視窗大小改變 ROI 不跑位
const pipEl = document.querySelector(".stage.pip");
const pipResizeEl = document.getElementById("pipResize");
const PIP_MIN_W = 160, PIP_MAX_W = 720;
function clampPipWidth(w){
  const maxW = Math.min(PIP_MAX_W, window.innerWidth - 32, (window.innerHeight - 32) * 16 / 9);
  return Math.round(Math.max(PIP_MIN_W, Math.min(Math.max(PIP_MIN_W, maxW), w)));
}
function applyPipWidth(w, save){
  if(!pipEl) return;
  const width = clampPipWidth(w);
  pipEl.style.setProperty("--pip-w", width + "px");
  if(save){ try{ localStorage.setItem("no2-demo-camera-size", String(width)); }catch(e){} }
  drawRoiOnly();
  return width;
}
try{
  const savedPipW = parseFloat(localStorage.getItem("no2-demo-camera-size"));
  if(savedPipW > 0) applyPipWidth(savedPipW, false);
}catch(e){}
if(pipResizeEl && pipEl){
  let pipResizeDrag = null; // {startX,startY,startW}
  pipResizeEl.addEventListener("pointerdown",(e)=>{
    if(e.button !== 0) return;
    e.preventDefault(); e.stopPropagation(); // 不觸發 ROI 拖曳
    pipResizeDrag = { startX:e.clientX, startY:e.clientY, startW:pipEl.getBoundingClientRect().width };
    pipResizeEl.setPointerCapture && e.pointerId !== undefined && pipResizeEl.setPointerCapture(e.pointerId);
    document.body.classList.add("pip-resizing");
  });
  pipResizeEl.addEventListener("pointermove",(e)=>{
    if(!pipResizeDrag) return;
    e.preventDefault(); e.stopPropagation();
    // 左上角往左/上拖 = 放大，往右/下拖 = 縮小；取水平與垂直換算較大者維持跟手
    const dwFromX = pipResizeDrag.startX - e.clientX;
    const dwFromY = (pipResizeDrag.startY - e.clientY) * 16 / 9;
    const dw = Math.abs(dwFromX) >= Math.abs(dwFromY) ? dwFromX : dwFromY;
    applyPipWidth(pipResizeDrag.startW + dw, false);
  });
  const endPipResize = (e)=>{
    if(!pipResizeDrag) return;
    pipResizeDrag = null;
    document.body.classList.remove("pip-resizing");
    const w = applyPipWidth(pipEl.getBoundingClientRect().width, true);
    logBanner.textContent = `攝影機視窗大小已調整為 ${w}x${Math.round(w*9/16)} 並存檔（localStorage），ROI 位置不變。`;
  };
  pipResizeEl.addEventListener("pointerup", endPipResize);
  pipResizeEl.addEventListener("pointercancel", endPipResize);
  pipResizeEl.addEventListener("dblclick",(e)=>{
    e.preventDefault(); e.stopPropagation();
    try{ localStorage.removeItem("no2-demo-camera-size"); }catch(err){}
    pipEl.style.removeProperty("--pip-w");
    drawRoiOnly();
    logBanner.textContent = "攝影機視窗大小已重設為預設，ROI 位置不變。";
  });
  pipResizeEl.addEventListener("contextmenu",(e)=>{ e.preventDefault(); e.stopPropagation(); });
}

// 攝影機小視窗拖動：拖標題列移動位置，存 localStorage，不超出畫面
// 與 ROI 拖曳（canvas）/縮放（左上角把手）分開：標題列事件 stopPropagation
const pipDragEl = document.getElementById("pipDrag");
const PIP_POS_KEY = "no2-demo-camera-pos";
function clampPipPos(x, y){
  const r = pipEl.getBoundingClientRect();
  const maxX = Math.max(0, window.innerWidth - r.width);
  const maxY = Math.max(0, window.innerHeight - r.height);
  return { x: Math.round(Math.max(0, Math.min(maxX, x))), y: Math.round(Math.max(0, Math.min(maxY, y))) };
}
function applyPipPos(x, y, save){
  if(!pipEl) return null;
  const pos = clampPipPos(x, y);
  pipEl.style.setProperty("left", pos.x + "px", "important");
  pipEl.style.setProperty("top", pos.y + "px", "important");
  pipEl.style.setProperty("right", "auto", "important");
  pipEl.style.setProperty("bottom", "auto", "important");
  if(save){ try{ localStorage.setItem(PIP_POS_KEY, JSON.stringify(pos)); }catch(e){} }
  return pos;
}
function resetPipPos(){
  if(!pipEl) return;
  ["left","top","right","bottom"].forEach(k=>pipEl.style.removeProperty(k));
  try{ localStorage.removeItem(PIP_POS_KEY); }catch(e){}
}
try{
  const savedPos = JSON.parse(localStorage.getItem(PIP_POS_KEY) || "null");
  if(savedPos && isFinite(savedPos.x) && isFinite(savedPos.y)) applyPipPos(savedPos.x, savedPos.y, false);
}catch(e){}
if(pipDragEl && pipEl){
  let pipDrag = null; // {offsetX, offsetY}
  pipDragEl.addEventListener("pointerdown",(e)=>{
    if(e.button !== 0) return;
    e.preventDefault(); e.stopPropagation(); // 不觸發 ROI 拖曳
    const r = pipEl.getBoundingClientRect();
    pipDrag = { offsetX: e.clientX - r.left, offsetY: e.clientY - r.top };
    pipDragEl.setPointerCapture && e.pointerId !== undefined && pipDragEl.setPointerCapture(e.pointerId);
    document.body.classList.add("pip-dragging");
  });
  pipDragEl.addEventListener("pointermove",(e)=>{
    if(!pipDrag) return;
    e.preventDefault(); e.stopPropagation();
    applyPipPos(e.clientX - pipDrag.offsetX, e.clientY - pipDrag.offsetY, false);
  });
  const endPipDrag = (e)=>{
    if(!pipDrag) return;
    pipDrag = null;
    document.body.classList.remove("pip-dragging");
    const r = pipEl.getBoundingClientRect();
    const pos = applyPipPos(r.left, r.top, true);
    logBanner.textContent = `攝影機視窗已移動到 (${pos.x}, ${pos.y}) 並存檔（localStorage），ROI 位置不變。`;
  };
  pipDragEl.addEventListener("pointerup", endPipDrag);
  pipDragEl.addEventListener("pointercancel", endPipDrag);
  pipDragEl.addEventListener("dblclick",(e)=>{
    e.preventDefault(); e.stopPropagation();
    resetPipPos();
    logBanner.textContent = "攝影機視窗已回到右下角預設位置。";
  });
  pipDragEl.addEventListener("contextmenu",(e)=>{ e.preventDefault(); e.stopPropagation(); });
}
window.addEventListener("resize",()=>{
  // 視窗變小導致 PiP 超出畫面時夾回範圍（不覆寫使用者存的大小偏好以外的邏輯）
  if(pipEl && pipEl.style.getPropertyValue("--pip-w"))
    applyPipWidth(parseFloat(pipEl.style.getPropertyValue("--pip-w")), false);
  if(pipEl && pipEl.style.getPropertyValue("left")){
    const r = pipEl.getBoundingClientRect();
    applyPipPos(r.left, r.top, false); // 夾回畫面內，不覆寫存檔偏好
  }
});
let hands = null;
try {
  if (typeof Hands === "undefined") throw new Error("MediaPipe Hands 未載入（CDN 連線失敗），請重新整理頁面。");
  hands = new Hands({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/${file}`,
  });
  hands.setOptions({
    maxNumHands: 2,
    modelComplexity: 1,
    minDetectionConfidence: 0.55,
    minTrackingConfidence: 0.5,
  });
} catch (err) {
  hands = null;
  logBanner.textContent = `手部辨識模型載入失敗：${err.message} ROI 仍可調整，鏡頭無法啟動辨識。`;
  console.error(err);
}

function fingerExtended(lms, tip, pip) {
  // 伸直判定放寬：指尖比 PIP 關節離手腕遠，或指尖明顯高於 PIP 都算，
  // 手稍微傾斜、指向上下移動時不再整幀失效。
  const dTip = Math.hypot(lms[tip].x - lms[0].x, lms[tip].y - lms[0].y);
  const dPip = Math.hypot(lms[pip].x - lms[0].x, lms[pip].y - lms[0].y) || 0.001;
  return dTip > dPip * 1.12 || lms[tip].y < lms[pip].y - 0.02;
}
function classifyStaticGesture(lms) {
  const indexUp = fingerExtended(lms, 8, 6);
  const middleUp = fingerExtended(lms, 12, 10);
  const ringUp = fingerExtended(lms, 16, 14);
  const pinkyUp = fingerExtended(lms, 20, 18);
  const upCount = [indexUp, middleUp, ringUp, pinkyUp].filter(Boolean).length;
  const otherUp = [middleUp, ringUp, pinkyUp].filter(Boolean).length;

  const palmScale = Math.hypot(lms[9].x - lms[0].x, lms[9].y - lms[0].y) || 0.001;
  const pinchDist = Math.hypot(lms[4].x - lms[8].x, lms[4].y - lms[8].y) / palmScale;
  // POINT 優先於 PINCH：食指伸直、其餘至多一指微翹就算，
  // 避免拇指靠近食指時被捏合搶走。
  if (indexUp && otherUp <= 1 && upCount < 4) return "POINT";
  // OK：拇指與食指成圈（距離近、食指彎曲不伸直），中/無名/小指伸直。
  // 須在 PINCH 之前判，否則會被捏合吃掉；OK 只負責移動/縮放，永不當捏合確認。
  if (pinchDist < 0.35 && !indexUp && middleUp && ringUp && pinkyUp) return "OK";
  if (pinchDist < 0.35 && middleUp && ringUp) return "PINCH";
  if (upCount >= 4) return "OPEN_PALM";
  if (upCount === 0) return "FIST";
  if (indexUp && middleUp && !ringUp && !pinkyUp) return "PEACE";
  return "OTHER";
}

function resetScrollAnchor(){ vertSmooth=vertPrev=null; if(movingMode==="scroll"){movingMode=null; rightMoving=false;} vertLastMoveAt=0; }
function resetCardAnchor(){ horizSmooth=horizPrev=null; horizAccum=0; horizLastMoveAt=0; if(movingMode==="card"){movingMode=null; rightMoving=false;} }
function resetTwoHandAnchor(){ resetScrollAnchor(); resetCardAnchor(); lastDelta={x:0,y:0}; rightMoving=false; movingMode=null; }
function resetSwipeAnchor(){ smoothSwipePalm=null; prevSwipePalm=null; horizAccum=0; swipeOn=false; }
function stopAllModes(){ scrollOn=false; scrollSince=0; scrollLostAt=0; cardOn=false; cardSince=0; cardLostAt=0; resetTwoHandAnchor(); resetSwipeAnchor(); }
// 動作隔離分工（互斥）：
// 捲動模式＝左手張掌開關 ON ＋ 右手 OK，只讀垂直位移連續捲動，水平位移不累積、不切卡。
// 切卡模式＝左手 OK 開關 ON ＋ 右手張掌，只讀水平位移累積 110px 切卡，垂直位移不捲動。
// 左手手勢決定模式，兩模式不可能同時 ON；切換左手手勢立刻關閉舊模式並清錨點/累積。
// 雙手都 OK＝縮放（外層優先），右手捏合＝確認，皆與上述兩模式分開。
function handleTwoHand(handsInRoi, now){
  const left = handsInRoi.find(h=>h.side==="Left");
  const right = handsInRoi.find(h=>h.side==="Right");
  if(left && left.gesture==="FIST"){ stopAllModes(); smoothOkDist=null; okZoomActive=false; return "STOP"; }
  const leftPalm = !!(left && left.gesture==="OPEN_PALM"); // 捲動模式開關
  const leftOk   = !!(left && left.gesture==="OK");        // 切卡模式開關
  // 左手改比另一模式的開關手勢：立刻隔離切換，舊模式關閉、錨點與累積全清，不重疊
  if(leftOk && (scrollOn || scrollSince)){ scrollOn=false; scrollSince=0; scrollLostAt=0; resetScrollAnchor(); }
  if(leftPalm && (cardOn || cardSince)){ cardOn=false; cardSince=0; cardLostAt=0; resetCardAnchor(); }
  // 捲動模式開關（左張掌維持 0.25 秒 ON；短暫遺失 350ms 內不掉，左手放下/改手勢則關）
  if(leftPalm){
    if(!scrollSince) scrollSince=now;
    if(now-scrollSince>=MODIFIER_HOLD_MS) scrollOn=true;
    scrollLostAt=0;
  } else if(scrollOn && !leftOk){
    if(!scrollLostAt) scrollLostAt=now;
    if(now-scrollLostAt>350){ scrollOn=false; scrollSince=0; resetScrollAnchor(); }
  } else if(!leftPalm) scrollSince=0;
  // 切卡模式開關（左 OK 維持 0.25 秒 ON；同上）
  if(leftOk){
    if(!cardSince) cardSince=now;
    if(now-cardSince>=MODIFIER_HOLD_MS) cardOn=true;
    cardLostAt=0;
  } else if(cardOn && !leftPalm){
    if(!cardLostAt) cardLostAt=now;
    if(now-cardLostAt>350){ cardOn=false; cardSince=0; resetCardAnchor(); }
  } else if(!leftOk) cardSince=0;
  if(!right){ resetTwoHandAnchor(); return null; }
  if(state==="COOLDOWN"){ resetTwoHandAnchor(); return null; }

  // 捲動模式：左張掌 ON ＋ 右手 OK —— 只判上下，左右位移完全忽略（不累積切卡）
  if(scrollOn && !cardOn){
    if(right.gesture!=="OK"){ resetScrollAnchor(); lastDelta={x:0,y:0}; return null; }
    movingMode="scroll"; rightMoving=true; lastActiveTime=now;
    if(!vertSmooth){ vertSmooth={y:right.palmY}; vertPrev={...vertSmooth}; return null; }
    vertSmooth.y += (right.palmY-vertSmooth.y)*VERT_EMA;
    let dy=vertSmooth.y-vertPrev.y; vertPrev={...vertSmooth};
    if(Math.abs(dy)<VERT_DEADZONE) dy=0;
    if(dy!==0) vertLastMoveAt=now;
    lastDelta={x:0,y:dy}; // 水平分量不記錄、不累積，動作隔離
    if(dy!==0){
      const box=document.getElementById("scrollBox");
      const amt=Math.max(-MAX_SCROLL_PER_FRAME,Math.min(MAX_SCROLL_PER_FRAME,-dy*SCROLL_GAIN));
      if(box) box.scrollTop += amt;
      scrollOffset += Math.round(amt);
    }
    return null;
  }
  // 切卡模式：左 OK ON ＋ 右手張掌 —— 只判左右，上下位移完全忽略（不捲動）
  if(cardOn && !scrollOn){
    if(right.gesture!=="OPEN_PALM"){ resetCardAnchor(); lastDelta={x:0,y:0}; return null; }
    movingMode="card"; rightMoving=true; lastActiveTime=now;
    if(!horizSmooth){ horizSmooth={x:right.palmX}; horizPrev={...horizSmooth}; return null; }
    horizSmooth.x += (right.palmX-horizSmooth.x)*HORIZ_EMA;
    let dx=horizSmooth.x-horizPrev.x; horizPrev={...horizSmooth};
    if(Math.abs(dx)<HORIZ_DEADZONE) dx=0;
    if(dx!==0){ horizLastMoveAt=now; horizAccum+=dx; }
    else if(horizAccum && now-horizLastMoveAt>HORIZ_PAUSE_MS) horizAccum=0;
    lastDelta={x:dx,y:0}; // 垂直分量不記錄、不捲動，動作隔離
    if(horizAccum>=CARD_SWITCH_PX){ horizAccum=0; return "SWIPE_RIGHT"; } // 往右移切下一張
    if(horizAccum<=-CARD_SWITCH_PX){ horizAccum=0; return "SWIPE_LEFT"; } // 往左移切上一張
    return null;
  }
  // 兩模式皆未 ON（或異常同時 ON）：不判任何移動，清錨點防殘留
  resetTwoHandAnchor();
  return null;
}

let prevFrameTime = performance.now();
let smoothFps = 0;

if (hands) hands.onResults((results) => {
  const now = performance.now();
  const dt = now - prevFrameTime;
  if (dt > 0) {
    const instFps = 1000 / dt;
    smoothFps = smoothFps ? smoothFps * 0.85 + instFps * 0.15 : instFps;
    fpsLabel.textContent = smoothFps.toFixed(1);
  }
  prevFrameTime = now;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.scale(-1, 1);
  ctx.drawImage(results.image, -canvas.width, 0, canvas.width, canvas.height);
  ctx.restore();

  const inRoiHands = [];

  if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
    for (let i = 0; i < results.multiHandLandmarks.length; i++) {
      const rawLms = results.multiHandLandmarks[i];
      const lms = rawLms.map((lm) => ({ ...lm, x: 1 - lm.x }));

      drawConnectors(ctx, lms, HAND_CONNECTIONS, { color: "#00ffcc", lineWidth: 2 });
      drawLandmarks(ctx, lms, { color: "#ff3366", lineWidth: 1, radius: 3 });

      const palmX = ((lms[0].x + lms[9].x) * 0.5) * canvas.width;
      const palmY = ((lms[0].y + lms[9].y) * 0.5) * canvas.height;

      const inside = palmInsideRoi(palmX, palmY);

      ctx.beginPath();
      ctx.arc(palmX, palmY, 7, 0, 2 * Math.PI);
      ctx.fillStyle = inside ? "#22c55e" : "#ef4444";
      ctx.fill();

      const rawLabel =
        results.multiHandedness && results.multiHandedness[i]
          ? results.multiHandedness[i].label
          : "Hand";
      const displaySide = rawLabel === "Left" ? "Right" : rawLabel === "Right" ? "Left" : rawLabel;
      ctx.fillStyle = "#ffffff";
      ctx.font = "14px sans-serif";
      ctx.fillText(displaySide, palmX + 10, palmY - 10);

      if (inside) {
        inRoiHands.push({
          side: displaySide,
          palmX,
          palmY,
          gesture: classifyStaticGesture(lms),
          indexX: lms[8].x * canvas.width,
          indexY: lms[8].y * canvas.height,
          indexExtended: fingerExtended(lms, 8, 6),
          okX: ((lms[4].x + lms[8].x) * 0.5) * canvas.width,
          okY: ((lms[4].y + lms[8].y) * 0.5) * canvas.height,
        });
      }
    }
  }

  let displayGesture = "NONE";
  let dynamicEvent = null;

  if (inRoiHands.length === 0) {
    state = "IDLE";
    prevTwoHandsDist = null;
    smoothOkDist = null;
    okZoomActive = false;
  } else {
    // 雙手 OK 縮放：兩手都比 OK 才啟用，優先於捲動/切卡兩隔離模式
    const bothOk = inRoiHands.length === 2 && inRoiHands.every((h) => h.gesture === "OK");
    if (bothOk) {
      // 雙 OK 時立刻關閉捲動與切卡模式，改縮放避免位移誤捲/誤切
      stopAllModes();
      const dist = Math.hypot(inRoiHands[0].okX - inRoiHands[1].okX,
                              inRoiHands[0].okY - inRoiHands[1].okY);
      if (state === "ACTIVE") {
        lastActiveTime = now; // 縮放中不逾時退出
        if (smoothOkDist === null) {
          smoothOkDist = dist;
          prevTwoHandsDist = dist;
          if (!okZoomActive) {
            okZoomActive = true;
            triggerCount += 1;
            countLabel.textContent = String(triggerCount);
            logBanner.textContent = "雙手 OK 縮放中：兩手拉開放大、靠攏縮小，放開任一手停止。";
          }
        } else {
          smoothOkDist += (dist - smoothOkDist) * 0.4; // EMA 防抖
          const ratio = smoothOkDist / (prevTwoHandsDist || smoothOkDist);
          if (Math.abs(ratio - 1) > 0.004) { // 死區：微抖不縮放
            const clamped = Math.max(0.92, Math.min(1.08, ratio)); // 每幀限速
            zoomScale = Math.max(0.5, Math.min(3, zoomScale * clamped));
            const z = document.getElementById("zoomContent");
            if (z) z.style.transform = `scale(${zoomScale})`;
            lastCommand = ratio > 1 ? "TWO_HAND_SPREAD" : "TWO_HAND_CLOSE";
            lastCommandTime = now;
          }
          prevTwoHandsDist = smoothOkDist;
        }
      }
    } else {
      smoothOkDist = null;
      prevTwoHandsDist = null;
      okZoomActive = false;
      const twoHandEvent = handleTwoHand(inRoiHands, now);
      if (twoHandEvent && twoHandEvent !== "STOP") dynamicEvent = twoHandEvent;
    }

    const primary = inRoiHands[0];
    displayGesture =
      inRoiHands.length === 2
        ? `2 HANDS (${inRoiHands[0].gesture} + ${inRoiHands[1].gesture})`
        : `${primary.side}: ${primary.gesture}`;

    // 指令分工（動作隔離、互不搶）：左張掌＋右 OK=只上下捲動；左 OK＋右張掌=只左右切卡；
    // 右手 PINCH=確認（任一模式 ON 或單手皆可）；雙手 OK=縮放；其餘動作不觸發移動指令。
    // OK 永不當捏合，避免移動/縮放被確認搶走。
    if (state === "ACTIVE" && !dynamicEvent && !bothOk) {
      const rightHand = inRoiHands.find((h) => h.side === "Right");
      const pinchHand = (scrollOn || cardOn) ? rightHand : (inRoiHands.length === 1 ? primary : null);
      if (pinchHand && pinchHand.gesture === "PINCH" && !pinchWasActive) dynamicEvent = "PINCH";
    }
    pinchWasActive = inRoiHands.some((h) => h.gesture === "PINCH");

    if (state === "IDLE") {
      if (inRoiHands.some((h) => h.gesture === "OPEN_PALM")) {
        state = "ARMING";
        armStartTime = now;
        logBanner.textContent = "偵測到啟動手勢，請保持張開手掌...";
      }
    } else if (state === "ARMING") {
      if (!inRoiHands.some((h) => h.gesture === "OPEN_PALM")) {
        state = "IDLE";
      } else if (now - armStartTime >= ARM_HOLD_MS) {
        state = "ACTIVE";
        lastActiveTime = now;
            logBanner.textContent = "已進入操作模式！動作隔離：捲動＝左手張掌開關＋右手 OK 上下移（只捲動、左右不切卡）；切卡＝左手 OK 開關＋右手張掌左右移累積滿 110px（往右切下一張、往左切上一張，不用甩，只切卡、上下不捲動）。右手捏合確認，雙手都比 OK 拉開/靠攏縮放，左手握拳/放下停止。";
      }
    } else if (state === "ACTIVE") {
      if (!scrollOn && !cardOn && inRoiHands.some((h) => h.gesture === "FIST")) {
        state = "IDLE";
        logBanner.textContent = "偵測到握拳停止手勢，已退回待機 (IDLE)。";
      } else if (now - lastActiveTime > IDLE_TIMEOUT_MS) {
        state = "IDLE";
        logBanner.textContent = "操作逾時，已自動退回待機 (IDLE)。";
      } else if (dynamicEvent) {
        const cmd = dynamicEvent;
        triggerCount += 1;
        countLabel.textContent = String(triggerCount);
        // 切卡是累積位移連續控制，不進冷卻、不重置錨點；只有捏合確認進冷卻防連發
        if (!cmd.startsWith("SWIPE")) {
          state = "COOLDOWN";
          cooldownEndTime = now + COOLDOWN_MS;
        }
        lastActiveTime = now;
        lastCommand = cmd;
        lastCommandTime = now;
        applyWebCommand(cmd);
        logBanner.textContent = `成功觸發指令：【${cmd}】（累計 ${triggerCount} 次）已操作網頁示範區`;
      }
    } else if (state === "COOLDOWN") {
      if (now >= cooldownEndTime) {
        state = "ACTIVE";
        lastActiveTime = now;
          }
    }
  }

  stateLabel.textContent = state;
  gestureLabel.textContent = okZoomActive
    ? `雙手 OK 縮放中 · ${zoomScale.toFixed(2)}x（拉開放大／靠攏縮小）`
    : scrollOn
    ? rightMoving ? `捲動模式：左手張掌開關＋右手 OK 上下捲動中（左右不切卡）` : `捲動模式 ON · 右手比 OK 上下移捲動`
    : cardOn
    ? rightMoving ? `切卡模式：左手 OK 開關＋右手張掌左右移 · 切卡累積 ${Math.round(horizAccum)}/${CARD_SWITCH_PX}px（往右下一張／往左上一張，上下不捲動）` : `切卡模式 ON · 右手張掌左右移切卡`
    : (dynamicEvent || displayGesture);

  if (commandLabel)
    commandLabel.textContent =
      dynamicEvent || (now - lastCommandTime < 2000 ? lastCommand : "—");
  if (zoomLabel) zoomLabel.textContent = zoomScale.toFixed(2) + "x";
  if (scrollLabel) scrollLabel.textContent = String(scrollOffset);
  // 縮放示意框與捲動條
  const zw = 120 * zoomScale, zh = 68 * zoomScale;
  ctx.strokeStyle = "#f59e0b"; ctx.lineWidth = 2;
  ctx.strokeRect(canvas.width - zw - 16, 16, zw, zh);
  ctx.fillStyle = "#f59e0b"; ctx.font = "13px sans-serif";
  ctx.fillText("ZOOM " + zoomScale.toFixed(2) + "x", canvas.width - zw - 12, 32);
  const barY = 90 + ((scrollOffset % 360) + 360) % 360;
  ctx.fillStyle = "#38bdf8"; ctx.fillRect(canvas.width - 14, barY, 6, 60);
  drawRoi();

  if (state === "ARMING") {
    const ratio = Math.min(1, (now - armStartTime) / ARM_HOLD_MS);
    const bb = roiBBoxPx();
    ctx.fillStyle = "#facc15";
    ctx.fillRect(bb.x, Math.max(0, bb.y - 12), bb.w * ratio, 6);
  }
});

async function processLoop() {
  if (!stream) return;
  if (video.readyState >= 2 && !isProcessing) {
    isProcessing = true;
    try {
      if (!hands) throw new Error("手部辨識模型未載入，請重新整理頁面。");
      await hands.send({ image: video });
    } catch (err) {
      logBanner.textContent = `模型推論異常：${err.message}`;
    } finally {
      isProcessing = false;
    }
  }
  rafId = requestAnimationFrame(processLoop);
}

async function startCamera() {
  if (!hands) { logBanner.textContent = "手部辨識模型未載入（CDN 連線失敗），無法開啟鏡頭辨識，請重新整理頁面。"; return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { logBanner.textContent = "此瀏覽器不支援攝影機（需 HTTPS 與 getUserMedia），無法開啟鏡頭。"; return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 960, height: 540, facingMode: "user" },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    btnStart.disabled = true;
    btnStop.disabled = false;
    logBanner.textContent = "雙手辨識模型已啟動，請將單手或雙手伸入框內測試。";
    processLoop();
  } catch (err) {
    logBanner.textContent = `無法開啟攝影機：${err.name ? err.name + "：" : ""}${err.message}（請確認已允許攝影機權限、沒有其他程式占用鏡頭）`;
  }
}

function stopCamera() {
  if (rafId) cancelAnimationFrame(rafId);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  state = "IDLE";
  stateLabel.textContent = "IDLE";
  gestureLabel.textContent = "NONE";
  btnStart.disabled = false;
  btnStop.disabled = true;
  logBanner.textContent = "鏡頭已停止。";
}

btnStart.addEventListener("click", startCamera);
btnStop.addEventListener("click", stopCamera);
btnReset.addEventListener("click", () => {
  state = "IDLE";
  triggerCount = 0;
  prevTwoHandsDist = null;
  zoomScale = 1.0; scrollOffset = 0; confirmCount = 0; selectCard(0); const _z=document.getElementById("zoomContent"); if(_z)_z.style.transform="scale(1)"; const _cl=document.getElementById("confirmLabel"); if(_cl)_cl.textContent="0"; demoCards().forEach(c=>c.classList.remove("confirmed")); pinchWasActive = false; stopAllModes();
  stateLabel.textContent = "IDLE";
  gestureLabel.textContent = "NONE";
  countLabel.textContent = "0";
  logBanner.textContent = "狀態與計數已重設。";
});