/* Copyright (c) 2026 沃邁克科技股份有限公司 (OMX, Odor Micro eXplorer Technology Co., Ltd.) and Z.H.S
   SPDX-License-Identifier: MIT */
/* OMX Web Serial — 純前端 ESP32 氣體感測量測
 * 協定（對應 device_service.py）:
 *  - 115200 baud，UTF-8 文字行
 *  - 行內含 "SELECT MOD" -> 回寫 "1\\n"
 *  - 資料行須同時含 TEMP / HUMD，格式如 "123.4A 125.6B ... 25.3TEMP 60.1HUMD"
 *  - 首行自動偵測通道（16 / 32，或其他以 A–P 開頭的通道數，需連續兩行一致）；ADC 校正指令 "y{v1} {v2} {v3} {v4}\\n"（Vcc1–Vcc4，A–P）與 "x{v5} {v6} {v7} {v8}\\n"（Vcc5–Vcc8，AA–PP）
 */
"use strict";

const APP_VERSION = "1.1.2-desktop-tabs"; // 桌面版多裝置；回報 payload 帶的版本，改版時更新

const $ = (id) => document.getElementById(id);

/* ---------------- 日誌 ---------------- */
function log(msg) {
  const box = $("logBox");
  const div = document.createElement("div");
  const t = new Date().toLocaleTimeString("zh-TW", { hour12: false });
  div.innerHTML = `<span class="t">${t}</span>${msg}`;
  box.appendChild(div);
  while (box.children.length > 150) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

// 結構化事件（Keithley 模式匯出用），同時寫入日誌
function recordEvent(kind, msg) {
  S.events.push({ t: new Date(), kind, msg });
  log(`[${kind}] ${msg}`);
}

/* ---------------- 設定（localStorage） ---------------- */
const store = {
  load() {
    try { return JSON.parse(localStorage.getItem("omx-web-serial") || "{}"); }
    catch { return {}; }
  },
  save(cfg) {
    try { localStorage.setItem("omx-web-serial", JSON.stringify(cfg)); } catch {}
  },
};

/* ---------------- 狀態 ---------------- */
const S = {
  port: null, reader: null, writer: null, keepReading: false, readGen: 0, failedPort: null,
  connected: false, reconnecting: false, reconnectTimer: null, reconnectBusy: false,
  instrument: "esp32",
  ws: null, kLink: "serial", rpcSeq: 0, rpcWait: {},
  channels: [], hasData: false,
  pendingChannels: null, lastDetectLog: "",
  interval: 1, startTime: 0, lastRecordSec: 0,
  accum: {}, tempAcc: [], humdAcc: [],
  timeBuf: [], dataBuf: {}, sensBuf: {}, sensBufInv: {}, tempBuf: [], humdBuf: [],
  r0: {}, hasR0: false, rawHist: {},
  mode: "RESISTANCE", sensRatio: "R/R0",
  legendMode: "end", // 圖例：end＝右側直排標籤（新版），top＝上方橫排圖例（舊版）
  theme: "dark", // 外觀模式：light 白／dark 黑／system 與系統一致
  csvRows: [], recording: false, recResRows: [], recSensRows: [], recSensRowsInv: [],
  // M7：下載模式下已觸發過一次下載、但尚未確認寫入成功的分段列，
  // 下次分段會再隨新資料一併下載一次，之後才丟棄。
  prevDownloadRows: [], downloadWarned: false,
  timerSec: 0, timerRunning: false, timerStartMs: 0, timerAccumMs: 0, measureGas: null, measureConc: null,
  // M2：螢幕 Wake Lock（背景分頁防休眠）；M4：無資料看門狗計時器
  wakeLock: null, noDataTimer: null,
  // M5：自動重連時 VID/PID 無法確認的埠，需等 ESP32 資料驗證通過才算成功
  awaitingReconnectVerify: false, reconnectVerifyTimer: null,
  chPage: 0, chView: "page",
  suppressUI: false, // 補點期間暫停即時重畫（三角波模擬用），平時 false
  dirHandle: null, nativeDir: "", segMs: 0, segStart: 0, segBusy: false, segFileHandle: null, segNativeName: null,
  segLabelRow: null, segLabelDirty: false, // 分段檔首列標籤列：已寫入的文字；改過未更新時 segLabelDirty
  mergedSegFileHandle: null, mergedSegNativeName: null, mergedSegLabelRow: null, segBaseStamp: null, // 多裝置：合併分段檔（共用）
  startTimeShared: true,
  events: [],
  k: {
    vSet: 1.0, comp: 0.1, outputOn: false, paused: false, ready: false,
    buf: "", pending: null, loopRunning: false,
    samples: [], baselines: [],
  },
  a: {
    func: "VOLT:DC", range: "AUTO", nplc: "10", ready: false,
    measuring: false, loopRunning: false, samples: [], last: NaN,
  },
  adc: [3.28, 3.27, 3.27, 3.28, 3.32794, 3.32794, 3.32794, 3.32794], // Vcc1–Vcc8；後 4 個無校正紀錄時用韌體預設值
  rl: 47000, // 負載電阻 Ω（全 32 通道共用）；韌體斷電回 47000，網頁連線時送回
  rlSent: null, // 上次成功送到板子的 RL 值；避免改值後點「設置」時重複送同一值
  calDone: [],
  rules: {
    resistance: { enabled: false, min: 0, max: 1000 },
    sensitivity: { enabled: false, min: 0, max: 5 },
  },
  lineBuf: "",
  seq: {}, droppedLines: 0, lastDropWarn: 0,
  sensorTags: {},
};

const MAXP = 7200;
function pushBuf(arr, v) { arr.push(v); if (arr.length > MAXP) arr.shift(); }

/* ---------------- 多裝置分頁（預覽） ----------------
 * 架構：現行狀態仍全在全域 S；每台板在 devices[] 存自己的 S 子集快照。
 * loadedDevice 是目前載入 S 的板（平時＝activeDevice；背景板收到資料時
 * 以 withDevice 同步 swap in 處理 handleLine/recordSample 再 swap 回）。
 * swap 是同步臨界區：handleLine 內不得 await；其非同步回呼（SELECT MOD
 * 送回 RL/校正、重連驗證、自動校正）一律捕捉目標 device 物件，
 * 經 cmdRouter 只送該板 writer，不串板。
 * 共用狀態不交換：timer*、measureGas/Conc、recording、theme、legendMode、
 * rules、instrument、interval、startTime（共用紀錄時鐘，合併 CSV 對齊軸）、
 * dirHandle/segMs/segStart/segBusy、k/a（SCPI 單台）。 */
const DEV_FIELDS = [
  "port", "reader", "writer", "keepReading", "readGen", "failedPort",
  "connected", "reconnecting", "reconnectTimer", "reconnectBusy",
  "awaitingReconnectVerify", "reconnectVerifyTimer", "noDataTimer",
  "channels", "hasData", "pendingChannels", "lastDetectLog", "lastRecordSec",
  "accum", "tempAcc", "humdAcc", "timeBuf", "dataBuf", "sensBuf", "sensBufInv",
  "tempBuf", "humdBuf", "r0", "hasR0", "rawHist", "mode", "sensRatio",
  "csvRows", "recResRows", "recSensRows", "recSensRowsInv",
  "prevDownloadRows", "downloadWarned", "segFileHandle", "segNativeName", "segLabelRow",
  "segLabelDirty", "adc", "rl", "rlSent", "calDone", "lineBuf", "seq",
  "droppedLines", "lastDropWarn", "sensorTags", "chPage", "chView",
];
let devices = [];           // 目前分頁（依 id 排序顯示）
let archivedDevices = [];   // 紀錄中移除的板：已記數據保留到存檔為止
let activeDevice = null;    // 目前分頁
let loadedDevice = null;    // 目前載入 S 的板
let idAlloc = new OMXMulti.IdAllocator(2);
const claimedPorts = new Set(); // 已被某板開啟/開啟中的 port，防兩板搶同一 port
let mergedSeg = new OMXMulti.MergedRecorder(); // 分段合併緩衝（版面跨段保留）
let mergedRec = null;       // 紀錄合併緩衝（開始記錄時建立，存檔後清除）
let mergedResp = null;      // Response R/R0 合併緩衝（xlsx 分頁用）
let mergedRespInv = null;   // Response R0/R 合併緩衝
function respRecorders() { return [mergedResp, mergedRespInv].filter(Boolean); }
let autoCalDevice = null;   // 自動校正釘住的板（切分頁不中斷、不串板）

function freshChartState(hidden) {
  return {
    series: new Map(), hidden: new Set(hidden || []), autoHidden: new Set(),
    forcedOn: new Set(), pageSet: null, yZoom: null, tEnd: null,
    windowSec: 600, _last: null, _auto: null, _endLabels: [],
  };
}
function normalizeAdc(adc) {
  const def = [3.28, 3.27, 3.27, 3.28, 3.32794, 3.32794, 3.32794, 3.32794];
  if (!Array.isArray(adc)) return def;
  if (adc.length === 8) return [...adc];
  if (adc.length === 4) return [...adc, 3.32794, 3.32794, 3.32794, 3.32794];
  return def;
}
function freshDeviceState(cfg) {
  cfg = cfg || {};
  return {
    port: null, reader: null, writer: null, keepReading: false, readGen: 0, failedPort: null,
    connected: false, reconnecting: false, reconnectTimer: null, reconnectBusy: false,
    awaitingReconnectVerify: false, reconnectVerifyTimer: null, noDataTimer: null,
    channels: [], hasData: false, pendingChannels: null, lastDetectLog: "", lastRecordSec: 0,
    accum: {}, tempAcc: [], humdAcc: [], timeBuf: [], dataBuf: {}, sensBuf: {}, sensBufInv: {},
    tempBuf: [], humdBuf: [], r0: {}, hasR0: false, rawHist: {},
    mode: cfg.mode === "SENSITIVITY" ? "SENSITIVITY" : "RESISTANCE",
    sensRatio: cfg.rairMode === "R0_R" ? "R0/R" : "R/R0",
    csvRows: [], recResRows: [], recSensRows: [], recSensRowsInv: [],
    prevDownloadRows: [], downloadWarned: false,
    segFileHandle: null, segNativeName: null, segLabelRow: null, segLabelDirty: false,
    adc: normalizeAdc(cfg.adc), rl: Number.isFinite(cfg.rl) && cfg.rl > 0 ? Math.round(cfg.rl) : 47000,
    rlSent: null, calDone: [], lineBuf: "", seq: {}, droppedLines: 0, lastDropWarn: 0,
    sensorTags: cfg.labels && typeof cfg.labels === "object" ? { ...cfg.labels } : {},
    chPage: 0, chView: "page",
    _chart: freshChartState(cfg.hiddenChannels),
  };
}
function makeDevice(cfg) {
  return {
    id: cfg.id, name: cfg.name || `板${cfg.id}`,
    /* 桌面版：comName＝原生列舉對照到的實際 COM 號（不存 localStorage，
     * 每次連線重新對照）；nameCustom＝使用者改過名，顯示優先於 COM 號 */
    comName: null, nameCustom: cfg.nameCustom === true,
    state: freshDeviceState(cfg),
    rairStale: false, gap: true, sim: false, simLog: [], connecting: false,
  };
}
/* 分頁顯示名：自訂名 > 實際 COM 號 > 板N（規格 §13 桌面版寫 COM 號） */
function displayName(dev) {
  if (!dev) return "";
  return dev.nameCustom ? dev.name : (dev.comName || dev.name);
}
/* 該板目前的活狀態物件：載入中＝S，否則＝自己的快照。非同步程式
 * 每次 await 後都要重呼叫 D(dev)，不可快取物件參照跨越 swap。 */
function D(dev) { return !dev ? S : (dev === loadedDevice ? S : dev.state); }
function deviceById(id) { return devices.find((d) => d.id === id) || null; }
function sortedDevices() { return [...devices].sort((a, b) => a.id - b.id); }
function allDevicesForExport() {
  const seen = new Set(); const out = [];
  for (const d of [...devices, ...archivedDevices]) {
    if (!seen.has(d)) { seen.add(d); out.push(d); }
  }
  return out;
}
function anyConnected() { return devices.some((d) => D(d).connected); }
function anyHasData() { return devices.some((d) => D(d).hasData); }
function logDev(dev, msg) { log(dev && devices.length > 1 ? `[${displayName(dev)}] ${msg}` : msg); }

const cmdRouter = new OMXMulti.CommandRouter({
  getActiveDevice: () => activeDevice,
  getWriter: (dev) => { const st = D(dev); return st ? st.writer : null; },
});

function chartStateFromMain() {
  if (typeof mainChart === "undefined" || !mainChart) return freshChartState();
  return {
    series: mainChart.series, hidden: mainChart.hidden, autoHidden: mainChart.autoHidden,
    forcedOn: mainChart.forcedOn, pageSet: mainChart.pageSet, yZoom: mainChart.yZoom,
    tEnd: mainChart.tEnd, windowSec: mainChart.windowSec,
    _last: mainChart._last, _auto: mainChart._auto, _endLabels: mainChart._endLabels || [],
  };
}
function applyChartState(cs) {
  if (!cs || typeof mainChart === "undefined" || !mainChart) return;
  mainChart.series = cs.series; mainChart.hidden = cs.hidden;
  mainChart.autoHidden = cs.autoHidden; mainChart.forcedOn = cs.forcedOn;
  mainChart.pageSet = cs.pageSet; mainChart.yZoom = cs.yZoom;
  mainChart.tEnd = cs.tEnd; mainChart.windowSec = cs.windowSec;
  mainChart._last = cs._last; mainChart._auto = cs._auto;
  mainChart._endLabels = cs._endLabels || [];
}
function snapshotLoaded() {
  if (!loadedDevice) return;
  for (const f of DEV_FIELDS) loadedDevice.state[f] = S[f];
  loadedDevice.state._chart = chartStateFromMain();
}
function restoreDevice(dev) {
  for (const f of DEV_FIELDS) S[f] = dev.state[f];
  applyChartState(dev.state._chart);
  loadedDevice = dev;
}
/* 同步臨界區：fn 內不得 await。背景板處理資料時 suppressUI，
 * 只收數據不重繪目前分頁圖表。 */
function withDevice(dev, fn) {
  if (!dev || dev === loadedDevice) return fn();
  const prev = loadedDevice;
  snapshotLoaded();
  restoreDevice(dev);
  const prevSuppress = S.suppressUI;
  S.suppressUI = true;
  try { return fn(); }
  finally {
    snapshotLoaded();
    restoreDevice(prev);
    S.suppressUI = prevSuppress;
  }
}
function switchDevice(dev) {
  if (!dev || dev === activeDevice) { if (dev) renderTabs(); return true; }
  if (S.instrument !== "esp32" && dev !== devices[0]) {
    log("Keithley／Agilent 為單台模式，多裝置分頁僅供 ESP32。");
    return false;
  }
  snapshotLoaded();
  restoreDevice(dev);
  activeDevice = dev;
  syncDeviceUI();
  renderTabs();
  return true;
}
function syncDeviceUI() {
  if (!activeDevice) return;
  renderSensorBox();
  $("rlInput").value = S.rl;
  const isSens = S.mode === "SENSITIVITY";
  $("btnMode").textContent = isSens ? "靈敏度模式" : "電阻模式";
  $("btnMode").classList.toggle("on", isSens);
  $("btnSensRatio").style.visibility = isSens ? "visible" : "hidden";
  $("btnSensRatio").textContent = S.sensRatio;
  if (S.instrument === "esp32") {
    $("chartTitle").textContent = isSens ? `即時監控圖 — 靈敏度 (${S.sensRatio})` : "即時監控圖 — 電阻 (kΩ)";
  }
  updateCalIndicators();
  updateConnUI();
  if (S.channels.length) {
    refreshAutoCalChannels();
    renderChannelGrid();
    if (S.timeBuf.length) {
      const avg = {}, sens = {};
      for (const ch of S.channels) {
        const b = S.dataBuf[ch] || [];
        avg[ch] = b.length ? b[b.length - 1] : NaN;
        const sb = (S.sensRatio === "R/R0" ? S.sensBuf[ch] : S.sensBufInv[ch]) || [];
        sens[ch] = sb.length ? sb[sb.length - 1] : NaN;
      }
      updateLiveUI(avg, sens,
        S.tempBuf.length ? S.tempBuf[S.tempBuf.length - 1] : 0,
        S.humdBuf.length ? S.humdBuf[S.humdBuf.length - 1] : 0,
        S.timeBuf[S.timeBuf.length - 1]);
      if (!S.connected) markChannelGridDisconnected();
    } else if (typeof mainChart !== "undefined" && mainChart) mainChart.redraw();
  } else {
    $("chGrid").innerHTML = "";
    $("chPageLabel").textContent = "";
    $("modTemp").textContent = "--";
    $("modHumd").textContent = "--";
    for (const k of ["SA", "HA", "SB", "HB"]) { const el = $(`volt${k}`); if (el) el.textContent = "—"; }
    $("chartInfo").textContent = "等待資料…";
    if (typeof mainChart !== "undefined" && mainChart) mainChart.redraw();
    renderChartLegend();
  }
  updateWorkflowUI();
}
function markChannelGridDisconnected() {
  document.querySelectorAll("#chGrid .ch-card .ch-val").forEach((el) => { el.textContent = "—"; });
}

/* ---- 裝置設定持久化（規格 §11） ---- */
function cfgFromDevice(dev) {
  const st = D(dev);
  const hidden = dev === loadedDevice && typeof mainChart !== "undefined" && mainChart
    ? [...mainChart.hidden] : [...(dev.state._chart ? dev.state._chart.hidden : [])];
  return {
    id: dev.id, name: dev.name, nameCustom: dev.nameCustom,
    labels: { ...st.sensorTags }, rl: st.rl,
    rairMode: st.sensRatio === "R0/R" ? "R0_R" : "R_R0",
    hiddenChannels: hidden, adc: [...st.adc], mode: st.mode,
  };
}
function saveDevicesConfig() {
  if (!devices.length) return;
  try {
    localStorage.setItem("omx.devices", JSON.stringify(sortedDevices().map(cfgFromDevice)));
    localStorage.setItem("omx.nextDeviceId", JSON.stringify(idAlloc.peek()));
  } catch {}
}
function initDevices() {
  let stored = null, storedNext = null;
  try { stored = JSON.parse(localStorage.getItem("omx.devices") || "null"); } catch {}
  try { storedNext = JSON.parse(localStorage.getItem("omx.nextDeviceId") || "null"); } catch {}
  const { devices: cfgs, nextId } = OMXMulti.migrateDevicesConfig(stored, storedNext, store.load());
  idAlloc = new OMXMulti.IdAllocator(nextId);
  devices = cfgs.map(makeDevice);
  activeDevice = devices[0];
  loadedDevice = devices[0];
  // 板1 設定套入 S（舊單台設定已由 loadSettings 套入，遷移結果一致；
  // 已有 omx.devices 時以其為準）
  const st = devices[0].state;
  S.sensorTags = st.sensorTags; S.rl = st.rl; S.adc = st.adc;
  S.mode = st.mode; S.sensRatio = st.sensRatio;
  if (typeof mainChart !== "undefined" && mainChart) {
    mainChart.hidden = new Set(st._chart.hidden);
    mainChart.gapSec = S.interval * 3 + 2;
  }
  if (!S.startTime) S.startTime = performance.now();
  snapshotLoaded();
  renderTabs();
  saveDevicesConfig(); // 遷移結果落盤
}

/* ---- 裝置列分頁 ---- */
let tabPressTimers = new Set(); // 長按計時器：重建 DOM 前全清，免舊按鈕計時器對已移除板跳選單
function renderTabs() {
  for (const t of tabPressTimers) clearTimeout(t);
  tabPressTimers.clear();
  const bar = $("deviceTabs");
  if (!bar) return;
  bar.innerHTML = "";
  for (const dev of sortedDevices()) {
    const st = D(dev);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "device-tab" + (dev === activeDevice ? " on" : "");
    btn.dataset.deviceId = String(dev.id);
    const dotCls = st.connected ? "ok" : (st.reconnecting || dev.connecting ? "warn" : "");
    const chN = st.channels.length || 16;
    btn.innerHTML = `<span class="device-dot ${dotCls}"></span>` +
      `<span class="device-name"></span><span class="device-meta">${chN}ch</span>` +
      (dev.rairStale ? `<span class="device-rair">Rair!</span>` : "");
    btn.querySelector(".device-name").textContent = displayName(dev);
    btn.title = `${displayName(dev)}${dev.comName && displayName(dev) !== dev.comName ? ` (${dev.comName})` : ""} · ${st.connected ? "已連線" : (st.reconnecting || dev.connecting ? "重連中…" : "未連線")}（右鍵：連線設定）`;
    btn.onclick = () => switchDevice(dev);
    btn.ondblclick = (e) => { e.preventDefault(); renameDevice(dev); };
    btn.oncontextmenu = (e) => { e.preventDefault(); showDeviceMenu(dev, e.clientX, e.clientY); };
    let pressTimer = null;
    const clearPress = () => {
      if (pressTimer) { clearTimeout(pressTimer); tabPressTimers.delete(pressTimer); pressTimer = null; }
    };
    btn.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      clearPress();
      pressTimer = setTimeout(() => {
        tabPressTimers.delete(pressTimer); pressTimer = null;
        showDeviceMenu(dev, e.clientX, e.clientY);
      }, 600);
      tabPressTimers.add(pressTimer);
    });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) {
      btn.addEventListener(ev, clearPress);
    }
    bar.appendChild(btn);
  }
  const add = document.createElement("button");
  add.type = "button";
  add.className = "device-tab device-add";
  add.textContent = "＋";
  add.title = "新增裝置";
  add.onclick = () => addDeviceFlow();
  bar.appendChild(add);
}
function renameDevice(dev) {
  const name = prompt("板名", displayName(dev));
  if (name === null) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  if (dev.comName && trimmed === dev.comName) {
    /* 改回 COM 號＝取消自訂名，之後跟隨實際 COM 號顯示 */
    dev.nameCustom = false;
    dev.name = `板${dev.id}`;
  } else {
    dev.name = trimmed;
    dev.nameCustom = true;
  }
  saveDevicesConfig();
  renderTabs();
}
function closeDeviceMenu() {
  const m = $("deviceMenu");
  if (m) { m.hidden = true; m.innerHTML = ""; }
}
function showDeviceMenu(dev, x, y) {
  const m = $("deviceMenu");
  if (!m) return;
  m.innerHTML = "";
  const st = D(dev);
  const item = (label, fn, keepOpen = false) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label;
    b.onclick = keepOpen
      ? (e) => { e.stopPropagation(); fn(b); }
      : () => { closeDeviceMenu(); fn(); };
    m.appendChild(b);
    return b;
  };
  const head = (label) => {
    const d = document.createElement("div");
    d.className = "device-menu-head"; d.textContent = label;
    m.appendChild(d);
  };
  const status = st.connected ? "已連線" : (st.reconnecting || dev.connecting ? "重連中…" : "未連線");
  head(`${displayName(dev)} · ${status}`);
  if (!st.connected && !st.reconnecting && !dev.connecting) {
    item($("btnConnect").textContent || "連接 COM", () => {
      if (switchDevice(dev)) connectSerial();
    });
  }
  if (st.connected || st.reconnecting) {
    item("斷開連線", () => disconnectSerial(dev));
    item("斷開並換裝置", async () => { await disconnectSerial(dev); await forgetDevice(dev); });
  }
  const isScpi = S.instrument !== "esp32";
  const gpib = isScpi && $("connModeSel").value === "gpib";
  if (!gpib) {
    head("鮑率");
    const baudBtns = [];
    for (const b of BAUDS[S.instrument]) {
      baudBtns.push([b, item(`${$("baudSel").value === b ? "✓ " : "　"}${b}`, () => {
        $("baudSel").value = b; saveSettings();
        for (const [v, btn] of baudBtns) btn.textContent = `${v === b ? "✓ " : "　"}${v}`;
        log(`鮑率設為 ${b}（下次連接生效）。`);
      }, true)]);
    }
  }
  head("平均秒數");
  {
    const row = document.createElement("div");
    row.className = "device-menu-avg";
    const applyAvg = (v) => {
      S.interval = Math.max(1, Math.min(3600, Math.round(v) || 1));
      $("intervalInput").value = S.interval;
      if (typeof mainChart !== "undefined" && mainChart) mainChart.gapSec = S.interval * 3 + 2;
      saveSettings();
      renderAvg();
    };
    const renderAvg = () => {
      row.innerHTML = "";
      for (const p of [1, 2, 5, 10]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "avg-preset" + (S.interval === p ? " on" : "");
        b.textContent = `${S.interval === p ? "✓ " : ""}${p} 秒`;
        b.onclick = () => applyAvg(p);
        row.appendChild(b);
      }
      const step = document.createElement("div");
      step.className = "avg-step";
      const minus = document.createElement("button");
      minus.type = "button"; minus.textContent = "−"; minus.title = "減少 1 秒";
      minus.onclick = () => applyAvg(S.interval - 1);
      const val = document.createElement("span");
      val.className = "avg-val"; val.textContent = `${S.interval} 秒`;
      const plus = document.createElement("button");
      plus.type = "button"; plus.textContent = "＋"; plus.title = "增加 1 秒";
      plus.onclick = () => applyAvg(S.interval + 1);
      step.append(minus, val, plus);
      row.appendChild(step);
    };
    renderAvg();
    row.addEventListener("click", (e) => e.stopPropagation());
    m.appendChild(row);
  }
  head("儀器");
  for (const [mode, label] of [["esp32", "ESP32"], ["keithley", "Keithley 2400"], ["agilent", "Agilent 34401A"]]) {
    item(`${S.instrument === mode ? "✓ " : "　"}${label}`, () => {
      $("instSel").value = mode; setInstrument(mode);
      showDeviceMenu(dev, m.offsetLeft, m.offsetTop);
    }, true);
  }
  if (isScpi) {
    head("連接方式");
    for (const [mode, label] of [["serial", "RS-232 直連"], ["gpib", "GPIB 橋接"]]) {
      item(`${$("connModeSel").value === mode ? "✓ " : "　"}${label}`, () => {
        $("connModeSel").value = mode; updateConnModeUI(); saveSettings();
        showDeviceMenu(dev, m.offsetLeft, m.offsetTop);
      }, true);
    }
    if (gpib) {
      item(`GPIB 位址：${$("gpibAddr").value}…`, () => {
        const v = prompt("GPIB 位址", $("gpibAddr").value);
        if (v === null || !v.trim()) return;
        $("gpibAddr").value = v.trim(); saveSettings();
      });
      item("啟動橋接", () => $("btnGpibLaunch").click());
    }
  }
  head("裝置");
  item("改名", () => renameDevice(dev));
  for (const other of sortedDevices()) {
    if (other !== dev) item(`與${displayName(other)}對調板號`, () => swapDeviceIds(dev, other));
  }
  item("移除此板", () => removeDevice(dev));
  m.hidden = false;
  m.style.left = `${Math.max(4, Math.min(x, window.innerWidth - m.offsetWidth - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, window.innerHeight - m.offsetHeight - 4))}px`;
}
/* 對調板號：只交換 id／板名／設定（標籤、RL、ADC、R/R0），連線與
 * 已收數據留在原物理板；之後把新設定送回該板。紀錄中或已有合併列
 * 時禁止，避免合併 CSV 前綴中途換義。 */
