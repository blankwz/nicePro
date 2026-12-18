import { $, esc, state, toast } from "./core.js";
import { switchTab } from "./app.js";

const TOUR_STORAGE_KEY = "nicepro-studio-tour-v1-done";

const STEPS = [
  {
    id: "project",
    shortTitle: "选择或新建项目",
    title: "第一步：切换、新建或扫描接入项目",
    desc: "左上角下拉框用于切换当前项目，紧挨着的「+」按钮可一步新建项目并挂载首个数据库，也可以切到「扫描本地 nicePro 目录」查看识别规则并批量导入 nicePro 应用包。",
    selectors: [".brand-group", ".proj-pill"],
    placement: "bottom",
    tips: ["普通数据库项目直接点「+」手动创建并挂载 SQLite / PG / libSQL / D1", "按 nicePro 框架开发的本地仓库可扫描 applications/*/src/ 与 deploy/* 自动导入"],
    tryLabel: "打开「+ 新增项目」弹窗",
    tryNote: "支持手动新建或扫描本地 nicePro 目录",
    tryAction: () => {
      closeTour(false);
      $("#btn-quick-new-project")?.click();
    },
  },
  {
    id: "engines",
    shortTitle: "切换 / 挂载数据库引擎",
    title: "第二步：在左侧切换不同数据库引擎",
    desc: "不同引擎用专属色点区分：绿=SQLite、蓝=PostgreSQL、青=libSQL、橙=Cloudflare D1、紫=HTTP API。点击任意一行立即切换当前库；点右上角「+」可通过环境变量引用（env:XXX）挂载外部库，绝不保存明文密码。",
    selectors: [".db-side-section:first-child", "#studio-source-list"],
    placement: "right",
    tips: ["带「主」标记的是当前激活的主库", "缺环境变量或离线时，右侧会给出可直接复制的接入命令"],
    tryLabel: "打开「+ 挂载数据库」表单",
    tryNote: "支持 SQLite / PG / libSQL / D1 REST",
    tryAction: () => {
      closeTour(false);
      const card = $("#studio-add-source-card");
      if (card?.hidden) $("#btn-studio-add-source")?.click();
    },
  },
  {
    id: "tables",
    shortTitle: "选表浏览、排序与跨库标签",
    title: "第三步：点左侧数据表，右侧全屏看数据",
    desc: "点击左侧任意数据表，右侧即刻全屏展示数据网格。你可以点击列头执行真实 SQL 排序（↑/↓）、双击任意单元格复制值、在工具栏实时筛选，也能在「表 / 卡 / 时」三种展示形式间切换。打开多张表时，顶部会自动出现跨库标签页方便一键秒切。",
    selectors: [".db-side-tables", ".db-toolbar"],
    placement: "right",
    tips: ["表数超过 6 张时，左侧自动出现表名过滤框", "拖动左侧栏右缘可自由调宽，双击恢复默认"],
    tryLabel: "切回表格视图看看",
    tryNote: "右侧展示行号、主键、类型与实时数据",
    tryAction: () => {
      document.querySelector('[data-work-mode="data"]')?.click();
      document.querySelector('[data-studio-layout="table"]')?.click();
    },
  },
  {
    id: "inspector",
    shortTitle: "点行看详情与高亮 JSON",
    title: "第四步：点击任意行查看结构化详情",
    desc: "点击数据表中的任意一行（或点「{N 字段}」JSON 气泡），右侧会滑出记录详情抽屉，展示语法高亮的 JSON 与单字段复制按钮，敏感列已自动脱敏。抽屉打开时，直接按键盘 ↑ / ↓ 就能逐行巡检记录。",
    selectors: [".db-workspace-body"],
    placement: "left",
    tips: ["点「{N 字段}」气泡会自动滚动高亮该 JSON 字段", "键盘 ↑ / ↓ 逐行切换，Esc 关闭抽屉"],
    tryLabel: "打开第 1 条记录详情试试",
    tryNote: "体验右侧结构化字段与 JSON 高亮",
    tryAction: () => {
      const firstRow = document.querySelector(".db-data-table tbody tr.clickable");
      if (firstRow) {
        firstRow.click();
        closeTour(false);
      } else {
        toast("当前视图暂无可点击的数据行");
      }
    },
  },
  {
    id: "schema-sql-compare",
    shortTitle: "表结构、只读 SQL 与多库对比",
    title: "第五步：看表结构、跑只读 SQL、做多库对拍",
    desc: "工具栏「结构」可查看各表行数占比图、列类型与敏感脱敏列，并一键生成 SELECT；「SQL」支持安全只读 SELECT / WITH 查询（Ctrl+Enter 执行，自动记住历史）。如果项目挂载了 2 个及以上 SQL 库，点左侧「⇄ 对比多库表行数」可一眼找出各库行数差异。",
    selectors: [".db-mode-tabs", "#btn-studio-compare"],
    placement: "bottom",
    tips: ["所有看板 SQL 均严格拦截写操作，不改源库", "多库对比支持「仅看有差异」并标出 +1/-1 行差值"],
    tryLabel: "切换到「结构」视图预览",
    tryNote: "查看表行数占比与列定义字典",
    tryAction: () => {
      closeTour(false);
      document.querySelector('[data-work-mode="schema"]')?.click();
    },
  },
  {
    id: "shortcuts",
    shortTitle: "Ctrl+K 极速跳转与云端运维",
    title: "第六步：Ctrl+K 极速跳转 & 云端运维入口",
    desc: "熟练后推荐直接按 Ctrl+K（或点顶栏「快速跳转」），输入几个字母即可秒切任意项目、数据库、数据表与操作。若当前项目绑定了 Cloudflare Worker / D1 / R2，右上角会自动显示「云端运维」进入发版、R2 文件、D1 行编辑与实时日志；按 Alt+1 / 2 / 3 可随时切换暗夜 / 明快 / 遥测主题。",
    selectors: ["#btn-cmdk-open", ".header-right"],
    placement: "bottom",
    tips: ["Ctrl+K 全局搜索跳转 · Alt+1/2/3 切换主题", "随时可点击顶栏「? 向导」重看本教程"],
    tryLabel: "立即打开 Ctrl+K 面板试试",
    tryNote: "键盘流效率倍增",
    tryAction: () => {
      closeTour(true);
      $("#btn-cmdk-open")?.click();
    },
  },
];

