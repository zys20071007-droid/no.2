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
let modifierSince = 0;      // 左手 OK（開關）持續起始
let modifierOn = false;     // 雙手模式開關
let modifierLostAt = 0;
let smoothRightPalm = null; // 右手掌心 EMA
let prevRightPalm = null;
let horizAccum = 0;         // 左右累積位移，滿門檻切卡
let axisLock = null;        // "H"=左右切卡 / "V"=上下捲動，鎖定後直到停頓
let axisPending = {x:0,y:0};
let axisLastMoveAt = 0;
let rightPalmMoving = false; // 右手張掌移動中：左右切卡＋上下捲動（左手 OK 開關 ON 時）
let swipeOn = false;        // （舊切卡模式旗標，保留相容 reset）
let smoothSwipePalm = null; let prevSwipePalm = null;
let lastDelta = {x:0,y:0};
const MODIFIER_HOLD_MS = 250;
const PALM_EMA = 0.28;      // 越小越平滑（加強平滑防誤判）
const DELTA_DEADZONE = 2.5; // px/幀，加大死區防抖動誤判
const AXIS_LOCK_PX = 18;    // 累積位移達此值才鎖定主軸
const AXIS_RATIO = 2;       // 主軸須大於另一軸 2 倍
const AXIS_PAUSE_MS = 250;  // 停頓超過此時間解除主軸鎖定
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
  } else if (cmd === "SWIPE_RIGHT") selectCard(focusIndex - 1); // 左右對調：往右移切上一張
  else if (cmd === "SWIPE_LEFT") selectCard(focusIndex + 1); // 往左移切下一張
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

const roi = { x: 200, y: 60, w: 560, h: 420 };
const STATE_COLOR = {
  IDLE: "#9ca3af",
  ARMING: "#facc15",
  ACTIVE: "#22c55e",
  COOLDOWN: "#38bdf8",
};