async function swapDeviceIds(a, b) {
  if (S.recording || S.mergedSegFileHandle ||
      allDevicesForExport().some((d) => D(d).segFileHandle || D(d).prevDownloadRows.length)) {
    log("紀錄中或已有分段檔輸出，無法對調板號；請先結束紀錄並存檔後重開場次。");
    return;
  }
  /* mergedSeg／mergedRec 兩邊都換成功才換 devices 的 id；任一邊回
   * false（兩板都在版面內但欄數不同）就回滾另一邊、整體放棄，
   * 不留合併檔與分頁 id 不一致。只有一板有資料時 core 會改名該區塊。 */
  const segOk = mergedSeg.swapDeviceIds(a.id, b.id);
  const recOk = mergedRec ? mergedRec.swapDeviceIds(a.id, b.id) : true;
  const respOk = respRecorders().map((r) => r.swapDeviceIds(a.id, b.id));
  if (!segOk || !recOk || respOk.includes(false)) {
    if (segOk) mergedSeg.swapDeviceIds(a.id, b.id); // 對調是自逆操作，回滾
    if (recOk && mergedRec) mergedRec.swapDeviceIds(a.id, b.id);
    respRecorders().forEach((r, i) => { if (respOk[i]) r.swapDeviceIds(a.id, b.id); });
    log("兩板通道數不同，無法對調板號。");
    return;
  }
  snapshotLoaded();
  const cfgA = cfgFromDevice(a), cfgB = cfgFromDevice(b);
  const applyCfg = (dev, cfg) => {
    dev.id = cfg.id; dev.name = cfg.name; dev.nameCustom = cfg.nameCustom === true;
    /* comName 不交換：COM 號屬於實體板，不屬於板號/設定 */
    const st = dev.state;
    st.sensorTags = { ...cfg.labels }; st.rl = cfg.rl; st.adc = normalizeAdc(cfg.adc);
    st.sensRatio = cfg.rairMode === "R0_R" ? "R0/R" : "R/R0"; st.mode = cfg.mode;
    st.rlSent = null;
    if (st._chart) st._chart.hidden = new Set(cfg.hiddenChannels || []);
  };
  applyCfg(a, cfgB); applyCfg(b, cfgA);
  if (loadedDevice === a || loadedDevice === b) restoreDevice(loadedDevice);
  mergedSeg.updateLabels(a.id, sensorTags(a));
  mergedSeg.updateLabels(b.id, sensorTags(b));
  if (mergedRec) {
    mergedRec.updateLabels(a.id, sensorTags(a));
    mergedRec.updateLabels(b.id, sensorTags(b));
  }
  for (const r of respRecorders()) {
    r.updateLabels(a.id, sensorTags(a));
    r.updateLabels(b.id, sensorTags(b));
  }
  saveDevicesConfig();
  syncDeviceUI(); renderTabs();
  for (const dev of [a, b]) {
    if (!D(dev).connected) continue;
    try { await sendRl(D(dev).rl, dev); D(dev).rlSent = D(dev).rl; } catch {}
    if (D(dev).calDone.length) { try { await sendAdcValues(D(dev).adc, dev); } catch {} }
  }
  log(`${displayName(a)} 與 ${displayName(b)} 已對調板號與設定。`);
}
async function removeDevice(dev) {
  if (!devices.includes(dev)) return;
  if (S.recording && !confirm(`紀錄中移除${displayName(dev)}？已記數據保留在合併檔，後續欄位留空。`)) return;
  /* 移除 loaded 板前先 snapshot：活狀態只在 S 裡，不存就跟著
   * restore 下一板被覆蓋，archived 的 dev.state 會是舊的。 */
  if (loadedDevice === dev) snapshotLoaded();
  await disconnectSerial(dev);
  markGap(dev, true);
  /* await 期間使用者可能切走又切回、或 disconnect 改了狀態：
   * 仍 loaded 就再 snapshot 一次拿最終狀態；已切走則 switchDevice
   * 已 snapshot，D(dev) 即 dev.state。 */
  if (loadedDevice === dev) snapshotLoaded();
  const st = D(dev);
  /* 只在有錄製數據（或錄製中）時保留整份裝置到存檔；純監看的
   * csvRows 不長期保留，避免 archivedDevices 堆積整份裝置狀態。 */
  if (st.recResRows.length || st.prevDownloadRows.length || (S.recording && st.hasData)) {
    archivedDevices.push(dev); // 存檔時仍輸出該板原始 CSV
  }
  devices = devices.filter((d) => d !== dev);
  if (!devices.length) {
    const nd = makeDevice({ id: idAlloc.allocate(), name: undefined });
    nd.name = `板${nd.id}`;
    devices = [nd];
  }
  /* await 後重讀目前 active/loaded，不用 await 前的 wasActive：
   * 使用者已切到別板就留在那板，不強拉回第一台、也不覆蓋它
   * 未 snapshot 的活狀態。只有 active/loaded 被移除才需要 restore。 */
  if (!devices.includes(activeDevice) || !devices.includes(loadedDevice)) {
    if (loadedDevice && devices.includes(loadedDevice)) snapshotLoaded();
    activeDevice = devices.includes(activeDevice) ? activeDevice : sortedDevices()[0];
    restoreDevice(activeDevice);
    syncDeviceUI();
  }
  saveDevicesConfig();
  renderTabs();
  log(`${displayName(dev)} 已移除（編號不重用）。`);
}
/* ---- 桌面版 COM 號對照（Tauri 原生列舉 × Web Serial VID/PID） ----
 * 傳輸維持 Web Serial；原生端只列舉埠名＋VID/PID（list_serial_ports）。
 * 對照邏輯在 multi-core.matchComPort（已占用排除＋列舉順序＋保留舊號）。
 * 序列化執行：兩板同時連線時後者等前者配完號再對照，不搶同一 COM。
 * 非 Tauri 環境（一般瀏覽器/測試未 stub）直接略過，維持板N 顯示。 */
let comNameChain = Promise.resolve();
function refreshComName(dev) {
  comNameChain = comNameChain.then(() => refreshComNameInner(dev)).catch(() => {});
  return comNameChain;
}
async function refreshComNameInner(dev) {
  const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
  if (!invoke || !dev || !devices.includes(dev)) return;
  const port = D(dev).port;
  if (!port || typeof port.getInfo !== "function") return;
  let info = null;
  try { info = port.getInfo(); } catch { return; }
  let enumerated = null;
  try { enumerated = await invoke("list_serial_ports"); } catch { return; }
  /* await 期間該板被移除或已換 port（斷開重連）：不把舊結果套上去 */
  if (!devices.includes(dev) || D(dev).port !== port) return;
  const claimed = devices.filter((d) => d !== dev && d.comName).map((d) => d.comName);
  const r = OMXMulti.matchComPort(info, enumerated, claimed, dev.comName);
  if (r.name) {
    if (dev.comName !== r.name) {
      dev.comName = r.name;
      logDev(dev, `COM 對照：${r.name}` + (r.ambiguous
        ? "（同 VID/PID 多板，依列舉順序對照；如與實際不符，雙擊分頁可改名）" : ""));
    }
  } else if (dev.comName &&
      !(Array.isArray(enumerated) && enumerated.some((p) => p && p.name === dev.comName))) {
    dev.comName = null; // 先前 COM 已不在列舉中（拔除/換埠）：退回板N
  }
  renderTabs();
}

let addDeviceBusy = false; // 防重入：連點＋不得開兩個流程搶同一 provisional id
async function addDeviceFlow() {
  if (addDeviceBusy) return;
  if (S.instrument !== "esp32") { log("多裝置分頁僅供 ESP32 模式。"); return; }
  if (!("serial" in navigator)) { log("此瀏覽器不支援 Web Serial，請改用 Chrome / Edge。"); return; }
  addDeviceBusy = true;
  const prev = activeDevice;
  const provisionalId = idAlloc.peek();
  const dev = makeDevice({ id: provisionalId, name: `板${provisionalId}` });
  let port = null, portClaimed = false; // portClaimed＝claim 是本流程加的，失敗才可釋放/關埠
  try {
    devices.push(dev);
    switchDevice(dev);
    dev.connecting = true; renderTabs();
    port = await navigator.serial.requestPort();
    if (claimedPorts.has(port) || devices.some((d) => d !== dev && D(d).port === port)) {
      throw new Error("此 COM 已被其他分頁使用");
    }
    const baudRate = parseInt($("baudSel").value, 10);
    claimedPorts.add(port); portClaimed = true;
    try { await port.open({ baudRate }); }
    catch (e) { claimedPorts.delete(port); portClaimed = false; throw e; }
    if (!devices.includes(dev)) { // 選埠期間被移除：放埠走人，不復活該板
      claimedPorts.delete(port); portClaimed = false;
      try { await port.close(); } catch {}
      dev.connecting = false; renderTabs();
      log("新增裝置已取消（分頁已移除）。");
      return;
    }
    /* provisional id 可能在 await 期間被 addSimDevice／移除後新建板
     * allocate 走：撞號就改領新號（此板尚無數據、未進合併版面，改號安全），
     * 沒撞號才消耗 provisional 號。開埠成功才耗號；取消授權不耗號。 */
    if (devices.some((d) => d !== dev && d.id === dev.id)) {
      const oldId = dev.id;
      dev.id = idAlloc.allocate();
      if (dev.name === `板${oldId}`) dev.name = `板${dev.id}`;
    } else {
      idAlloc.allocate();
    }
    saveDevicesConfig();
    await esp32Setup(dev, port, baudRate);
    dev.connecting = false;
    if (!devices.includes(dev)) { // setup 期間被移除：斷開收尾，不留孤兒連線
      await disconnectSerial(dev);
      renderTabs();
      return;
    }
    renderTabs();
  } catch (e) {
    dev.connecting = false;
    /* esp32Setup 等步驟失敗：釋放 claim 並關埠，不鎖死該 COM。
     * 只清本流程 claim 的埠（「已被其他分頁使用」的埠不碰）。 */
    if (portClaimed && port) {
      claimedPorts.delete(port); portClaimed = false;
      const st = D(dev);
      st.keepReading = false; st.readGen++; // 先作廢可能已啟動的 readLoop
      try { if (st.reader) await st.reader.cancel(); } catch {}
      try { if (st.writer) st.writer.releaseLock(); } catch {}
      try { await port.close(); } catch {}
      st.reader = null; st.writer = null;
      if (st.port === port) st.port = null;
      st.connected = false;
    }
    devices = devices.filter((d) => d !== dev);
    if (!devices.length) { // prev 也在期間被移除：補一台空板，不留孤兒 active/loaded
      const nd = makeDevice({ id: idAlloc.allocate(), name: undefined });
      nd.name = `板${nd.id}`;
      devices = [nd];
    }
    /* 只有 active/loaded 指向已移除的板才 restore：先 snapshotLoaded
     * 保存目前載入板的活狀態再 restore，目標 prev 還在就回 prev，
     * prev 已被移除改回現存第一台。使用者已切到別板則不打擾。 */
    if (!devices.includes(activeDevice) || !devices.includes(loadedDevice)) {
      snapshotLoaded();
      const target = (prev && devices.includes(prev)) ? prev : sortedDevices()[0];
      activeDevice = target;
      restoreDevice(target);
      syncDeviceUI();
    }
    renderTabs();
    if (e.name !== "NotFoundError") log(`新增裝置失敗：${e.message}`);
  } finally {
    addDeviceBusy = false;
  }
}

/* ---- gap／合併 CSV 餵入 ---- */
function markGap(dev, gap) {
  dev.gap = !!gap;
  mergedSeg.setGap(dev.id, gap);
  if (mergedRec) mergedRec.setGap(dev.id, gap);
  for (const r of respRecorders()) r.setGap(dev.id, gap);
}
function ensureMergedDevice(dev) {
  const st = D(dev);
  if (!st.hasData || !st.channels.length) return;
  const meta = { id: dev.id, channels: st.channels, labels: sensorTags(dev) };
  mergedSeg.addDevice(meta);
  if (mergedRec) mergedRec.addDevice(meta);
  for (const r of respRecorders()) r.addDevice(meta);
}
function mergedPush(dev, row, timerOrConc, dateTime, sens, sensInv, hasSample) {
  ensureMergedDevice(dev);
  const st = D(dev);
  const values = {};
  st.channels.forEach((ch, i) => { values[ch] = row[1 + i]; });
  const sample = {
    values,
    temp: row[1 + st.channels.length],
    humd: row[2 + st.channels.length],
  };
  mergedSeg.measureGas = S.measureGas;
  mergedSeg.push(dev.id, row[0], sample, timerOrConc, dateTime);
  if (S.recording && mergedRec) {
    mergedRec.measureGas = S.measureGas;
    mergedRec.push(dev.id, row[0], sample, timerOrConc, dateTime);
  }
  if (S.recording && sens && (mergedResp || mergedRespInv)) {
    const mkSample = (vals) => {
      const values = {};
      st.channels.forEach((ch) => {
        values[ch] = hasSample && hasSample[ch] ? vals[ch].toFixed(4) : "";
      });
      return { values, temp: sample.temp, humd: sample.humd };
    };
    if (mergedResp) {
      mergedResp.measureGas = S.measureGas;
      mergedResp.push(dev.id, row[0], mkSample(sens), timerOrConc, dateTime);
    }
    if (mergedRespInv) {
      mergedRespInv.measureGas = S.measureGas;
      mergedRespInv.push(dev.id, row[0], mkSample(sensInv), timerOrConc, dateTime);
    }
  }
  dev.gap = false;
}
function startMergedRec() {
  mergedRec = new OMXMulti.MergedRecorder({ measureGas: S.measureGas });
  mergedResp = new OMXMulti.MergedRecorder({ measureGas: S.measureGas });
  mergedRespInv = new OMXMulti.MergedRecorder({ measureGas: S.measureGas });
  for (const dev of devices) {
    const st = D(dev);
    if (!st.hasData || !st.channels.length) continue;
    mergedRec.addDevice({ id: dev.id, channels: st.channels, labels: sensorTags(dev) });
    mergedResp.addDevice({ id: dev.id, channels: st.channels, labels: sensorTags(dev) });
    mergedRespInv.addDevice({ id: dev.id, channels: st.channels, labels: sensorTags(dev) });
    if (st.connected && !dev.gap) { // gap 中不 seed：不跨 gap forward-fill 舊值
      const lastRow = st.csvRows.length ? st.csvRows[st.csvRows.length - 1] : null;
      if (lastRow) {
        const values = {};
        st.channels.forEach((ch, i) => { values[ch] = lastRow[1 + i]; });
        mergedRec.seed(dev.id, {
          values,
          temp: lastRow[1 + st.channels.length],
          humd: lastRow[2 + st.channels.length],
        });
        const seedResp = (buf) => {
          const v = {};
          st.channels.forEach((ch) => {
            const b = buf[ch];
            v[ch] = b && b.length ? b[b.length - 1].toFixed(4) : "";
          });
          return { values: v,
            temp: lastRow[1 + st.channels.length],
            humd: lastRow[2 + st.channels.length] };
        };
        mergedResp.seed(dev.id, seedResp(st.sensBuf));
        mergedRespInv.seed(dev.id, seedResp(st.sensBufInv));
      }
    }
  }
}
function setRairLoaded() {
  if (!S.hasData || !S.timeBuf.length) return false;
  for (const ch of S.channels) {
    const b = S.dataBuf[ch];
    if (b && b.length) S.r0[ch] = b[b.length - 1];
  }
  S.hasR0 = true;
  return true;
}
/* 量測模式背景結束：逐板各自設置 Rair；斷線板跳過並標 Rair!（規格 §8）。 */
function setRairAll() {
  for (const dev of devices) {
    const st = D(dev);
    if (st.connected && st.hasData && st.timeBuf.length) {
      withDevice(dev, () => setRairLoaded());
      dev.rairStale = false;
      logDev(dev, "Rair 已自動設置（背景結束）。");
    } else {
      dev.rairStale = true;
      logDev(dev, "未連線或尚無資料，跳過 Rair 自動設置（分頁標 Rair!）。");
    }
  }
  renderTabs();
}
function captureR0All() {
  for (const dev of devices) {
    const st = D(dev);
    if (st.connected && st.hasData) {
      withDevice(dev, () => captureR0FromHistory());
      dev.rairStale = false;
    } else dev.rairStale = true;
  }
  renderTabs();
}

/* ---- 供模擬面板／主控台檢查的 API（sim.js 專用） ---- */
async function addSimDevice() {
  // connecting 的板是 addDeviceFlow 的 provisional 板，不可搶來當模擬板
  let dev = devices.find((d) => !d.sim && !d.connecting && !D(d).connected && !D(d).hasData && !D(d).port);
  if (!dev) {
    const id = idAlloc.allocate();
    dev = makeDevice({ id, name: `板${id}` });
    devices.push(dev);
    saveDevicesConfig();
  }
  dev.sim = true;
  dev.simLog = [];
  const st = D(dev);
  st.writer = {
    write: async (bytes) => { dev.simLog.push(new TextDecoder().decode(bytes)); },
    releaseLock() {},
  };
  st.port = {
    getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }),
    close: async () => {}, forget: async () => {},
  };
  await resetSession(dev);
  // resetSession 清掉 writer/port 欄位以外的狀態；mock 連線重新掛上
  const st2 = D(dev);
  st2.writer = {
    write: async (bytes) => { dev.simLog.push(new TextDecoder().decode(bytes)); },
    releaseLock() {},
  };
  st2.port = {
    getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }),
    close: async () => {}, forget: async () => {},
  };
  st2.connected = true;
  st2.keepReading = false;
  refreshComName(dev); // 模擬板亦走 COM 對照（測試 stub Tauri 列舉時生效）
  markGap(dev, true);
  renderTabs(); updateConnUI();
  return dev.id;
}
function exportCsvTexts() {
  const all = allDevicesForExport();
  const multi = all.length > 1 || mergedSeg.deviceCount() > 1;
  const st = stamp();
  const files = [];
  const anyRec = all.some((d) => D(d).recResRows.length);
  for (const dev of all) {
    const rows = anyRec ? D(dev).recResRows : D(dev).csvRows;
    if (!rows.length) continue;
    files.push({
      name: `gas_resistance_${st}${OMXMulti.boardSuffix(multi, dev.id)}.csv`,
      text: buildCSVText(rows, dev),
    });
  }
  const merged = anyRec && mergedRec ? mergedRec : mergedSeg;
  if (merged.deviceCount() > 1 && merged.rows.length) {
    files.push({ name: `gas_resistance_${st}_merged.csv`, text: merged.buildText(merged.rows) });
  }
  return files;
}
window.__omxMulti = {
  listDevices: () => sortedDevices().map((d) => ({
    id: d.id, name: d.name, displayName: displayName(d), comName: d.comName,
    connected: D(d).connected, hasData: D(d).hasData,
    channels: [...D(d).channels], gap: d.gap, rairStale: d.rairStale, sim: d.sim,
    simLog: [...d.simLog],
  })),
  switchTo: (id) => { const d = deviceById(id); return d ? switchDevice(d) : false; },
  addSimDevice,
  injectLine: (id, line) => {
    const dev = deviceById(id);
    if (!dev) return false;
    withDevice(dev, () => handleLine(line));
    return true;
  },
  setSimConnected: (id, on) => {
    const dev = deviceById(id);
    if (!dev) return false;
    D(dev).connected = !!on;
    markGap(dev, !on);
    renderTabs(); updateConnUI();
    if (dev === activeDevice && !on) markChannelGridDisconnected();
    return true;
  },
  markGap: (id, gap) => {
    const dev = deviceById(id);
    if (!dev) return false;
    markGap(dev, gap);
    return true;
  },
  exportCsvTexts,
};


