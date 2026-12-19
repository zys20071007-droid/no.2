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
let zoomScale = 1.0;
let scrollOffset = 0;
let pointHistory = [];
let pinchWasActive = false;
let pointDy = 0;
let lastCommand = "—";
let lastCommandTime = 0;
let focusIndex = 0;
let confirmCount = 0;
const demoCards = () => Array.from(document.querySelectorAll(".demo-card"));
function selectCard(i) {
  const cards = demoCards(); if (!cards.length) return;
  focusIndex = (i + cards.length) % cards.length;
  cards.forEach((c, idx) => c.classList.toggle("selected", idx === focusIndex));
  const label = document.getElementById("focusLabel");
  if (label) label.textContent = cards[focusIndex].dataset.title;
  cards[focusIndex].scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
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
    const dy = cmd.endsWith("DOWN") ? 240 : -240;
    if (box) box.scrollBy({ top: dy, behavior: "smooth" });
    window.scrollBy({ top: dy / 2, behavior: "smooth" });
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

const POINT_SCROLL_DY = 45; // 原 90px 太大，ROI 高才 420px
function detectPointScroll(indexY, now) {
  pointHistory.push({ y: indexY, t: now });
  pointHistory = pointHistory.filter((item) => now - item.t <= 600);
  if (pointHistory.length < 3) { pointDy = 0; return null; }
  const dy = indexY - pointHistory[0].y;
  pointDy = dy;
  if (Math.abs(dy) > POINT_SCROLL_DY) {
    // 保留最後一點當種子，持續上下移可連續觸發，不用重新累積
    pointHistory = [{ y: indexY, t: now }];
    pointDy = 0;
    return dy > 0 ? "POINT_SCROLL_DOWN" : "POINT_SCROLL_UP";
  }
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
          indexY: lms[8].y * canvas.height,
          indexExtended: fingerExtended(lms, 8, 6),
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
  } else {
    if (inRoiHands.length === 2) {
      const dx = inRoiHands[0].palmX - inRoiHands[1].palmX;
      const dy = inRoiHands[0].palmY - inRoiHands[1].palmY;
      const dist = Math.hypot(dx, dy);

      if (state === "ACTIVE" && prevTwoHandsDist !== null) {
        const diff = dist - prevTwoHandsDist;
        if (diff > 35) {
          dynamicEvent = "TWO_HAND_SPREAD";
          zoomScale = Math.min(3, zoomScale * 1.15);
        } else if (diff < -35) {
          dynamicEvent = "TWO_HAND_CLOSE";
          zoomScale = Math.max(0.5, zoomScale / 1.15);
        }
      }
      prevTwoHandsDist = dist;
    } else {
      prevTwoHandsDist = null;
    }

    const primary = inRoiHands[0];
    displayGesture =
      inRoiHands.length === 2
        ? `2 HANDS (${inRoiHands[0].gesture} + ${inRoiHands[1].gesture})`
        : `${primary.side}: ${primary.gesture}`;

    if (state === "ACTIVE" && !dynamicEvent && inRoiHands.length === 1) {
      // 食指候選：分類偶爾跳 OTHER/PEACE 時，只要食指還伸直就繼續累積位移，
      // 不因一兩幀誤判就斷掉；PINCH/FIST/OPEN_PALM 才不算。
      const pointCandidate =
        primary.indexExtended &&
        !["PINCH", "FIST", "OPEN_PALM"].includes(primary.gesture);
      if (primary.gesture === "PINCH" && !pinchWasActive) dynamicEvent = "PINCH";
      else if (pointCandidate) {
        dynamicEvent = detectPointScroll(primary.indexY, now);
        if (Math.abs(pointDy) > 8) lastActiveTime = now; // 有在動就不逾時退出
      } else {
        pointDy = 0;
        if (["FIST", "OPEN_PALM"].includes(primary.gesture)) pointHistory = [];
        dynamicEvent = detectSwipe(primary.palmX, now);
      }
      if (dynamicEvent === "POINT_SCROLL_DOWN") scrollOffset += 240;
      if (dynamicEvent === "POINT_SCROLL_UP") scrollOffset -= 240;
      if (dynamicEvent && dynamicEvent.startsWith("SWIPE")) scrollOffset += dynamicEvent.endsWith("RIGHT") ? 80 : -80;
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
        palmHistory = [];
        logBanner.textContent = "已進入操作模式 (ACTIVE)！支援捏合 PINCH、滑動 SWIPE、食指捲動 POINT_SCROLL、雙手張合縮放，握拳退出。";
      }
    } else if (state === "ACTIVE") {
      if (inRoiHands.some((h) => h.gesture === "FIST")) {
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
        // 食指捲動冷卻縮短，連續捲才順；其他指令維持 800ms 防連發
        cooldownEndTime = now + (cmd.startsWith("POINT_SCROLL") ? 350 : COOLDOWN_MS);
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
  gestureLabel.textContent =
    dynamicEvent ||
    (state === "ACTIVE" && Math.abs(pointDy) > 4
      ? `${displayGesture} · 捲動位移 ${Math.round(pointDy)}/${POINT_SCROLL_DY}px`
      : displayGesture);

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
  zoomScale = 1.0; scrollOffset = 0; confirmCount = 0; selectCard(0); const _z=document.getElementById("zoomContent"); if(_z)_z.style.transform="scale(1)"; const _cl=document.getElementById("confirmLabel"); if(_cl)_cl.textContent="0"; demoCards().forEach(c=>c.classList.remove("confirmed")); pointHistory = []; pinchWasActive = false;
  stateLabel.textContent = "IDLE";
  gestureLabel.textContent = "NONE";
  countLabel.textContent = "0";
  logBanner.textContent = "狀態與計數已重設。";
});