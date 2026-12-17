// Copyright (c) 2026 沃邁克科技股份有限公司 (OMX, Odor Micro eXplorer Technology Co., Ltd.) and Z.H.S
// SPDX-License-Identifier: MIT
// Draggable card layout with lock toggle. Layout persists in localStorage.
(function () {
  const KEY = "omx-layout-v1";
  const containers = () => [...document.querySelectorAll(".sidebar-left,.main,.sidebar-right")];
  const cards = () => [...document.querySelectorAll("section.card")];
  cards().forEach((c, i) => { if (!c.id) c.id = "card-" + i; c.dataset.layoutId = c.id; });

  function save() {
    const layout = containers().map((col) =>
      [...col.querySelectorAll(":scope > section.card")].map((c) => c.dataset.layoutId));
    localStorage.setItem(KEY, JSON.stringify(layout));
  }
  function restore() {
    try {
      const layout = JSON.parse(localStorage.getItem(KEY) || "null");
      if (!layout) return;
      const byId = Object.fromEntries(cards().map((c) => [c.dataset.layoutId, c]));
      containers().forEach((col, i) => (layout[i] || []).forEach((id) => byId[id] && col.appendChild(byId[id])));
    } catch (e) { /* ignore */ }
  }

  const bar = document.createElement("div");
  bar.className = "layout-bar";
  bar.innerHTML = '<button id="btnLayoutEdit" class="theme-btn" title="編輯版面"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg></button>' +
    '<button id="btnLayoutReset" hidden>重設版面</button>';
  const themeSwitch=document.querySelector(".theme-switch");
  themeSwitch ? themeSwitch.prepend(bar) : document.body.appendChild(bar);
  const style = document.createElement("style");
  style.textContent =
    ".layout-bar{display:flex;gap:6px;align-items:center}" +
    "body.layout-editing section.card{outline:2px dashed #74baa0;cursor:grab}" +
    "body.layout-editing section.card.dragging{opacity:.4}" +
    "#btnLayoutEdit.active{background:#74baa0;color:#fff}";
  document.head.appendChild(style);

  let editing = false, dragEl = null;
  const btn = bar.querySelector("#btnLayoutEdit"), reset = bar.querySelector("#btnLayoutReset");
  btn.onclick = () => {
    editing = !editing;
    document.body.classList.toggle("layout-editing", editing);
    btn.classList.toggle("active", editing);
    btn.title = editing ? "完成編輯版面" : "編輯版面";
    reset.hidden = !editing;
    cards().forEach((c) => (c.draggable = editing));
  };
  reset.onclick = () => { localStorage.removeItem(KEY); location.reload(); };

  document.addEventListener("dragstart", (e) => {
    if (!editing) return;
    dragEl = e.target.closest("section.card");
    if (dragEl) dragEl.classList.add("dragging");
  });
  document.addEventListener("dragend", () => {
    if (dragEl) dragEl.classList.remove("dragging");
    dragEl = null; save();
  });
  containers().forEach((col) => {
    col.addEventListener("dragover", (e) => {
      if (!editing || !dragEl) return;
      e.preventDefault();
      const after = [...col.querySelectorAll(":scope > section.card:not(.dragging)")]
        .find((c) => e.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
      after ? col.insertBefore(dragEl, after) : col.appendChild(dragEl);
    });
  });
  restore();
})();