// M4：連接後無有效資料行的看門狗逾時（毫秒）；模擬面板可引用此常數。
const NO_DATA_TIMEOUT_MS = 10000;

// M5：常見 ESP32 USB 轉串列晶片的 VID/PID（port.getInfo() 回傳值）
const ESP32_USB_IDS = [
  { usbVendorId: 0x10C4, usbProductId: 0xEA60 }, // CP210x
  { usbVendorId: 0x1A86, usbProductId: 0x7523 }, // CH340
  { usbVendorId: 0x0403, usbProductId: 0x6001 }, // FTDI
];
function isEsp32SerialPort(port) {
  let info = null;
  try { info = port.getInfo(); } catch { return false; }
  if (!info) return false;
  return ESP32_USB_IDS.some((id) =>
    info.usbVendorId === id.usbVendorId && info.usbProductId === id.usbProductId);
}

// M2：連線期間請求螢幕 Wake Lock，避免背景分頁休眠／系統睡眠中斷量測。
// 不支援的瀏覽器直接略過；請求失敗（如剛切走分頁）也屬正常，不報錯。
async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try { S.wakeLock = await navigator.wakeLock.request("screen"); }
  catch { /* 拿不到鎖屬正常（如分頁剛被隱藏），不斷線 */ }
}
function releaseWakeLock() {
  if (typeof devices !== "undefined" && devices.length && anyConnected()) return; // 還有板連著就不放
  if (!S.wakeLock) return;
  const wl = S.wakeLock; S.wakeLock = null;
  try {
    const p = wl.release();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {}
}

// M4：清除無資料看門狗（連線結束、重設場次、收到第一筆有效資料時呼叫）
function clearNoDataTimer(dev) {
  const st = dev ? D(dev) : S;
  if (st.noDataTimer) { clearTimeout(st.noDataTimer); st.noDataTimer = null; }
}

/* ---------------- 圖表 ---------------- */
let mainChart;
function initCharts() {
  mainChart = new LineChart($("mainChart"), { windowSec: 600 });
}

/* ---------------- 序列埠 ---------------- */
// 取得已開啟的 port：重用上次的 → 已配對的 → 選擇器
// M5：已授權的埠先依 USB VID/PID 篩出 ESP32 常見轉接器（CP210x / CH340 / FTDI）
// 依序嘗試；沒有任何埠符合時退回舊行為（依序試已授權的埠）。
async function acquirePort(dev, baudRate) {
  const st = D(dev);
  if (st.port) {
    try { claimedPorts.add(st.port); await st.port.open({ baudRate }); return st.port; }
    catch { claimedPorts.delete(st.port); st.port = null; } // 裝置可能已拔除
  }
  const ports = await navigator.serial.getPorts();
  // 不搶其他分頁已開啟/開啟中的 port
  const free = ports.filter((port) => !claimedPorts.has(port) &&
    !devices.some((d) => d !== dev && D(d).port === port));
  const espPorts = free.filter(isEsp32SerialPort);
  const candidates = espPorts.length ? espPorts : free;
  for (const port of candidates) {
    claimedPorts.add(port); // await 前先佔，避免另一板同時搶同一 port
    try { await port.open({ baudRate }); st.port = port; return port; }
    catch { claimedPorts.delete(port); /* 這個埠開不了就試下一個 */ }
  }
  const port = await navigator.serial.requestPort(); // 使用者取消會丟 NotFoundError
  if (claimedPorts.has(port) || devices.some((d) => d !== dev && D(d).port === port)) {
    throw new Error("此 COM 已被其他分頁使用");
  }
  claimedPorts.add(port);
  try { await port.open({ baudRate }); }
  catch (e) { claimedPorts.delete(port); throw e; }
  st.port = port;
  return port;
}

async function esp32Setup(dev, port, baudRate) {
  try {
    const st = D(dev);
    st.port = port;
    st.writer = port.writable.getWriter();
    await resetSession(dev);
    const st2 = D(dev);
    st2.port = port;
    st2.writer = st2.writer || port.writable.getWriter();
    st2.connected = true;
    st2.keepReading = true;
    markGap(dev, true); // 第一筆資料到達前合併檔留空
    updateConnUI(); renderTabs();
    logDev(dev, `已連接 COM（${baudRate} baud），等待硬體資料以進行通道自適應偵測…`);
    // M4：無資料看門狗——10 秒內沒收到有效資料行就提示檢查鮑率／COM 埠／供電，不自動斷線
    clearNoDataTimer(dev);
    st2.noDataTimer = setTimeout(() => {
      D(dev).noDataTimer = null;
      if (D(dev).connected && !D(dev).hasData) {
        logDev(dev, "仍未收到硬體資料：請檢查鮑率是否為 115200、是否選到正確的 COM 埠，以及 ESP32 是否已上電並持續傳送資料。");
      }
    }, NO_DATA_TIMEOUT_MS);
    requestWakeLock(); // M2：連線期間請求螢幕 Wake Lock
    readLoop(dev);
    refreshComName(dev); // 桌面版：分頁標示實際 COM 號（非 Tauri 自動略過）
  } catch (e) {
    /* setup 失敗不鎖死 COM：釋放 claim、解 writer 鎖、關埠後再丟出，
     * 呼叫端（addDeviceFlow／connectSerial）可重試或改選其他埠。 */
    claimedPorts.delete(port);
    const cur = D(dev);
    cur.keepReading = false; cur.readGen++;
    try { if (cur.reader) await cur.reader.cancel(); } catch {}
    try { if (cur.writer) cur.writer.releaseLock(); } catch {}
    try { await port.close(); } catch {}
    cur.reader = null; cur.writer = null;
    if (cur.port === port) cur.port = null;
    cur.connected = false;
    clearNoDataTimer(dev);
    throw e;
  }
}

async function connectSerial() {
  const dev = activeDevice;
  stopAutoReconnect(dev); // 手動連接走新場次流程，不跟自動重連搶埠
  if (S.instrument !== "esp32" && $("connModeSel").value === "gpib") {
    S.kLink = "gpib";
    try { await connectGpib(); }
    catch (e) { log(`連線失敗：${e.message}`); }
    return;
  }
  S.kLink = "serial";
  if (!("serial" in navigator)) {
    log("此瀏覽器不支援 Web Serial，請改用 Chrome / Edge。");
    return;
  }
  const baudRate = parseInt($("baudSel").value, 10);
  try {
    const port = await acquirePort(dev, baudRate);
    if (S.instrument === "keithley") await keithleySetup(port, baudRate);
    else if (S.instrument === "agilent") await agilentSetup(port, baudRate);
    else await esp32Setup(dev, port, baudRate);
  } catch (e) {
    if (e.name !== "NotFoundError") log(`連線失敗：${e.message}`);
  }
}

/* ---------------- 拔線自動重連（僅 ESP32 Web Serial） ----------------
 * 舊版 Python 後端的做法搬到網頁版，但改掉一個關鍵差異：舊程式只重試
 * 原本的 COM 埠號，重插若換了埠號就永遠接不回去。網頁版改為每 3 秒用
 * getPorts() 看目前已授權的埠（重插後出現的是新埠物件），接上就續用
 * 原場次：通道、R0、記錄狀態、資料夾分段檔都不重置，記錄續寫同一檔；
 * ESP32 斷電重啟後校正值會回到韌體預設，所以接回來後把本場次已校好的
 * S.adc 送回裝置。手動按「斷開並換裝置」、切換儀器、手動按連接，都會
 * 停掉自動重連（手動連接走原本的新場次流程）。 */
function stopAutoReconnect(dev) {
  const st = dev ? D(dev) : S;
  st.reconnecting = false;
  if (st.reconnectTimer) { clearTimeout(st.reconnectTimer); st.reconnectTimer = null; }
  if (st.reconnectVerifyTimer) { clearTimeout(st.reconnectVerifyTimer); st.reconnectVerifyTimer = null; }
  st.awaitingReconnectVerify = false;
  if (dev) renderTabs();
}
// M5：未確認埠收到有效的 ESP32 行（資料行或 SELECT MOD）時才宣告重連成功，
// 並補送本場次校正值；在此之前不算連線成功、不送 y… ADC 指令。
// dev 捕捉目標板：await 後重讀 D(dev)，校正/RL 只送該板。
async function confirmReconnectVerified(dev) {
  dev = dev || loadedDevice;
  const st = D(dev);
  if (!st.awaitingReconnectVerify) return;
  st.awaitingReconnectVerify = false;
  if (st.reconnectVerifyTimer) { clearTimeout(st.reconnectVerifyTimer); st.reconnectVerifyTimer = null; }
  st.connected = true;
  stopAutoReconnect(dev);
  updateConnUI(); renderTabs();
  logDev(dev, "自動重連成功，已驗證 ESP32 資料，恢復數據接收。");
  requestWakeLock();
  refreshComName(dev); // 重插可能換 COM 號，重新對照
  if (D(dev).calDone.length) {
    try { await sendAdcValues(D(dev).adc, dev); logDev(dev, "已將本場次校正值送回裝置。"); }
    catch (e) { logDev(dev, `校正值送回失敗：${e.message}，請手動重跑自動校正。`); }
  }
  try { await sleepMs(150); await sendRl(D(dev).rl, dev); D(dev).rlSent = D(dev).rl; }
  catch (e) { logDev(dev, `RL 送回失敗：${e.message}`); }
}
// M5：驗證逾時——該埠在時限內沒回傳 ESP32 資料，關掉它、換下一個埠重試。
async function failReconnectVerify(dev) {
  dev = dev || loadedDevice;
  const st = D(dev);
  if (!st.awaitingReconnectVerify) return;
  st.awaitingReconnectVerify = false;
  st.reconnectVerifyTimer = null;
  logDev(dev, "自動重連：該 COM 埠未回傳 ESP32 資料（可能不是 ESP32），關閉並換下一個埠重試…");
  st.readGen++; // 作廢驗證中的 readLoop
  st.keepReading = false;
  try { if (st.reader) await st.reader.cancel(); } catch {}
  try { if (st.writer) st.writer.releaseLock(); } catch {}
  try { if (st.port) await st.port.close(); } catch {}
  if (st.port) claimedPorts.delete(st.port);
  st.failedPort = st.port;
  st.reader = null; st.writer = null; st.port = null;
  st.connected = false;
  markGap(dev, true);
  updateConnUI(); renderTabs();
  if (D(dev).reconnecting) D(dev).reconnectTimer = setTimeout(() => tryAutoReconnect(dev), 3000);
}
async function tryAutoReconnect(dev) {
  dev = dev || loadedDevice;
  const st = D(dev);
  if (!st.reconnecting || st.reconnectBusy || st.connected) return;
  st.reconnectBusy = true;
  try {
    const baudRate = parseInt($("baudSel").value, 10);
    const ports = await navigator.serial.getPorts();
    // 只試未被其他板佔用的 port（不搶別板已用 port）；重插新埠排後面先試；
    // ESP32 VID/PID 優先；上次失敗的埠放最後。
    const free = ports.filter((port) => !claimedPorts.has(port) &&
      !devices.some((d) => d !== dev && D(d).port === port));
    const ordered = [...free].reverse();
    ordered.sort((a, b) =>
      ((a === st.failedPort ? 10 : 0) + (isEsp32SerialPort(a) ? 0 : 1)) -
      ((b === st.failedPort ? 10 : 0) + (isEsp32SerialPort(b) ? 0 : 1)));
    for (const port of ordered) {
      claimedPorts.add(port); // await 前佔位，兩板同時重連不搶同一 port
      try {
        await port.open({ baudRate });
        if (!devices.includes(dev)) { // 重連中被移除：關埠放棄，不復活該板
          claimedPorts.delete(port);
          try { await port.close(); } catch {}
          return;
        }
        const cur = D(dev);
        cur.port = port;
        cur.writer = port.writable.getWriter();
        cur.keepReading = true;
        cur.failedPort = null;
        if (isEsp32SerialPort(port)) {
          cur.connected = true;
          stopAutoReconnect(dev);
          updateConnUI(); renderTabs();
          logDev(dev, "自動重連成功，恢復數據接收。");
          requestWakeLock();
          refreshComName(dev); // 重插可能換 COM 號，重新對照
          if (D(dev).calDone.length) {
            try { await sendAdcValues(D(dev).adc, dev); logDev(dev, "已將本場次校正值送回裝置。"); }
            catch (e) { logDev(dev, `校正值送回失敗：${e.message}，請手動重跑自動校正。`); }
          }
          try { await sleepMs(150); await sendRl(D(dev).rl, dev); D(dev).rlSent = D(dev).rl; }
          catch (e) { logDev(dev, `RL 送回失敗：${e.message}`); }
          readLoop(dev);
          return;
        }
        cur.awaitingReconnectVerify = true;
        updateConnUI(); renderTabs();
        logDev(dev, "自動重連：已開啟一個未確認的 COM 埠，等待 ESP32 資料驗證…");
        readLoop(dev);
        D(dev).reconnectVerifyTimer = setTimeout(() => { failReconnectVerify(dev); }, NO_DATA_TIMEOUT_MS);
        return;
      } catch { claimedPorts.delete(port); /* 這個埠開不了就試下一個 */ }
    }
  } catch { /* 下一輪再試 */ }
  finally { D(dev).reconnectBusy = false; }
  if (D(dev).reconnecting) D(dev).reconnectTimer = setTimeout(() => tryAutoReconnect(dev), 3000);
}
async function handleUnexpectedDisconnect(dev) {
  dev = dev || loadedDevice;
  const st = D(dev);
  if (!st.connected || st.reconnecting) return;
  if (S.instrument !== "esp32" || S.kLink === "gpib") { log("裝置已拔除。"); disconnectSerial(dev); return; }
  st.reconnecting = true; // 先佔旗標，避免 disconnect 事件與讀取錯誤兩路重複觸發
  st.readGen++; // 作廢舊 readLoop
  st.keepReading = false;
  markGap(dev, true); // 合併 CSV 該板欄位留空，不跨 gap forward-fill
  const closeTimeout = new Promise(r => setTimeout(r, 2000));
  try { if (st.reader) await Promise.race([st.reader.cancel(), closeTimeout]); } catch {}
  try { if (st.writer) st.writer.releaseLock(); } catch {}
  try { if (st.port) await Promise.race([st.port.close(), closeTimeout]); } catch {}
  if (st.port) claimedPorts.delete(st.port);
  const cur = D(dev);
  cur.failedPort = cur.port;
  cur.reader = null; cur.writer = null; cur.port = null;
  cur.connected = false;
  clearNoDataTimer(dev);
  releaseWakeLock(); // 還有其他板連著時 releaseWakeLock 會保留
  updateConnUI(); renderTabs();
  if (dev === activeDevice) markChannelGridDisconnected();
  logDev(dev, "連線異常，自動重連中（每 3 秒重試；按「斷開並換裝置」可停止）…");
  tryAutoReconnect(dev);
}

async function disconnectSerial(dev) {
  dev = dev || activeDevice;
  const st = D(dev);
  stopAutoReconnect(dev);
  st.keepReading = false;
  clearNoDataTimer(dev);
  markGap(dev, true);
  // M6：斷開前先把未寫出的分段資料寫出（多裝置：各板＋合併同一節奏）
  if ((st.csvRows.length || st.prevDownloadRows.length) && st.hasData) {
    try { await flushSegment(); } catch {}
  }
  if (S.instrument === "agilent") S.a.measuring = false;
  if (S.instrument === "keithley" && D(dev).connected && S.k.outputOn) {
    try {
      await scpiWrite(":OUTP OFF");
      await new Promise((r) => setTimeout(r, 300));
      const stOut = await scpiQuery(":OUTP?", 2000).catch(() => null);
      S.k.outputOn = false;
      if (stOut && stOut.trim() !== "0" && stOut.trim() !== "+0") {
        recordEvent("SAFETY", "OUTPUT OFF 未驗證：" + stOut);
        log("警告：無法確認 Output 已關閉，請檢查儀器面板。");
      } else {
        recordEvent("OUTPUT", "OFF");
      }
    } catch (e) { log("關閉 Output 失敗：" + e.message); }
    S.k.outputOn = false;
  }
  const cur = D(dev);
  try { if (cur.reader) await cur.reader.cancel(); } catch {}
  try { if (cur.writer) { cur.writer.releaseLock(); } } catch {}
  try { if (cur.port) await cur.port.close(); } catch {}
  if (cur.port) claimedPorts.delete(cur.port);
  if (S.kLink === "gpib" && S.ws) {
    try { await gpibRpc({ type: "close" }, 2000); } catch {}
    try { S.ws.close(); } catch {}
    S.ws = null;
  }
  // 保留 port：下次按連接可直接重開，不用再選一次
  cur.reader = null; cur.writer = null;
  cur.connected = false;
  cur.calDone = [];
  releaseWakeLock();
  if (dev === activeDevice) { updateCalIndicators(); markChannelGridDisconnected(); }
  updateConnUI(); renderTabs();
  logDev(dev, "已斷開連線。");
}

async function forgetDevice(dev) {
  dev = dev || activeDevice;
  if (S.kLink === "gpib") { log("GPIB 橋接模式沒有 COM 埠可換。"); return; }
  try {
    const port = D(dev).port;
    if (port) { claimedPorts.delete(port); try { await port.forget(); } catch {} }
  } catch {}
  D(dev).port = null;
  dev.comName = null; // 已忘記裝置，COM 標示一併清除
  renderTabs();
  logDev(dev, "已忘記裝置，下次連接會重新跳出選擇器。");
}

/* ---------------- Keithley GPIB 橋接（NI GPIB-USB-HS 經本機 bridge.py） ----------------
   Web Serial 看不到 NI-VISA 裝置，所以 GPIB 走 WebSocket → 本機 bridge.py → PyVISA。
   SCPI 層（scpiWrite/scpiQuery/kHandleText）不變，只換傳輸通道。 */
const GPIB_WS_URL = "ws://127.0.0.1:8765";
function gpibOnMessage(ev) {
  let msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.rpc != null && S.rpcWait[msg.rpc]) {
    const w = S.rpcWait[msg.rpc]; delete S.rpcWait[msg.rpc];
    if (msg.type === "error") w.reject(new Error(msg.message || "橋接錯誤"));
    else w.resolve(msg);
    return;
  }
  if (msg.type === "data" && typeof msg.line === "string") {
    kHandleText(msg.line + "\n"); // 走既有 SCPI 回應配對
  } else if (msg.type === "error") {
    log("GPIB 橋接錯誤：" + (msg.message || ""));
    recordEvent("ERROR", msg.message || "bridge error");
  }
  // ack 無需處理
}
function gpibRpc(msg, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN) { reject(new Error("GPIB 橋接未連線")); return; }
    const id = ++S.rpcSeq;
    const timer = setTimeout(() => { delete S.rpcWait[id]; reject(new Error("橋接逾時")); }, timeoutMs);
    S.rpcWait[id] = {
      resolve: (m) => { clearTimeout(timer); delete S.rpcWait[id]; resolve(m); },
      reject: (e) => { clearTimeout(timer); delete S.rpcWait[id]; reject(e); },
    };
    S.ws.send(JSON.stringify({ ...msg, rpc: id }));
  });
}
// 兩種傳輸共用的 SCPI 初始化
async function keithleyInitScpi() {
  const idn = await scpiQuery("*IDN?");
  recordEvent("IDN", idn);
  if (!/2400/i.test(idn)) throw new Error("不是 Keithley 2400：" + idn);
  const init = ["*RST", ":OUTP OFF", ":SOUR:FUNC VOLT", ":SOUR:VOLT:MODE FIXED",
    ":SENS:FUNC 'CURR'", `:SENS:CURR:PROT ${S.k.comp}`, ":SENS:CURR:RANG:AUTO ON",
    ":SENS:CURR:NPLC 1", ":FORM:DATA ASC", ":FORM:ELEM VOLT,CURR,STAT", ":SOUR:VOLT 0"];
  for (const c of init) await scpiWrite(c);
  const err = await scpiQuery(":SYST:ERR?");
  if (!/^\s*\+?0[\s,]/.test(err)) throw new Error("儀器設定錯誤：" + err);
  recordEvent("INIT", "SCPI 初始化完成");
}
async function connectGpib() {
  S.kLink = "gpib";
  const isA = S.instrument === "agilent";
  const name = isA ? "Agilent 34401A" : "Keithley 2400";
  const addr = ($("gpibAddr").value || "").trim() || GPIB_DEFAULTS[S.instrument] || "GPIB0::24::INSTR";
  log("連接 GPIB 橋接（" + addr + "）…");
  const ws = new WebSocket(GPIB_WS_URL);
  S.ws = ws;
  try {
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error("連不上橋接程式：請先在本機執行 tools/keithley-gpib-bridge/bridge.py")), 4000);
      ws.onopen = () => { clearTimeout(to); resolve(); };
      ws.onerror = () => { clearTimeout(to); reject(new Error("連不上橋接程式：請先在本機執行 tools/keithley-gpib-bridge/bridge.py")); };
    });
    ws.onmessage = gpibOnMessage;
    ws.onclose = () => {
      S.ws = null;
      if (S.connected && S.kLink === "gpib") { S.connected = false; updateConnUI(); log("GPIB 橋接中斷，已斷開。"); }
    };
    await gpibRpc({ type: "open", resource: addr });
  } catch (e) {
    try { ws.close(); } catch {}
    S.ws = null; S.kLink = "serial";
    throw e;
  }
  if (isA) resetAgilentSession(); else resetKeithleySession();
  S.connected = true;
  S.keepReading = true;
  updateConnUI();
  recordEvent("CONNECT", `${name}（GPIB ${addr}，經本機橋接）`);
  try {
    if (isA) {
      await agilentInitScpi();
      S.a.ready = true;
      log("Agilent 34401A 就緒（GPIB）：按「開始量測」開始記錄。");
    } else {
      await keithleyInitScpi();
      S.k.ready = true;
      log("Keithley 2400 就緒（GPIB）：設定電壓後按「Output ON」開始量測。");
    }
  } catch (e) {
    log(name + "初始化失敗：" + e.message);
    recordEvent("ERROR", e.message);
    await disconnectSerial();
  }
}