const hands = new Hands({
  locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/${file}`,
});
hands.setOptions({
  maxNumHands: 2,
  modelComplexity: 1,
  minDetectionConfidence: 0.55,
  minTrackingConfidence: 0.5,
});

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

function resetTwoHandAnchor(){ smoothRightPalm=null; prevRightPalm=null; lastDelta={x:0,y:0}; rightPalmMoving=false; horizAccum=0; axisLock=null; axisPending={x:0,y:0}; axisLastMoveAt=0; }
function resetSwipeAnchor(){ smoothSwipePalm=null; prevSwipePalm=null; horizAccum=0; swipeOn=false; }
// 分工：左手 OK（開關）＋右手張掌移動=左右累積切卡＋上下捲動（主軸鎖定區分）；雙OK=縮放（外層優先）
function handleTwoHand(handsInRoi, now){
  const left = handsInRoi.find(h=>h.side==="Left");
  const right = handsInRoi.find(h=>h.side==="Right");
  if(left && left.gesture==="FIST"){ modifierOn=false; modifierSince=0; smoothOkDist=null; okZoomActive=false; resetTwoHandAnchor(); resetSwipeAnchor(); return "STOP"; }
  const leftOk = left && left.gesture==="OK";
  if(leftOk){
    if(!modifierSince) modifierSince=now;
    if(now-modifierSince>=MODIFIER_HOLD_MS) modifierOn=true;
    modifierLostAt=0;
  } else if(modifierOn){
    if(!modifierLostAt) modifierLostAt=now;
    if(now-modifierLostAt>350){ modifierOn=false; modifierSince=0; resetTwoHandAnchor(); resetSwipeAnchor(); return null; }
  } else modifierSince=0;
  if(!modifierOn || !right){ if(!right) resetTwoHandAnchor(); return null; }
  // 移動模式：右手必須張掌，用右手掌位移區分左右（累積滿 110px 切卡）/上下（連續捲動）
  if(right.gesture!=="OPEN_PALM"){ resetTwoHandAnchor(); horizAccum=0; lastDelta={x:0,y:0}; return null; }
  if(state==="COOLDOWN"){ prevRightPalm=null; smoothRightPalm=null; rightPalmMoving=false; return null; }
  rightPalmMoving=true;
  lastActiveTime=now;
  if(!smoothRightPalm){ smoothRightPalm={x:right.palmX,y:right.palmY}; prevRightPalm={...smoothRightPalm}; return null; }
  smoothRightPalm.x += (right.palmX-smoothRightPalm.x)*PALM_EMA;
  smoothRightPalm.y += (right.palmY-smoothRightPalm.y)*PALM_EMA;
  let dx=smoothRightPalm.x-prevRightPalm.x;
  let dy=smoothRightPalm.y-prevRightPalm.y;
  prevRightPalm={...smoothRightPalm};
  if(Math.abs(dx)<DELTA_DEADZONE) dx=0;
  if(Math.abs(dy)<DELTA_DEADZONE) dy=0;
  // 主軸鎖定：停頓解除；未鎖定先累積，較大方向須 > 另一方向 2 倍才鎖定
  if(dx===0 && dy===0){
    if(axisLock && now-axisLastMoveAt>AXIS_PAUSE_MS){ axisLock=null; axisPending={x:0,y:0}; horizAccum=0; }
  } else {
    axisLastMoveAt=now;
    if(!axisLock){
      axisPending.x+=dx; axisPending.y+=dy;
      const ax=Math.abs(axisPending.x), ay=Math.abs(axisPending.y);
      if(ax>=AXIS_LOCK_PX && ax>ay*AXIS_RATIO) axisLock="H";
      else if(ay>=AXIS_LOCK_PX && ay>ax*AXIS_RATIO) axisLock="V";
      else if(ax>=AXIS_LOCK_PX && ay>=AXIS_LOCK_PX) axisPending={x:0,y:0}; // 斜向不明，丟棄重累
      dx=0; dy=0; // 鎖定前不動作，避免左右/上下同時誤觸
      if(axisLock){ // 鎖定當下補上累積量
        if(axisLock==="H") dx=axisPending.x; else dy=axisPending.y;
        axisPending={x:0,y:0};
      }
    } else if(axisLock==="H"){
      if(Math.abs(dy)>Math.abs(dx)*AXIS_RATIO) dx=0; // 明顯垂直時不累積切卡
      dy=0; // 鎖左右：垂直位移不捲動
    } else { // 鎖上下
      if(Math.abs(dx)>Math.abs(dy)*AXIS_RATIO) dy=0; // 明顯水平時不捲動
      dx=0; // 水平位移不切卡
    }
  }
  lastDelta={x:dx,y:dy};
  horizAccum += dx;
  if(dy!==0){
    const box=document.getElementById("scrollBox");
    const amt=Math.max(-MAX_SCROLL_PER_FRAME,Math.min(MAX_SCROLL_PER_FRAME,-dy*SCROLL_GAIN));
    if(box) box.scrollTop += amt;
    scrollOffset += Math.round(amt);
  }
  if(horizAccum>=CARD_SWITCH_PX){ horizAccum=0; return "SWIPE_RIGHT"; }
  if(horizAccum<=-CARD_SWITCH_PX){ horizAccum=0; return "SWIPE_LEFT"; }
  return null;
}

let prevFrameTime = performance.now();
let smoothFps = 0;

hands.onResults((results) => {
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

      const inside =
        palmX >= roi.x &&
        palmX <= roi.x + roi.w &&
        palmY >= roi.y &&
        palmY <= roi.y + roi.h;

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
    // 雙手 OK 縮放：兩手都比 OK 才啟用，優先於左手 OK 開關＋右手張掌移動
    const bothOk = inRoiHands.length === 2 && inRoiHands.every((h) => h.gesture === "OK");
    if (bothOk) {
      // 右手由張掌改比 OK 時立刻關閉移動模式，改縮放避免位移誤捲/誤切
      if (modifierOn) { modifierOn = false; modifierSince = 0; resetTwoHandAnchor(); } resetSwipeAnchor();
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

    // 指令分工（互不搶）：左手 OK（開關）＋右手張掌=左右累積切卡＋上下捲動；
    // 右手 PINCH=確認（雙手模式或單手皆可）；雙手 OK=縮放；其餘右手動作（POINT/PEACE/OTHER）不觸發指令。
    // OK 永不當捏合，避免移動/縮放被確認搶走。
    if (state === "ACTIVE" && !dynamicEvent && !bothOk) {
      const rightHand = inRoiHands.find((h) => h.side === "Right");
      const pinchHand = modifierOn ? rightHand : (inRoiHands.length === 1 ? primary : null);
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
            logBanner.textContent = "已進入操作模式！左手比 OK 當開關＋右手張掌移動：左右移累積滿 110px 切卡（往右切上一張、往左切下一張，不用甩）、上下移捲動；右手捏合確認，雙手都比 OK 拉開/靠攏縮放，左手握拳/放下停止。";
      }
    } else if (state === "ACTIVE") {
      if (!modifierOn && inRoiHands.some((h) => h.gesture === "FIST")) {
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
    : modifierOn
    ? rightPalmMoving ? `左手 OK 開關＋右手張掌移動中 · ${axisLock==="H"?"左右鎖定":axisLock==="V"?"上下鎖定":"方向判定中"} · 切卡累積 ${Math.round(horizAccum)}/${CARD_SWITCH_PX}px（往右上一張／往左下一張）` : `移動模式 ON · 右手張掌左右移切卡、上下移捲動`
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
  ctx.strokeStyle = STATE_COLOR[state] || "#9ca3af";
  ctx.lineWidth = state === "ACTIVE" ? 4 : 2.5;
  ctx.strokeRect(roi.x, roi.y, roi.w, roi.h);

  if (state === "ARMING") {
    const ratio = Math.min(1, (now - armStartTime) / ARM_HOLD_MS);
    ctx.fillStyle = "#facc15";
    ctx.fillRect(roi.x, roi.y - 12, roi.w * ratio, 6);
  }
});

async function processLoop() {
  if (!stream) return;
  if (video.readyState >= 2 && !isProcessing) {
    isProcessing = true;
    try {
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
    logBanner.textContent = `無法開啟攝影機：${err.message}`;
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
  zoomScale = 1.0; scrollOffset = 0; confirmCount = 0; selectCard(0); const _z=document.getElementById("zoomContent"); if(_z)_z.style.transform="scale(1)"; const _cl=document.getElementById("confirmLabel"); if(_cl)_cl.textContent="0"; demoCards().forEach(c=>c.classList.remove("confirmed")); pinchWasActive = false; modifierOn=false; modifierSince=0; resetTwoHandAnchor(); resetSwipeAnchor();
  stateLabel.textContent = "IDLE";
  gestureLabel.textContent = "NONE";
  countLabel.textContent = "0";
  logBanner.textContent = "狀態與計數已重設。";
});