let activeIndex = 0;
let isOpen = false;
let showOverview = false;

function isDoneBefore() {
  try {
    return localStorage.getItem(TOUR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function markTourDone() {
  try {
    localStorage.setItem(TOUR_STORAGE_KEY, "1");
  } catch {}
}

function findTargetElement(step) {
  for (const sel of step.selectors || []) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 4 && rect.height > 4) return el;
  }
  return null;
}

function positionSpotlightAndCard(step) {
  const spotlight = $("#tour-spotlight");
  const backdrop = $("#tour-backdrop");
  const card = $("#tour-card");
  if (!spotlight || !card) return;

  const target = findTargetElement(step);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;

  if (!target) {
    spotlight.hidden = true;
    if (backdrop) backdrop.hidden = false;
    card.style.left = `${Math.max(margin, Math.round((vw - card.offsetWidth) / 2))}px`;
    card.style.top = `${Math.max(margin, Math.round((vh - card.offsetHeight) / 2))}px`;
    return;
  }

  const pad = 6;
  const rect = target.getBoundingClientRect();
  const sLeft = Math.max(4, rect.left - pad);
  const sTop = Math.max(4, rect.top - pad);
  const sWidth = Math.min(vw - sLeft - 4, rect.width + pad * 2);
  const sHeight = Math.min(vh - sTop - 4, rect.height + pad * 2);

  if (backdrop) backdrop.hidden = true;
  spotlight.hidden = false;
  spotlight.style.left = `${Math.round(sLeft)}px`;
  spotlight.style.top = `${Math.round(sTop)}px`;
  spotlight.style.width = `${Math.round(sWidth)}px`;
  spotlight.style.height = `${Math.round(sHeight)}px`;

  // 计算卡片位置（优先放目标旁不遮挡目标，空间不够自动翻面并严格钳制在视口内）
  const cw = card.offsetWidth || 380;
  const ch = card.offsetHeight || 280;
  const gap = 14;

  const candidates = {
    right: { left: sLeft + sWidth + gap, top: sTop },
    left: { left: sLeft - cw - gap, top: sTop },
    bottom: { left: sLeft, top: sTop + sHeight + gap },
    top: { left: sLeft, top: sTop - ch - gap },
  };
  const order =
    step.placement === "right"
      ? ["right", "bottom", "left", "top"]
      : step.placement === "left"
      ? ["left", "bottom", "right", "top"]
      : step.placement === "top"
      ? ["top", "bottom", "right", "left"]
      : ["bottom", "right", "left", "top"];

  let chosen = null;
  for (const dir of order) {
    const pos = candidates[dir];
    const fitsX = pos.left >= margin && pos.left + cw <= vw - margin;
    const fitsY = pos.top >= margin && pos.top + ch <= vh - margin;
    if (fitsX && fitsY) {
      chosen = pos;
      break;
    }
  }
  if (!chosen) {
    // 退路：对首选方向做视口内钳制（比如步骤 4 高亮大画布时停在右下角不超出边界）
    const pref = candidates[order[0]];
    chosen = {
      left: Math.max(margin, Math.min(vw - cw - margin, pref.left)),
      top: Math.max(margin, Math.min(vh - ch - margin, pref.top)),
    };
  }

  // 若目标区域极大（占屏幕 > 60% 宽且高），将卡片优雅停靠在右下角避免完全挡住中心
  if (sWidth > vw * 0.58 && sHeight > vh * 0.55) {
    chosen = {
      left: Math.max(margin, vw - cw - 24),
      top: Math.max(margin, vh - ch - 48),
    };
  }

  card.style.left = `${Math.round(chosen.left)}px`;
  card.style.top = `${Math.round(chosen.top)}px`;
}

function renderStep() {
  const step = STEPS[activeIndex];
  if (!step) return;

  $("#tour-step-badge").textContent = `第 ${activeIndex + 1} 步 / 共 ${STEPS.length} 步`;
  $("#tour-title").textContent = step.title;
  $("#tour-desc").textContent = step.desc;

  const tipsEl = $("#tour-tips");
  tipsEl.innerHTML = (step.tips || [])
    .map((t) => `<div class="tour-tip-item"><span class="tour-tip-dot" aria-hidden="true"></span><span>${esc(t)}</span></div>`)
    .join("");

  const actionRow = $("#tour-action-row");
  const tryBtn = $("#tour-try-btn");
  const actionNote = $("#tour-action-note");
  if (step.tryLabel && step.tryAction) {
    actionRow.hidden = false;
    tryBtn.textContent = step.tryLabel;
    tryBtn.onclick = () => step.tryAction();
    actionNote.textContent = step.tryNote || "";
  } else {
    actionRow.hidden = true;
  }

  // 进度点
  const dots = $("#tour-dots");
  dots.textContent = "";
  STEPS.forEach((s, idx) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = `tour-dot${idx === activeIndex ? " active" : idx < activeIndex ? " done" : ""}`;
    dot.title = `第 ${idx + 1} 步：${s.shortTitle}`;
    dot.setAttribute("aria-label", `跳到第 ${idx + 1} 步：${s.shortTitle}`);
    dot.onclick = () => {
      showOverview = false;
      activeIndex = idx;
      renderStep();
    };
    dots.append(dot);
  });

  // 全部步骤总览模式
  const stepBody = $("#tour-step-body");
  const overviewEl = $("#tour-overview-list");
  const toggleBtn = $("#tour-toggle-all");
  toggleBtn.textContent = showOverview ? "返回当前步骤" : "查看全部步骤";
  toggleBtn.setAttribute("aria-expanded", String(showOverview));
  stepBody.hidden = showOverview;
  overviewEl.hidden = !showOverview;

  if (showOverview) {
    overviewEl.textContent = "";
    STEPS.forEach((s, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `tour-ov-item${idx === activeIndex ? " active" : ""}`;
      btn.innerHTML = `
        <span class="tour-ov-num">${idx + 1}</span>
        <span class="tour-ov-text">
          <strong>${esc(s.shortTitle)}</strong>
          <small>${esc(s.title)}</small>
        </span>`;
      btn.onclick = () => {
        showOverview = false;
        activeIndex = idx;
        renderStep();
      };
      overviewEl.append(btn);
    });
  }

  const prevBtn = $("#tour-prev");
  const nextBtn = $("#tour-next");
  prevBtn.disabled = activeIndex <= 0;
  nextBtn.textContent = activeIndex >= STEPS.length - 1 ? "完成并开始使用 ✓" : "下一步 →";

  requestAnimationFrame(() => positionSpotlightAndCard(step));
}