/* ---------------- Keithley 2400 SCPI ---------------- */
function scpiWrite(cmd) {
  return writeLine(cmd + "\n");
}
function scpiQuery(cmd, timeoutMs) {
  // GPIB 經 bridge（逾時 5 秒），網頁端要給得比它長，避免遲到回應錯配到下一個查詢
  const limit = timeoutMs || (S.kLink === "gpib" ? 6000 : 3000);
  return new Promise((resolve, reject) => {
    if (S.k.pending) { reject(new Error("SCPI 忙碌中")); return; }
    const pending = {
      resolve: (v) => { clearTimeout(timer); if (S.k.pending === pending) S.k.pending = null; resolve(v); },
      reject: (e) => { clearTimeout(timer); if (S.k.pending === pending) S.k.pending = null; reject(e); },
    };
    const timer = setTimeout(() => {
      if (S.k.pending === pending) {
        S.k.pending = null;
        reject(new Error("SCPI 逾時：" + cmd));
      }
    }, limit);
    S.k.pending = pending;
    writeLine(cmd + "\n").catch(pending.reject);
  });
}
function kHandleText(chunk) {
  S.k.buf += chunk;
  let idx;
  while ((idx = S.k.buf.indexOf("\n")) >= 0) {
    const line = S.k.buf.slice(0, idx).trim();
    S.k.buf = S.k.buf.slice(idx + 1);
    if (!line) continue;
    if (S.k.pending) S.k.pending.resolve(line);
    else log("儀器訊息：" + line);
  }
}

function resetKeithleySession() {
  Object.assign(S.k, {
    buf: "", pending: null, paused: false, outputOn: false, loopRunning: false, ready: false,
    samples: [], baselines: [],
  });
  S.events = [];
  S.channels = ["K2400"];
  S.hasData = true;
  S.csvRows = [];
  S.startTime = performance.now(); S.lastRecordSec = 0;
  S.segStart = performance.now(); S.segFileHandle = null;
  S.timeBuf = []; S.dataBuf = { K2400: [] }; S.sensBuf = { K2400: [] }; S.sensBufInv = { K2400: [] };
  S.tempBuf = []; S.humdBuf = [];
  S.r0 = {}; S.hasR0 = false;
  mainChart.clear();
  mainChart.setSeries("K2400", "#38bdf8");
  $("chartTitle").textContent = "即時監控圖 — 電阻 (Ω)";
  mainChart.resetVisible(); renderChannelGrid();
  $("chartInfo").textContent = "等待量測…";
  $("btnKOutput").textContent = "Output ON";
  $("btnKOutput").classList.remove("danger");
  $("btnKPause").textContent = "暫停記錄";
}

async function keithleySetup(port, baudRate) {
  S.port = port;
  S.writer = port.writable.getWriter();
  resetKeithleySession();
  S.connected = true;
  S.keepReading = true;
  updateConnUI();
  readLoop(activeDevice); // SCPI 回應經 handleText → kHandleText
  recordEvent("CONNECT", `Keithley 2400（${baudRate} baud, RS-232 直連）`);
  try {
    await keithleyInitScpi();
    S.k.ready = true;
    log("Keithley 2400 就緒：設定電壓後按「Output ON」開始量測。");
  } catch (e) {
    log("Keithley 初始化失敗：" + e.message);
    recordEvent("ERROR", e.message);
    await disconnectSerial();
  }
}

// 量測迴圈：Output ON 且未暫停時輪詢 :READ?
async function keithleyLoop() {
  if (S.k.loopRunning) return;
  S.k.loopRunning = true;
  try {
    while (S.keepReading && S.instrument === "keithley" && S.k.outputOn) {
      if (!S.k.paused) {
        try {
          kHandleReading(await scpiQuery(":READ?"));
        } catch (e) {
          if (S.keepReading) log("讀取失敗：" + e.message);
        }
      }
      await new Promise((r) => setTimeout(r, Math.max(400, S.interval * 1000)));
    }
  } finally {
    S.k.loopRunning = false;
  }
}

function kResponses(r, r0) {
  const ok = (x) => Number.isFinite(x) && x > 0;
  if (!(ok(r) && ok(r0))) return [NaN, NaN, NaN, NaN];
  return [r0 / r, r / r0, (r - r0) / r0 * 100, (r - r0) / r * 100];
}
const fmtN = (x, d = 4) => Number.isFinite(x) ? x.toFixed(d) : "";

function kHandleReading(resp) {
  const parts = resp.split(",");
  if (parts.length < 3) { recordEvent("READ_ERROR", "格式異常：" + resp); return; }
  const v = parseFloat(parts[0]);
  const i = parseFloat(parts[1]);
  const stat = parseInt(parseFloat(parts[2]), 10);
  const compliance = Boolean(stat & 8); // bit 3 = compliance
  const valid = Number.isFinite(v) && Number.isFinite(i) && i !== 0 && (v / i) > 0 && !compliance;
  const r = valid ? v / i : NaN;
  const elapsed = Math.round((performance.now() - S.startTime) / 1000);
  const sample = { t: new Date(), elapsed, vSet: S.k.vSet, v, i, r, compliance, valid };
  S.k.samples.push(sample);
  if (compliance) recordEvent("COMPLIANCE", `電流達上限 V_set=${S.k.vSet} V`);

  pushBuf(S.timeBuf, elapsed);
  pushBuf(S.dataBuf["K2400"], r);
  mainChart.push("K2400", elapsed, r);
  mainChart.draw(elapsed, "電阻 (Ω)", null);

  const r0 = S.k.baselines.length ? S.k.baselines[S.k.baselines.length - 1].r0 : NaN;
  const [r0r, rr0, d1, d2] = kResponses(r, r0);
  S.csvRows.push([elapsed, S.k.vSet.toFixed(3),
    Number.isFinite(v) ? v.toFixed(6) : "", Number.isFinite(i) ? i.toExponential(4) : "",
    fmtN(r), fmtN(r0), fmtN(r0r), fmtN(rr0), fmtN(d1), fmtN(d2), compliance ? 1 : 0]);

  kUpdateLive(sample, r0, [r0r, rr0, d1, d2]);
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  $("chartInfo").textContent =
    `已記錄 ${S.timeBuf.length} 點 · 經過 ${mm}:${ss} · Keithley 2400` + (S.k.paused ? " · 已暫停" : "");
}

function kUpdateLive(s, r0, resp) {
  $("kV").textContent = Number.isFinite(s.v) ? s.v.toFixed(4) : "--";
  $("kI").textContent = Number.isFinite(s.i) ? s.i.toExponential(3) : "--";
  $("kR").textContent = Number.isFinite(s.r) ? s.r.toFixed(2) : "--";
  $("kR0").textContent = Number.isFinite(r0) ? r0.toFixed(2) : "--";
  const ids = ["kResp0", "kResp1", "kResp2", "kResp3"];
  resp.forEach((x, n) => { $(ids[n]).textContent = Number.isFinite(x) ? x.toFixed(4) : "--"; });
  if (s.compliance) $("kR").textContent += " ⚠";
}

/* ---------------- Keithley 控制 ---------------- */
async function kApplyVoltage() {
  const v = parseFloat($("kVolt").value);
  if (!(v >= 0 && v <= 5)) { log("電壓需在 0–5 V 之間。"); return; }
  S.k.vSet = v;
  saveSettings();
  if (S.connected && S.instrument === "keithley") {
    try {
      await scpiWrite(`:SOUR:VOLT ${v}`);
      recordEvent("V_SET", `${v} V`);
    } catch (e) { log("設定電壓失敗：" + e.message); }
  } else {
    log(`V_set 已設為 ${v} V（連接後生效）。`);
  }
}

async function kApplyCompliance() {
  const c = parseFloat($("kComp").value);
  if (!(c > 0 && c <= 1)) { log("Compliance 需在 0–1 A 之間。"); return; }
  S.k.comp = c;
  saveSettings();
  if (S.connected && S.instrument === "keithley") {
    try {
      await scpiWrite(`:SENS:CURR:PROT ${c}`);
      recordEvent("COMPLIANCE_SET", `${c} A`);
    } catch (e) { log("設定 Compliance 失敗：" + e.message); }
  }
}

async function kToggleOutput() {
  if (!S.connected || S.instrument !== "keithley") { log("請先連接 Keithley 2400。"); return; }
  if (!S.k.ready) { log("儀器尚未就緒：初始化未完成，請等連線成功（出現「就緒」）後再操作。"); return; }
  try {
    if (!S.k.outputOn) {
      await scpiWrite(`:SOUR:VOLT ${S.k.vSet}`);
      await scpiWrite(":OUTP ON");
      S.k.outputOn = true;
      S.k.paused = false;
      $("btnKPause").textContent = "暫停記錄";
      S.startTime = performance.now();
      S.segStart = performance.now();
      recordEvent("OUTPUT", `ON（V_set=${S.k.vSet} V）`);
      $("btnKOutput").textContent = "Output OFF";
      $("btnKOutput").classList.add("danger");
      keithleyLoop();
    } else {
      await scpiWrite(":OUTP OFF");
      const st = await scpiQuery(":OUTP?", 2000).catch(() => null);
      S.k.outputOn = false;
      const verified = st && /^\s*\+?0(\.0*)?\s*$/.test(st);
      recordEvent("OUTPUT", "OFF" + (verified ? "" : "（未驗證！）"));
      $("btnKOutput").textContent = "Output ON";
      $("btnKOutput").classList.remove("danger");
      if (!verified) log("警告：無法確認 Output 已關閉，請檢查儀器面板。");
    }
  } catch (e) { log("Output 切換失敗：" + e.message); }
}

function kTogglePause() {
  if (!S.connected || S.instrument !== "keithley") return;
  S.k.paused = !S.k.paused;
  $("btnKPause").textContent = S.k.paused ? "繼續記錄" : "暫停記錄";
  recordEvent(S.k.paused ? "PAUSE" : "RESUME", S.k.paused ? "記錄暫停，Output 保持開啟" : "記錄繼續");
}

function kSetBase() {
  if (!S.k.samples.length) { log("尚無資料，無法設置 Rair。"); return; }
  const n = Math.max(1, parseInt($("kBaseN").value, 10) || 10);
  const trailing = [];
  const expectedV = S.k.samples[S.k.samples.length - 1].vSet;
  for (let idx = S.k.samples.length - 1; idx >= 0; idx--) {
    const s = S.k.samples[idx];
    if (!(s.valid && s.r > 0 && Math.abs(s.vSet - expectedV) < 1e-9)) break;
    trailing.push(s);
    if (trailing.length >= n) break;
  }
  if (trailing.length < n) { log(`R0 被拒：需要 ${n} 個連續有效樣本，僅 ${trailing.length} 個。`); return; }
  const r0 = trailing.reduce((a, s) => a + s.r, 0) / trailing.length;
  S.k.baselines.push({ idx: S.k.samples.length - 1, r0, time: new Date(), count: n, vSet: expectedV });
  recordEvent("BASE", `R0=${r0.toExponential(4)} Ω（N=${n}，V_set=${expectedV} V）`);
  log(`設置 Rair 成功：R0=${r0.toExponential(4)} Ω。`);
}

/* ---------------- Agilent 34401A SCPI（純量測 DMM） ----------------
   傳輸與 SCPI 層（scpiWrite/scpiQuery/kHandleText）與 Keithley 共用。
   34401A 無輸出端子，量測流程：CONF 設定 → READ? 輪詢。 */
