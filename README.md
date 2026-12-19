# 基於視覺辨識與空間區域控制之智慧無接觸式人機互動系統
**Vision-based Spatial Interaction and Intent-driven Computing System**

本專案透過攝影機視野限制、軟體 ROI（Region of Interest）空間區域控制、MediaPipe 手部 21 點關鍵點辨識、時間序列分析與多狀態意圖有限狀態機（Intent FSM），將人體手部動作直接轉化為電腦操作指令，兼顧低延遲、防誤觸與跨環境可擴充性。

---

## 核心特色

- **雙層空間區域防誤觸**：結合固定鏡頭視野與自訂矩形／多邊形 ROI，僅針對進入有效操作區域的手部進行追蹤與意圖判斷，過濾背景日常動作干擾。
- **意圖狀態機管理（Intent FSM）**：具備 `IDLE`、`ARMING`、`ACTIVE`、`COOLDOWN` 等狀態轉換、啟動維持確認與冷卻鎖定機制，有效區分自然動作與正式操作意圖。
- **意圖導向直接映射**：跳過傳統滑鼠游標移動與多次點擊流程，支援視窗切換、多媒體控制、畫面捲動與白名單應用程式啟動。
- **低延遲多執行緒與量化評估**：內建非阻塞攝影機擷取執行緒（Latest-Frame Buffer）、即時視覺化狀態儀表板、CSV 端到端延遲紀錄器與對照實驗統計腳本。
- **網頁版雙手互動展示（GitHub Pages）**：提供純前端 MediaPipe Hands 雙手偵測與 ROI 狀態機互動介面（位於 `docs/`）。
- **Python 與 demo 手勢指令一致（動作隔離）**：捲動模式＝左手張掌開關（維持 0.25 秒）＋右手 OK 上下移，只連續捲動、左右不切換；切卡模式＝左手 OK 開關＋右手張掌左右移累積滿 110px（往右下一張／往左上一張，不用甩），只切換、上下不捲動；雙手都比 OK 拉開／靠攏縮放（優先）；右手捏合確認（模式 ON 時，OK 永不當捏合）；左手握拳停止。事件名稱不變，系統指令仍由 `config/gestures.yaml` 對應（Alt+Tab、滾輪、媒體播放／暫停、Ctrl +/-）。

---

## 專案目錄結構

```text
vision_intent_hci/
├── config/
│   ├── settings.yaml          # 攝影機解析度、FPS、ROI 預設座標與狀態機參數
│   └── gestures.yaml          # 手勢規則門檻與電腦操作指令映射表
├── core/
│   ├── camera_worker.py       # 非阻塞影像擷取執行緒與最新影格緩衝
│   ├── roi_manager.py         # ROI 裁切、多邊形遮罩、滑鼠框選與座標逆映射
│   ├── hand_tracker.py        # MediaPipe Hands 封裝與 21 點關鍵點萃取
│   ├── feature_extractor.py   # 手指伸展狀態、掌心中心與幾何速度特徵計算
│   ├── temporal_analyzer.py   # 滑動視窗與靜態／動態揮動手勢判讀
│   └── intent_fsm.py          # 多層防誤觸與冷卻鎖定有限狀態機
├── actions/
│   ├── os_executor.py         # 作業系統快捷鍵、視窗切換、捲動與白名單程式啟動
│   └── external_bridge.py     # 外部設備控制橋接擴充介面（HTTP / MQTT / Serial）
├── ui/
│   └── overlay_dashboard.py   # 即時 ROI 狀態框線色碼、手部骨架與操作提示疊加層
├── benchmark/
│   ├── logger.py              # 時間戳記、FPS、端到端延遲與觸發事件 CSV 紀錄器
│   └── run_experiments.py     # 對照實驗與量化指標統計腳本
├── docs/                      # GitHub Pages 靜態網頁版雙手互動展示
│   ├── index.html
│   ├── style.css
│   └── app.js
├── models/                    # MediaPipe 模型檔存放目錄（需自行下載 hand_landmarker.task）
├── main.py                    # 主程式入口（完整視覺辨識與意圖控制管線）
├── run_quick_action.py        # 動作執行器（OSExecutor）獨立測試腳本
└── requirements.txt           # Python 相依套件清單