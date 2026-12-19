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
let palmHistory = [];
let prevTwoHandsDist = null;
let smoothOkDist = null;    // 雙手 OK 距離 EMA
let okZoomActive = false;   // 雙手 OK 縮放進行中
let zoomScale = 1.0;
let scrollOffset = 0;
let pointHistory = [];
let pinchWasActive = false;
let pointDy = 0;
let smoothIndex = null;
let pointRearm = null; // {anchorY, startY, dir, stillSince, minY, maxY}
let lastCommand = "—";
let lastCommandTime = 0;
let modifierSince = 0;      // 左手 OPEN_PALM 持續起始
let modifierOn = false;     // 雙手模式開關
let modifierLostAt = 0;
let smoothRightPalm = null; // 右手掌心 EMA
let prevRightPalm = null;
let horizAccum = 0;         // 左右累積位移，滿門檻切卡
let rightOkMoving = false;  // 右手 OK 移動中（左手張掌開關 ON 時）
let lastDelta = {x:0,y:0};
const MODIFIER_HOLD_MS = 250;
const PALM_EMA = 0.35;      // 越小越平滑
const DELTA_DEADZONE = 1.2; // px/幀，小於視為抖動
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
  } else if (cmd === "SWIPE_RIGHT") selectCard(focusIndex + 1);
  else if (cmd === "SWIPE_LEFT") selectCard(focusIndex - 1);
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
  // 須在 PINCH 之前判，否則會被捏合吃掉；單手 OK 仍當捏合確認（見下方）。
  if (pinchDist < 0.35 && !indexUp && middleUp && ringUp && pinkyUp) return "OK";
  if (pinchDist < 0.35 && middleUp && ringUp) return "PINCH";
  if (upCount >= 4) return "OPEN_PALM";
  if (upCount === 0) return "FIST";
  if (indexUp && middleUp && !ringUp && !pinkyUp) return "PEACE";
  return "OTHER";
}

function detectSwipe(palmX, now) {
  palmHistory.push({ x: palmX, t: now });
  palmHistory = palmHistory.filter((item) => now - item.t <= 350);
  if (palmHistory.length < 4) return null;

  const dx = palmX - palmHistory[0].x;
  if (dx > 130) {
    palmHistory = [];
    return "SWIPE_RIGHT";
  }
  if (dx < -130) {
    palmHistory = [];
    return "SWIPE_LEFT";
  }
  return null;
}

const POINT_SCROLL_DY = 65; // 中間值：45 太易誤觸、90 太難觸發
const POINT_DEADZONE = 6; // 每步位移小於此視為抖動，不計方向
const POINT_REARM_STILL_MS = 300;
const POINT_REARM_RETURN_PX = 30;
function detectPointScroll(indexX, indexY, now) {
  // 指尖座標平滑（EMA），降低偵測抖動造成的假位移
  if (!smoothIndex) smoothIndex = { x: indexX, y: indexY };
  else {
    smoothIndex.x += (indexX - smoothIndex.x) * 0.45;
    smoothIndex.y += (indexY - smoothIndex.y) * 0.45;
  }
  const sx = smoothIndex.x, sy = smoothIndex.y;
  // 觸發後需回中（往反方向回移）或停頓，才允許再次觸發
  if (pointRearm) {
    const returned = (sy - pointRearm.anchorY) * -pointRearm.dir >= POINT_REARM_RETURN_PX;
    if (Math.abs(sy - pointRearm.lastY) <= POINT_DEADZONE) {
      if (!pointRearm.stillSince) pointRearm.stillSince = now;
    } else pointRearm.stillSince = 0;
    pointRearm.lastY = sy;
    const paused = pointRearm.stillSince && now - pointRearm.stillSince >= POINT_REARM_STILL_MS;
    if (!returned && !paused) { pointDy = 0; pointHistory = [{ x: sx, y: sy, t: now }]; return null; }
    pointRearm = null;
    pointHistory = [{ x: sx, y: sy, t: now }];
    return null;
  }
  pointHistory.push({ x: sx, y: sy, t: now });
  pointHistory = pointHistory.filter((item) => now - item.t <= 600);
  if (pointHistory.length < 4) { pointDy = 0; return null; }
  const first = pointHistory[0];
  const dy = sy - first.y;
  const dx = sx - first.x;
  pointDy = dy;
  // 方向一致性：有效步數中至少 75%（且至少 3 步）同方向
  let same = 0, opposite = 0;
  for (let i = 1; i < pointHistory.length; i++) {
    const step = pointHistory[i].y - pointHistory[i - 1].y;
    if (Math.abs(step) <= POINT_DEADZONE) continue;
    if (Math.sign(step) === Math.sign(dy)) same++; else opposite++;
  }
  const consistent = same >= 3 && same >= (same + opposite) * 0.75;
  // 垂直位移須大於水平 2 倍，避免斜移/左右移誤觸
  if (Math.abs(dy) >= POINT_SCROLL_DY && Math.abs(dy) > Math.abs(dx) * 2 && consistent) {
    const dir = dy > 0 ? 1 : -1;
    pointRearm = { anchorY: sy, lastY: sy, dir, stillSince: 0 };
    pointHistory = [{ x: sx, y: sy, t: now }];
    pointDy = 0;
    return dir > 0 ? "POINT_SCROLL_DOWN" : "POINT_SCROLL_UP";
  }
  return null;
}