function aBuildRanges() {
  const sel = $("aRange");
  sel.innerHTML = "";
  for (const r of AGILENT_FUNCS[S.a.func].ranges) {
    const o = document.createElement("option");
    o.value = r; o.textContent = r === "AUTO" ? "AUTO" : r;
    sel.appendChild(o);
  }
  if (!AGILENT_FUNCS[S.a.func].ranges.includes(S.a.range)) S.a.range = "AUTO";
  sel.value = S.a.range;
}
async function agilentApplyConfig() {
  await scpiWrite(`CONF:${S.a.func} ${S.a.range}`);
  await scpiWrite(`${S.a.func}:NPLC ${S.a.nplc}`);
  recordEvent("ACONF", `${AGILENT_FUNCS[S.a.func].label} range=${S.a.range} NPLC=${S.a.nplc}`);
}
// 兩種傳輸共用的 SCPI 初始化
async function agilentInitScpi() {
  const idn = await scpiQuery("*IDN?");
  recordEvent("IDN", idn);
  if (!/34401A/i.test(idn)) throw new Error("不是 Agilent 34401A：" + idn);
  await scpiWrite("*RST");
  await new Promise((r) => setTimeout(r, 600));
  await agilentApplyConfig();
  const err = await scpiQuery(":SYST:ERR?");
  if (!/^\s*\+?0[\s,]/.test(err)) throw new Error("儀器設定錯誤：" + err);
  recordEvent("INIT", "SCPI 初始化完成");
}
function resetAgilentSession() {
  Object.assign(S.a, { measuring: false, loopRunning: false, samples: [], last: NaN, ready: false });
  S.events = [];
  S.channels = ["A34401A"];
  S.hasData = true;
  S.csvRows = [];
  S.startTime = performance.now(); S.lastRecordSec = 0;
  S.segStart = performance.now(); S.segFileHandle = null;
  S.timeBuf = []; S.dataBuf = { A34401A: [] }; S.sensBuf = { A34401A: [] }; S.sensBufInv = { A34401A: [] };
  S.tempBuf = []; S.humdBuf = [];
  mainChart.clear();
  mainChart.setSeries("A34401A", "#a78bfa");
  $("chartTitle").textContent = "即時監控圖 — Agilent 34401A";
  mainChart.resetVisible(); renderChannelGrid();
  $("chartInfo").textContent = "等待量測…";
  $("btnAMeasure").textContent = "開始量測";
  $("btnAMeasure").classList.remove("danger");
  aUpdateLive(NaN);
}
async function agilentSetup(port, baudRate) {
  S.port = port;
  S.writer = port.writable.getWriter();
  resetAgilentSession();
  S.connected = true;
  S.keepReading = true;
  updateConnUI();
  readLoop(activeDevice); // SCPI 回應經 handleText → kHandleText
  recordEvent("CONNECT", `Agilent 34401A（${baudRate} baud, RS-232 直連）`);
  try {
    await agilentInitScpi();
    S.a.ready = true;
    log("Agilent 34401A 就緒：按「開始量測」開始記錄。");
  } catch (e) {
    log("Agilent 初始化失敗：" + e.message);
    recordEvent("ERROR", e.message);
    await disconnectSerial();
  }
}
// 量測迴圈：measuring 時輪詢 :READ?（逾時給長：NPLC 100 約需 1.7 秒/點）
async function agilentLoop() {
  if (S.a.loopRunning) return;
  S.a.loopRunning = true;
  try {
    while (S.keepReading && S.instrument === "agilent" && S.a.measuring) {
      try {
        aHandleReading(await scpiQuery(":READ?", 10000));
      } catch (e) {
        if (S.keepReading) log("讀取失敗：" + e.message);
      }
      await new Promise((r) => setTimeout(r, Math.max(400, S.interval * 1000)));
    }
  } finally {
    S.a.loopRunning = false;
  }
}
function aHandleReading(resp) {
  const v = parseFloat(resp);
  const info = AGILENT_FUNCS[S.a.func];
  const elapsed = Math.round((performance.now() - S.startTime) / 1000);
  const valid = Number.isFinite(v);
  const sample = { t: new Date(), elapsed, value: v, func: info.label, unit: info.unit, valid };
  S.a.samples.push(sample);
  if (!valid) { recordEvent("READ_ERROR", "格式異常：" + resp); return; }
  S.a.last = v;
  pushBuf(S.timeBuf, elapsed);
  pushBuf(S.dataBuf["A34401A"], v);
  mainChart.push("A34401A", elapsed, v);
  mainChart.draw(elapsed, `${info.label} (${info.unit})`, null);
  S.csvRows.push([elapsed, info.label, v.toExponential(6), info.unit]);
  aUpdateLive(v);
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  $("chartInfo").textContent =
    `已記錄 ${S.timeBuf.length} 點 · 經過 ${mm}:${ss} · Agilent 34401A ${info.label}`;
}
function aUpdateLive(v) {
  const info = AGILENT_FUNCS[S.a.func];
  const disp = Number.isFinite(v) ? v.toPrecision(7) : "--";
  $("aVal").textContent = disp;
  $("aUnit").textContent = info.unit;
  $("aFuncLabel").textContent = info.label;
  const el = document.querySelector('[data-ch="A34401A"]');
  if (el) {
    el.querySelector(".ch-val").textContent = disp;
    el.querySelector(".ch-unit").textContent = info.unit;
  }
  refreshSparks();
}
async function aToggleMeasure() {
  if (!S.connected || S.instrument !== "agilent") { log("請先連接 Agilent 34401A。"); return; }
  if (!S.a.ready) { log("儀器尚未就緒：初始化未完成，請等連線成功（出現「就緒」）後再操作。"); return; }
  if (!S.a.measuring) {
    try { await agilentApplyConfig(); }
    catch (e) { log("套用設定失敗：" + e.message); return; }
    S.a.measuring = true;
    S.startTime = performance.now();
    S.segStart = performance.now();
    recordEvent("MEASURE", `開始（${AGILENT_FUNCS[S.a.func].label} range=${S.a.range} NPLC=${S.a.nplc}）`);
    $("btnAMeasure").textContent = "停止量測";
    $("btnAMeasure").classList.add("danger");
    agilentLoop();
  } else {
    S.a.measuring = false;
    recordEvent("MEASURE", "停止");
    $("btnAMeasure").textContent = "開始量測";
    $("btnAMeasure").classList.remove("danger");
  }
}
async function aApplyUi() {
  if (!S.connected || S.instrument !== "agilent") { log("請先連接 Agilent 34401A。"); return; }
  if (!S.a.ready) { log("儀器尚未就緒：初始化未完成，請等連線成功（出現「就緒」）後再操作。"); return; }
  try {
    await agilentApplyConfig();
    log("設定已套用。");
  } catch (e) { log("套用設定失敗：" + e.message); }
}
async function aExportExcel() {
  if (!S.a.samples.length) { log("無資料可匯出。"); return; }
  try {
    await ensureExcelJS();
    const info = AGILENT_FUNCS[S.a.func];
    const wb = new ExcelJS.Workbook();
    wb.creator = "OMX Web Serial";
    wb.created = new Date();
    const rep = wb.addWorksheet("Report");
    rep.getCell("A1").value = "Agilent 34401A Measurement Report";
    rep.getCell("A1").font = { size: 18, bold: true, color: { argb: "FF164B70" } };
    rep.getCell("A2").value = "Agilent 34401A（" + (S.kLink === "gpib" ? "GPIB 橋接" : "RS-232 直連") + "）";
    rep.getCell("A3").value =
      `Samples: ${S.a.samples.length} | Function: ${info.label} | 匯出時間：${new Date().toLocaleString("zh-TW", { hour12: false })}`;
    try {
      const png = $("mainChart").toDataURL("image/png").split(",")[1];
      const imgId = wb.addImage({ base64: png, extension: "png" });
      rep.addImage(imgId, "A5:H28");
    } catch (e) { rep.getCell("A5").value = "圖表擷取失敗：" + e.message; }
    const ws = wb.addWorksheet("Data");
    ws.addRow(["Time(s)", "Function", "Reading", "Unit", "DateTime"]);
    for (const s of S.a.samples) ws.addRow(
      [s.elapsed, s.func, s.valid ? s.value : "", s.unit,
       s.t.toLocaleString("zh-TW", { hour12: false })]);
    const we = wb.addWorksheet("Events");
    we.addRow(["DateTime", "Type", "Message"]);
    for (const e of S.events) we.addRow(
      [e.t.toLocaleString("zh-TW", { hour12: false }), e.kind, e.msg]);
    const buf = await wb.xlsx.writeBuffer();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([buf], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }));
    a.download = `agilent34401a_${stamp()}.xlsx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    recordEvent("EXPORT", "Excel 已匯出（" + S.a.samples.length + " 筆）。");
  } catch (e) {
    log("Excel 匯出失敗：" + e.message);
  }
}

async function readLoop(dev) {
  dev = dev || loadedDevice;
  const myGen = ++D(dev).readGen; // 世代戳：重連後舊迴圈的錯誤不得觸發新連線的重連
  const decoder = new TextDecoderStream();
  D(dev).port.readable.pipeTo(decoder.writable).catch(() => {});
  D(dev).reader = decoder.readable.getReader();
  const myReader = D(dev).reader;
  while (D(dev).keepReading && myGen === D(dev).readGen) {
    let res;
    try {
      res = await myReader.read();
    } catch (e) {
      if (D(dev).keepReading && myGen === D(dev).readGen) {
        if (S.instrument === "esp32" && S.kLink !== "gpib") {
          logDev(dev, `讀取錯誤：${e.message}，進入自動重連。`);
          handleUnexpectedDisconnect(dev);
        } else log(`讀取中斷：${e.message}`);
      }
      return;
    }
    const { value, done } = res;
    if (done) break;
    if (value) {
      try { handleText(value, dev); }
      catch (e) { logDev(dev, `資料處理錯誤：${e.message}`); }
    }
  }
}

/* 指令只送目標板：dev 未指定時送目前載入板（平時＝目前分頁）。
 * 非同步回呼必須傳入捕捉的 dev，否則切分頁後會串板。 */
async function writeLine(text, dev) {
  if (S.kLink === "gpib" && S.instrument !== "esp32") {
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN) throw new Error("GPIB 橋接未連線");
    S.ws.send(JSON.stringify({ type: "line", cmd: text.trim() }));
    return;
  }
  await cmdRouter.send(text, dev || loadedDevice);
}

function handleText(chunk, dev) {
  if (S.instrument === "keithley" || S.instrument === "agilent") { kHandleText(chunk); return; }
  dev = dev || loadedDevice;
  // 背景板：同步 swap in 處理整批行，處理完 swap 回（臨界區內無 await）
  withDevice(dev, () => {
    S.lineBuf += chunk;
    let idx;
    while ((idx = S.lineBuf.indexOf("\n")) >= 0) {
      const line = S.lineBuf.slice(0, idx).trim();
      S.lineBuf = S.lineBuf.slice(idx + 1);
      if (line) handleLine(line);
    }
  });
}

// 丟棄行計數：每行不完整資料都計數，日誌至多每 10 秒記一次，避免洗版
function noteDroppedLine() {
  S.droppedLines++;
  const now = Date.now();
  if (now - S.lastDropWarn >= 10000) {
    S.lastDropWarn = now;
    log(`資料行不完整，已累計 ${S.droppedLines} 行。`);
  }
}

/* ---------------- 協定解析 ---------------- */
function handleLine(line, atMs) {
  const dev = loadedDevice; // 本行屬於載入中的板；非同步回呼捕捉此 dev
  // atMs（選用，預覽三角波模擬補點用）：指定此行資料的時間戳（performance.now() 刻度），
  // 不傳則用當下時間；實體序列埠一律不傳。
  if (line.includes("SELECT MOD")) {
    // 裝置重啟會重印 SELECT MOD：場次中途（已收過有效資料）且本場次已有
    // 校正值時，韌體校正值已回到預設，須把 S.adc 送回；初次連接時
    // S.hasData 仍為 false，不送回（依 2026-11-01 決定，每次開機重新校正）。
    const resendCal = S.hasData && S.calDone.length > 0;
    writeLine("1\n", dev).then(async () => {
      // RL 是硬體常數（非本場次校正），板子重開一定回到 47000，所以
      // 不論本場次有無校正值都先送回；校正值仍照舊規則（本場次有才送）。
      // await 後重讀 D(dev)：期間切分頁也不串板。
      try { await sendRl(D(dev).rl, dev); D(dev).rlSent = D(dev).rl; }
      catch (e) { logDev(dev, `RL 送回失敗：${e.message}`); }
      if (!resendCal) return;
      try { await sendAdcValues(D(dev).adc, dev); logDev(dev, "裝置疑似重啟，已將本場次校正值送回裝置。"); }
      catch (e) { logDev(dev, `校正值送回失敗：${e.message}，請手動重跑自動校正。`); }
    }).catch((e) => logDev(dev, `回寫 SELECT MOD 失敗：${e.message}`));
    confirmReconnectVerified(dev); // M5：SELECT MOD 也算 ESP32 驗證通過
    return;
  }
  if (!line.includes("TEMP") || !line.includes("HUMD")) { noteDroppedLine(); return; }

  const clean = line.replace(/TEMP/g, " ").replace(/HUMD/g, " ");
  const matches = [...clean.matchAll(/([-0-9.]+)([a-zA-Z]+)/g)];
  // S4：數值須是嚴格格式才接受（--、-.、1.2.3 這類怪字串不進平均，避免 NaN 污染）
  const isNumStr = (s) => /^-?(?:\d+\.?\d*|\.\d+)$/.test(s);
  if (!matches.length) { noteDroppedLine(); return; }

  if (!S.hasData) {
    const detected = matches.map((m) => m[2]);
    // 首行可能是接上已在串流的裝置時截到的半行：只接受完整連續的
    // 16 通道（A–P）或 32 通道（A–P＋AA–PP），否則不鎖定、繼續等下一行。
    const letters16 = Array.from({ length: 16 }, (_, i) => String.fromCharCode(65 + i));
    const expected32 = [...letters16, ...letters16.map((c) => c + c)];
    // 首行數值也要全部有效，才是真正完整有效的資料行，不只通道名齊全
    const allNumsValid = matches.every((m) => isNumStr(m[1]) && Number.isFinite(parseFloat(m[1])));
    const ok16 = detected.length === 16 && detected.every((c, i) => c === letters16[i]) && allNumsValid;
    const ok32 = detected.length === 32 && detected.every((c, i) => c === expected32[i]) && allNumsValid;
    // 未知通道數（如 36 通道：A–P＋AA–PP＋SA/HA/SB/HB）：首行須以 A–P 開頭、
    // 至少 16 通道、無重複、數值全有效，且連續兩行通道表完全相同才鎖定，
    // 以排除接上串流中途截到的半行。
    const baseOk = detected.length >= 16 && allNumsValid
      && detected.slice(0, 16).every((c, i) => c === letters16[i])
      && new Set(detected).size === detected.length;
    const okGeneral = baseOk && S.pendingChannels !== null
      && S.pendingChannels.join(",") === detected.join(",");
    if (!ok16 && !ok32 && !okGeneral) {
      S.pendingChannels = baseOk ? detected : null;
      noteDroppedLine();
      // 同一批通道表只記一次，避免日誌洗版
      const key = detected.join(",");
      if (key !== S.lastDetectLog) {
        S.lastDetectLog = key;
        log(`通道偵測異常：首行僅 ${detected.length} 通道（${detected.join(",")}），非完整 16／32 通道${baseOk ? "，等下一行確認通道表" : "，繼續等待有效首行"}。`);
      }
      return;
    }
    S.pendingChannels = null;
    S.lastDetectLog = "";
    S.channels = detected;
    S.hasData = true;
    clearNoDataTimer(dev); // M4：收到第一筆有效資料行，看門狗解除
    for (const ch of S.channels) {
      S.accum[ch] = []; S.dataBuf[ch] = []; S.sensBuf[ch] = []; S.sensBufInv[ch] = []; S.seq[ch] = 0;
      mainChart.setSeries(ch, channelColorOf(ch));
    }
    logDev(dev, `自動偵測完成：${S.channels.length} 通道（${S.channels.join(",")}）。`);
    mainChart.resetVisible(); // 操作的是本板 swap in 的圖表狀態
    if (loadedDevice === activeDevice) { renderChannelGrid(); refreshAutoCalChannels(); }
    renderTabs();
  }
  const parsed = {};
  for (const m of matches) {
    const v = parseFloat(m[1]);
    if (isNumStr(m[1]) && Number.isFinite(v)) parsed[m[2]] = v;
  }
  const missing = S.channels.filter((ch) => !(ch in parsed));
  if (missing.length === S.channels.length) { noteDroppedLine(); return; }
  if (missing.length) noteDroppedLine(); // 部分缺值：計數後仍記錄，缺值欄留空
  confirmReconnectVerified(dev); // M5：完整有效的 ESP32 資料行，驗證通過

  const tm = line.match(/([-0-9.]+)TEMP/);
  const hm = line.match(/([-0-9.]+)HUMD/);
  const lineMs = atMs !== undefined ? atMs : performance.now();
  for (const ch of S.channels) if (ch in parsed) {
    S.accum[ch].push(parsed[ch]);
    const h = (S.rawHist[ch] = S.rawHist[ch] || []);
    h.push([lineMs, parsed[ch]]);
    while (h.length && h[0][0] < lineMs - 10000) h.shift();
  }
  if (tm && isNumStr(tm[1])) { const v = parseFloat(tm[1]); if (Number.isFinite(v)) S.tempAcc.push(v); }
  if (hm && isNumStr(hm[1])) { const v = parseFloat(hm[1]); if (Number.isFinite(v)) S.humdAcc.push(v); }

  const elapsed = ((atMs !== undefined ? atMs : performance.now()) - S.startTime) / 1000;
  if (elapsed - S.lastRecordSec < S.interval) return;
  S.lastRecordSec = elapsed;
  recordSample(Math.round(elapsed));
}

function recordSample(recordSec) {
  const avg = {};
  const hasSample = {};
  for (const ch of S.channels) {
    const a = S.accum[ch];
    hasSample[ch] = a.length > 0;
    avg[ch] = a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
    S.accum[ch] = [];
  }
  const avgT = S.tempAcc.length ? S.tempAcc.reduce((x, y) => x + y, 0) / S.tempAcc.length : 0;
  const avgH = S.humdAcc.length ? S.humdAcc.reduce((x, y) => x + y, 0) / S.humdAcc.length : 0;
  S.tempAcc = []; S.humdAcc = [];

  if (!S.hasR0) { S.r0 = { ...avg }; S.hasR0 = true; logDev(loadedDevice, "R0 已自動擷取（首筆平均值）。"); }

  pushBuf(S.timeBuf, recordSec);
  pushBuf(S.tempBuf, avgT); pushBuf(S.humdBuf, avgH);
  const sens = {}, sensInv = {};
  for (const ch of S.channels) {
    pushBuf(S.dataBuf[ch], avg[ch]);
    // S6：只有真的收到該通道資料才計數，缺值區間不增加——自動校正等新樣本時才不會拿到補 0 的假資料
    if (hasSample[ch]) S.seq[ch] = (S.seq[ch] || 0) + 1; // 單調計數，不受 MAXP 截斷影響（H1）
    const r0 = S.r0[ch] || 1;
    const sv = r0 !== 0 ? avg[ch] / r0 : 1;
    const svInv = avg[ch] !== 0 ? r0 / avg[ch] : 1;
    pushBuf(S.sensBuf[ch], sv);
    pushBuf(S.sensBufInv[ch], svInv);
    sens[ch] = sv; sensInv[ch] = svInv;
    mainChart.push(ch, recordSec, S.mode === "SENSITIVITY" ? (S.sensRatio === "R/R0" ? sv : svInv) : avg[ch]);
    // 讀到 R=0 該通道就從主圖隱藏，讀到非 0 即恢復；沒收到樣本不更動狀態
    if (hasSample[ch]) mainChart.setAutoHidden(ch, avg[ch] === 0);
  }

  const timerSec = S.measureGas ? (S.measureConc ?? "") : currentTimerSec();
  const dateTime = fmtDateTime(new Date());
  const row = [recordSec, ...S.channels.map((ch) => (hasSample[ch] ? avg[ch].toFixed(3) : "")), avgT.toFixed(2), avgH.toFixed(2), timerSec, dateTime];
  S.csvRows.push(row);
  if (S.recording) {
    S.recResRows.push(row);
    S.recSensRows.push([recordSec, ...S.channels.map((ch) => (hasSample[ch] ? sens[ch].toFixed(4) : "")), avgT.toFixed(2), avgH.toFixed(2), timerSec, dateTime]);
    S.recSensRowsInv.push([recordSec, ...S.channels.map((ch) => (hasSample[ch] ? sensInv[ch].toFixed(4) : "")), avgT.toFixed(2), avgH.toFixed(2), timerSec, dateTime]);
  }
  mergedPush(loadedDevice, row, timerSec, dateTime, sens, sensInv, hasSample); // 合併 CSV＋Response：forward-fill／gap 留空
  // 只重繪目前分頁；背景板（suppressUI）只收數據。
  if (!S.suppressUI && loadedDevice === activeDevice) {
    updateLiveUI(avg, S.sensRatio === "R/R0" ? sens : sensInv, avgT, avgH, recordSec);
  }
}

// 計時開始時自動擷取 R0：取「按下計時前 5 秒」那一刻的原始讀值
// （單筆即時值，不平均）；之後的新資料以新 R0 計算，圖上既有點
// 維持舊基準（與 CSV 一致）。無有效讀值時不動，保留既有 R0
// （首筆平均值或上次手動設置）。
function captureR0FromHistory() {
  if (!S.hasData) { log("自動擷取 R0：尚無資料，保留既有 R0。"); return; }
  const target = performance.now() - 5000;
  let n = 0;
  for (const ch of S.channels) {
    const hist = S.rawHist[ch];
    if (!hist || !hist.length) continue;
    let best = hist[0], bestDt = Math.abs(hist[0][0] - target);
    for (const e of hist) {
      const dt = Math.abs(e[0] - target);
      if (dt < bestDt) { best = e; bestDt = dt; }
    }
    const v = best[1];
    if (!Number.isFinite(v) || v === 0) continue;
    S.r0[ch] = v; n++;
  }
  if (!n) { log("自動擷取 R0：計時開始前 5 秒無有效讀值，保留既有 R0。"); return; }
  S.hasR0 = true;
  // 圖與 CSV 一致：既有點維持舊基準、不重算，之後的新資料才用新 R0
  logDev(loadedDevice, `R0 已自動擷取（計時開始前 5 秒即時值，${n} 通道）。`);
}

// 依目前模式與靈敏度比值（R/R0 或 R0/R）重建主圖序列
function rebuildMainChart() {
  mainChart.clear();
  for (const ch of S.channels) mainChart.setSeries(ch, channelColorOf(ch));
  const n = S.timeBuf.length;
  for (let i = 0; i < n; i++) {
    const t = S.timeBuf[i];
    for (const ch of S.channels) {
      const buf = S.mode === "SENSITIVITY"
        ? (S.sensRatio === "R/R0" ? S.sensBuf[ch] : S.sensBufInv[ch])
        : S.dataBuf[ch];
      if (buf && buf[i] !== undefined) mainChart.push(ch, t, buf[i]);
    }
  }
  mainChart.redraw(); // M2：重建完立即重畫，不用等下一筆資料才恢復顯示
}

/* ---------------- 即時 UI ---------------- */
function activeRule() {
  return S.mode === "SENSITIVITY" ? S.rules.sensitivity : S.rules.resistance;
}

function judge(value) {
  const r = activeRule();
  if (!r.enabled) return null;
  return value >= r.min && value <= r.max ? "pass" : "fail";
}

// 16 通道色板：Tableau tab20 挑出的 16 色（深色 10 色在前、淺色 6 色在後，
// 連續通道不同色相；最小色差 ΔE 約 26，舊黃金角取色最小只有約 10）
// 32 通道時循環使用（第 17 通道起與前 16 色重複）。
const CHANNEL_PALETTE = [
  "#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd",
  "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22", "#17becf",
  "#aec7e8", "#ffbb78", "#98df8a", "#ff9896", "#f7b6d2", "#dbdb8d",
];
function channelColorOf(ch) {
  const i = S.channels.indexOf(ch);
  if (i < 0) return "#94a3b8";
  return CHANNEL_PALETTE[i % CHANNEL_PALETTE.length];
}

// 主圖線段色：通道固定色；判定規則啟用且該段為 NO PASS 時變灰
function segmentColor(ch, value) {
  if (activeRule().enabled && judge(value) === "fail") return "#475569";
  return channelColorOf(ch);
}

// 主圖分頁與通道卡共用同一頁（btnChPrev / btnChNext）；btnChAll 切回全部通道
function applyChartPage() {
  if (!S.channels.length || S.chView === "all") { mainChart.pageSet = null; }
  else { const s = S.chPage * 16; mainChart.pageSet = new Set(S.channels.slice(s, s + 16)); }
  renderChartLegend();
  mainChart.redraw();
}

function renderChartLegend() {
  if (loadedDevice !== activeDevice) return;
  const el = $("chartLegend"); if (!el) return;
  const list = S.channels.length
    ? (S.chView === "all" ? S.channels : S.channels.slice(S.chPage * 16, S.chPage * 16 + 16))
    : [...mainChart.series.keys()];
  el.innerHTML = list.map((ch) => {
    const base = S.channels.includes(ch) ? channelColorOf(ch) : (mainChart.series.get(ch)?.color || "#94a3b8");
    const dim = !mainChart.isEffectivelyVisible(ch);
    return `<span style="color:${dim ? "#64748b" : base}">${dim ? "□" : "■"} ${ch}</span>`;
  }).join("");
}

// 圖例切換：end＝右側直排標籤（新版），top＝上方橫排圖例（舊版）
function applyLegendMode() {
  const isEnd = S.legendMode !== "top";
  $("btnLegend").textContent = isEnd ? "標籤：線尾" : "標籤：圖例";
  $("btnLegend").classList.toggle("on", isEnd);
  const el = $("chartLegend");
  if (el) el.style.display = isEnd ? "none" : "";
  mainChart.setEndLabels(isEnd);
  if (!isEnd) renderChartLegend();
}

function updateLiveUI(avg, sens, avgT, avgH, recordSec) {
  if (loadedDevice !== activeDevice) return; // 背景板不重繪目前分頁
  $("modTemp").textContent = avgT.toFixed(2);
  $("modHumd").textContent = avgH.toFixed(2);

  // SA/HA/SB/HB 電壓顯示（36 通道韌體才有；沒有這四個通道時維持 "—"）
  for (const k of ["SA", "HA", "SB", "HB"]) {
    const el = $(`volt${k}`);
    if (el) el.textContent = Number.isFinite(avg[k]) ? avg[k].toFixed(1) : "—";
  }

  // 通道卡
  const vals = S.mode === "SENSITIVITY" ? sens : avg;
  const unit = S.mode === "SENSITIVITY" ? S.sensRatio : "kΩ";
  for (const ch of S.channels) {
    const el = document.querySelector(`[data-ch="${ch}"]`);
    if (!el) continue;
    const v = vals[ch];
    el.querySelector(".ch-val").textContent = S.mode === "SENSITIVITY" ? v.toFixed(4) : v.toFixed(2);
    el.querySelector(".ch-unit").textContent = unit;
    const j = judge(v);
    el.classList.toggle("pass", j === "pass");
    el.classList.toggle("fail", j === "fail");
    // R=0 自動隱藏時卡片也跟著變暗（與手動關掉同一種 off 狀態）；使用者手動開顯示後就恢復亮
    const off = !mainChart.isEffectivelyVisible(ch);
    el.classList.toggle("off", off);
    el.querySelector(".ch-badge").classList.toggle("off", off);
    el.querySelector(".ch-badge").textContent = j === "pass" ? "PASS" : j === "fail" ? "NO PASS" : ch;
  }
  refreshSparks();
  renderChartLegend(); // 圖例跟著自動隱藏狀態即時更新

  // 主圖：每通道固定色，NO PASS 線段變灰
  const colorFn = (name, v) => segmentColor(name, v);
  mainChart.draw(recordSec, S.mode === "SENSITIVITY" ? `靈敏度 ${S.sensRatio}` : "電阻 kΩ", colorFn);

  const mm = String(Math.floor(recordSec / 60)).padStart(2, "0");
  const ss = String(recordSec % 60).padStart(2, "0");
  const pg = S.channels.length > 16
    ? (S.chView === "all" ? ` · 主圖 (1–${S.channels.length})`
      : ` · 主圖 (${S.chPage * 16 + 1}–${Math.min((S.chPage + 1) * 16, S.channels.length)})`) : "";
  $("chartInfo").textContent =
    `已記錄 ${S.timeBuf.length} 點 · 經過 ${mm}:${ss} · ${S.channels.length} 通道 · ` +
    (S.recording ? "● 記錄中" : "未記錄") + pg;
}

function renderChannelGrid() {
  if (loadedDevice !== activeDevice) return;
  const grid = $("chGrid");
  grid.innerHTML = "";
  const isAll = S.chView === "all";
  const start = isAll ? 0 : S.chPage * 16;
  const list = isAll ? S.channels : S.channels.slice(start, start + 16);
  $("chPageLabel").textContent = S.channels.length > 16
    ? (isAll ? `(1–${S.channels.length})` : `(${start + 1}–${start + list.length})`) : "";
  for (const ch of list) {
    const d = document.createElement("div");
    d.className = "ch-card"; d.dataset.ch = ch; d.title = "點按開關主圖線顯示";
    d.style.borderLeft = `4px solid ${channelColorOf(ch)}`;
    d.innerHTML = `<span class="ch-badge">${ch}</span><div class="ch-name">CH ${ch}</div>
      <div><span class="ch-val">--</span> <span class="ch-unit"></span></div>
      <canvas class="ch-spark" height="44"></canvas>`;
    // 整張通道卡就是線標開關：點卡片任一處開關該通道在主圖的線，不影響記錄與小趨勢圖；
    // 翻頁重建時狀態以主圖為準，不會把關掉的線偷偷開回來
    const badge = d.querySelector(".ch-badge");
    const off = !mainChart.isEffectivelyVisible(ch);
    d.classList.toggle("off", off); badge.classList.toggle("off", off);
    d.onclick = () => {
      // 以實際有沒有畫出來為準切換：正在顯示就關掉；沒顯示就開顯示——
      // 若是 R=0 被自動隱藏，開顯示會強制顯示（R=0 也畫得出來），直到 R 恢復非 0 才解除強制
      if (mainChart.isEffectivelyVisible(ch)) {
        mainChart.setVisible(ch, false);
      } else {
        mainChart.setVisible(ch, true);
        if (mainChart.isAutoHidden(ch)) mainChart.forceVisible(ch, true);
      }
      const offNow = !mainChart.isEffectivelyVisible(ch);
      d.classList.toggle("off", offNow); badge.classList.toggle("off", offNow);
      mainChart.redraw(); renderChartLegend();
      saveDevicesConfig(); // hiddenChannels 逐板存檔
    };
    grid.appendChild(d);
  }
  refreshSparks();
  applyChartPage();
}

/* 通道小趨勢圖：取該通道緩衝區最後一段畫迷你折線 */
function drawSpark(cv, vals, color) {
  if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(60, cv.clientWidth || 120), h = 44;
  const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
  if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#0b1220"; ctx.fillRect(0, 0, w, h);
  const data = vals.filter(Number.isFinite);
  if (data.length < 2) return;
  let mn = Infinity, mx = -Infinity;
  for (const v of data) { if (v < mn) mn = v; if (v > mx) mx = v; }
  if (!(mx > mn)) mx = mn + 1;
  const pad = (mx - mn) * 0.1 || 1; mn -= pad; mx += pad;
  const n = data.length;
  ctx.strokeStyle = color || "#38bdf8"; ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = 2 + (i / (n - 1)) * (w - 4);
    const y = h - 4 - ((data[i] - mn) / (mx - mn)) * (h - 8);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.stroke();
}

function refreshSparks() {
  if (loadedDevice !== activeDevice) return;
  const sensMode = S.mode === "SENSITIVITY";
  for (const ch of S.channels) {
    const el = document.querySelector(`[data-ch="${ch}"]`);
    if (!el) continue;
    const buf = sensMode ? (S.sensRatio === "R/R0" ? S.sensBuf[ch] : S.sensBufInv[ch]) : S.dataBuf[ch];
    const arr = buf || [];
    const last = arr.length ? arr[arr.length - 1] : NaN;
    const color = segmentColor(ch, last);
    drawSpark(el.querySelector(".ch-spark"), arr.slice(-600), color);
  }
}

/* ---------------- 連線 UI ---------------- */
function updateConnUI() {
  renderTabs();
  if (loadedDevice !== activeDevice) return; // 背景板狀態只反映在分頁圓點
  $("btnConnect").disabled = S.connected;
  $("btnDisconnect").disabled = !S.connected && !S.reconnecting; // 重連中也要能手動斷開停止
  $("connStatus").classList.toggle("on", S.connected);
  $("connText").textContent = S.connected ? "已連線" : (S.reconnecting ? "重連中…" : "未連線");
  updateWorkflowUI();
}
// 流程顏色提醒（只提醒，不擋操作）：連上後自動校正亮主色；全部組別校完換開始記錄亮主色；記錄中兩者都回復原色
function updateWorkflowUI() {
  if (loadedDevice !== activeDevice) return;
  const totalGroups = S.channels.length > 16 ? 8 : 4;
  const allDone = Array.isArray(S.calDone) && S.calDone.length >= totalGroups;
  const esp = S.connected && S.instrument === "esp32" && !S.recording;
  const autoBtn = $("btnAutoCal");
  if (autoBtn) autoBtn.classList.toggle("primary", esp && !allDone);
  const recBtn = $("btnRecToggle");
  if (recBtn) recBtn.classList.toggle("primary", esp && allDone);
}
function updateCalIndicators() {
  if (loadedDevice !== activeDevice) return;
  for (let g = 0; g < 8; g++) {
    const el = $(`adcCal${g + 1}`);
    if (el) el.classList.toggle("done", Array.isArray(S.calDone) && S.calDone.includes(g));
  }
}