export function startTour(startIndex = 0) {
  // 确保处于主数据库工作台视图
  if (document.body.dataset.mode !== "studio") {
    switchTab("studio", { skipStudioReload: true });
  }
  document.querySelectorAll("details.more-menu[open]").forEach((d) => { d.open = false; });
  activeIndex = Math.max(0, Math.min(STEPS.length - 1, startIndex));
  showOverview = false;
  isOpen = true;
  $("#tour-layer").hidden = false;
  renderStep();
}

export function closeTour(persistDone = true) {
  if (!isOpen) return;
  isOpen = false;
  $("#tour-layer").hidden = true;
  if (persistDone) markTourDone();
}

export function maybeAutoStartTour() {
  if (isDoneBefore()) return;
  if (document.body.dataset.mode !== "studio") return;
  // 等首屏数据渲染稳定后温柔展示第一步
  setTimeout(() => {
    if (!isDoneBefore() && !isOpen && document.body.dataset.mode === "studio") {
      startTour(0);
    }
  }, 550);
}

/* ==================== EVENT BINDINGS ==================== */

$("#btn-tour-open")?.addEventListener("click", () => startTour(0));
$("#btn-tour-menu")?.addEventListener("click", () => startTour(0));
$("#tour-close")?.addEventListener("click", () => closeTour(true));
$("#tour-skip")?.addEventListener("click", () => {
  closeTour(true);
  toast("已跳过向导，随时可点击右上角「? 向导」重新打开");
});
$("#tour-prev")?.addEventListener("click", () => {
  if (activeIndex > 0) {
    showOverview = false;
    activeIndex--;
    renderStep();
  }
});
$("#tour-next")?.addEventListener("click", () => {
  if (activeIndex < STEPS.length - 1) {
    showOverview = false;
    activeIndex++;
    renderStep();
  } else {
    closeTour(true);
    toast("向导完成！按 Ctrl+K 可随时极速跳转任意库与表");
  }
});
$("#tour-toggle-all")?.addEventListener("click", () => {
  showOverview = !showOverview;
  renderStep();
});
$("#tour-backdrop")?.addEventListener("click", () => closeTour(true));

window.addEventListener("resize", () => {
  if (isOpen) positionSpotlightAndCard(STEPS[activeIndex]);
});

window.addEventListener("keydown", (e) => {
  if (!isOpen) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeTour(true);
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    $("#tour-next")?.click();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    $("#tour-prev")?.click();
  }
});