function resetTwoHandAnchor(){ smoothRightPalm=null; prevRightPalm=null; horizAccum=0; lastDelta={x:0,y:0}; rightOkMoving=false; }
// 雙手連續控制：左手 OPEN_PALM=開關，右手比 OK 時其位移連續映射（非單次觸發）；右手非 OK 不移動
function handleTwoHand(handsInRoi, now){
  const left = handsInRoi.find(h=>h.side==="Left");
  const right = handsInRoi.find(h=>h.side==="Right");
  const leftOpen = left && left.gesture==="OPEN_PALM";
  if(left && left.gesture==="FIST"){ modifierOn=false; modifierSince=0; smoothOkDist=null; okZoomActive=false; resetTwoHandAnchor(); return "STOP"; }
  if(leftOpen){
    if(!modifierSince) modifierSince=now;
    if(now-modifierSince>=MODIFIER_HOLD_MS) modifierOn=true;
    modifierLostAt=0;
  } else if(modifierOn){
    if(!modifierLostAt) modifierLostAt=now;
    if(now-modifierLostAt>350){ modifierOn=false; modifierSince=0; resetTwoHandAnchor(); return null; }
  } else modifierSince=0;
  if(!modifierOn || !right){ if(!right) resetTwoHandAnchor(); return null; }
  // 右手必須比 OK 才移動頁面；非 OK 停住並重置錨點，下次比 OK 從新位置起算不跳動
  if(right.gesture!=="OK"){ resetTwoHandAnchor(); lastDelta={x:0,y:0}; return null; }
  if(state==="COOLDOWN"){ prevRightPalm=null; smoothRightPalm=null; rightOkMoving=false; return null; }
  rightOkMoving=true;
  lastActiveTime=now;
  if(!smoothRightPalm){ smoothRightPalm={x:right.okX,y:right.okY}; prevRightPalm={...smoothRightPalm}; return null; }
  smoothRightPalm.x += (right.okX-smoothRightPalm.x)*PALM_EMA;
  smoothRightPalm.y += (right.okY-smoothRightPalm.y)*PALM_EMA;
  let dx=smoothRightPalm.x-prevRightPalm.x, dy=smoothRightPalm.y-prevRightPalm.y;
  prevRightPalm={...smoothRightPalm};
  if(Math.abs(dx)<DELTA_DEADZONE) dx=0;
  if(Math.abs(dy)<DELTA_DEADZONE) dy=0;
  lastDelta={x:dx,y:dy};
  // 垂直：拖曳式連續捲動，只捲示範區、每幀限速，不跳頁
  if(dy!==0){
    const box=document.getElementById("scrollBox");
    const amt=Math.max(-MAX_SCROLL_PER_FRAME,Math.min(MAX_SCROLL_PER_FRAME,-dy*SCROLL_GAIN));
    if(box) box.scrollTop += amt;
    scrollOffset += Math.round(amt);
  }
  // 水平：累積位移切卡，滿門檻才切一次並歸零（遲滯防連跳）
  horizAccum += dx;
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
    palmHistory = [];
    prevTwoHandsDist = null;
    smoothOkDist = null;
    okZoomActive = false;
  } else {
    // 雙手 OK 縮放：兩手都比 OK 才啟用，與左手張掌開關互斥不衝突
    const bothOk = inRoiHands.length === 2 && inRoiHands.every((h) => h.gesture === "OK");
    if (bothOk) {
      // 左手由張掌改比 OK 時立刻關閉雙手捲動模式，避免右手位移誤捲
      if (modifierOn) { modifierOn = false; modifierSince = 0; resetTwoHandAnchor(); }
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

    if (state === "ACTIVE" && !dynamicEvent && inRoiHands.length === 1) {
      // 食指候選：分類偶爾跳 OTHER/PEACE 時，只要食指還伸直就繼續累積位移，
      // 不因一兩幀誤判就斷掉；PINCH/FIST/OPEN_PALM 才不算。
      // 單手只保留捏合確認；滑動/捲動改雙手連續控制（左手開關+右手位移）
      if ((primary.gesture === "PINCH" || primary.gesture === "OK") && !pinchWasActive) dynamicEvent = "PINCH";
    }
    pinchWasActive = inRoiHands.some((h) => h.gesture === "PINCH" || h.gesture === "OK");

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
        palmHistory = [];
        logBanner.textContent = "已進入操作模式！左手張掌當開關、右手比 OK 上下連續捲動、左右累積切卡（右手非 OK 不移動）；單手捏合確認，雙手都比 OK 拉開/靠攏縮放，左手握拳/放下停止。";
      }
    } else if (state === "ACTIVE") {
      if (!modifierOn && inRoiHands.some((h) => h.gesture === "FIST")) {
        state = "IDLE";
        logBanner.textContent = "偵測到握拳停止手勢，已退回待機 (IDLE)。";
      } else if (now - lastActiveTime > IDLE_TIMEOUT_MS) {
        state = "IDLE";
        logBanner.textContent = "操作逾時，已自動退回待機 (IDLE)。";
      } else if (dynamicEvent || primary.gesture === "PEACE") {
        const cmd = dynamicEvent || primary.gesture;
        triggerCount += 1;
        countLabel.textContent = String(triggerCount);
        state = "COOLDOWN";
        // 食指捲動冷卻 500ms 防誤觸連發；其他指令維持 800ms
        cooldownEndTime = now + (cmd.startsWith("SWIPE") ? 350 : COOLDOWN_MS);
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
        palmHistory = [];
      }
    }
  }

  stateLabel.textContent = state;
  gestureLabel.textContent = okZoomActive
    ? `雙手 OK 縮放中 · ${zoomScale.toFixed(2)}x（拉開放大／靠攏縮小）`
    : modifierOn
    ? rightOkMoving ? `右手 OK 移動中 · 位移 dx ${lastDelta.x.toFixed(1)} dy ${lastDelta.y.toFixed(1)} · 切卡累積 ${Math.round(horizAccum)}/${CARD_SWITCH_PX}px` : `雙手模式 ON · 右手比 OK 才移動（目前非 OK）`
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
  palmHistory = [];
  prevTwoHandsDist = null;
  zoomScale = 1.0; scrollOffset = 0; confirmCount = 0; selectCard(0); const _z=document.getElementById("zoomContent"); if(_z)_z.style.transform="scale(1)"; const _cl=document.getElementById("confirmLabel"); if(_cl)_cl.textContent="0"; demoCards().forEach(c=>c.classList.remove("confirmed")); pointHistory = []; smoothIndex = null; pointRearm = null; pinchWasActive = false; modifierOn=false; modifierSince=0; resetTwoHandAnchor();
  stateLabel.textContent = "IDLE";
  gestureLabel.textContent = "NONE";
  countLabel.textContent = "0";
  logBanner.textContent = "狀態與計數已重設。";
});