// M6：新場次開始前，先把上一場未寫出的資料存下來再清空。
// 記錄中的資料一律走 stopRecording(true)（使用者可見的存檔）；分段緩衝先 flush。
// 只有存檔完成（或使用者取消存檔）後才清空，避免手動斷開再連接時整段記錄被靜默丟棄。
async function resetSession(dev) {
  dev = dev || loadedDevice;
  const st = D(dev);
  clearNoDataTimer(dev);
  const othersHaveData = devices.some((d) => d !== dev && D(d).hasData);
  if ((st.csvRows.length || st.prevDownloadRows.length) && st.hasData) {
    try { await flushSegment(); } catch {}
  }
  // 共用紀錄只在沒有其他板有資料時才停；新板加入紀錄中不打斷其他板
  if (S.recording && !othersHaveData) await stopRecording(true);
  if (!othersHaveData && !S.recording) {
    S.startTime = performance.now(); // 共用紀錄時鐘（合併 CSV 對齊軸）
    mergedSeg = new OMXMulti.MergedRecorder({ measureGas: S.measureGas });
    S.segBaseStamp = null; S.mergedSegFileHandle = null; S.mergedSegLabelRow = null;
    archivedDevices = [];
  }
  const cur = D(dev);
  Object.assign(cur, {
    channels: [], hasData: false, pendingChannels: null, lastDetectLog: "",
    lastRecordSec: othersHaveData ? (performance.now() - S.startTime) / 1000 - S.interval : 0,
    accum: {}, tempAcc: [], humdAcc: [],
    timeBuf: [], dataBuf: {}, sensBuf: {}, sensBufInv: {}, tempBuf: [], humdBuf: [],
    r0: {}, hasR0: false, rawHist: {}, csvRows: [], prevDownloadRows: [], lineBuf: "",
    seq: {}, droppedLines: 0, lastDropWarn: 0,
    segFileHandle: null, segNativeName: null, segLabelRow: null, segLabelDirty: false, calDone: [],
  });
  cur._chart = freshChartState();
  if (!othersHaveData) S.segStart = performance.now();
  markGap(dev, true);
  dev.rairStale = false;
  if (dev === loadedDevice) {
    applyChartState(cur._chart);
    if (typeof mainChart !== "undefined" && mainChart) { mainChart.clear(); mainChart.resetVisible(); }
    snapshotLoaded();
    $("chGrid").innerHTML = "";
    $("chartInfo").textContent = "等待資料…";
    updateCalIndicators(); updateWorkflowUI();
  }
  renderTabs();
}

/* ---------------- 儀器切換 ---------------- */
const BAUDS = {
  esp32: ["9600", "115200"],
  keithley: ["9600", "19200", "38400", "57600"],
  agilent: ["9600", "19200"],
};
// GPIB 位址預設（Keithley 2400 出廠 24；Agilent 34401A 出廠 22）
const GPIB_DEFAULTS = { keithley: "GPIB0::24::INSTR", agilent: "GPIB0::22::INSTR" };
// Agilent 34401A 量測功能與檔位
const AGILENT_FUNCS = {
  "VOLT:DC": { label: "DCV", unit: "V", ranges: ["AUTO", "0.1", "1", "10", "100", "1000"] },
  "CURR:DC": { label: "DCI", unit: "A", ranges: ["AUTO", "0.01", "0.1", "1", "3"] },
  "RES":     { label: "2WΩ", unit: "Ω", ranges: ["AUTO", "100", "1e3", "1e4", "1e5", "1e6", "1e7", "1e8"] },
  "FRES":    { label: "4WΩ", unit: "Ω", ranges: ["AUTO", "100", "1e3", "1e4", "1e5", "1e6", "1e7", "1e8"] },
};
function applyInstrumentUI(mode) {
  const sel = $("baudSel");
  sel.innerHTML = "";
  for (const b of BAUDS[mode]) {
    const o = document.createElement("option");
    o.value = b; o.textContent = b;
    sel.appendChild(o);
  }
  sel.value = mode === "esp32" ? "115200" : "9600";
  const isScpi = mode !== "esp32";
  $("connModeRow").hidden = !isScpi;
  updateConnModeUI();
  $("kCard").hidden = mode !== "keithley";
  $("aCard").hidden = mode !== "agilent";
  $("adcCard").hidden = isScpi;
  $("chartEnv").hidden = isScpi;
  $("measCard").hidden = isScpi;
  $("recRow").hidden = isScpi;
  $("chartTitle").textContent =
    mode === "keithley" ? "即時監控圖 — 電阻 (Ω)" :
    mode === "agilent" ? "即時監控圖 — Agilent 34401A" : "即時監控圖 — 電阻 (kΩ)";
  // GPIB 位址依儀器帶入（各自保存，否則用出廠預設）
  const c = store.load();
  // 一次性遷移：舊版只有全域 gpibAddr，那只能是 Keithley 的
  if (c.gpibAddr && !c["gpibAddr_keithley"] && !c["gpibAddr_agilent"]) {
    c["gpibAddr_keithley"] = c.gpibAddr;
    store.save(c);
  }
  $("gpibAddr").value = c["gpibAddr_" + mode] || GPIB_DEFAULTS[mode] || "";
}
// 依連接方式顯示／隱藏 GPIB 位址列、鮑率列，並更新提示文字
// ESP32 不走 SCPI 連接方式：無論之前存的是什麼模式，連接方式列與
// GPIB 位址列都要強制隱藏，避免讓人以為 ESP32 還需要這些設定。
function updateConnModeUI() {
  const isScpi = S.instrument !== "esp32";
  const gpib = isScpi && $("connModeSel").value === "gpib";
  $("connModeRow").hidden = !isScpi;
  $("gpibRow").hidden = !gpib;
  $("baudRow").hidden = gpib;
  $("btnConnect").textContent = !isScpi ? "連接 COM" : (gpib ? "連接 GPIB" : "連接");
}
async function setInstrument(mode) {
  if (mode !== "esp32" && mode !== "keithley" && mode !== "agilent") return;
  if (mode !== "esp32" && devices.length && activeDevice !== devices[0]) switchDevice(devices[0]);
  for (const dev of [...devices]) {
    if (D(dev).connected || D(dev).reconnecting) await disconnectSerial(dev);
  }
  S.instrument = mode;
  applyInstrumentUI(mode);
  const c = store.load();
  const saved = c["baud_" + mode];
  $("baudSel").value = (saved && BAUDS[mode].includes(saved)) ? saved
    : (mode === "esp32" ? "115200" : "9600");
  if (mode === "agilent") aBuildRanges();
  saveSettings();
  log(mode === "keithley"
    ? "已切換為 Keithley 2400 模式（連接方式：RS-232 直連／GPIB 橋接）。"
    : mode === "agilent"
    ? "已切換為 Agilent 34401A 模式（連接方式：RS-232 直連／GPIB 橋接）。"
    : "已切換為 ESP32 模式（預設 115200 baud）。");
}

