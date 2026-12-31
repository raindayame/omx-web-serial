/* Copyright (c) 2026 沃邁克科技股份有限公司 (OMX, Odor Micro eXplorer Technology Co., Ltd.) and Z.H.S
   SPDX-License-Identifier: MIT */
/* OMX 多裝置核心邏輯（純邏輯、無 DOM）：瀏覽器與 Node 測試共用同一份。
 * 內容：編號分配（只增不重用）、合併 CSV 對齊（forward-fill／gap 留空）、
 * 裝置設定遷移、校正／RL 指令路由（只送目標板）、
 * 桌面版 COM 號對照（Web Serial getInfo 的 VID/PID × 原生列舉）。 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OMXMulti = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EXTRA_CHS = ["SA", "HA", "SB", "HB"];

  function csvCell(v) {
    const s = String(v == null ? "" : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /* 編號只增不重用：移除板2 後新增的是板3，避免合併 CSV 前綴撞名。 */
  class IdAllocator {
    constructor(nextId) {
      this.next = Number.isFinite(nextId) && nextId >= 1 ? Math.floor(nextId) : 1;
    }
    peek() { return this.next; }
    allocate() { return this.next++; }
    /* 已有裝置 id 時把 next 推到 max+1 之後（舊設定缺 nextDeviceId 時）。 */
    ensureBeyond(ids) {
      for (const id of ids || []) if (Number.isFinite(id) && id >= this.next) this.next = id + 1;
      return this.next;
    }
  }

  /* 通道表拆分：主通道（A–P／AA–PP…）在前，SA/HA/SB/HB 依規格 §7
   * 在合併檔移到該板 TEMP/HUMD 之後；各板原始檔維持原順序不動。 */
  function splitChannels(channels) {
    const list = Array.isArray(channels) ? channels : [];
    return {
      main: list.filter((ch) => !EXTRA_CHS.includes(ch)),
      extra: EXTRA_CHS.filter((ch) => list.includes(ch)),
    };
  }

  /* 合併 CSV 記錄器。
   * 版面（欄位）可中途擴充：新板第一筆資料到達時才加入，先前已寫的列
   * 在正確位置補空白（該板尚未收到第一筆＝留空，規格 §7）。
   * 已加入的板即使被移除也保留欄位、後續留空（規格 §3）。
   * forward-fill：任一板新列觸發一列合併列，其他已連線板填上一筆值；
   * gap（斷線／移除／尚未第一筆）期間留空，不跨 gap 補舊值。 */
  class MergedRecorder {
    constructor(opts) {
      opts = opts || {};
      this.measureGas = opts.measureGas || null;
      this.devices = []; // [{id, main, extra, labels, last:[], hasValue, gap}]
      this.rows = [];
      this.prevDownloadRows = [];
    }
    deviceCount() { return this.devices.length; }
    has(id) { return this.devices.some((d) => d.id === id); }
    colCountOf(d) { return d.main.length + 2 + d.extra.length; }
    totalCols() {
      return 1 + this.devices.reduce((n, d) => n + this.colCountOf(d), 0) + 2;
    }
    addDevice(meta) {
      const exist = this.devices.find((d) => d.id === meta.id);
      if (exist) { // 已在版面內：只更新標籤，不動欄位（通道表鎖定後不變）
        if (meta.labels) exist.labels = { ...meta.labels };
        return exist;
      }
      const { main, extra } = splitChannels(meta.channels);
      const d = {
        id: meta.id, main, extra,
        labels: { ...(meta.labels || {}) },
        last: new Array(main.length + 2 + extra.length).fill(""),
        hasValue: false, gap: true,
      };
      // 既有列在尾端兩欄（濃度/Timer、DateTime）之前補空白
      const blanks = new Array(this.colCountOf(d)).fill("");
      for (const row of this.rows) row.splice(row.length - 2, 0, ...blanks);
      for (const row of this.prevDownloadRows) row.splice(row.length - 2, 0, ...blanks);
      this.devices.push(d);
      return d;
    }
    updateLabels(id, labels) {
      const d = this.devices.find((x) => x.id === id);
      if (d && labels) d.labels = { ...labels };
    }
    setGap(id, gap) {
      const d = this.devices.find((x) => x.id === id);
      if (d) d.gap = !!gap;
    }
    isGap(id) {
      const d = this.devices.find((x) => x.id === id);
      return !d || d.gap || !d.hasValue;
    }
    /* sample: {values:{ch:值}, temp, humd}；值可為字串或數字，缺值給 ""。 */
    sampleToCells(d, sample) {
      const v = (sample && sample.values) || {};
      return [
        ...d.main.map((ch) => (v[ch] === undefined ? "" : v[ch])),
        sample && sample.temp !== undefined ? sample.temp : "",
        sample && sample.humd !== undefined ? sample.humd : "",
        ...d.extra.map((ch) => (v[ch] === undefined ? "" : v[ch])),
      ];
    }
    /* 錄製開始時以各板最後一筆種子 forward-fill，避免第一列誤判留空。 */
    seed(id, sample) {
      const d = this.devices.find((x) => x.id === id);
      if (!d) return;
      d.last = this.sampleToCells(d, sample);
      d.hasValue = true;
      d.gap = false;
    }
    push(id, timeSec, sample, timerOrConc, dateTime) {
      const d = this.devices.find((x) => x.id === id);
      if (!d) return null;
      d.last = this.sampleToCells(d, sample);
      d.hasValue = true;
      d.gap = false; // 重連後第一筆起恢復填值
      const row = [timeSec];
      for (const dev of this.devices) {
        if (dev.gap || !dev.hasValue) row.push(...new Array(this.colCountOf(dev)).fill(""));
        else row.push(...dev.last);
      }
      row.push(timerOrConc, dateTime);
      this.rows.push(row);
      return row;
    }
    header() {
      const head = ["Time(s)"];
      for (const d of this.devices) {
        for (const ch of d.main) head.push(`${d.id}${ch}`);
        head.push(`${d.id}TEMP`, `${d.id}HUMD`);
        for (const ch of d.extra) head.push(`${d.id}${ch}`);
      }
      head.push(this.measureGas ? "濃度(ppm/c.c.)" : "Timer(s)", "DateTime");
      return head;
    }
    labelRow() {
      const row = [""];
      for (const d of this.devices) {
        for (const ch of d.main) row.push(csvCell(d.labels[ch] || ""));
        row.push("", "");
        for (const ch of d.extra) row.push(csvCell(d.labels[ch] || ""));
      }
      row.push(csvCell(this.measureGas || ""), "");
      return row;
    }
    buildText(rows) {
      const use = rows || this.rows;
      return "\uFEFF" + [this.labelRow(), this.header(), ...use]
        .map((r) => r.join(",")).join("\r\n");
    }
    clearRows() { this.rows = []; }
    /* 對調板號：只交換兩板 id，欄位區塊與值留在原物理板，
     * 表頭前綴因此對所有已寫列都正確（已輸出到檔案的段不在此列，
     * app 層在已有分段檔時禁止對調）。只有一板在版面內時改名該區塊；
     * 兩板都在但欄數不同回 false 且不動任何 id（app 層據此整體放棄）。 */
    swapDeviceIds(idA, idB) {
      if (idA === idB) return false;
      const a = this.devices.find((d) => d.id === idA);
      const b = this.devices.find((d) => d.id === idB);
      if (!a && !b) return true; // 兩板都還沒進版面：無事可換，視為成功
      if (a && b) {
        if (this.colCountOf(a) !== this.colCountOf(b)) return false;
        a.id = idB; b.id = idA;
        return true;
      }
      /* 只有一板有資料：該區塊改名為對方 id（值跟著物理板走）；
       * 另一板之後以新 id 第一次進版面時建新區塊，不會誤用舊區塊。 */
      (a || b).id = a ? idB : idA;
      return true;
    }
  }

  /* 舊單台設定遷移為板1（規格 §11）。storedDevices 為 omx.devices 解析結果，
   * oldCfg 為既有 omx-web-serial 設定物件。 */
  function migrateDevicesConfig(storedDevices, storedNextId, oldCfg) {
    oldCfg = oldCfg || {};
    if (Array.isArray(storedDevices) && storedDevices.length) {
      const devices = storedDevices
        .filter((d) => d && Number.isFinite(d.id))
        .map((d) => ({
          id: Math.floor(d.id),
          name: typeof d.name === "string" && d.name ? d.name : `板${Math.floor(d.id)}`,
          /* 自訂名才壓過 COM 號顯示；舊設定無旗標時，非「板N」視為自訂名 */
          nameCustom: d.nameCustom === true ||
            (typeof d.name === "string" && !!d.name && !/^板\d+$/.test(d.name)),
          labels: d.labels && typeof d.labels === "object" ? { ...d.labels } : {},
          rl: Number.isFinite(d.rl) && d.rl > 0 ? Math.round(d.rl) : 47000,
          rairMode: d.rairMode === "R0_R" ? "R0_R" : "R_R0",
          hiddenChannels: Array.isArray(d.hiddenChannels) ? [...d.hiddenChannels] : [],
          adc: Array.isArray(d.adc) ? [...d.adc] : null,
          mode: d.mode === "SENSITIVITY" ? "SENSITIVITY" : "RESISTANCE",
        }));
      if (devices.length) {
        const alloc = new IdAllocator(storedNextId);
        alloc.ensureBeyond(devices.map((d) => d.id));
        return { devices, nextId: alloc.peek(), migrated: false };
      }
    }
    const board1 = {
      id: 1, name: "板1", nameCustom: false,
      labels: oldCfg.sensorTags && typeof oldCfg.sensorTags === "object" ? { ...oldCfg.sensorTags } : {},
      rl: Number.isFinite(oldCfg.rl) && oldCfg.rl > 0 ? Math.round(oldCfg.rl) : 47000,
      rairMode: "R_R0",
      hiddenChannels: [],
      adc: Array.isArray(oldCfg.adc) ? [...oldCfg.adc] : null,
      mode: "RESISTANCE",
    };
    return { devices: [board1], nextId: 2, migrated: true };
  }

  function fmtAdc(v) { return String(parseFloat(Number(v).toFixed(4))); }

  /* 指令路由：校正 y/x、RL r、MOD1 回寫 "1" 一律只送目標板 writer。
   * getWriter(device) 回傳該板目前 writer（或 null）；encode 預設 UTF-8。
   * 目標板未指定時送目前分頁板（getActiveDevice）。 */
  class CommandRouter {
    constructor(opts) {
      this.getActiveDevice = opts.getActiveDevice;
      this.getWriter = opts.getWriter;
      this.encode = opts.encode || ((text) => new TextEncoder().encode(text));
    }
    async send(text, device) {
      const target = device || this.getActiveDevice();
      const writer = target ? this.getWriter(target) : null;
      if (!writer) throw new Error("尚未連線");
      await writer.write(this.encode(text));
      return target;
    }
    async sendAdcValues(vs, device, sleep) {
      /* 第一次 send 解析出的 target 傳給第二次：sleep 期間切分頁，
       * y/x 仍送同一板，不拆板。 */
      const target = await this.send("y" + vs.slice(0, 4).map(fmtAdc).join(" ") + "\n", device);
      if (vs.length >= 8) {
        if (sleep) await sleep(150);
        await this.send("x" + vs.slice(4, 8).map(fmtAdc).join(" ") + "\n", target);
      }
    }
    async sendRl(v, device) {
      await this.send("r" + Math.round(v) + "\n", device);
    }
  }

  /* 檔名：單台不加後綴（與現行一致），多台各板 _boardN、合併 _merged。 */
  function boardSuffix(multi, id) { return multi ? `_board${id}` : ""; }

  /* ---- 桌面版 COM 號對照 ----
   * Web Serial getInfo() 只有 VID/PID、拿不到 COM 號；Tauri 原生
   * list_serial_ports 列舉 {name, vid, pid} 後在此對照：
   * 候選＝VID/PID 相同者，依 COM 號數字排序（COM3 < COM10）；
   * 已被其他分頁占用的 COM 先排除，取第一個未占用者。
   * 同 VID/PID 多板時無法從 VID/PID 分辨實體板，依「連線順序×
   * 列舉順序」配對，ambiguous=true 供上層提示可改名；
   * previousName（該板先前配到的 COM）仍在列舉中且未被占用時
   * 優先保留，重連標籤不跳號。對照不到回 name=null，上層
   * fallback 顯示板N（可改名）。 */
  function comSortKey(name) {
    const m = /^COM(\d+)$/i.exec(String(name || ""));
    return m ? [0, parseInt(m[1], 10), String(name)] : [1, 0, String(name || "")];
  }
  function matchComPort(usbInfo, enumerated, claimedNames, previousName) {
    const none = { name: null, ambiguous: false, candidates: [] };
    if (!usbInfo || !Number.isFinite(usbInfo.usbVendorId) ||
        !Number.isFinite(usbInfo.usbProductId)) return none;
    const claimed = new Set((claimedNames || []).map((n) => String(n).toUpperCase()));
    const matches = (Array.isArray(enumerated) ? enumerated : [])
      .filter((p) => p && p.name &&
        Number(p.vid) === usbInfo.usbVendorId &&
        Number(p.pid) === usbInfo.usbProductId)
      .sort((a, b) => {
        const ka = comSortKey(a.name), kb = comSortKey(b.name);
        return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
      });
    const candidates = matches.map((p) => p.name);
    if (previousName) {
      const prev = matches.find((p) =>
        p.name.toUpperCase() === String(previousName).toUpperCase() &&
        !claimed.has(p.name.toUpperCase()));
      if (prev) return { name: prev.name, ambiguous: false, candidates };
    }
    const free = matches.filter((p) => !claimed.has(p.name.toUpperCase()));
    if (!free.length) return { name: null, ambiguous: matches.length > 1, candidates };
    return { name: free[0].name, ambiguous: free.length > 1, candidates };
  }

  return {
    EXTRA_CHS, csvCell, IdAllocator, splitChannels, MergedRecorder,
    migrateDevicesConfig, fmtAdc, CommandRouter, boardSuffix, matchComPort,
  };
});