/* ---------------- CSV 下載 / 分段存檔 ---------------- */
// 標準時間欄：本機時間 YYYY-MM-DD HH:mm:ss（24 小時制）
function fmtDateTime(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function csvHeader(dev) {
  if (S.instrument === "keithley") {
    return ["Time(s)", "V_set(V)", "V_meas(V)", "I_meas(A)", "R(Ohm)", "R0(Ohm)",
      "R0/R", "R/R0", "dR_R0(%)", "dR_R(%)", "Compliance"];
  }
  if (S.instrument === "agilent") {
    return ["Time(s)", "Function", "Reading", "Unit"];
  }
  const channels = dev ? D(dev).channels : S.channels;
  return ["Time(s)", ...channels, "TEMP", "HUMD", S.measureGas ? "濃度(ppm/c.c.)" : "Timer(s)", "DateTime"];
}
// CSV 儲存格跳脫（標籤是使用者輸入，可能含逗號／引號）
function csvCell(v) { return OMXMulti.csvCell(v); }
// 標籤列（ESP32 專用）：第 1 列放 Sensor 標籤，對齊各通道欄；無標籤留空。
function csvLabelRow(dev) {
  if (S.instrument !== "esp32") return null;
  const tags = sensorTags(dev);
  const channels = dev ? D(dev).channels : S.channels;
  return ["", ...channels.map((ch) => csvCell(tags[ch] || "")), "", "", S.measureGas || "", ""];
}
function buildCSVText(rows, dev) {
  const labelRow = csvLabelRow(dev);
  const head = labelRow ? [labelRow, csvHeader(dev)] : [csvHeader(dev)];
  return "\uFEFF" + [...head, ...rows].map((r) => r.join(",")).join("\r\n");
}
function downloadText(filename, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function downloadCSV(filename, rows, dev) {
  downloadText(filename, buildCSVText(rows, dev));
}

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// 自動分段：時間到就把 csvRows 追加到同一檔案並清空記憶體
// M7：下載模式無法確認瀏覽器是否真的存下檔案，所以下載觸發後不直接丟棄
// 本段資料——先移到 prevDownloadRows，下次分段再隨新資料一併下載一次，
// 之後才丟棄（每段至少被提供下載兩次）；只有資料夾寫入成功才立即清空。
async function appendRowsToFile(handle, labelRow, header, rows) {
  const f = await handle.getFile();
  const body = rows.map((r) => r.join(",")).join("\r\n") + "\r\n";
  const head = labelRow ? labelRow.join(",") + "\r\n" + header.join(",") : header.join(",");
  const text = (f.size === 0 ? "\uFEFF" + head + "\r\n" : "") + body;
  const w = await handle.createWritable({ keepExistingData: true });
  await w.seek(f.size);
  await w.write(text);
  await w.close();
  return f.size === 0;
}

/* 桌面版原生儲存資料夾：與設定「預設儲存資料夾」及選單「開啟儲存資料夾」
 * 共用 settings.json 的 data_folder。網頁版無 __TAURI__，維持資料夾 handle。 */
function tauriInvoke() {
  return (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) || null;
}
async function refreshNativeDir() {
  const invoke = tauriInvoke();
  if (!invoke) return "";
  try {
    const st = await invoke("get_settings");
    S.nativeDir = (st && st.data_folder) || "";
  } catch { /* 讀不到設定就維持現值 */ }
  const el = document.getElementById("dirName");
  if (el && S.nativeDir) el.textContent = S.nativeDir;
  return S.nativeDir;
}
async function appendRowsNative(filename, labelRow, header, rows) {
  const invoke = tauriInvoke();
  const head = labelRow ? labelRow.join(",") + "\r\n" + header.join(",") : header.join(",");
  const body = rows.map((r) => r.join(",")).join("\r\n") + "\r\n";
  return invoke("append_data_file", { filename, head: "\uFEFF" + head + "\r\n", body });
}
async function flushSegment() {
  if (S.segBusy) return;
  const all = allDevicesForExport();
  // 同步切出各板與合併的本批，await 寫入期間新資料留在緩衝不被清掉
  const batches = all.map((dev) => ({
    dev,
    prev: [...D(dev).prevDownloadRows],
    batch: D(dev).csvRows.splice(0),
  }));
  const mergedPrev = [...mergedSeg.prevDownloadRows];
  const mergedBatch = mergedSeg.rows.splice(0);
  const total = batches.reduce((n, b) => n + b.prev.length + b.batch.length, 0)
    + mergedPrev.length + mergedBatch.length;
  if (!total) return;
  if (!all.some((d) => D(d).hasData) && !mergedBatch.length) {
    for (const b of batches) D(b.dev).csvRows.unshift(...b.batch);
    mergedSeg.rows.unshift(...mergedBatch);
    return;
  }
  S.segBusy = true;
  const multi = all.length > 1 || mergedSeg.deviceCount() > 1;
  const base = S.segBaseStamp || (S.segBaseStamp = stamp());
  try {
    await refreshNativeDir();
    if (S.nativeDir) {
      for (const b of batches) {
        const rows = [...b.prev, ...b.batch];
        if (!rows.length) { D(b.dev).prevDownloadRows = []; continue; }
        const st = D(b.dev);
        if (!st.segNativeName) {
          st.segNativeName = `omx_${base}${OMXMulti.boardSuffix(multi, b.dev.id)}.csv`;
        }
        const labelRow = csvLabelRow(b.dev);
        const created = await appendRowsNative(st.segNativeName, labelRow, csvHeader(b.dev), rows);
        if (created) st.segLabelRow = labelRow ? labelRow.join(",") : null;
        st.prevDownloadRows = [];
      }
      const mergedRows = [...mergedPrev, ...mergedBatch];
      if (mergedSeg.deviceCount() > 1 && mergedRows.length) {
        if (!S.mergedSegNativeName) S.mergedSegNativeName = `omx_${base}_merged.csv`;
        const labelRow = mergedSeg.labelRow();
        const created = await appendRowsNative(
          S.mergedSegNativeName, labelRow, mergedSeg.header(), mergedRows);
        if (created) S.mergedSegLabelRow = labelRow.join(",");
      }
      mergedSeg.prevDownloadRows = [];
      log(`分段存檔：已追加 → ${S.nativeDir}（${multi ? "各板原始＋合併檔" : "同一檔案累積"}）。`);
    } else if (S.dirHandle) {
      for (const b of batches) {
        const rows = [...b.prev, ...b.batch];
        if (!rows.length) { D(b.dev).prevDownloadRows = []; continue; }
        const st = D(b.dev);
        if (!st.segFileHandle) {
          st.segFileHandle = await S.dirHandle.getFileHandle(
            `omx_${base}${OMXMulti.boardSuffix(multi, b.dev.id)}.csv`, { create: true });
        }
        const labelRow = csvLabelRow(b.dev);
        const created = await appendRowsToFile(st.segFileHandle, labelRow, csvHeader(b.dev), rows);
        if (created) st.segLabelRow = labelRow ? labelRow.join(",") : null;
        st.prevDownloadRows = [];
      }
      const mergedRows = [...mergedPrev, ...mergedBatch];
      if (mergedSeg.deviceCount() > 1 && mergedRows.length) {
        if (!S.mergedSegFileHandle) {
          S.mergedSegFileHandle = await S.dirHandle.getFileHandle(
            `omx_${base}_merged.csv`, { create: true });
        }
        const labelRow = mergedSeg.labelRow();
        const created = await appendRowsToFile(
          S.mergedSegFileHandle, labelRow, mergedSeg.header(), mergedRows);
        if (created) S.mergedSegLabelRow = labelRow.join(",");
      }
      mergedSeg.prevDownloadRows = [];
      log(`分段存檔：已追加 → 所選資料夾（${multi ? "各板原始＋合併檔" : "同一檔案累積"}）。`);
    } else {
      if (!S.downloadWarned) {
        S.downloadWarned = true;
        log("提醒：下載模式下瀏覽器可能阻擋多次自動下載，請在網址列允許本站自動下載多個檔案，否則分段檔可能無法儲存。");
      }
      const dlStamp = stamp();
      for (const b of batches) {
        const rows = [...b.prev, ...b.batch];
        if (!rows.length) continue;
        const filename = `omx_${dlStamp}${OMXMulti.boardSuffix(multi, b.dev.id)}.csv`;
        downloadText(filename, buildCSVText(rows, b.dev));
        logDev(b.dev, `分段存檔：${filename}（${rows.length} 筆）→ 已下載（下載模式無法確認是否成功，本段將於下次分段再下載一次）。`);
        D(b.dev).prevDownloadRows = b.batch; // 下次再提供一次
      }
      const mergedRows = [...mergedPrev, ...mergedBatch];
      if (mergedSeg.deviceCount() > 1 && mergedRows.length) {
        const filename = `omx_${dlStamp}_merged.csv`;
        downloadText(filename, mergedSeg.buildText(mergedRows));
        log(`分段存檔：${filename}（合併，${mergedRows.length} 筆）→ 已下載。`);
        mergedSeg.prevDownloadRows = mergedBatch;
      } else {
        mergedSeg.prevDownloadRows = [];
      }
    }
    S.segStart = performance.now();
  } catch (e) {
    for (const b of batches) D(b.dev).csvRows.unshift(...b.batch);
    mergedSeg.rows.unshift(...mergedBatch);
    log(`分段存檔失敗：${e.message}，資料保留待下次再試。`);
  } finally {
    S.segBusy = false;
    const dirty = allDevicesForExport().some((d) => D(d).segLabelDirty);
    if (dirty) {
      for (const d of allDevicesForExport()) D(d).segLabelDirty = false;
      refreshSegLabelRow();
    }
  }
}

// 更新分段檔首列標籤（各板原始檔＋合併檔；僅資料夾模式）。
async function refreshOneLabelRow(handle, labelText, stored) {
  if (!handle || labelText === stored) return stored;
  const f = await handle.getFile();
  let text = await f.text();
  const hasBom = text.charCodeAt(0) === 0xFEFF;
  const body = hasBom ? text.slice(1) : text;
  const nl = body.indexOf("\r\n");
  if (nl < 0) return stored;
  const firstLine = body.slice(0, nl);
  const rest = body.slice(nl + 2);
  const newBody = firstLine.startsWith("Time(s),")
    ? labelText + "\r\n" + body
    : labelText + "\r\n" + rest;
  const w = await handle.createWritable({ keepExistingData: false });
  await w.write("\uFEFF" + newBody);
  await w.close();
  return labelText;
}
async function refreshOneLabelRowNative(filename, labelText, stored) {
  if (!filename || labelText === stored) return stored;
  const invoke = tauriInvoke();
  const text = await invoke("read_data_file", { filename });
  const hasBom = text.charCodeAt(0) === 0xFEFF;
  const body = hasBom ? text.slice(1) : text;
  const nl = body.indexOf("\r\n");
  if (nl < 0) return stored;
  const firstLine = body.slice(0, nl);
  const rest = body.slice(nl + 2);
  const newBody = firstLine.startsWith("Time(s),")
    ? labelText + "\r\n" + body
    : labelText + "\r\n" + rest;
  await invoke("write_data_file", { filename, text: "\uFEFF" + newBody });
  return labelText;
}
async function refreshSegLabelRow() {
  const all = allDevicesForExport();
  if (!all.some((d) => D(d).segFileHandle || D(d).segNativeName)
      && !S.mergedSegFileHandle && !S.mergedSegNativeName) return;
  if (S.segBusy) {
    for (const d of all) D(d).segLabelDirty = true;
    return;
  }
  S.segBusy = true;
  try {
    for (const dev of all) {
      const st = D(dev);
      if ((!st.segFileHandle && !st.segNativeName) || !st.hasData) continue;
      const labelRow = csvLabelRow(dev);
      if (!labelRow) continue;
      st.segLabelRow = st.segNativeName
        ? await refreshOneLabelRowNative(st.segNativeName, labelRow.join(","), st.segLabelRow)
        : await refreshOneLabelRow(st.segFileHandle, labelRow.join(","), st.segLabelRow);
      st.segLabelDirty = false;
    }
    if (mergedSeg.deviceCount() > 1 && (S.mergedSegFileHandle || S.mergedSegNativeName)) {
      S.mergedSegLabelRow = S.mergedSegNativeName
        ? await refreshOneLabelRowNative(
            S.mergedSegNativeName, mergedSeg.labelRow().join(","), S.mergedSegLabelRow)
        : await refreshOneLabelRow(
            S.mergedSegFileHandle, mergedSeg.labelRow().join(","), S.mergedSegLabelRow);
    }
  } catch (e) {
    log(`分段檔標籤列更新失敗：${e.message}`);
  } finally {
    S.segBusy = false;
    if (allDevicesForExport().some((d) => D(d).segLabelDirty)) {
      for (const d of allDevicesForExport()) D(d).segLabelDirty = false;
      refreshSegLabelRow();
    }
  }
}

/* ---------------- Keithley Excel 匯出 ---------------- */
function ensureExcelJS() {
  if (window.ExcelJS) return Promise.resolve();
  log("載入 Excel 元件…");
  return new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js";
    s.onload = res;
    s.onerror = () => rej(new Error("ExcelJS 載入失敗（需網路）"));
    document.head.appendChild(s);
  });
}
function kSampleRows() {
  let bi = 0, r0 = NaN;
  return S.k.samples.map((s, idx) => {
    while (bi < S.k.baselines.length && S.k.baselines[bi].idx <= idx) {
      r0 = S.k.baselines[bi].r0; bi++;
    }
    const rr = kResponses(s.r, r0);
    return [s.elapsed, s.vSet.toFixed(3),
      Number.isFinite(s.v) ? s.v.toFixed(6) : "", Number.isFinite(s.i) ? s.i.toExponential(4) : "",
      fmtN(s.r), fmtN(r0), fmtN(rr[0]), fmtN(rr[1]), fmtN(rr[2]), fmtN(rr[3]), s.compliance ? 1 : 0,
      s.t.toLocaleString("zh-TW", { hour12: false })];
  });
}
async function kExportExcel() {
  if (!S.k.samples.length) { log("無資料可匯出。"); return; }
  try {
    await ensureExcelJS();
    const wb = new ExcelJS.Workbook();
    wb.creator = "OMX Web Serial";
    wb.created = new Date();

    // Report（含圖表）
    const rep = wb.addWorksheet("Report");
    rep.getCell("A1").value = "Gas Sensor Measurement Report";
    rep.getCell("A1").font = { size: 18, bold: true, color: { argb: "FF164B70" } };
    rep.getCell("A2").value = "Keithley 2400（" + (S.kLink === "gpib" ? "GPIB 橋接" : "Web Serial / RS-232") + "）";
    rep.getCell("A3").value =
      `Samples: ${S.k.samples.length} | Baselines: ${S.k.baselines.length} | 匯出時間：${new Date().toLocaleString("zh-TW", { hour12: false })}`;
    try {
      const png = $("mainChart").toDataURL("image/png").split(",")[1];
      const imgId = wb.addImage({ base64: png, extension: "png" });
      rep.addImage(imgId, "A5:H28");
    } catch (e) { rep.getCell("A5").value = "圖表擷取失敗：" + e.message; }

    // Data
    const ws = wb.addWorksheet("Data");
    ws.addRow([...csvHeader(), "DateTime"]);
    for (const r of kSampleRows()) ws.addRow(r);

    // Baselines
    const wb2 = wb.addWorksheet("Baselines");
    wb2.addRow(["Segment", "Index", "DateTime", "R0 (Ohm)", "Average N", "V_set (V)"]);
    S.k.baselines.forEach((b, n) => wb2.addRow(
      [n + 1, b.idx, b.time.toLocaleString("zh-TW", { hour12: false }), b.r0, b.count, b.vSet]));

    // Events
    const we = wb.addWorksheet("Events");
    we.addRow(["DateTime", "Type", "Message"]);
    for (const e of S.events) we.addRow(
      [e.t.toLocaleString("zh-TW", { hour12: false }), e.kind, e.msg]);

    // Summary
    const wsum = wb.addWorksheet("Summary");
    const valid = S.k.samples.filter((s) => s.valid).length;
    [["Parameter", "Value"],
     ["Instrument", "Keithley 2400 (" + (S.kLink === "gpib" ? "GPIB bridge" : "RS-232 / Web Serial") + ")"],
     ["Samples", S.k.samples.length],
     ["Valid samples", valid],
     ["Baselines", S.k.baselines.length],
     ["Sample interval (s)", S.interval],
     ["Current compliance (A)", S.k.comp],
     ["Response definitions", "R0/R, R/R0, (R-R0)/R0*100%, (R-R0)/R*100%"],
    ].forEach((r) => wsum.addRow(r));

    const buf = await wb.xlsx.writeBuffer();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([buf], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }));
    a.download = `keithley2400_${stamp()}.xlsx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    recordEvent("EXPORT", "Excel 已匯出（" + S.k.samples.length + " 筆）。");
  } catch (e) {
    log("Excel 匯出失敗：" + e.message);
  }
}

function updateRecUI() {
  const btn = $("btnRecToggle"), st = $("recState");
  if (!btn) return;
  btn.textContent = S.recording ? "停止記錄" : "開始記錄";
  btn.classList.toggle("recording", S.recording);
  if (st) { const t = $("recText"); if (t) t.textContent = S.recording ? "紀錄中" : "未記錄"; st.classList.toggle("rec-on", S.recording); }
  updateWorkflowUI();
}
async function writeTextToDir(dir, filename, text) {
  const h = await dir.getFileHandle(filename, { create: true });
  const w = await h.createWritable();
  await w.write(text);
  await w.close();
}
function downloadBytes(filename, bytes) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// 儲存已記錄的資料（電阻 CSV＋Response xlsx）（資料夾寫入優先，否則下載）；回傳是否已處置
// （存檔成功或已觸發下載）。使用者取消時回傳 false，資料保留不清空。
function recordedFiles() {
  const all = allDevicesForExport().filter((d) => D(d).recResRows.length);
  const multi = allDevicesForExport().length > 1 || (mergedRec && mergedRec.deviceCount() > 1);
  const st = stamp();
  const files = [];
  for (const dev of all) {
    const suf = OMXMulti.boardSuffix(multi, dev.id);
    files.push({ name: `gas_resistance_${st}${suf}.csv`, text: buildCSVText(D(dev).recResRows, dev) });
  }
  if (mergedRec && mergedRec.deviceCount() > 1 && mergedRec.rows.length) {
    files.push({ name: `gas_resistance_${st}_merged.csv`, text: mergedRec.buildText(mergedRec.rows) });
  }
  // Response：一個 xlsx、四分頁四公式（R/R0、R0/R、abs 兩式），含全部板通道
  const respBytes = OMXMulti.buildResponseXlsx(mergedResp, mergedRespInv);
  if (respBytes) files.push({ name: `gas_response_${st}.xlsx`, bytes: respBytes });
  return files;
}
async function saveRecordedRows() {
  const files = recordedFiles();
  if (!files.length) return true;
  const n = allDevicesForExport().reduce((sum, d) => sum + D(d).recResRows.length, 0);
  let saved = false, cancelled = false;
  const tryDir = async (dir) => {
    for (const f of files) await writeTextToDir(dir, f.name, f.bytes || f.text);
    log(`記錄停止，已寫入 ${dir.name}：${files.map((f) => f.name).join("、")}（共 ${n} 筆）。`);
  };
  await refreshNativeDir();
  if (S.nativeDir) {
    try {
      const invoke = tauriInvoke();
      for (const f of files) {
        if (f.bytes) await invoke("write_data_bytes", { filename: f.name, bytes: Array.from(f.bytes) });
        else await invoke("write_data_file", { filename: f.name, text: f.text });
      }
      log(`記錄停止，已寫入 ${S.nativeDir}：${files.map((f) => f.name).join("、")}（共 ${n} 筆）。`);
      saved = true;
    } catch (e) { log(`寫入儲存資料夾失敗：${e.message || e}，改請選擇資料夾。`); }
  }
  if (!saved && "showDirectoryPicker" in window) {
    try {
      if (S.dirHandle) { await tryDir(S.dirHandle); saved = true; }
    } catch (e) { log(`寫入已選資料夾失敗：${e.message}，改請選擇資料夾。`); }
    if (!saved) {
      try {
        const dir = await window.showDirectoryPicker({ mode: "readwrite" });
        await tryDir(dir); saved = true;
      } catch (e) {
        if (e.name === "AbortError") { cancelled = true; log("儲存已取消，記錄資料未寫出。"); }
        else log(`寫入資料夾失敗，改用下載：${e.message}`);
      }
    }
  }
  if (!saved && !cancelled) {
    for (const f of files) { if (f.bytes) downloadBytes(f.name, f.bytes); else downloadText(f.name, f.text); }
    log(`記錄停止，已下載 ${files.length} 個檔案（共 ${n} 筆）。`);
    saved = true;
  }
  return saved;
}

// S2：只有存檔成功（或已觸發下載）才清空各板與合併緩衝；取消則全保留。
async function stopRecording(download = true) {
  if (!S.recording) return;
  S.recording = false;
  updateRecUI();
  const saved = download ? await saveRecordedRows() : true;
  if (saved) {
    for (const dev of allDevicesForExport()) {
      const st = D(dev);
      st.recResRows = []; st.recSensRows = []; st.recSensRowsInv = [];
    }
    mergedRec = null; mergedResp = null; mergedRespInv = null;
    archivedDevices = [];
  } else {
    log("記錄資料仍保留，再按開始記錄會先重試儲存。");
  }
}

/* ---------------- ADC 校正 ---------------- */
function fmtAdc(v) { return String(parseFloat(Number(v).toFixed(4))); }
function fmtR(v) { return Number.isFinite(v) ? Number(v).toPrecision(4) : ""; }
/* ---------------- ADC 自動校正 ----------------
 * 原理（不依賴韌體內部分壓公式）：
 * 網頁只收到 ESP32 已換算好的電阻值（kΩ，見 S.dataBuf），不知道
 * 原始 ADC 計數與負載電阻，所以不用公式一次反推參考電壓，改用
 * 閉迴路試探：先以 +0.02 V 試探，量出「參考電壓每變 1 V、讀值變
 * 多少 kΩ」的斜率與方向，再依誤差逐步調整、每步不超過 0.10 V，
 * 直到讀值落在目標 ±1% 內。失敗時把原值送回，板子不留壞值。
 * 注意：校正的是整組 ADC，ADC1=A–D、ADC2=E–H、ADC3=I–L、
 * ADC4=M–P、ADC5=AA–DD、ADC6=EE–HH、ADC7=II–LL、ADC8=MM–PP，
 * 同一組的 4 個通道會一起受影響。ADC1–ADC4 用 y 指令送 Vcc1–Vcc4，
 * ADC5–ADC8 用 x 指令送 Vcc5–Vcc8。 */
function adcGroupForChannel(ch) {
  if (!ch) return -1;
  // 單字母 A–P：ADC1–ADC4（Vcc1–Vcc4，y 指令）
  if (/^[A-P]$/.test(ch)) return Math.floor((ch.charCodeAt(0) - 65) / 4);
  // 雙字母 AA–PP（須為重複字母）：ADC5–ADC8（Vcc5–Vcc8，x 指令）；
  // SA/HA/SB/HB 是電壓通道，不是電阻通道，不可校正
  if (/^([A-P])\1$/.test(ch)) return Math.floor((ch.charCodeAt(0) - 65) / 4) + 4;
  return -1;
}
function adcGroupChannels(group) {
  const letters = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P",
    "AA", "BB", "CC", "DD", "EE", "FF", "GG", "HH", "II", "JJ", "KK", "LL", "MM", "NN", "OO", "PP"];
  if (group < 0 || group > 7) return "";
  return letters.slice(group * 4, group * 4 + 4).join("、");
}
function medianOf(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitForFreshSamples(ch, fromSeq, need, timeoutMs, dev) {
  dev = dev || loadedDevice;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // 讀校正板自己的 seq/dataBuf（背景板快照由 withDevice 持續更新）
    if ((D(dev).seq[ch] || 0) >= fromSeq + need) return (D(dev).dataBuf[ch] || []).slice(-need);
    if (!D(dev).connected) throw new Error("連線已中斷");
    await sleepMs(200);
  }
  throw new Error("等不到新的量測資料（逾時）");
}
async function readChannelMedian(ch, dev) {
  dev = dev || loadedDevice;
  const need = Math.max(2, Math.ceil(7 / (S.interval || 1)));
  const timeoutMs = Math.max(20000, (need + 2) * (S.interval || 1) * 1000 + 5000);
  const samples = await waitForFreshSamples(ch, D(dev).seq[ch] || 0, need, timeoutMs, dev);
  return medianOf(samples);
}
async function sendAdcValues(vs, dev) {
  // y＝Vcc1–Vcc4（A–P），x＝Vcc5–Vcc8（AA–PP）；只送目標板
  await cmdRouter.sendAdcValues(vs, dev || loadedDevice, sleepMs);
}
async function sendRl(v, dev) {
  await cmdRouter.sendRl(v, dev || loadedDevice);
}
async function applyRl() {
  // RL 逐板獨立：作用於目前分頁板
  const dev = activeDevice;
  const v = parseFloat($("rlInput").value);
  if (!Number.isFinite(v) || v <= 0) { $("rlInput").value = S.rl; return; }
  S.rl = Math.round(v);
  $("rlInput").value = S.rl;
  saveSettings(); saveDevicesConfig();
  if (!S.connected || S.rl === S.rlSent) return;
  try { await sendRl(S.rl, dev); D(dev).rlSent = D(dev).rl; logDev(dev, `RL 已設為 ${D(dev).rl} Ω。`); }
  catch (e) { logDev(dev, `RL 送出失敗：${e.message}`); }
}

// 自動校正通道選單：按 ADC 組分 8 色，4 個通道一色。
// 淺色底＋深色字，展開的選單與收起的選單都看得清楚。
const AUTO_CAL_GROUP_COLORS = ["#dbeafe", "#dcfce7", "#fef3c7", "#fce7f3", "#e0e7ff", "#ffedd5", "#ede9fe", "#cffafe"];
function autoCalGroupColor(ch) {
  const g = adcGroupForChannel(ch);
  return g >= 0 ? AUTO_CAL_GROUP_COLORS[g] : "";
}
function refreshAutoCalChannels() {
  if (loadedDevice !== activeDevice) return;
  const sel = $("autoCalCh");
  if (!sel || !S.channels.length) return;
  const cur = sel.value;
  sel.innerHTML = "";
  // 只列可校正的電阻通道：SA/HA/SB/HB 是電壓通道，不進校正選單
  const calChs = S.channels.filter((ch) => adcGroupForChannel(ch) >= 0);
  for (const ch of calChs) {
    const o = document.createElement("option");
    o.value = ch; o.textContent = ch;
    o.style.backgroundColor = autoCalGroupColor(ch);
    o.style.color = "#111827";
    sel.appendChild(o);
  }
  if (calChs.includes(cur)) sel.value = cur;
  // 收起的選單跟著目前選到的通道換色
  sel.style.backgroundColor = autoCalGroupColor(sel.value);
  sel.style.color = "#111827";
  sel.onchange = () => {
    sel.style.backgroundColor = autoCalGroupColor(sel.value);
    sel.style.color = "#111827";
  };
}
let autoCalRunning = false;
async function autoCalibrate() {
  if (autoCalRunning) return;
  const ch = $("autoCalCh") ? $("autoCalCh").value : "";
  const target = $("autoCalR") ? parseFloat($("autoCalR").value) : NaN;
  if (!ch) { log("自動校正失敗：請先選擇通道。"); return; }
  if (!Number.isFinite(target) || target <= 0) {
    log("自動校正失敗：校正電阻需為大於 0 的數字（kΩ）。"); return;
  }
  const dev = activeDevice; // 校正釘住目前分頁板：切分頁不中斷、不串板
  if (!D(dev).connected || S.instrument !== "esp32") {
    log("自動校正失敗：需先連接 ESP32。"); return;
  }
  if (!D(dev).hasData || !D(dev).channels.includes(ch)) {
    logDev(dev, `自動校正失敗：尚未收到通道 ${ch} 的資料，請先連線並等首筆資料。`); return;
  }
  const group = adcGroupForChannel(ch);
  if (group < 0 || group > 7) {
    logDev(dev, `自動校正失敗：通道 ${ch} 無法對應到 ADC1–ADC8。`); return;
  }
  const orig = [...D(dev).adc];
  const origV = orig[group];
  const tol = target * 0.01;
  // 最佳值追蹤：最終留誤差最小的一組，而非最後一組；±1% 只是可接受門檻，不是停損點
  let bestV = origV, bestVs = [...orig], bestMeasured = NaN, bestErr = Infinity, origErr = Infinity;
  const noteBest = (v, vs, m) => {
    const e = Math.abs(m - target);
    if (e < bestErr) { bestErr = e; bestV = v; bestVs = [...vs]; bestMeasured = m; }
    return e;
  };
  autoCalRunning = true; autoCalDevice = dev;
  $("btnAutoCal").disabled = true;
  if (dev === activeDevice) $("autoCalState").textContent = "校正中…";
  try {
    logDev(dev, `自動校正開始：通道 ${ch}（${adcGroupChannels(group)}，ADC${group + 1}）目標 ${target} kΩ，現值 ADC${group + 1}=${fmtAdc(origV)} V；請確認該通道已接上標準電阻。`);
    let measured = await readChannelMedian(ch, dev);
    origErr = noteBest(origV, orig, measured);
    logDev(dev, `自動校正：通道 ${ch} 目前讀值 ${fmtR(measured)} kΩ（目標 ${target} kΩ，容許 ±1%）`);
    // 試探一步，量出方向與斜率
    if (origV >= 6) throw new Error("參考電壓已在 6 V 上限，無法再向上試探");
    let sent = [...orig];
    const probeV = Math.min(6, origV + 0.02);
    sent[group] = probeV;
    await sendAdcValues(sent, dev);
    const measuredProbe = await readChannelMedian(ch, dev);
    noteBest(probeV, sent, measuredProbe);
    let slope = (measuredProbe - measured) / (probeV - origV); // kΩ / V
    logDev(dev, `自動校正：試探 ADC${group + 1} ${fmtAdc(origV)}→${fmtAdc(probeV)} V，讀值 ${fmtR(measured)}→${fmtR(measuredProbe)} kΩ`);
    if (!Number.isFinite(slope) || Math.abs(slope) < 0.5) {
      throw new Error("試探變化太小，無法判斷調整方向（讀值不穩或該組 ADC 不影響此通道）");
    }
    let curV = probeV, curMeasured = measuredProbe;
    let noImprove = 0;
    for (let i = 0; i < 10; i++) {
      if (bestErr <= target * 0.001) break;
      if (noImprove >= 2) break;
      let dv = (target - curMeasured) / slope * 0.8;
      dv = Math.max(-0.10, Math.min(0.10, dv));
      if (Math.abs(dv) < 0.001) dv = Math.sign(dv || 1) * 0.001;
      const nextV = Math.max(0.1, Math.min(6, curV + dv));
      if (nextV === curV) break;
      const prevV = curV, prevMeasured = curMeasured;
      sent = [...sent]; sent[group] = nextV;
      await sendAdcValues(sent, dev);
      curMeasured = await readChannelMedian(ch, dev);
      curV = nextV;
      if (Math.abs(nextV - prevV) > 0.0005 && Math.abs(curMeasured - prevMeasured) > 0.05) {
        const ns = (curMeasured - prevMeasured) / (nextV - prevV);
        if (Number.isFinite(ns) && Math.abs(ns) >= 0.5) slope = ns;
      }
      const prevBest = bestErr;
      noteBest(curV, sent, curMeasured);
      if (bestErr < prevBest) noImprove = 0; else noImprove++;
      logDev(dev, `自動校正：第 ${i + 1} 次調整 ADC${group + 1}=${fmtAdc(curV)} V，讀值 ${fmtR(curMeasured)} kΩ`);
    }
    // 回到最佳值（若板子目前不在最佳值上，先送回）
    if (curV !== bestV) { await sendAdcValues(bestVs, dev); }
    D(dev).adc = bestVs; saveDevicesConfig(); if (dev === activeDevice) saveSettings();
    if (bestErr <= tol) {
      if (!D(dev).calDone.includes(group)) D(dev).calDone.push(group);
      updateCalIndicators(); updateWorkflowUI();
      if (dev === activeDevice) $("autoCalState").textContent = `已校正：ADC${group + 1} ${fmtAdc(origV)}→${fmtAdc(bestV)} V（${fmtR(bestMeasured)} kΩ）`;
      logDev(dev, `自動校正完成：通道 ${ch} ${fmtR(bestMeasured)} kΩ，ADC${group + 1} 由 ${fmtAdc(origV)} V 改為 ${fmtAdc(bestV)} V（y${bestVs.slice(0, 4).map(fmtAdc).join(" ")} / x${bestVs.slice(4, 8).map(fmtAdc).join(" ")}）。`);
    } else if (bestV !== origV) {
      if (dev === activeDevice) $("autoCalState").textContent = `未達 ±1%，已保留最佳值：ADC${group + 1} ${fmtAdc(bestV)} V（${fmtR(bestMeasured)} kΩ）`;
      logDev(dev, `自動校正未達 ±1%（最佳 ${fmtR(bestMeasured)} kΩ），已保留最佳值 ADC${group + 1}=${fmtAdc(bestV)} V。`);
    } else {
      try { await sendAdcValues(orig, dev); } catch { /* 還原失敗也如實記錄 */ }
      D(dev).adc = orig; saveDevicesConfig();
      if (dev === activeDevice) $("autoCalState").textContent = "失敗，已還原原值";
      logDev(dev, `自動校正失敗：10 次調整後仍未進入 ±1%（目前 ${fmtR(curMeasured)} kΩ）；已還原 ADC${group + 1}=${fmtAdc(origV)} V。`);
    }
  } catch (e) {
    // 失敗時留最佳值（若有進步），否則還原原值
    const keepBest = bestV !== origV && bestErr < origErr;
    const restoreVs = keepBest ? bestVs : orig;
    try { await sendAdcValues(restoreVs, dev); } catch { /* 還原失敗也如實記錄 */ }
    D(dev).adc = restoreVs; saveDevicesConfig();
    if (keepBest) {
      if (dev === activeDevice) $("autoCalState").textContent = `未達目標，已保留最佳值：ADC${group + 1} ${fmtAdc(bestV)} V（${fmtR(bestMeasured)} kΩ）`;
      logDev(dev, `自動校正失敗：${e.message}；已保留最佳值 ADC${group + 1}=${fmtAdc(bestV)} V。`);
    } else {
      if (dev === activeDevice) $("autoCalState").textContent = "失敗，已還原原值";
      logDev(dev, `自動校正失敗：${e.message}；已還原 ADC${group + 1}=${fmtAdc(origV)} V。`);
    }
  } finally {
    autoCalRunning = false;
    autoCalDevice = null;
    $("btnAutoCal").disabled = false;
    if (dev === activeDevice) { updateCalIndicators(); updateWorkflowUI(); }
  }
}

/* ---------------- 事件綁定 ---------------- */
// 回報：把日誌尾段＋版本＋通道表送到 /api/report 開 GitHub issue。
// 預覽站（8793）無 token 時只做 dry-run；正式站 Function 需設 GITHUB_TOKEN。
let reporting = false;
function buildReportPayload() {
  const box = $("logBox");
  const lines = box ? [...box.children].slice(-50).map((d) =>
    d.textContent.replace(/^(\d\d:\d\d:\d\d)/, "$1 ")) : [];
  return {
    log: lines.join("\n"),
    version: APP_VERSION,
    url: location.href,
    channels: S.channels.join(","),
    devices: sortedDevices().map((d) => `${d.id}:${d.name}:${D(d).channels.length}ch:${D(d).connected ? "on" : "off"}`).join(";"),
    instrument: S.instrument,
    mode: S.mode,
    userAgent: navigator.userAgent,
    time: new Date().toISOString(),
    timeLocal: new Date().toLocaleString("zh-TW", { hour12: false }),
  };
}
async function reportIssue() {
  const btn = $("btnReport"), st = $("reportStatus");
  if (reporting) return;
  reporting = true;
  if (btn) btn.disabled = true;
  if (st) st.textContent = "回報中…";
  try {
    const res = await fetch("/api/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildReportPayload()),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.dry_run) {
      log(`回報測試（未真的開 issue）：標題「${data.title}」，內文 ${data.body.length} 字。`);
      if (st) st.textContent = "測試已送出（未開 issue）";
    } else {
      log(`已回報：issue #${data.number} ${data.url}`);
      if (st) st.textContent = `已回報 #${data.number}`;
    }
  } catch (e) {
    log(`回報失敗：${e.message}`);
    if (st) st.textContent = "回報失敗";
  } finally {
    reporting = false;
    if (btn) btn.disabled = false;
  }
}

function bindEvents() {
  $("btnConnect").onclick = connectSerial;
  const rb = $("btnReport");
  if (rb) rb.onclick = reportIssue;
  $("btnDisconnect").onclick = async () => { await disconnectSerial(activeDevice); await forgetDevice(activeDevice); };

  $("instSel").onchange = (e) => setInstrument(e.target.value);

  // Keithley 控制
  $("btnKVolt").onclick = kApplyVoltage;
  $("kVolt").onchange = kApplyVoltage;
  $("kComp").onchange = kApplyCompliance;
  $("btnKOutput").onclick = kToggleOutput;
  $("btnKPause").onclick = kTogglePause;
  $("btnKBase").onclick = kSetBase;
  $("btnKExcel").onclick = kExportExcel;

  // 負載電阻 RL：改值後按「設置」送 r 指令（全通道共用，韌體斷電回 47000）；
  // 輸入框失焦時也套用同一邏輯，同一值不會重複送
  $("rlInput").onchange = applyRl;
  $("btnRlSet").onclick = applyRl;

  // Agilent 34401A 控制
  $("aFunc").onchange = async (e) => {
    S.a.func = e.target.value;
    aBuildRanges();
    saveSettings();
    aUpdateLive(S.a.last);
    if (S.connected && S.instrument === "agilent" && S.a.ready) {
      try { await agilentApplyConfig(); } catch (err) { log("套用設定失敗：" + err.message); }
    }
  };
  $("aRange").onchange = async (e) => {
    S.a.range = e.target.value;
    saveSettings();
    if (S.connected && S.instrument === "agilent" && S.a.ready) {
      try { await agilentApplyConfig(); } catch (err) { log("套用設定失敗：" + err.message); }
    }
  };
  $("aNplc").onchange = async (e) => {
    S.a.nplc = e.target.value;
    saveSettings();
    if (S.connected && S.instrument === "agilent" && S.a.ready) {
      try { await agilentApplyConfig(); } catch (err) { log("套用設定失敗：" + err.message); }
    }
  };
  $("btnAApply").onclick = aApplyUi;
  $("btnAMeasure").onclick = aToggleMeasure;
  $("btnAExcel").onclick = aExportExcel;

  // 實體拔線時進自動重連（不斷場次、不重置記錄）；重插出現新埠時立刻重試
  if ("serial" in navigator && navigator.serial.addEventListener) {
    navigator.serial.addEventListener("disconnect", (e) => {
      // 逐板認埠：只斷該埠所屬板，其他板與量測倒數不受影響
      const dev = devices.find((d) => D(d).connected && D(d).port === e.target);
      if (dev) handleUnexpectedDisconnect(dev);
    });
    navigator.serial.addEventListener("connect", () => {
      for (const dev of devices) if (D(dev).reconnecting) tryAutoReconnect(dev);
    });
  }

  // 自動分段存檔：每 5 秒檢查一次是否到段
  setInterval(() => {
    if (S.segMs > 0 && anyConnected() && anyHasData() &&
        (allDevicesForExport().some((d) => D(d).csvRows.length) || mergedSeg.rows.length) &&
        performance.now() - S.segStart >= S.segMs) {
      flushSegment();
    }
  }, 5000);

  refreshNativeDir();
  $("btnPickDir").onclick = async () => {
    const invoke = tauriInvoke();
    if (invoke && window.__TAURI__.dialog) {
      try {
        const dir = await window.__TAURI__.dialog.open({ directory: true });
        if (!dir) return;
        const st = await invoke("get_settings");
        st.data_folder = dir;
        await invoke("save_settings", { settings: st });
        S.nativeDir = dir;
        for (const d of allDevicesForExport()) {
          D(d).segFileHandle = null; D(d).segNativeName = null; D(d).segLabelRow = null;
        }
        S.mergedSegFileHandle = null; S.mergedSegNativeName = null;
        S.mergedSegLabelRow = null; S.segBaseStamp = null;
        $("dirName").textContent = dir;
        log(`儲存資料夾：${dir}（自動分段存檔與開啟儲存資料夾共用）。`);
      } catch (e) {
        log(`選擇資料夾失敗：${e.message || e}`);
      }
      return;
    }
    if (!("showDirectoryPicker" in window)) {
      log("此瀏覽器不支援選擇資料夾，分段將以自動下載方式保存。");
      return;
    }
    try {
      S.dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      for (const d of allDevicesForExport()) { D(d).segFileHandle = null; D(d).segLabelRow = null; }
      S.mergedSegFileHandle = null; S.mergedSegLabelRow = null; S.segBaseStamp = null;
      $("dirName").textContent = S.dirHandle.name;
      log(`儲存資料夾：${S.dirHandle.name}（此分頁開啟期間有效）。`);
    } catch (e) {
      if (e.name !== "AbortError") log(`選擇資料夾失敗：${e.message}`);
    }
  };
  if (!("showDirectoryPicker" in window) && !tauriInvoke()) {
    $("btnPickDir").disabled = true;
  }

  $("segSel").onchange = (e) => {
    S.segMs = parseInt(e.target.value, 10) || 0;
    S.segStart = performance.now();
    saveSettings();
    log(S.segMs ? `自動分段存檔：每 ${e.target.selectedOptions[0].text}存一段。` : "自動分段存檔：關閉。");
  };

  $("intervalInput").onchange = (e) => {
    S.interval = Math.max(1, parseInt(e.target.value, 10) || 1);
    if (typeof mainChart !== "undefined" && mainChart) mainChart.gapSec = S.interval * 3 + 2;
    saveSettings();
  };
  $("baudSel").onchange = saveSettings;
  $("connModeSel").onchange = () => { updateConnModeUI(); saveSettings(); };
  $("gpibAddr").onchange = saveSettings;
  $("btnGpibLaunch").onclick = () => {
    window.location.href = "keithley-bridge://start";
    log("已嘗試啟動本機橋接程式（需先執行過 install_protocol.bat 註冊協定；Chrome 首次會要求確認）。");
  };

  $("btnAutoCal").onclick = autoCalibrate;

  $("btnMode").onclick = () => {
    S.mode = S.mode === "RESISTANCE" ? "SENSITIVITY" : "RESISTANCE";
    const isSens = S.mode === "SENSITIVITY";
    $("btnMode").textContent = isSens ? "靈敏度模式" : "電阻模式";
    $("btnMode").classList.toggle("on", isSens);
    $("chartTitle").textContent = isSens ? `即時監控圖 — 靈敏度 (${S.sensRatio})` : "即時監控圖 — 電阻 (kΩ)";
    $("btnSensRatio").style.visibility = isSens ? "visible" : "hidden";
    rebuildMainChart();
    saveDevicesConfig();
    log(`切換為${isSens ? "靈敏度" : "電阻"}模式。`);
  };

  $("btnSensRatio").onclick = () => {
    S.sensRatio = S.sensRatio === "R/R0" ? "R0/R" : "R/R0";
    $("btnSensRatio").textContent = S.sensRatio;
    $("chartTitle").textContent = `即時監控圖 — 靈敏度 (${S.sensRatio})`;
    rebuildMainChart();
    saveDevicesConfig();
    log(`靈敏度切換為 ${S.sensRatio}。`);
  };

  $("btnLegend").onclick = () => {
    S.legendMode = S.legendMode === "top" ? "end" : "top";
    applyLegendMode();
    saveSettings();
    log(`圖例切換為${S.legendMode === "top" ? "上方橫排圖例" : "右側直排標籤"}。`);
  };

  $("btnR0").onclick = () => {
    // 手動設置只作用於目前分頁板；量測模式自動設置才逐板全部（setRairAll）
    if (!setRairLoaded()) { log("尚無資料，無法設置 Rair。"); return; }
    activeDevice.rairStale = false;
    renderTabs();
    logDev(activeDevice, "設置 Rair 成功（以目前最新值為基準）。");
  };

  $("btnRecToggle").onclick = async () => {
    if (S.recording) { stopRecording(true); return; }
    // 上次停止時取消儲存、資料仍保留：先重試儲存，存好再開始新記錄
    if (allDevicesForExport().some((d) => D(d).recResRows.length)) {
      const saved = await saveRecordedRows();
      if (!saved) { log("尚有未儲存的記錄資料，請先完成儲存再開始新記錄。"); return; }
      for (const d of allDevicesForExport()) {
        const st = D(d); st.recResRows = []; st.recSensRows = []; st.recSensRowsInv = [];
      }
      mergedRec = null; mergedResp = null; mergedRespInv = null; archivedDevices = [];
    }
    if (!anyHasData()) { log("尚未收到通道資料，無法開始記錄。"); return; }
    S.recording = true;
    for (const d of devices) {
      const st = D(d); st.recResRows = []; st.recSensRows = []; st.recSensRowsInv = [];
    }
    startMergedRec();
    updateRecUI();
    log(devices.length > 1 ? "開始手動記錄（全部板同步，存檔輸出各板電阻＋合併 CSV＋Response xlsx）。" : "開始手動記錄。");
  };

  window.__omxMeasure = {
    set(gas, conc) {
      S.measureGas = gas; S.measureConc = conc; // 共用一份，濃度欄同步各板與合併檔
      mergedSeg.measureGas = gas;
      if (mergedRec) mergedRec.measureGas = gas;
      for (const r of respRecorders()) r.measureGas = gas;
    },
    clear() {
      S.measureGas = null; S.measureConc = null;
      mergedSeg.measureGas = null;
      if (mergedRec) mergedRec.measureGas = null;
      for (const r of respRecorders()) r.measureGas = null;
    },
    async startRecord() { if (!S.recording) await $("btnRecToggle").onclick(); return S.recording; },
    stopRecord() { if (S.recording) stopRecording(true); },
    setRair() { setRairAll(); }, // 背景結束逐板設置，斷線板跳過標 Rair!
  };
  // M2：碼表改以 performance.now() 時間戳計時，不再數 setInterval tick，
  // 背景分頁計時器被節流也不會落後——回來時由時間戳直接算出正確秒數。
  // 開始／歸零：兩顆按鈕在計時跑著時都是「歸零」，在哪邊按就在哪邊歸零；
  // 沒跑時左邊是「計時開始」、右邊是「計時開始，設置Rair」。
  const syncTimerBtn = () => {
    $("btnTimerToggle").textContent = S.timerRunning ? "歸零" : "計時開始";
    $("btnTimerStartR0").textContent = S.timerRunning ? "歸零" : "計時開始，設置Rair";
  };
  const resetTimer = () => {
    S.timerRunning = false; S.timerStartMs = 0; S.timerAccumMs = 0; S.timerSec = 0; drawTimer();
    syncTimerBtn();
  };
  const startTimer = (withR0) => {
    S.timerRunning = true; S.timerStartMs = performance.now();
    if (withR0 && S.instrument === "esp32") captureR0All(); // 計時共用：逐板取 5 秒前即時值當 R0
    syncTimerBtn();
  };
  $("btnTimerToggle").onclick = () => {
    if (S.timerRunning) resetTimer();
    else startTimer(false);
  };
  $("btnTimerStartR0").onclick = () => {
    if (S.timerRunning) resetTimer();
    else startTimer(true);
  };
  setInterval(() => {
    if (S.timerRunning) {
      S.timerSec = Math.floor((S.timerAccumMs + performance.now() - S.timerStartMs) / 1000);
      drawTimer();
    }
  }, 1000);

  $("btnChPrev").onclick = () => { S.chView = "page"; if (S.chPage > 0) S.chPage--; renderChannelGrid(); };
  $("btnChNext").onclick = () => {
    S.chView = "page";
    if ((S.chPage + 1) * 16 < S.channels.length) S.chPage++;
    renderChannelGrid();
  };
  $("btnChAll").onclick = () => { S.chView = "all"; renderChannelGrid(); };

  const ruleIds = [
    ["ruleResEn", "resistance", "enabled"], ["ruleResMin", "resistance", "min"], ["ruleResMax", "resistance", "max"],
    ["ruleSensEn", "sensitivity", "enabled"], ["ruleSensMin", "sensitivity", "min"], ["ruleSensMax", "sensitivity", "max"],
  ];
  for (const [id, key, prop] of ruleIds) {
    $(id).onchange = (e) => {
      const v = prop === "enabled" ? e.target.checked : parseFloat(e.target.value);
      S.rules[key][prop] = v;
      saveSettings();
    };
  }

  // M2：分頁隱藏時盡力先把當前分段寫出（背景計時器會被節流到約 1 分鐘一次，
  // 不能只靠它）；回到可見時 Wake Lock 已被瀏覽器自動釋放，需重新請求。
  // 下載模式跳過隱藏寫出：沒選資料夾時每次切分頁都會觸發一次下載跳窗；
  // 只在資料夾模式才寫出（無聲寫入）。下載模式仍靠分段計時與關頁下載。
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (S.recording && S.dirHandle &&
          (allDevicesForExport().some((d) => D(d).csvRows.length) || mergedSeg.rows.length)) {
        flushSegment().catch(() => {});
      }
    } else if (anyConnected()) {
      requestWakeLock();
    }
  });

  window.addEventListener("beforeunload", (e) => {
    // Keithley 安全：盡力關閉 Output（不等待回應；GPIB 經 WebSocket 同步送出）
    if (S.instrument === "keithley" && S.connected && S.k.outputOn) {
      try { writeLine(":OUTP OFF\n").catch(() => {}); } catch {}
    }
    if (S.recording) {
      for (const f of recordedFiles()) downloadText(f.name, f.text);
    }
    // M6：記錄中或仍有未寫出的分段資料時，跳出離開確認，避免整段資料靜默遺失。
    const anyRows = allDevicesForExport().some((d) => {
      const st = D(d);
      return st.csvRows.length || st.prevDownloadRows.length || st.recResRows.length;
    }) || mergedSeg.rows.length;
    if (S.recording || anyRows) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // Ctrl+1…9 切分頁（量測模式空白鍵／Enter 不受影響）
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    const m = /^Digit([1-9])$/.exec(e.code || "");
    if (!m) return;
    const dev = sortedDevices()[Number(m[1]) - 1];
    if (dev) { e.preventDefault(); switchDevice(dev); }
  });
  document.addEventListener("click", (e) => {
    const menu = $("deviceMenu");
    if (menu && !menu.hidden && !e.composedPath().includes(menu)) closeDeviceMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDeviceMenu();
  });
}

function fmtHMS(sec) {
  const h = String(Math.floor(sec / 3600)).padStart(2, "0");
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}
function currentTimerSec() {
  return S.timerRunning ? Math.floor((S.timerAccumMs + performance.now() - S.timerStartMs) / 1000) : S.timerSec;
}
function drawTimer() {
  $("timerDisplay").textContent = fmtHMS(S.timerSec);
}

/* ---------------- Sensor 標籤 ---------------- */
// 通道對應的氣體標籤，僅供對照看，不影響量測。32 通道 A–P＋AA–PP：A=CO、B=NO2、C=H2S、D 無 sensor、
// E=CH4、F=EtOH、G=CH2-4、H=H2、I=VOCs、J=NH3、K–P 與 AA–PP 無 sensor；可在 textbox 直接改，改動隨設定存 localStorage。
// 注意：標籤 input 只能用 data-sensor-ch，不可用 data-ch——通道卡也用 data-ch，
// updateLiveUI／refreshSparks 是用 querySelector('[data-ch="..."]') 找通道卡，
// 若標籤 input 也叫 data-ch 且在左側邊欄先出現，就會被誤認成通道卡，
// 再對 input 取 .ch-val（null）的 textContent 會丟錯，readLoop 會誤判為讀取失敗而重連。
const SENSOR_CHS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "AA", "BB", "CC", "DD", "EE", "FF", "GG", "HH", "II", "JJ", "KK", "LL", "MM", "NN", "OO", "PP"];
const SENSOR_DEFAULTS = { A: "CO", B: "NO2", C: "H2S", D: "", E: "CH4", F: "EtOH", G: "CH2-4", H: "H2", I: "VOCs", J: "NH3", K: "", L: "", M: "", N: "", O: "", P: "", AA: "", BB: "", CC: "", DD: "", EE: "", FF: "", GG: "", HH: "", II: "", JJ: "", KK: "", LL: "", MM: "", NN: "", OO: "", PP: "" };
const SUB_DIGITS = { "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉" };
const SUB_TO_DIGIT = Object.fromEntries(Object.entries(SUB_DIGITS).map(([d,sub])=>[sub,d]));
function sensorSub(s) { return String(s).replace(/[₀-₉]/g, c => SUB_TO_DIGIT[c] || c); }
function sensorTags(dev) {
  const src = dev ? D(dev).sensorTags : S.sensorTags;
  const t = {};
  for (const ch of SENSOR_CHS) {
    const v = src && src[ch];
    t[ch] = typeof v === "string" ? sensorSub(v) : (SENSOR_DEFAULTS[ch] || "");
  }
  return t;
}
function renderSensorBox() {
  const grid = $("sensorGrid");
  if (!grid) return;
  if (!S.sensorTags || typeof S.sensorTags !== "object") S.sensorTags = {};
  const tags = sensorTags();
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  grid.innerHTML = "";
  for (const ch of SENSOR_CHS) {
    const d = document.createElement("div");
    d.className = "sensor-tag" + (tags[ch] ? "" : " empty");
    d.innerHTML = `<span class="sensor-ch">${ch}</span>` +
      `<input type="text" class="sensor-input" data-sensor-ch="${ch}" value="${esc(tags[ch])}" placeholder="無 sensor" spellcheck="false" autocomplete="off">`;
    grid.appendChild(d);
  }
  grid.querySelectorAll(".sensor-input").forEach(inp => {
    inp.addEventListener("input", () => {
      S.sensorTags[inp.dataset.sensorCh] = inp.value;
      inp.closest(".sensor-tag").classList.toggle("empty", !inp.value.trim());
      saveSettings(); saveDevicesConfig();
    });
    inp.addEventListener("blur", () => {
      const v = sensorSub(inp.value.trim());
      inp.value = v;
      S.sensorTags[inp.dataset.sensorCh] = v;
      inp.closest(".sensor-tag").classList.toggle("empty", !v);
      saveSettings(); saveDevicesConfig();
      mergedSeg.updateLabels(activeDevice.id, sensorTags(activeDevice));
      if (mergedRec) mergedRec.updateLabels(activeDevice.id, sensorTags(activeDevice));
      for (const r of respRecorders()) r.updateLabels(activeDevice.id, sensorTags(activeDevice));
      refreshSegLabelRow(); // 標籤改過，分段檔首列跟著更新
    });
    inp.addEventListener("keydown", e => { if (e.key === "Enter") inp.blur(); });
  });
  const btn = $("btnSensorReset");
  if (btn && !btn._bound) {
    btn._bound = true;
    btn.onclick = () => {
      S.sensorTags = { ...SENSOR_DEFAULTS };
      saveSettings(); saveDevicesConfig();
      mergedSeg.updateLabels(activeDevice.id, sensorTags(activeDevice));
      if (mergedRec) mergedRec.updateLabels(activeDevice.id, sensorTags(activeDevice));
      for (const r of respRecorders()) r.updateLabels(activeDevice.id, sensorTags(activeDevice));
      renderSensorBox();
      refreshSegLabelRow(); // 標籤還原，分段檔首列跟著更新
    };
  }
}

/* ---------------- 設定存取 ---------------- */
function saveSettings() {
  const c = store.load();
  c.baud = $("baudSel").value;
  c["baud_" + S.instrument] = $("baudSel").value;
  c.interval = S.interval; c.rules = S.rules;
  // 舊單台欄位只由板1寫入（降版相容）；多裝置設定存 omx.devices
  if (!activeDevice || activeDevice.id === 1) {
    c.adc = S.adc; c.rl = S.rl; c.sensorTags = S.sensorTags;
  }
  c.segMs = S.segMs; c.instrument = S.instrument; c.kVolt = S.k.vSet; c.kComp = S.k.comp;
  c.legendMode = S.legendMode;
  c.kLink = $("connModeSel").value; c.gpibAddr = $("gpibAddr").value;
  c["gpibAddr_" + S.instrument] = $("gpibAddr").value;
  c.aFunc = S.a.func; c.aRange = S.a.range; c.aNplc = S.a.nplc;
  store.save(c);
  saveDevicesConfig();
}
function loadSettings() {
  const c = store.load();
  /* 桌面版只有 ESP32（無儀器模式）：舊設定存了儀器模式也強制切回 ESP32 */
  c.instrument = "esp32";
  S.instrument = "esp32";
  $("instSel").value = "esp32";
  applyInstrumentUI("esp32");
  if (c.baud && BAUDS[S.instrument].includes(c.baud)) $("baudSel").value = c.baud;
  const savedBaud = c["baud_" + S.instrument];
  if (savedBaud && BAUDS[S.instrument].includes(savedBaud)) $("baudSel").value = savedBaud;
  if (c.kLink === "gpib" || c.kLink === "serial") $("connModeSel").value = c.kLink;
  updateConnModeUI();
  if (c.aFunc && AGILENT_FUNCS[c.aFunc]) { S.a.func = c.aFunc; $("aFunc").value = c.aFunc; }
  aBuildRanges();
  if (c.aRange && AGILENT_FUNCS[S.a.func].ranges.includes(c.aRange)) {
    S.a.range = c.aRange; $("aRange").value = c.aRange;
  }
  if (c.aNplc) { S.a.nplc = c.aNplc; $("aNplc").value = c.aNplc; }
  if (S.instrument === "agilent") aUpdateLive(NaN);
  if (Number.isFinite(c.kVolt) && c.kVolt >= 0 && c.kVolt <= 5) {
    S.k.vSet = c.kVolt; $("kVolt").value = c.kVolt;
  }
  if (Number.isFinite(c.kComp) && c.kComp > 0 && c.kComp <= 1) {
    S.k.comp = c.kComp; $("kComp").value = c.kComp;
  }
  if (c.interval) { S.interval = c.interval; $("intervalInput").value = c.interval; }
  if (c.segMs) {
    // 1 小時選項已移除：舊設定自動遷移為 30 分鐘
    S.segMs = c.segMs === 3600000 ? 1800000 : c.segMs;
    $("segSel").value = String(S.segMs);
    if ($("segSel").value !== String(S.segMs)) { S.segMs = 0; $("segSel").value = "0"; }
  }
  if (Array.isArray(c.adc) && (c.adc.length === 8 || c.adc.length === 4)) {
    // 舊設定只有 4 組（ADC1–ADC4），後 4 組補韌體預設值 3.32794
    S.adc = c.adc.length === 8 ? c.adc : [...c.adc, 3.32794, 3.32794, 3.32794, 3.32794];
  }
  if (Number.isFinite(c.rl) && c.rl > 0) S.rl = Math.round(c.rl);
  $("rlInput").value = S.rl;
  if (c.rules) {
    Object.assign(S.rules.resistance, c.rules.resistance || {});
    Object.assign(S.rules.sensitivity, c.rules.sensitivity || {});
    $("ruleResEn").checked = S.rules.resistance.enabled;
    $("ruleResMin").value = S.rules.resistance.min;
    $("ruleResMax").value = S.rules.resistance.max;
    $("ruleSensEn").checked = S.rules.sensitivity.enabled;
    $("ruleSensMin").value = S.rules.sensitivity.min;
    $("ruleSensMax").value = S.rules.sensitivity.max;
  }
  if (c.sensorTags && typeof c.sensorTags === "object") {
    for (const ch of SENSOR_CHS) {
      if (typeof c.sensorTags[ch] === "string") S.sensorTags[ch] = c.sensorTags[ch];
    }
  }
  if (c.legendMode === "top" || c.legendMode === "end") S.legendMode = c.legendMode;
  renderSensorBox();
}

/* ---------------- 外觀模式（單顆按鈕循環：白 → 黑 → 系統） ---------------- */
const THEME_MODES = ["light", "dark", "system"];
const THEME_LABELS = { light: "白模式", dark: "黑模式", system: "與系統一致" };
function resolveTheme(mode) {
  if (mode === "light") return "light";
  if (mode === "dark") return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}
function applyTheme(mode) {
  if (!THEME_MODES.includes(mode)) mode = "dark";
  document.documentElement.dataset.theme = resolveTheme(mode);
  document.documentElement.dataset.themeMode = mode;
  S.theme = mode;
  const btn = $("btnTheme");
  if (btn) btn.title = `${THEME_LABELS[mode]}（點按切換）`;
  if (typeof mainChart !== "undefined" && mainChart) mainChart.redraw();
  const c = store.load(); c.theme = mode; store.save(c);
}
function initTheme() {
  const c = store.load();
  applyTheme(THEME_MODES.includes(c.theme) ? c.theme : "dark");
  const btn = $("btnTheme");
  if (btn) btn.onclick = () => {
    const next = THEME_MODES[(THEME_MODES.indexOf(S.theme) + 1) % THEME_MODES.length];
    applyTheme(next);
  };
  // 系統模式：跟著 OS 淺／深色即時切換
  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (S.theme === "system") applyTheme("system");
  });
}

/* ---------------- 啟動 ---------------- */
initCharts();
loadSettings();
initDevices(); // 多裝置：舊單台設定遷移為板1，或還原 omx.devices 分頁
initTheme();
bindEvents();
applyLegendMode();
syncDeviceUI();
drawTimer();
if (!("serial" in navigator)) {
  log("提醒：此瀏覽器不支援 Web Serial API，請使用 Chrome / Edge 開啟本頁。");
} else {
  const instName = S.instrument === "keithley" ? "Keithley 2400"
    : S.instrument === "agilent" ? "Agilent 34401A" : "ESP32";
  log(`就緒。目前儀器為 ${instName}，按分頁列「＋」新增裝置，或在分頁上按右鍵連接。`);
}
