const API_URL = "https://api.hyperliquid.xyz/info";
const X_POSTS_URL = "./data/x-posts.json";
const MARKET_CONTEXT_URL = "./data/market-context.json";
const DAY = 24 * 60 * 60 * 1000;
const MODEL_ROUND_TRIP_COST = 0.001;
const RISK_PROFILE_STORAGE_KEY = "hype-lens-risk-profile-v1";
const ALERT_DEFAULT_API_URL = "https://alerts.northinterval.com";
const ALERT_ASSETS = Object.freeze(["HYPE", "ETH", "BTC", "SKHYNIX"]);
const DEFAULT_RISK_PROFILE = Object.freeze({
  equity: 17_000,
  marginAllocation: 4,
  leverage: 100,
  maxRisk: 2,
  roundTripCost: 0.1,
});
const PERIODS = {
  "15m": { interval: "15m", lookback: 30 * DAY, label: "最近 30 天" },
  "1h": { interval: "1h", lookback: 180 * DAY, label: "最近 180 天" },
  "4h": { interval: "4h", lookback: 365 * DAY, label: "最近 1 年" },
  "1d": { interval: "1d", lookback: 365 * DAY, label: "最近 1 年" },
};
const PERIOD_ORDER = ["15m", "1h", "4h", "1d"];
const CACHE_PREFIX = "hype-lens-v3-";
const OPINION_STORAGE_KEY = "hype-lens-opinions-v1";
const SOCIAL_SOURCES = [
  { handle: "0xMaxs", name: "0xMaxs", role: "交易观点", influence: 72 },
  { handle: "louisdives", name: "Louis", role: "研究 / 数据", influence: 78 },
  { handle: "HyperliquidX", name: "Hyperliquid", role: "官方动态", influence: 90 },
  { handle: "Hyperliquid_Hub", name: "HL Hub", role: "生态资讯", influence: 64 },
  { handle: "HYPEconomist", name: "HYPEconomist", role: "市场观察", influence: 60 },
];
const OPINION_HORIZONS = [
  { key: "15m", label: "15分钟", milliseconds: 15 * 60 * 1000 },
  { key: "1h", label: "1小时", milliseconds: 60 * 60 * 1000 },
  { key: "4h", label: "4小时", milliseconds: 4 * 60 * 60 * 1000 },
  { key: "24h", label: "1日", milliseconds: DAY },
  { key: "7d", label: "7日", milliseconds: 7 * DAY },
];
const SUMMARY_WINDOWS = {
  "24h": { label: "24小时", milliseconds: DAY },
  "3d": { label: "3日", milliseconds: 3 * DAY },
  "7d": { label: "7日", milliseconds: 7 * DAY },
};
const X_SNOWFLAKE_EPOCH = 1288834974657n;

const state = {
  activePeriod: "15m",
  cache: new Map(),
  loading: false,
  opinions: [],
  automatedOpinions: [],
  xUsage: null,
  activeSocialSource: SOCIAL_SOURCES[0].handle,
  summaryWindow: "24h",
  opinionFilter: "all",
  opinionsExpanded: false,
  activeDashboardTab: "market",
  marketContext: null,
  riskProfile: null,
  alertConnected: false,
  alertSnapshot: null,
  alertPollTimer: null,
};

const $ = (id) => document.getElementById(id);
const formatTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const formatFullTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function ema(values, period) {
  if (!values.length) return [];
  const alpha = 2 / (period + 1);
  const output = [values[0]];
  for (let index = 1; index < values.length; index += 1) {
    output.push(values[index] * alpha + output[index - 1] * (1 - alpha));
  }
  return output;
}

function wilderAverage(values, period) {
  if (!values.length) return [];
  const output = [Number(values[0]) || 0];
  const alpha = 1 / period;
  for (let index = 1; index < values.length; index += 1) {
    output.push((Number(values[index]) || 0) * alpha + output[index - 1] * (1 - alpha));
  }
  return output;
}

function rollingStatistics(values, period) {
  const zScores = [];
  const means = [];
  let sum = 0;
  let sumSquares = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = Number(values[index]) || 0;
    sum += value;
    sumSquares += value * value;
    if (index >= period) {
      const removed = Number(values[index - period]) || 0;
      sum -= removed;
      sumSquares -= removed * removed;
    }
    const count = Math.min(period, index + 1);
    const mean = sum / count;
    const variance = Math.max(0, sumSquares / count - mean * mean);
    const deviation = Math.sqrt(variance);
    means.push(mean);
    zScores.push(count >= Math.min(8, period) && deviation > 0 ? (value - mean) / deviation : 0);
  }
  return { zScores, means };
}

function technicalIndicatorSeries(rows, period = 14) {
  const trueRanges = [];
  const plusMoves = [];
  const minusMoves = [];
  rows.forEach((row, index) => {
    const high = Number(row.hypeHigh ?? row.hype);
    const low = Number(row.hypeLow ?? row.hype);
    const previousClose = index ? Number(rows[index - 1].hype) : Number(row.hype);
    const previousHigh = index ? Number(rows[index - 1].hypeHigh ?? rows[index - 1].hype) : high;
    const previousLow = index ? Number(rows[index - 1].hypeLow ?? rows[index - 1].hype) : low;
    trueRanges.push(Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose)));
    const upMove = high - previousHigh;
    const downMove = previousLow - low;
    plusMoves.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusMoves.push(downMove > upMove && downMove > 0 ? downMove : 0);
  });
  const atr = wilderAverage(trueRanges, period);
  const plusDm = wilderAverage(plusMoves, period);
  const minusDm = wilderAverage(minusMoves, period);
  const dx = rows.map((_, index) => {
    const range = atr[index];
    if (!range) return 0;
    const plusDi = 100 * plusDm[index] / range;
    const minusDi = 100 * minusDm[index] / range;
    return plusDi + minusDi > 0 ? 100 * Math.abs(plusDi - minusDi) / (plusDi + minusDi) : 0;
  });
  const adx = wilderAverage(dx, period);
  const volumeStats = rollingStatistics(rows.map((row) => Number(row.hypeVolume || 0)), 24);
  return rows.map((row, index) => ({
    atrPercent: row.hype > 0 ? atr[index] / row.hype : 0,
    adx: adx[index],
    roc4h: index >= 4 ? (row.hype / rows[index - 4].hype) - 1 : 0,
    volumeZ: volumeStats.zScores[index],
    volumeMean: volumeStats.means[index],
  }));
}

function enrich(rows) {
  const eth = rows.map((row) => row.eth);
  const btc = rows.map((row) => row.btc);
  const hype = rows.map((row) => row.hype);
  const ethFast = ema(eth, 8);
  const ethSlow = ema(eth, 21);
  const btcFast = ema(btc, 8);
  const btcSlow = ema(btc, 21);
  const hypeFast = ema(hype, 8);
  const hypeSlow = ema(hype, 21);
  const indicators = technicalIndicatorSeries(rows);
  return rows.map((row, index) => ({
    ...row,
    ethFast: ethFast[index],
    ethSlow: ethSlow[index],
    btcFast: btcFast[index],
    btcSlow: btcSlow[index],
    hypeFast: hypeFast[index],
    hypeSlow: hypeSlow[index],
    hypeAtrPercent: indicators[index].atrPercent,
    hypeAdx: indicators[index].adx,
    hypeRoc4h: indicators[index].roc4h,
    hypeVolumeZ: indicators[index].volumeZ,
    hypeVolumeMean24: indicators[index].volumeMean,
  }));
}

function classify(rows, key) {
  if (!rows || rows.length < 21) return { kind: "neutral", arrow: "→", label: "数据不足" };
  const latest = rows.at(-1);
  const fast = latest[`${key}Fast`];
  const slow = latest[`${key}Slow`];
  const distance = (fast - slow) / slow;
  if (Math.abs(distance) < 0.001) return { kind: "neutral", arrow: "→", label: "震荡" };
  if (distance < 0) return { kind: "strong", arrow: "↓", label: "HYPE 强" };
  return { kind: "weak", arrow: "↑", label: "HYPE 弱" };
}

function percentChange(rows, key, bars) {
  if (!rows || rows.length <= bars) return null;
  const current = rows.at(-1)[key];
  const previous = rows.at(-(bars + 1))[key];
  return ((current / previous) - 1) * 100;
}

function formatPercent(value) {
  if (value === null || !Number.isFinite(value)) return "--";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(Math.abs(value) >= 10 ? 1 : 2)}%`;
}

function formatRatio(value) {
  if (!Number.isFinite(value)) return "--";
  if (value >= 1000) return value.toLocaleString("zh-CN", { maximumFractionDigits: 1 });
  if (value >= 100) return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  if (value >= 10) return value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  return value.toLocaleString("zh-CN", { minimumFractionDigits: 3, maximumFractionDigits: 5 });
}

function changeClass(value) {
  if (value === null || Math.abs(value) < 0.01) return "flat";
  return value < 0 ? "negative" : "positive";
}

function setText(id, value) {
  const element = $(id);
  if (element) element.textContent = value;
}

function setChange(id, value) {
  const element = $(id);
  element.textContent = formatPercent(value);
  element.className = changeClass(value);
}

function setConnection(kind, text) {
  const element = $("connection-state");
  element.className = `connection ${kind}`;
  element.querySelector("span").textContent = text;
}

function showToast(message, duration = 3500) {
  const toast = $("toast");
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => { toast.hidden = true; }, duration);
}

function activateDashboardTab(tab, moveFocus = false) {
  const validTabs = ["market", "model", "social", "alert"];
  const nextTab = validTabs.includes(tab) ? tab : "market";
  state.activeDashboardTab = nextTab;
  document.querySelectorAll("[data-dashboard-tab]").forEach((button) => {
    const active = button.dataset.dashboardTab === nextTab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    if (active && moveFocus) button.focus();
  });
  document.querySelectorAll("[data-dashboard-panel]").forEach((panel) => {
    const active = panel.dataset.dashboardPanel === nextTab;
    panel.hidden = !active;
    panel.classList.toggle("active", active);
  });
  window.history.replaceState(null, "", `#${nextTab}`);
  if (nextTab === "market") {
    window.requestAnimationFrame(() => Object.values(charts).forEach((chart) => chart.draw()));
  } else if (nextTab === "social") {
    const frame = $("timeline-frame");
    if (frame && !frame.querySelector("iframe") && document.querySelector(".social-settings")?.open) {
      renderTimeline(state.activeSocialSource);
    }
  }
}

function initDashboardTabs() {
  const tabList = document.querySelector(".dashboard-tabs");
  const buttons = [...document.querySelectorAll("[data-dashboard-tab]")];
  tabList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-dashboard-tab]");
    if (button) activateDashboardTab(button.dataset.dashboardTab);
  });
  tabList.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = Math.max(0, buttons.findIndex((button) => button.dataset.dashboardTab === state.activeDashboardTab));
    const next = event.key === "Home" ? 0
      : event.key === "End" ? buttons.length - 1
        : (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    activateDashboardTab(buttons[next].dataset.dashboardTab, true);
  });
  const requested = window.location.hash.slice(1);
  activateDashboardTab(requested, false);
}

async function fetchCandles(coin, interval, startTime, endTime, attempt = 0) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "candleSnapshot",
        req: { coin, interval, startTime, endTime },
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`行情接口返回 ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload)) throw new Error("行情数据格式异常");
    return payload
      .map((item) => ({
        t: Number(item.t),
        T: Number(item.T),
        open: Number(item.o),
        high: Number(item.h),
        low: Number(item.l),
        close: Number(item.c),
        volume: Number(item.v),
      }))
      .filter((item) => Number.isFinite(item.close) && item.T < Date.now() - 3000);
  } catch (error) {
    if (attempt < 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 650));
      return fetchCandles(coin, interval, startTime, endTime, attempt + 1);
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

function alignRatios(ethCandles, btcCandles, hypeCandles) {
  const eth = new Map(ethCandles.map((item) => [item.t, item.close]));
  const btc = new Map(btcCandles.map((item) => [item.t, item.close]));
  return hypeCandles
    .filter((item) => eth.has(item.t) && btc.has(item.t) && item.close > 0)
    .map((item) => ({
      t: item.t,
      eth: eth.get(item.t) / item.close,
      btc: btc.get(item.t) / item.close,
      hype: item.close,
      hypeOpen: item.open,
      hypeHigh: item.high,
      hypeLow: item.low,
      hypeVolume: item.volume,
      ethUsd: eth.get(item.t),
      btcUsd: btc.get(item.t),
    }))
    .sort((a, b) => a.t - b.t);
}

function saveLocal(period, rows) {
  try {
    localStorage.setItem(`${CACHE_PREFIX}${period}`, JSON.stringify({ savedAt: Date.now(), rows }));
  } catch {
    // Device storage may be unavailable in privacy mode; live data still works.
  }
}

function readLocal(period) {
  try {
    const saved = JSON.parse(localStorage.getItem(`${CACHE_PREFIX}${period}`));
    if (!saved?.rows?.length || Date.now() - saved.savedAt > 7 * DAY) return null;
    return { rows: enrich(saved.rows), savedAt: saved.savedAt, stale: true };
  } catch {
    return null;
  }
}

async function loadPeriod(period, force = false) {
  if (!force && state.cache.has(period)) return state.cache.get(period);
  const config = PERIODS[period];
  const endTime = Date.now();
  const startTime = endTime - config.lookback;
  try {
    const [eth, btc, hype] = await Promise.all([
      fetchCandles("ETH", config.interval, startTime, endTime),
      fetchCandles("BTC", config.interval, startTime, endTime),
      fetchCandles("HYPE", config.interval, startTime, endTime),
    ]);
    const plainRows = alignRatios(eth, btc, hype);
    if (plainRows.length < 25) throw new Error(`${period} 可用数据不足`);
    const result = { rows: enrich(plainRows), savedAt: Date.now(), stale: false };
    state.cache.set(period, result);
    saveLocal(period, plainRows);
    return result;
  } catch (error) {
    const fallback = readLocal(period);
    if (fallback) {
      state.cache.set(period, fallback);
      return fallback;
    }
    throw error;
  }
}

class RatioChart {
  constructor(canvas, tooltip, options) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.options = options;
    this.fullRows = [];
    this.rows = [];
    this.viewStart = 0;
    this.viewEnd = 0;
    this.hoverIndex = null;
    this.pinnedIndex = null;
    this.dragState = null;
    this.resizeObserver = new ResizeObserver(() => this.draw());
    this.resizeObserver.observe(canvas.parentElement);
    canvas.addEventListener("pointerdown", (event) => this.onPointerDown(event));
    canvas.addEventListener("pointermove", (event) => this.onPointerMove(event));
    canvas.addEventListener("pointerup", (event) => this.onPointerUp(event));
    canvas.addEventListener("pointercancel", (event) => this.onPointerCancel(event));
    canvas.addEventListener("pointerleave", () => this.onPointerLeave());
    canvas.addEventListener("wheel", (event) => this.onWheel(event), { passive: false });
    canvas.addEventListener("keydown", (event) => this.onKeyDown(event));
  }

  setData(rows) {
    this.fullRows = rows;
    this.viewStart = 0;
    this.viewEnd = rows.length;
    this.updateVisibleRows();
    this.hoverIndex = null;
    this.pinnedIndex = null;
    this.tooltip.hidden = true;
    this.updateZoomUI();
    requestAnimationFrame(() => this.draw());
  }

  updateVisibleRows() {
    this.rows = this.fullRows.slice(this.viewStart, this.viewEnd);
  }

  updateZoomUI() {
    const visible = Math.max(1, this.viewEnd - this.viewStart);
    const full = Math.max(1, this.fullRows.length);
    const zoom = Math.round((full / visible) * 100);
    setText(`${this.options.key}-zoom-level`, `${zoom}%`);
    this.canvas.classList.toggle("can-pan", visible < full);
    document.querySelectorAll(`[data-chart="${this.options.key}"][data-zoom]`).forEach((button) => {
      if (button.dataset.zoom === "out" || button.dataset.zoom === "reset") {
        button.disabled = visible >= full;
      }
      if (button.dataset.zoom === "in") {
        button.disabled = visible <= Math.min(30, full);
      }
    });
  }

  zoomBy(factor, anchorRatio = 0.5) {
    if (this.fullRows.length < 2) return;
    const currentCount = this.viewEnd - this.viewStart;
    const minimumCount = Math.min(30, this.fullRows.length);
    const nextCount = Math.min(
      this.fullRows.length,
      Math.max(minimumCount, Math.round(currentCount * factor))
    );
    if (nextCount === currentCount) return;

    const anchorIndex = this.viewStart + anchorRatio * Math.max(0, currentCount - 1);
    let nextStart = Math.round(anchorIndex - anchorRatio * Math.max(0, nextCount - 1));
    nextStart = Math.max(0, Math.min(this.fullRows.length - nextCount, nextStart));
    this.viewStart = nextStart;
    this.viewEnd = nextStart + nextCount;
    this.updateVisibleRows();
    this.clearPointer(true);
    this.updateZoomUI();
    this.draw();
  }

  resetZoom() {
    this.viewStart = 0;
    this.viewEnd = this.fullRows.length;
    this.updateVisibleRows();
    this.clearPointer(true);
    this.updateZoomUI();
    this.draw();
  }

  dimensions() {
    const width = Math.max(this.canvas.clientWidth, 320);
    const height = Math.max(this.canvas.clientHeight, 220);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.canvas.width !== Math.round(width * dpr) || this.canvas.height !== Math.round(height * dpr)) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
    }
    const context = this.canvas.getContext("2d");
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { context, width, height, dpr, padding: { top: 16, right: 12, bottom: 40, left: 68 } };
  }

  draw(highlightIndex = this.hoverIndex) {
    const { context, width, height, padding } = this.dimensions();
    context.clearRect(0, 0, width, height);
    if (this.rows.length < 2) return;

    const key = this.options.key;
    const allValues = this.rows.flatMap((row) => [row[key], row[`${key}Fast`], row[`${key}Slow`]]);
    let min = Math.min(...allValues);
    let max = Math.max(...allValues);
    const spread = Math.max(max - min, max * 0.001);
    min -= spread * 0.12;
    max += spread * 0.12;

    const plotWidth = width - padding.left - padding.right;
    const plotHeight = height - padding.top - padding.bottom;
    const xFor = (index) => padding.left + (index / (this.rows.length - 1)) * plotWidth;
    const yFor = (value) => padding.top + ((max - value) / (max - min)) * plotHeight;

    context.lineWidth = 1;
    context.font = "13px ui-sans-serif, -apple-system, sans-serif";
    context.textBaseline = "middle";
    for (let line = 0; line <= 4; line += 1) {
      const ratio = line / 4;
      const y = padding.top + ratio * plotHeight;
      const value = max - ratio * (max - min);
      context.strokeStyle = "rgba(214,239,227,0.065)";
      context.beginPath();
      context.moveTo(padding.left, y);
      context.lineTo(width - padding.right, y);
      context.stroke();
      context.fillStyle = "rgba(139,166,154,0.75)";
      context.textAlign = "right";
      context.fillText(formatRatio(value), padding.left - 8, y);
    }

    const labelRatios = width < 520 ? [0, 0.5, 1] : [0, 0.33, 0.66, 1];
    const labelIndexes = labelRatios.map((ratio) => Math.round((this.rows.length - 1) * ratio));
    context.textBaseline = "bottom";
    labelIndexes.forEach((index, labelIndex) => {
      context.fillStyle = "rgba(139,166,154,0.72)";
      context.textAlign = labelIndex === 0 ? "left" : labelIndex === labelIndexes.length - 1 ? "right" : "center";
      context.fillText(formatTime.format(this.rows[index].t), xFor(index), height - 5);
    });

    const mainGradient = context.createLinearGradient(0, padding.top, 0, height - padding.bottom);
    mainGradient.addColorStop(0, this.options.fillStart);
    mainGradient.addColorStop(1, "rgba(0,0,0,0)");
    context.beginPath();
    this.rows.forEach((row, index) => {
      const x = xFor(index);
      const y = yFor(row[key]);
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.lineTo(xFor(this.rows.length - 1), height - padding.bottom);
    context.lineTo(xFor(0), height - padding.bottom);
    context.closePath();
    context.fillStyle = mainGradient;
    context.fill();

    this.drawLine(context, this.rows.map((row) => row[`${key}Slow`]), xFor, yFor, this.options.slow, 1.6);
    this.drawLine(context, this.rows.map((row) => row[`${key}Fast`]), xFor, yFor, this.options.fast, 1.9);
    this.drawLine(context, this.rows.map((row) => row[key]), xFor, yFor, this.options.main, 2.05);

    if (this.viewEnd === this.fullRows.length) {
      const lastIndex = this.rows.length - 1;
      context.beginPath();
      context.arc(xFor(lastIndex), yFor(this.rows[lastIndex][key]), 3, 0, Math.PI * 2);
      context.fillStyle = this.options.main;
      context.fill();
      context.beginPath();
      context.arc(xFor(lastIndex), yFor(this.rows[lastIndex][key]), 6, 0, Math.PI * 2);
      context.strokeStyle = this.options.glow;
      context.stroke();
    }

    if (Number.isInteger(highlightIndex) && highlightIndex >= 0 && highlightIndex < this.rows.length) {
      const x = xFor(highlightIndex);
      const y = yFor(this.rows[highlightIndex][key]);
      const row = this.rows[highlightIndex];
      context.beginPath();
      context.moveTo(x, padding.top);
      context.lineTo(x, height - padding.bottom);
      context.moveTo(padding.left, y);
      context.lineTo(width - padding.right, y);
      context.strokeStyle = "rgba(236,247,240,0.2)";
      context.setLineDash([3, 4]);
      context.stroke();
      context.setLineDash([]);
      context.beginPath();
      context.arc(x, y, 3.5, 0, Math.PI * 2);
      context.fillStyle = "#07110f";
      context.fill();
      context.lineWidth = 2;
      context.strokeStyle = this.options.main;
      context.stroke();

      const axisTime = formatTime.format(row.t);
      const timeWidth = Math.ceil(context.measureText(axisTime).width) + 14;
      const timeLeft = Math.max(padding.left, Math.min(width - padding.right - timeWidth, x - timeWidth / 2));
      context.fillStyle = "rgba(6,16,13,0.96)";
      context.fillRect(timeLeft, height - padding.bottom + 5, timeWidth, 22);
      context.fillStyle = this.options.main;
      context.font = "13px ui-sans-serif, -apple-system, sans-serif";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(axisTime, timeLeft + timeWidth / 2, height - padding.bottom + 16);

      const axisValue = formatRatio(row[key]);
      context.fillStyle = "rgba(6,16,13,0.96)";
      context.fillRect(0, y - 11, padding.left - 5, 22);
      context.fillStyle = this.options.main;
      context.textAlign = "right";
      context.fillText(axisValue, padding.left - 9, y);
    }

    this.geometry = { xFor, yFor, padding, width, height, plotWidth };
  }

  drawLine(context, values, xFor, yFor, color, width) {
    context.beginPath();
    values.forEach((value, index) => {
      if (index === 0) context.moveTo(xFor(index), yFor(value));
      else context.lineTo(xFor(index), yFor(value));
    });
    context.strokeStyle = color;
    context.lineWidth = width;
    context.lineJoin = "round";
    context.lineCap = "round";
    context.stroke();
  }

  pointerIndex(event) {
    if (!this.rows.length || !this.geometry) return;
    const rect = this.canvas.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const ratio = Math.min(1, Math.max(0, (localX - this.geometry.padding.left) / this.geometry.plotWidth));
    return Math.round(ratio * (this.rows.length - 1));
  }

  showPoint(index) {
    if (!Number.isInteger(index) || !this.rows[index]) return;
    this.hoverIndex = index;
    const row = this.rows[index];
    const key = this.options.key;
    this.draw(this.hoverIndex);
    const pinnedLabel = this.pinnedIndex === index ? " · 已固定" : "";
    this.tooltip.innerHTML = `<span class="tooltip-time">${formatFullTime.format(row.t)}${pinnedLabel}</span><strong>${formatRatio(row[key])}</strong><span class="tooltip-ema"><i>EMA 8</i><b>${formatRatio(row[`${key}Fast`])}</b></span><span class="tooltip-ema"><i>EMA 21</i><b>${formatRatio(row[`${key}Slow`])}</b></span>`;
    this.tooltip.hidden = false;
    const pointX = this.geometry.xFor(this.hoverIndex);
    const tooltipWidth = Math.max(180, this.tooltip.offsetWidth || 180);
    const left = pointX > this.geometry.width * 0.68 ? pointX - tooltipWidth - 10 : pointX + 10;
    this.tooltip.style.left = `${Math.max(4, Math.min(this.geometry.width - tooltipWidth - 4, left))}px`;
    this.tooltip.style.top = "12px";
  }

  onPointerMove(event) {
    if (this.dragState) {
      this.panFromPointer(event);
      return;
    }
    if (this.pinnedIndex !== null || event.pointerType === "touch") return;
    this.showPoint(this.pointerIndex(event));
  }

  onPointerDown(event) {
    if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
    const visible = this.viewEnd - this.viewStart;
    this.dragState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startViewStart: this.viewStart,
      canPan: visible < this.fullRows.length,
      moved: false,
    };
    this.canvas.setPointerCapture?.(event.pointerId);
  }

  panFromPointer(event) {
    if (!this.dragState || event.pointerId !== this.dragState.pointerId || !this.dragState.canPan) return;
    const distance = event.clientX - this.dragState.startX;
    if (Math.abs(distance) < 3 && !this.dragState.moved) return;
    this.dragState.moved = true;
    this.canvas.classList.add("dragging");

    const visible = this.viewEnd - this.viewStart;
    const barsPerPixel = visible / Math.max(1, this.geometry?.plotWidth || this.canvas.clientWidth);
    const shift = Math.round(-distance * barsPerPixel);
    const nextStart = Math.max(
      0,
      Math.min(this.fullRows.length - visible, this.dragState.startViewStart + shift)
    );
    if (nextStart === this.viewStart) return;
    this.viewStart = nextStart;
    this.viewEnd = nextStart + visible;
    this.updateVisibleRows();
    this.hoverIndex = null;
    this.pinnedIndex = null;
    this.tooltip.hidden = true;
    this.draw();
  }

  onPointerUp(event) {
    if (!this.dragState || event.pointerId !== this.dragState.pointerId) return;
    const moved = this.dragState.moved;
    this.finishDrag(event.pointerId);
    if (!moved) this.onClick(event);
  }

  onPointerCancel(event) {
    if (this.dragState?.pointerId === event.pointerId) this.finishDrag(event.pointerId);
  }

  finishDrag(pointerId) {
    if (this.canvas.hasPointerCapture?.(pointerId)) this.canvas.releasePointerCapture(pointerId);
    this.dragState = null;
    this.canvas.classList.remove("dragging");
  }

  onClick(event) {
    const index = this.pointerIndex(event);
    if (!Number.isInteger(index)) return;
    if (this.pinnedIndex === index) {
      this.clearPointer(true);
      return;
    }
    this.pinnedIndex = index;
    this.showPoint(index);
  }

  onPointerLeave() {
    if (this.dragState) return;
    if (this.pinnedIndex === null) this.clearPointer();
  }

  onWheel(event) {
    event.preventDefault();
    if (!this.geometry) return;
    const rect = this.canvas.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const anchorRatio = Math.min(
      1,
      Math.max(0, (localX - this.geometry.padding.left) / this.geometry.plotWidth)
    );
    this.zoomBy(event.deltaY < 0 ? 0.75 : 1.35, anchorRatio);
  }

  onKeyDown(event) {
    if (event.key === "Escape") {
      this.clearPointer(true);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const direction = event.key === "ArrowLeft" ? -1 : 1;
    const current = this.pinnedIndex ?? this.hoverIndex ?? this.rows.length - 1;
    const next = Math.max(0, Math.min(this.rows.length - 1, current + direction));
    this.pinnedIndex = next;
    this.showPoint(next);
  }

  clearPointer(force = false) {
    if (!force && this.pinnedIndex !== null) return;
    this.hoverIndex = null;
    this.pinnedIndex = null;
    this.tooltip.hidden = true;
    this.draw();
  }
}

const ethChart = new RatioChart($("eth-chart"), $("eth-tooltip"), {
  key: "eth",
  main: "#aebaff",
  fast: "rgba(119,199,255,0.92)",
  slow: "rgba(100,136,201,0.78)",
  fillStart: "rgba(144,165,255,0.15)",
  glow: "rgba(174,186,255,0.42)",
});
const btcChart = new RatioChart($("btc-chart"), $("btc-tooltip"), {
  key: "btc",
  main: "#f2b861",
  fast: "rgba(255,217,141,0.92)",
  slow: "rgba(216,143,77,0.78)",
  fillStart: "rgba(242,184,97,0.14)",
  glow: "rgba(242,184,97,0.4)",
});

const charts = { eth: ethChart, btc: btcChart };
document.querySelectorAll("[data-chart][data-zoom]").forEach((button) => {
  button.addEventListener("click", () => {
    const chart = charts[button.dataset.chart];
    if (!chart) return;
    if (button.dataset.zoom === "in") chart.zoomBy(0.7);
    else if (button.dataset.zoom === "out") chart.zoomBy(1.4);
    else chart.resetZoom();
  });
});

function renderCharts(period) {
  const result = state.cache.get(period);
  if (!result) return;
  setText("range-label", `${PERIODS[period].label} · 北京时间`);
  $("eth-chart-empty").hidden = true;
  $("btc-chart-empty").hidden = true;
  ethChart.setData(result.rows);
  btcChart.setData(result.rows);
}

function updateTrendPill(id, trend) {
  const pill = $(id);
  pill.className = `trend-pill ${trend.kind}`;
  pill.textContent = `${trend.arrow} ${trend.label}`;
}

function renderMetrics() {
  const result = state.cache.get("15m");
  if (!result) return;
  const rows = result.rows;
  const latest = rows.at(-1);
  setText("eth-value", formatRatio(latest.eth));
  setText("btc-value", formatRatio(latest.btc));
  updateTrendPill("eth-trend", classify(rows, "eth"));
  updateTrendPill("btc-trend", classify(rows, "btc"));
  [["eth", "eth"], ["btc", "btc"]].forEach(([prefix, key]) => {
    setChange(`${prefix}-change-1h`, percentChange(rows, key, 4));
    setChange(`${prefix}-change-4h`, percentChange(rows, key, 16));
    setChange(`${prefix}-change-24h`, percentChange(rows, key, 96));
  });
  setText("last-updated", `更新于 ${formatFullTime.format(result.savedAt)} CST${result.stale ? " · 缓存" : ""}`);
  if (!state.alertConnected) renderSelectedAlertPrice();
  evaluateOpinions();
  renderFourHourBrief();
}

function renderMatrix() {
  if (!PERIOD_ORDER.every((period) => state.cache.has(period))) return;
  const trends = { eth: {}, btc: {} };
  ["eth", "btc"].forEach((key) => {
    PERIOD_ORDER.forEach((period) => {
      trends[key][period] = classify(state.cache.get(period).rows, key);
    });
  });

  const matrix = $("trend-matrix");
  matrix.innerHTML = `
    <div class="matrix-row matrix-header">
      <span>比值</span><span>15m</span><span>1h</span><span>4h</span><span>1d</span>
    </div>
    ${["eth", "btc"].map((key) => `
      <div class="matrix-row">
        <strong>${key.toUpperCase()}/HYPE</strong>
        ${PERIOD_ORDER.map((period) => {
          const trend = trends[key][period];
          return `<span class="matrix-cell ${trend.kind}">${trend.arrow} ${trend.label.replace("HYPE ", "")}</span>`;
        }).join("")}
      </div>
    `).join("")}
  `;

  const allTrends = ["eth", "btc"].flatMap((key) => PERIOD_ORDER.map((period) => trends[key][period]));
  const strongCount = allTrends.filter((trend) => trend.kind === "strong").length;
  const weakCount = allTrends.filter((trend) => trend.kind === "weak").length;
  let label = "多周期分化";
  let detail = `${strongCount} 个强势 · ${weakCount} 个弱势信号`;
  if (strongCount >= 7) label = "HYPE 强势共振";
  else if (strongCount >= 5) label = "HYPE 相对偏强";
  else if (weakCount >= 7) label = "HYPE 明显偏弱";
  else if (weakCount >= 5) label = "HYPE 相对偏弱";
  setText("strength-score", `${strongCount}/8`);
  setText("strength-label", label);
  setText("strength-detail", detail);
  $("hero-state").classList.remove("loading-block");
  renderSignals(trends, strongCount, weakCount);
}

function renderSignals(trends, strongCount, weakCount) {
  const rows = state.cache.get("15m").rows;
  const eth24h = percentChange(rows, "eth", 96);
  const btc24h = percentChange(rows, "btc", 96);
  const bothDown = eth24h < 0 && btc24h < 0;
  const bothUp = eth24h > 0 && btc24h > 0;
  const alignedPeriods = PERIOD_ORDER.filter((period) =>
    trends.eth[period].kind === trends.btc[period].kind && trends.eth[period].kind !== "neutral"
  );

  const signals = [];
  if (strongCount >= 5) {
    signals.push({ icon: "↓", title: "HYPE 相对强势占优", text: `8 个趋势观察中有 ${strongCount} 个指向 HYPE 走强。`, type: "good" });
  } else if (weakCount >= 5) {
    signals.push({ icon: "↑", title: "HYPE 相对表现偏弱", text: `8 个趋势观察中有 ${weakCount} 个指向 HYPE 走弱。`, type: "warning" });
  } else {
    signals.push({ icon: "↔", title: "市场暂处于分化", text: "BTC 与 ETH 对 HYPE 的趋势尚未形成明显共振。", type: "neutral" });
  }

  if (bothDown) {
    signals.push({ icon: "24", title: "过去 24 小时 HYPE 占优", text: `ETH/HYPE ${formatPercent(eth24h)}，BTC/HYPE ${formatPercent(btc24h)}。`, type: "good" });
  } else if (bothUp) {
    signals.push({ icon: "24", title: "过去 24 小时 HYPE 落后", text: `ETH/HYPE ${formatPercent(eth24h)}，BTC/HYPE ${formatPercent(btc24h)}。`, type: "warning" });
  } else {
    signals.push({ icon: "24", title: "过去 24 小时走势分化", text: `ETH/HYPE ${formatPercent(eth24h)}，BTC/HYPE ${formatPercent(btc24h)}。`, type: "neutral" });
  }

  signals.push({
    icon: "◎",
    title: alignedPeriods.length ? `${alignedPeriods.length} 个周期方向一致` : "暂无双比值共振",
    text: alignedPeriods.length ? `共振周期：${alignedPeriods.join("、")}。` : "等待 ETH/HYPE 与 BTC/HYPE 出现同向趋势。",
    type: alignedPeriods.length >= 3 ? "good" : "neutral",
  });

  $("signal-list").innerHTML = signals.map((signal) => `
    <div class="signal-item ${signal.type === "warning" ? "warning" : ""}">
      <span class="signal-icon">${signal.icon}</span>
      <div><strong>${signal.title}</strong><span>${signal.text}</span></div>
    </div>
  `).join("");
}

async function switchPeriod(period) {
  state.activePeriod = period;
  document.querySelectorAll("[data-period]").forEach((button) => {
    const active = button.dataset.period === period;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  if (state.cache.has(period)) {
    renderCharts(period);
    return;
  }
  $("eth-chart-empty").hidden = false;
  $("btc-chart-empty").hidden = false;
  try {
    await loadPeriod(period);
    if (state.activePeriod === period) renderCharts(period);
  } catch (error) {
    $("eth-chart-empty").textContent = "该周期暂时无法载入";
    $("btc-chart-empty").textContent = "该周期暂时无法载入";
    showToast(error.message || "行情加载失败");
  }
}

async function refreshAll(force = false) {
  if (state.loading) return;
  state.loading = true;
  const button = $("refresh-button");
  button.disabled = true;
  button.classList.add("spinning");
  setConnection("", "正在连接");
  if (force) state.cache.clear();

  try {
    const primary = await loadPeriod("15m", force);
    renderMetrics();
    if (state.activePeriod === "15m") renderCharts("15m");
    setConnection(primary.stale ? "error" : "online", primary.stale ? "显示缓存" : "行情在线");

    const secondaryResults = await Promise.allSettled(
      PERIOD_ORDER.slice(1).map((period) => loadPeriod(period, force))
    );
    const failed = secondaryResults.filter((result) => result.status === "rejected").length;
    renderMatrix();
    evaluateOpinions();
    renderFourHourBrief();
    renderWalkForwardModel();
    if (state.cache.has(state.activePeriod)) renderCharts(state.activePeriod);
    if (failed) showToast(`${failed} 个大周期暂时未更新，已显示可用数据`);
    else if (force) showToast("行情已更新");
  } catch (error) {
    setConnection("error", "连接异常");
    $("eth-chart-empty").textContent = "行情连接失败，请稍后刷新";
    $("btc-chart-empty").textContent = "行情连接失败，请稍后刷新";
    showToast(error.message || "无法连接行情接口", 5000);
  } finally {
    state.loading = false;
    button.disabled = false;
    button.classList.remove("spinning");
  }
}

const DIRECTION_RULES = {
  bullish: [
    "bullish", "accumulate", "accumulation", "long $hype", "buy $hype", "breakout", "undervalued",
    "adoption", "growth", "record revenue", "new high", "all-time high", "ath", "buyback", "burn",
    "看多", "做多", "买入", "加仓", "积累", "突破", "低估", "采用增长", "收入新高", "历史新高", "回购", "销毁",
  ],
  bearish: [
    "bearish", "short $hype", "sell $hype", "breakdown", "overvalued", "unlock", "exploit", "hacked",
    "outage", "outflow", "weakness", "dump", "liquidation risk", "看空", "做空", "卖出", "减仓", "跌破",
    "高估", "解锁", "漏洞", "被盗", "宕机", "资金流出", "弱势", "砸盘", "清算风险",
  ],
};

const EVENT_RULES = [
  {
    key: "security",
    label: "安全 / 运行事件",
    terms: ["exploit", "hack", "hacked", "vulnerability", "outage", "downtime", "incident", "漏洞", "攻击", "被盗", "宕机", "故障"],
    impactBoost: 16,
    horizon: "数小时至 7 天",
  },
  {
    key: "policy",
    label: "监管 / 上市事件",
    terms: ["etf", "sec", "regulation", "regulatory", "listing", "delist", "approval", "监管", "合规", "上币", "下架", "批准"],
    impactBoost: 14,
    horizon: "1 天至数周",
  },
  {
    key: "fundamental",
    label: "基本面 / 生态事件",
    terms: ["revenue", "fees", "volume", "buyback", "burn", "hip-", "adoption", "integration", "users", "open interest", "收入", "手续费", "交易量", "回购", "销毁", "采用", "集成", "用户增长", "持仓量"],
    impactBoost: 10,
    horizon: "数日至数月",
  },
  {
    key: "technical",
    label: "技术面 / 仓位观点",
    terms: ["breakout", "breakdown", "support", "resistance", "chart", "rsi", "funding", "liquidation", "target", "突破", "跌破", "支撑", "阻力", "技术面", "资金费率", "清算", "目标位"],
    impactBoost: 4,
    horizon: "数小时至 3 天",
  },
];

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function alertCredentials() {
  const url = $("alert-api-url")?.value.trim().replace(/\/+$/, "") || ALERT_DEFAULT_API_URL;
  const token = $("alert-api-token")?.value.trim() || "";
  return { url, token };
}

async function alertApiRequest(path, options = {}) {
  const { url } = alertCredentials();
  const { alertToken = "", ...requestOptions } = options;
  if (!url) throw new Error("告警服务地址未配置");
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${url}${path}`, {
      ...requestOptions,
      credentials: "include",
      headers: {
        ...(requestOptions.body ? { "Content-Type": "application/json" } : {}),
        ...(alertToken ? { Authorization: `Bearer ${alertToken}` } : {}),
        ...(requestOptions.headers || {}),
      },
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const serverMessage = String(payload.error || "");
      if (response.status === 401) throw new Error("访问密钥错误，或本设备配对已过期");
      if (response.status === 403) throw new Error("当前网页来源未获告警服务授权");
      if (response.status === 502 && serverMessage.includes("latin-1")) throw new Error("通知中文编码失败，请重新部署最新服务端");
      if (response.status === 502 && /ntfy/i.test(serverMessage)) throw new Error(`ntfy 推送失败：${serverMessage}`);
      throw new Error(serverMessage || `告警服务返回 ${response.status}`);
    }
    return payload;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("告警服务连接超时");
    if (error instanceof TypeError) throw new Error("无法连接告警服务，请检查网络、域名或服务器状态");
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

function setAlertRuntimeNote(message) {
  const note = $("alert-runtime-note");
  if (!note) return;
  note.replaceChildren(document.createElement("i"), document.createTextNode(` ${message}`));
}

function alertServerError(message) {
  if (!message) return "";
  if (message.includes("latin-1")) return "通知中文编码失败，请重新部署最新服务端";
  if (/timed? out/i.test(message)) return "行情接口连接超时，服务会自动重试";
  return message;
}

function setAlertServiceState(kind, title, detail) {
  const panel = $("alert-service-state");
  if (!panel) return;
  panel.className = `alert-service-state ${kind}`;
  panel.querySelector("strong").textContent = title;
  panel.querySelector("span").textContent = detail;
}

function alertDirectionLabel(direction) {
  return direction === "above" ? "上涨至或高于" : "下跌至或低于";
}

function alertAsset(value) {
  const normalized = String(value || "HYPE").toUpperCase();
  return ALERT_ASSETS.includes(normalized) ? normalized : "HYPE";
}

function selectedAlertAsset() {
  return alertAsset($("alert-asset")?.value);
}

function formatAlertPrice(value, asset = "HYPE") {
  if (value === null || value === undefined || value === "") return "等待价格";
  const price = Number(value);
  if (!Number.isFinite(price)) return "等待价格";
  return `$${price.toLocaleString("en-US", {
    minimumFractionDigits: asset === "HYPE" ? 3 : 2,
    maximumFractionDigits: asset === "HYPE" ? 3 : 2,
  })}`;
}

function renderSelectedAlertPrice(snapshot = state.alertSnapshot) {
  const asset = selectedAlertAsset();
  setText("alert-live-asset-label", `${asset} 标记价格`);
  const latestPrices = snapshot?.latest_prices || {};
  let price = latestPrices[asset] ?? (asset === "HYPE" ? snapshot?.latest_price : null);
  let suffix = "";
  if (!snapshot) {
    const latest = state.cache.get("15m")?.rows?.at(-1);
    price = latest ? { HYPE: latest.hype, ETH: latest.ethUsd, BTC: latest.btcUsd }[asset] : null;
    suffix = price === null || price === undefined ? "" : " · 网页行情";
  }
  setText("alert-latest-price", `${formatAlertPrice(price, asset)}${suffix}`);
}

function alertRuleState(rule) {
  if (!rule.enabled) return { key: "disabled", label: "已暂停" };
  if (rule.state === "armed") return { key: "armed", label: "已布防" };
  return { key: "cooldown", label: "冷却 / 待重置" };
}

function alertChannelStatus(event, channel) {
  if (!event.channels?.includes(channel)) return "未启用";
  const status = event[`${channel}_status`];
  if (status === "sent") return channel === "phone" ? "电话已呼叫" : "强推已发送";
  if (status === "failed") return "发送失败";
  if (status === "pending") return channel === "phone" ? "等待电话升级" : "等待发送";
  return status || "--";
}

function formatAlertTimestamp(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${formatFullTime.format(date)} 北京时间` : "--";
}

function renderAlertSnapshot(snapshot) {
  state.alertSnapshot = snapshot;
  const rules = Array.isArray(snapshot.rules) ? snapshot.rules : [];
  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  const fresh = snapshot.latest_price_at && Date.now() - new Date(snapshot.latest_price_at).getTime() < 30_000;
  const latestNtfyEvent = events.find((event) => event.channels?.includes("ntfy"));
  const latestNtfyDelivery = snapshot.last_delivery?.ntfy;
  const latestPushStatus = latestNtfyDelivery?.status || latestNtfyEvent?.ntfy_status;
  const latestPushDetail = latestNtfyDelivery?.detail || latestNtfyEvent?.ntfy_detail;
  const latestPushFailed = latestPushStatus === "failed";
  const serviceKind = snapshot.ok && fresh && !latestPushFailed ? "online" : "degraded";
  const latestTime = snapshot.latest_price_at ? formatAlertTimestamp(snapshot.latest_price_at) : "尚未取得价格";
  const pushText = !latestPushStatus
    ? "暂无推送记录"
    : latestPushFailed
      ? `最近推送失败：${alertServerError(latestPushDetail || "未知错误")}`
      : latestPushStatus === "sent" ? "最近强推成功" : "最近强推等待发送";
  const runtimeError = alertServerError(snapshot.last_error);
  setAlertServiceState(
    serviceKind,
    serviceKind === "online" ? "告警服务在线" : "告警服务需要检查",
    runtimeError ? `最近错误：${runtimeError}` : `${rules.length} 条规则 · ${pushText}`,
  );
  setAlertRuntimeNote(`服务器独立运行，关闭网页或电脑不影响预警 · 最新价格更新：${latestTime} · ${pushText}`);
  renderSelectedAlertPrice(snapshot);

  setText("alert-rule-count", `${rules.length} 条规则`);
  $("alert-rule-list").innerHTML = rules.length ? rules.map((rule) => {
    const status = alertRuleState(rule);
    const asset = alertAsset(rule.asset);
    const channels = rule.channels.map((channel) => channel === "phone" ? "电话" : "ntfy").join(" + ");
    const cooldown = rule.cooldown_until ? formatAlertTimestamp(rule.cooldown_until) : "--";
    return `
      <div class="alert-rule-card ${status.key}">
        <div class="alert-rule-card-head">
          <div><strong>${escapeHtml(rule.name)}</strong><span>${asset} ${alertDirectionLabel(rule.direction)} ${formatAlertPrice(rule.threshold, asset)}</span></div>
          <span class="alert-rule-status">${status.label}</span>
        </div>
        <div class="alert-rule-meta">
          <span>渠道 ${escapeHtml(channels)}</span>
          <span>确认 ${rule.confirm_ticks} 次</span>
          <span>冷却 ${rule.cooldown_minutes} 分钟</span>
          <span>重置缓冲 ${Number(rule.rearm_percent).toFixed(2)}%</span>
        </div>
        ${rule.state !== "armed" ? `<p>冷却至 ${cooldown}，且价格离开阈值后自动重新布防。</p>` : ""}
        <div class="alert-rule-actions">
          <button type="button" data-alert-rule-toggle="${rule.id}">${rule.enabled ? "暂停" : "启用"}</button>
          <button type="button" data-alert-rule-reset="${rule.id}">立即重置</button>
          <button class="danger" type="button" data-alert-rule-delete="${rule.id}">删除</button>
        </div>
      </div>`;
  }).join("") : '<div class="alert-empty"><strong>还没有价格规则</strong><span>在左侧填写目标价格并保存，服务会立即开始监控。</span></div>';

  $("alert-log-list").innerHTML = events.length ? events.slice(0, 100).map((event) => {
    const acknowledged = Boolean(event.acknowledged_at);
    const asset = alertAsset(event.asset);
    const rearmed = event.rearmed_at ? `重新布防 ${formatAlertTimestamp(event.rearmed_at)}` : "等待价格离开阈值后重新布防";
    return `
      <div class="alert-log-row ${acknowledged ? "acknowledged" : "open"}">
        <div class="alert-log-time"><strong>${formatAlertTimestamp(event.triggered_at)}</strong><span>${escapeHtml(event.rule_name)}</span></div>
        <div><small>触发条件</small><strong>${asset} ${alertDirectionLabel(event.direction)} ${formatAlertPrice(event.threshold, asset)}</strong><span>实际 ${formatAlertPrice(event.trigger_price, asset)}</span></div>
        <div><small>通知结果</small><strong>${alertChannelStatus(event, "ntfy")}</strong><span>${alertChannelStatus(event, "phone")}</span></div>
        <div><small>处理状态</small><strong>${acknowledged ? "已确认" : "待确认"}</strong><span>${acknowledged ? formatAlertTimestamp(event.acknowledged_at) : rearmed}</span></div>
        ${acknowledged ? "" : `<button type="button" data-alert-event-ack="${event.id}">我已知晓</button>`}
      </div>`;
  }).join("") : '<div class="alert-empty"><strong>还没有触发记录</strong><span>日志将记录触发时间、价格、通知渠道、确认和重新布防状态。</span></div>';

  $("alert-rule-form").querySelector("button[type=submit]").disabled = !state.alertConnected;
  $("alert-log-refresh").disabled = !state.alertConnected;
  document.querySelector('[data-alert-test="ntfy"]').disabled = !state.alertConnected || !snapshot.channels?.ntfy;
  document.querySelector('[data-alert-test="phone"]').disabled = !state.alertConnected || !snapshot.channels?.phone;
}

function setAlertConnectionControls(connected) {
  const tokenInput = $("alert-api-token");
  tokenInput.disabled = connected;
  tokenInput.placeholder = connected ? "本设备已安全配对" : "每台设备只需输入一次";
  $("alert-connect-button").textContent = connected ? "刷新状态" : "配对此设备";
  $("alert-disconnect-button").hidden = !connected;
  $("alert-mobile-pair-link").hidden = connected;
}

function setAlertDisconnected(message = "网页尚未连接；服务器上已保存的规则仍会继续执行") {
  state.alertConnected = false;
  state.alertSnapshot = null;
  setAlertServiceState("offline", "告警服务未连接", message);
  setAlertRuntimeNote("首次使用请填写访问密钥完成配对；断开网页不会删除或停止服务器规则。");
  setAlertConnectionControls(false);
  document.querySelectorAll(".alert-form-actions button, #alert-log-refresh").forEach((button) => { button.disabled = true; });
}

async function connectAlertService(announce = true) {
  const button = $("alert-connect-button");
  const { token } = alertCredentials();
  button.disabled = true;
  button.textContent = token ? "正在配对…" : "正在连接…";
  try {
    if (token) {
      submitAlertPairing(token);
      return;
    }
    const snapshot = await alertApiRequest("/api/alerts");
    state.alertConnected = true;
    renderAlertSnapshot(snapshot);
    setAlertConnectionControls(true);
    if (announce) showToast(token ? "本设备已配对，今后将自动连接" : "告警服务已连接");
  } catch (error) {
    setAlertDisconnected(error.message || "连接失败");
    if (announce) showToast(error.message || "无法连接告警服务", 5000);
  } finally {
    button.disabled = false;
  }
}

function submitAlertPairing(token) {
  const { url } = alertCredentials();
  const form = document.createElement("form");
  const field = document.createElement("input");
  form.method = "POST";
  form.action = `${url}/pair`;
  form.hidden = true;
  field.type = "hidden";
  field.name = "token";
  field.value = token;
  form.append(field);
  document.body.append(form);
  form.submit();
}

async function disconnectAlertDevice() {
  if (!window.confirm("仅断开当前浏览器；服务器上的预警规则会继续运行。确定断开吗？")) return;
  const button = $("alert-disconnect-button");
  button.disabled = true;
  try {
    await alertApiRequest("/api/logout", { method: "POST" });
    setAlertDisconnected("当前设备已断开；服务器上的预警规则仍会继续执行");
    showToast("当前设备已断开，可使用访问密钥重新配对");
  } catch (error) {
    showToast(error.message || "断开失败", 5000);
  } finally {
    button.disabled = false;
  }
}

async function refreshAlertSnapshot(silent = false) {
  if (!state.alertConnected) return;
  try {
    renderAlertSnapshot(await alertApiRequest("/api/alerts"));
    if (!silent) showToast("预警状态已更新");
  } catch (error) {
    setAlertDisconnected(error.message || "服务连接中断");
    if (!silent) showToast(error.message || "预警状态更新失败");
  }
}

async function saveAlertRule(event) {
  event.preventDefault();
  const channels = [
    $("alert-channel-ntfy").checked ? "ntfy" : null,
    $("alert-channel-phone").checked ? "phone" : null,
  ].filter(Boolean);
  if (!channels.length) {
    showToast("至少选择一个通知渠道");
    return;
  }
  if (channels.includes("phone") && !state.alertSnapshot?.channels?.phone) {
    showToast("服务端尚未配置腾讯云电话策略", 5000);
    return;
  }
  if (channels.includes("ntfy") && !state.alertSnapshot?.channels?.ntfy) {
    showToast("服务端尚未配置 ntfy 主题", 5000);
    return;
  }
  const threshold = Number($("alert-threshold").value);
  if (!(threshold > 0)) {
    showToast("请输入有效的目标价格");
    return;
  }
  const payload = {
    name: $("alert-rule-name").value.trim(),
    asset: selectedAlertAsset(),
    direction: $("alert-direction").value,
    threshold,
    channels,
    confirm_ticks: Number($("alert-confirm-ticks").value),
    phone_delay_seconds: Number($("alert-phone-delay").value),
    cooldown_minutes: Number($("alert-cooldown").value),
    rearm_percent: Number($("alert-rearm").value),
  };
  const submit = event.submitter || event.currentTarget.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    await alertApiRequest("/api/rules", { method: "POST", body: JSON.stringify(payload) });
    $("alert-rule-name").value = "";
    $("alert-threshold").value = "";
    await refreshAlertSnapshot(true);
    showToast("价格预警已保存并启用");
  } catch (error) {
    showToast(error.message || "价格预警保存失败", 5000);
  } finally {
    submit.disabled = !state.alertConnected;
  }
}

async function changeAlertRule(ruleId, payload, successMessage) {
  try {
    await alertApiRequest(`/api/rules/${encodeURIComponent(ruleId)}`, { method: "PATCH", body: JSON.stringify(payload) });
    await refreshAlertSnapshot(true);
    showToast(successMessage);
  } catch (error) {
    showToast(error.message || "规则更新失败", 5000);
  }
}

async function testAlertChannel(channel) {
  if (channel === "phone" && !window.confirm("测试电话可能产生腾讯云语音通知费用，确定现在拨打吗？")) return;
  const button = document.querySelector(`[data-alert-test="${channel}"]`);
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = "发送中…";
  try {
    await alertApiRequest("/api/test", { method: "POST", body: JSON.stringify({ channel, asset: selectedAlertAsset() }) });
    showToast(channel === "phone" ? "测试电话已提交" : "测试强推已发送");
    await refreshAlertSnapshot(true);
  } catch (error) {
    showToast(error.message || "测试通知失败", 5000);
  } finally {
    button.textContent = originalText;
    button.disabled = !state.alertConnected || !state.alertSnapshot?.channels?.[channel];
  }
}

function initPriceAlerts() {
  $("alert-api-url").value = ALERT_DEFAULT_API_URL;
  $("alert-api-token").value = "";
  localStorage.removeItem("hype-lens-alert-api-url-v1");
  sessionStorage.removeItem("hype-lens-alert-api-token-v1");
  setAlertConnectionControls(false);
  $("alert-connect-button").addEventListener("click", () => connectAlertService(true));
  $("alert-disconnect-button").addEventListener("click", disconnectAlertDevice);
  $("alert-asset").addEventListener("change", () => renderSelectedAlertPrice());
  $("alert-rule-form").addEventListener("submit", saveAlertRule);
  $("alert-log-refresh").addEventListener("click", () => refreshAlertSnapshot(false));
  document.querySelectorAll("[data-alert-test]").forEach((button) => {
    button.addEventListener("click", () => testAlertChannel(button.dataset.alertTest));
  });
  $("alert-rule-list").addEventListener("click", async (event) => {
    const toggle = event.target.closest("[data-alert-rule-toggle]");
    const reset = event.target.closest("[data-alert-rule-reset]");
    const remove = event.target.closest("[data-alert-rule-delete]");
    if (toggle) {
      const rule = state.alertSnapshot?.rules?.find((item) => item.id === toggle.dataset.alertRuleToggle);
      if (rule) await changeAlertRule(rule.id, { enabled: !rule.enabled }, rule.enabled ? "规则已暂停" : "规则已启用");
    } else if (reset) {
      await changeAlertRule(reset.dataset.alertRuleReset, { reset_state: true }, "规则已重新布防");
    } else if (remove && window.confirm("确定删除这条价格预警吗？历史触发日志会保留。")) {
      try {
        await alertApiRequest(`/api/rules/${encodeURIComponent(remove.dataset.alertRuleDelete)}`, { method: "DELETE" });
        await refreshAlertSnapshot(true);
        showToast("价格预警已删除");
      } catch (error) {
        showToast(error.message || "删除失败", 5000);
      }
    }
  });
  $("alert-log-list").addEventListener("click", async (event) => {
    const acknowledge = event.target.closest("[data-alert-event-ack]");
    if (!acknowledge) return;
    try {
      await alertApiRequest(`/api/events/${encodeURIComponent(acknowledge.dataset.alertEventAck)}/ack`, { method: "POST", body: "{}" });
      await refreshAlertSnapshot(true);
      showToast("预警已确认，未拨出的升级电话将取消");
    } catch (error) {
      showToast(error.message || "确认失败", 5000);
    }
  });
  connectAlertService(false);
  state.alertPollTimer = window.setInterval(() => refreshAlertSnapshot(true), 15_000);
}

function countTerms(text, terms) {
  const normalized = text.toLowerCase();
  return terms.reduce((count, term) => {
    const matches = normalized.match(new RegExp(escapeRegExp(term.toLowerCase()), "g"));
    return count + (matches?.length || 0);
  }, 0);
}

function sourceFor(handle) {
  return SOCIAL_SOURCES.find((source) => source.handle.toLowerCase() === String(handle).toLowerCase()) || {
    handle,
    name: handle,
    role: "其他账号",
    influence: 50,
  };
}

function parseXPostUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  const allowed = ["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"];
  if (!allowed.includes(hostname)) return null;
  const match = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
  if (!match) return null;
  return { url: `https://x.com/${match[1]}/status/${match[2]}`, handle: match[1], postId: match[2] };
}

function analyzeOpinion(text, handle) {
  const bullishMatches = countTerms(text, DIRECTION_RULES.bullish);
  const bearishMatches = countTerms(text, DIRECTION_RULES.bearish);
  const rawDirection = bullishMatches - bearishMatches;
  let direction = "neutral";
  let directionLabel = "中性 / 信息型";
  if (rawDirection > 0) {
    direction = "bullish";
    directionLabel = "偏多";
  } else if (rawDirection < 0) {
    direction = "bearish";
    directionLabel = "偏空";
  }

  const eventMatches = EVENT_RULES
    .map((event) => ({ ...event, matches: countTerms(text, event.terms) }))
    .filter((event) => event.matches > 0)
    .sort((a, b) => (b.matches + b.impactBoost / 20) - (a.matches + a.impactBoost / 20));
  const event = eventMatches[0] || {
    key: "commentary",
    label: "一般市场观点",
    impactBoost: 0,
    horizon: "数小时至 3 天",
    matches: 0,
  };

  const source = sourceFor(handle);
  const directionalEvidence = bullishMatches + bearishMatches;
  const confidence = Math.min(
    92,
    Math.max(40, direction === "neutral" ? 43 + Math.min(text.length / 90, 8) : 52 + Math.abs(rawDirection) * 9 + Math.min(directionalEvidence, 4) * 3)
  );
  const directionScore = Math.max(-100, Math.min(100, rawDirection * 22));
  const impactScore = Math.min(100, source.influence + event.impactBoost + Math.min(event.matches * 3, 9));
  const impact = impactScore >= 84 ? "高" : impactScore >= 62 ? "中等" : "有限";
  const evidence = [];
  if (bullishMatches) evidence.push(`偏多词 ${bullishMatches} 个`);
  if (bearishMatches) evidence.push(`偏空词 ${bearishMatches} 个`);
  evidence.push(event.label);
  evidence.push(`${source.role}来源`);
  if (!directionalEvidence) evidence.push("方向词不足");

  const directionSentence = direction === "neutral"
    ? "没有识别到足够明确的方向表达，暂按信息型观点处理"
    : `识别到的${direction === "bullish" ? "正向" : "负向"}措辞更多，整体判断为${directionLabel}`;
  const summary = `${directionSentence}。事件类型更接近“${event.label}”，主要影响窗口预计为${event.horizon}；实际有效性仍需结合发布后的 HYPE 价格和相对强弱验证。`;

  return {
    direction,
    directionLabel,
    directionScore,
    confidence: Math.round(confidence),
    impact,
    impactScore,
    eventType: event.label,
    horizon: event.horizon,
    factors: evidence,
    summary,
    engine: "rules-v1",
  };
}

function latestMarketSnapshot() {
  const row = state.cache.get("15m")?.rows?.at(-1);
  if (!row || !Number.isFinite(row.hype)) return null;
  return { t: row.t, hype: row.hype, eth: row.eth, btc: row.btc };
}

function readOpinions() {
  try {
    const records = JSON.parse(localStorage.getItem(OPINION_STORAGE_KEY));
    if (!Array.isArray(records)) return [];
    let migrated = false;
    const normalized = records.slice(0, 50).map((record) => {
      const parsedPostId = record.postId || parseXPostUrl(record.url || "")?.postId;
      const publishedAt = xSnowflakeTimestamp(parsedPostId);
      if (!Number.isFinite(publishedAt) || record.createdAt === publishedAt) return record;
      migrated = true;
      return { ...record, postId: parsedPostId, createdAt: publishedAt };
    });
    if (migrated) localStorage.setItem(OPINION_STORAGE_KEY, JSON.stringify(normalized));
    return normalized;
  } catch {
    return [];
  }
}

function saveOpinions() {
  try {
    localStorage.setItem(OPINION_STORAGE_KEY, JSON.stringify(state.opinions.slice(0, 50)));
  } catch {
    showToast("浏览器未允许本机保存，刷新后记录可能丢失");
  }
}

function opinionIdentity(record) {
  const postId = record.postId || parseXPostUrl(record.url || "")?.postId;
  if (postId) return `post:${postId}`;
  return `record:${record.id}`;
}

function allOpinions() {
  const deduplicated = new Map();
  [...state.opinions, ...state.automatedOpinions].forEach((record) => {
    const key = opinionIdentity(record);
    const existing = deduplicated.get(key);
    if (!existing || record.origin === "x-api") deduplicated.set(key, record);
  });
  return [...deduplicated.values()]
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, 100);
}

function xSnowflakeTimestamp(id) {
  let snowflakeTime = Number.NaN;
  try {
    const snowflake = BigInt(String(id || ""));
    snowflakeTime = Number((snowflake >> 22n) + X_SNOWFLAKE_EPOCH);
  } catch {
    // Older hand-entered records may not have a valid X snowflake ID.
  }
  const plausibleSnowflake = Number.isFinite(snowflakeTime)
    && snowflakeTime >= Date.UTC(2006, 0, 1)
    && snowflakeTime <= Date.now() + DAY;
  return plausibleSnowflake ? snowflakeTime : Number.NaN;
}

function xPostTimestamp(post) {
  const snowflakeTime = xSnowflakeTimestamp(post.id);
  if (Number.isFinite(snowflakeTime)) return snowflakeTime;
  const apiTime = Date.parse(post.created_at || post.fetched_at || "");
  return Number.isFinite(apiTime) ? apiTime : Date.now();
}

function normalizeAutomatedOpinion(post) {
  const analysis = post.analysis || {};
  const createdAt = xPostTimestamp(post);
  return {
    id: String(post.id),
    createdAt,
    author: post.username,
    postId: String(post.id),
    url: post.url,
    text: post.text || "",
    publicMetrics: post.public_metrics || {},
    origin: "x-api",
    analysis: {
      direction: analysis.direction || "neutral",
      directionLabel: analysis.direction_label || "中性 / 信息型",
      directionScore: Number(analysis.direction_score || 0),
      confidence: Number(analysis.confidence || 0),
      impact: analysis.impact || "有限",
      impactScore: Number(analysis.impact_score || 0),
      eventType: analysis.event_type || "一般市场观点",
      horizon: analysis.horizon || "数小时至 3 天",
      factors: Array.isArray(analysis.factors) ? analysis.factors : [],
      summary: analysis.summary || "等待分析摘要。",
      engine: analysis.engine || "rules-v1-server",
    },
    baseline: null,
    measurements: {},
  };
}

function summaryDirection(score) {
  if (score >= 18) return { key: "bullish", label: "偏多" };
  if (score <= -18) return { key: "bearish", label: "偏空" };
  return { key: "neutral", label: "中性 / 分歧" };
}

function opinionWeight(record, now, windowSize) {
  const analysis = record.analysis || {};
  const sourceWeight = Math.max(0.45, sourceFor(record.author).influence / 100);
  const confidenceWeight = Math.max(0.4, Number(analysis.confidence || 40) / 100);
  const impactWeight = analysis.impact === "高" ? 1.2 : analysis.impact === "中等" ? 1 : 0.8;
  const metrics = record.publicMetrics || {};
  const engagement = Number(metrics.like_count || 0) + Number(metrics.retweet_count || 0) * 2;
  const engagementWeight = 1 + Math.min(Math.log10(engagement + 1) * 0.08, 0.24);
  const age = Math.max(0, now - record.createdAt);
  const recencyWeight = Math.max(0.35, 1 - age / Math.max(windowSize * 1.35, 1));
  return sourceWeight * confidenceWeight * impactWeight * engagementWeight * recencyWeight;
}

function relativePeriodSignal(period) {
  const rows = state.cache.get(period)?.rows;
  if (!rows || rows.length < 21) return null;
  const latest = rows.at(-1);
  const pairScores = ["eth", "btc"].map((key) => {
    const fast = Number(latest[`${key}Fast`]);
    const slow = Number(latest[`${key}Slow`]);
    if (!Number.isFinite(fast) || !Number.isFinite(slow) || slow === 0) return 0;
    const distance = (fast - slow) / slow;
    return Math.max(-100, Math.min(100, (-distance / 0.006) * 100));
  });
  const score = Math.round(pairScores.reduce((sum, value) => sum + value, 0) / pairScores.length);
  const key = score >= 15 ? "bullish" : score <= -15 ? "bearish" : "neutral";
  const label = key === "bullish" ? "HYPE偏强" : key === "bearish" ? "HYPE偏弱" : "震荡";
  return { score, key, label };
}

function recentOpinionSignal(records, now = Date.now()) {
  const scoped = records.filter((record) => record.createdAt <= now && now - record.createdAt <= DAY);
  if (!scoped.length) return null;
  let weightedScore = 0;
  let totalWeight = 0;
  scoped.forEach((record) => {
    const weight = opinionWeight(record, now, DAY);
    weightedScore += Number(record.analysis?.directionScore || 0) * weight;
    totalWeight += weight;
  });
  const score = totalWeight ? Math.round(weightedScore / totalWeight) : 0;
  const direction = summaryDirection(score);
  return { score, key: direction.key, label: `${direction.label} · ${scoped.length}条` };
}

function marketStructureSignal(payload) {
  const snapshots = Array.isArray(payload?.snapshots) ? payload.snapshots : [];
  if (!snapshots.length) return null;
  const latest = snapshots.at(-1);
  const previous = snapshots[Math.max(0, snapshots.length - 97)];
  const recentSnapshots = snapshots.slice(-4);
  const bookImbalance = recentSnapshots.reduce((sum, item) => sum + Number(item.order_book?.imbalance || 0), 0) / recentSnapshots.length;
  const flowSamples = recentSnapshots.map((item) => Number(item.recent_flow?.buy_share)).filter(Number.isFinite);
  const buyShare = flowSamples.length ? flowSamples.reduce((sum, value) => sum + value, 0) / flowSamples.length : null;
  const funding = Number(latest.funding || 0);
  const premium = Number(latest.premium || 0);
  let score = Math.max(-5, Math.min(5, bookImbalance * 8));
  if (recentSnapshots.length >= 3 && Number.isFinite(buyShare)) score += Math.max(-4, Math.min(4, (buyShare - 0.5) * 12));
  score -= scaledTrendComponent(funding, 0.0001, 4);
  score -= scaledTrendComponent(premium, 0.002, 3);
  const currentOi = Number(latest.open_interest);
  const previousOi = Number(previous?.open_interest);
  const currentPrice = Number(latest.mark_price);
  const previousPrice = Number(previous?.mark_price);
  if (currentOi > 0 && previousOi > 0 && currentPrice > 0 && previousPrice > 0) {
    const oiChange = (currentOi / previousOi) - 1;
    const priceChange = (currentPrice / previousPrice) - 1;
    if (Math.abs(oiChange) >= 0.02 && Math.abs(priceChange) >= 0.01) {
      score += Math.sign(priceChange) * Math.min(7, Math.abs(oiChange) * 100);
    }
  }
  score = Math.round(Math.max(-12, Math.min(12, score)));
  return {
    score,
    label: score >= 4 ? "结构偏多" : score <= -4 ? "结构偏空" : "结构中性",
    snapshots: snapshots.length,
    fundingPoints: Array.isArray(payload?.funding_history) ? payload.funding_history.length : 0,
  };
}

async function loadMarketContext() {
  try {
    const response = await fetch(`${MARKET_CONTEXT_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`市场结构数据返回 ${response.status}`);
    state.marketContext = await response.json();
    renderWalkForwardModel();
  } catch {
    state.marketContext = null;
  }
}

function safeLogReturn(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || current <= 0 || previous <= 0) return 0;
  return Math.log(current / previous);
}

function scaledTrendComponent(value, scale, weight) {
  if (!Number.isFinite(value) || !scale) return 0;
  return Math.max(-weight, Math.min(weight, (value / scale) * weight));
}

function indicatorSnapshotAt(rows, index) {
  const row = rows[index] || {};
  return {
    adx: Number(row.hypeAdx || 0),
    atrPercent: Number(row.hypeAtrPercent || rollingAtrPercent(rows, index)),
    roc4h: Number(row.hypeRoc4h || 0),
    volumeZ: Number(row.hypeVolumeZ || 0),
  };
}

function trendScoreAt(rows, index, useAuxIndicators = true) {
  if (index < 24 || index >= rows.length) return 0;
  const row = rows[index];
  const hype4h = safeLogReturn(row.hype, rows[index - 4].hype);
  const hype24h = safeLogReturn(row.hype, rows[index - 24].hype);
  const eth4h = -safeLogReturn(row.eth, rows[index - 4].eth);
  const btc4h = -safeLogReturn(row.btc, rows[index - 4].btc);
  const hypeEma = safeLogReturn(row.hypeFast, row.hypeSlow);
  const ethEma = -safeLogReturn(row.ethFast, row.ethSlow);
  const btcEma = -safeLogReturn(row.btcFast, row.btcSlow);
  const indicators = indicatorSnapshotAt(rows, index);
  if (!useAuxIndicators) {
    const recentVolume = Number(row.hypeVolumeMean24 || 0);
    const volumeDirection = recentVolume > 0 && row.hypeVolume > recentVolume * 1.35 ? Math.sign(hype4h) * 5 : 0;
    const baselineScore = scaledTrendComponent(hype4h, 0.018, 19)
      + scaledTrendComponent(hype24h, 0.05, 15)
      + scaledTrendComponent(eth4h, 0.014, 13)
      + scaledTrendComponent(btc4h, 0.014, 13)
      + scaledTrendComponent(hypeEma, 0.016, 18)
      + scaledTrendComponent(ethEma, 0.01, 8)
      + scaledTrendComponent(btcEma, 0.01, 8)
      + volumeDirection;
    return Math.round(Math.max(-100, Math.min(100, baselineScore)));
  }
  let score = scaledTrendComponent(hype4h, 0.018, 17)
    + scaledTrendComponent(hype24h, 0.05, 14)
    + scaledTrendComponent(eth4h, 0.014, 12)
    + scaledTrendComponent(btc4h, 0.014, 12)
    + scaledTrendComponent(hypeEma, 0.016, 16)
    + scaledTrendComponent(ethEma, 0.01, 7)
    + scaledTrendComponent(btcEma, 0.01, 7);
  score += scaledTrendComponent(indicators.roc4h, 0.018, 10);
  const adxFactor = indicators.adx < 14 ? 0.68
    : indicators.adx < 18 ? 0.82
      : indicators.adx >= 30 ? 1.08 : 1;
  score *= adxFactor;
  if (indicators.volumeZ > 0.75) {
    const participationDirection = Math.sign(indicators.roc4h || hype4h);
    score += participationDirection * Math.min(6, (indicators.volumeZ - 0.75) * 2.5);
  } else if (indicators.volumeZ < -0.75) {
    score *= 0.9;
  }
  return Math.round(Math.max(-100, Math.min(100, score)));
}

function relativeReversalScoreAt(rows, index) {
  if (index < 24 || index >= rows.length) return 0;
  const row = rows[index];
  const ethStrength = -safeLogReturn(row.eth, rows[index - 4].eth);
  const btcStrength = -safeLogReturn(row.btc, rows[index - 4].btc);
  const ethEma = -safeLogReturn(row.ethFast, row.ethSlow);
  const btcEma = -safeLogReturn(row.btcFast, row.btcSlow);
  return Math.round(Math.max(-100, Math.min(100,
    scaledTrendComponent(ethStrength, 0.014, 30)
    + scaledTrendComponent(btcStrength, 0.014, 30)
    + scaledTrendComponent(ethEma, 0.01, 20)
    + scaledTrendComponent(btcEma, 0.01, 20)
  )));
}

function rollingAtrPercent(rows, index, period = 14) {
  if (period === 14 && Number.isFinite(rows[index]?.hypeAtrPercent)) return rows[index].hypeAtrPercent;
  if (index < 1) return 0.02;
  const start = Math.max(1, index - period + 1);
  let total = 0;
  let count = 0;
  for (let cursor = start; cursor <= index; cursor += 1) {
    const row = rows[cursor];
    const previous = rows[cursor - 1].hype;
    const high = Number.isFinite(row.hypeHigh) ? row.hypeHigh : Math.max(row.hype, previous);
    const low = Number.isFinite(row.hypeLow) ? row.hypeLow : Math.min(row.hype, previous);
    total += Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous));
    count += 1;
  }
  return count && rows[index].hype > 0 ? (total / count) / rows[index].hype : 0.02;
}

function closeTrade(active, rows, exitIndex, reason) {
  const exitPrice = rows[exitIndex].hype;
  const grossReturn = active.direction * ((exitPrice / active.entryPrice) - 1);
  const bestGross = active.direction * ((active.extremePrice / active.entryPrice) - 1);
  return {
    ...active,
    exitIndex,
    exitTime: rows[exitIndex].t,
    exitPrice,
    reason,
    bars: Math.max(1, exitIndex - active.entryIndex),
    grossReturn,
    bestGross,
    netReturn: grossReturn - MODEL_ROUND_TRIP_COST,
    giveback: bestGross > 0 ? Math.max(0, Math.min(1.5, (bestGross - grossReturn) / bestGross)) : 1,
  };
}

function simulateTrendStrategy(rows, params, startIndex = 24, endIndex = rows.length, closeAtEnd = true, useAuxIndicators = true) {
  const trades = [];
  let active = null;
  let candidate = null;
  let lockedDirection = 0;
  let cooldownUntil = -1;
  let equity = 1;
  let peakEquity = 1;
  let maxDrawdown = 0;
  let occupiedBars = 0;
  for (let index = Math.max(24, startIndex); index < endIndex; index += 1) {
    const row = rows[index];
    const score = trendScoreAt(rows, index, useAuxIndicators);
    const relativeScore = relativeReversalScoreAt(rows, index);
    const atrPercent = rollingAtrPercent(rows, index);
    const indicators = indicatorSnapshotAt(rows, index);
    if (lockedDirection && (Math.abs(score) <= params.resetScore || Math.sign(score) === -lockedDirection)) {
      lockedDirection = 0;
    }
    if (active) {
      occupiedBars += 1;
      active.extremePrice = active.direction > 0
        ? Math.max(active.extremePrice, row.hype)
        : Math.min(active.extremePrice, row.hype);
      active.latestScore = score;
      active.latestAtrPercent = atrPercent;
      const pullback = active.direction > 0
        ? 1 - (row.hype / active.extremePrice)
        : (row.hype / active.extremePrice) - 1;
      const drawdownLimit = Math.max(params.minDrawdown, params.atrMultiplier * atrPercent);
      const scoreReversal = active.direction > 0 ? score <= -params.exitScore : score >= params.exitScore;
      const relativeReversal = active.direction > 0 ? relativeScore <= -18 : relativeScore >= 18;
      const reversalSignals = Number(scoreReversal) + Number(relativeReversal);
      const priceConfirmedReversal = pullback >= Math.max(0.012, drawdownLimit * 0.35) && reversalSignals >= 1;
      const bestGross = active.direction * ((active.extremePrice / active.entryPrice) - 1);
      const profitProtection = bestGross >= 0.04 && pullback >= Math.max(0.02, drawdownLimit * 0.55);
      const hardStop = pullback >= drawdownLimit * 1.15;
      const heldLongEnough = index - active.entryIndex >= 3;
      if (heldLongEnough && (priceConfirmedReversal || hardStop || profitProtection)) {
        const reason = profitProtection ? "profit-protection" : hardStop ? "hard-dynamic-stop" : "two-of-three-reversal";
        const trade = closeTrade(active, rows, index, reason);
        trades.push(trade);
        equity *= Math.max(0.01, 1 + trade.netReturn);
        peakEquity = Math.max(peakEquity, equity);
        maxDrawdown = Math.min(maxDrawdown, (equity / peakEquity) - 1);
        lockedDirection = active.direction;
        cooldownUntil = index + params.cooldownBars;
        active = null;
        candidate = null;
      } else {
        const markReturn = active.direction * ((row.hype / active.entryPrice) - 1) - MODEL_ROUND_TRIP_COST;
        const markedEquity = equity * Math.max(0.01, 1 + markReturn);
        peakEquity = Math.max(peakEquity, markedEquity);
        maxDrawdown = Math.min(maxDrawdown, (markedEquity / peakEquity) - 1);
      }
      continue;
    }

    if (index < cooldownUntil) continue;
    const history = rows.slice(Math.max(0, index - params.breakoutLookback), index);
    const priorHigh = Math.max(...history.map((item) => item.hype));
    const priorLow = Math.min(...history.map((item) => item.hype));
    if (candidate) {
      candidate.age += 1;
      const directionScore = candidate.direction * score;
      if (directionScore < params.entryScore - 10 || candidate.age > 10) {
        candidate = null;
      } else {
        const crossed = candidate.direction > 0 ? row.hype >= priorHigh : row.hype <= priorLow;
        if (!candidate.breakoutLevel && crossed) {
          candidate.breakoutLevel = candidate.direction > 0 ? priorHigh : priorLow;
          candidate.confirmations = 1;
        } else if (candidate.breakoutLevel) {
          const holdingBreakout = candidate.direction > 0
            ? row.hype >= candidate.breakoutLevel * (1 - atrPercent * 0.45)
            : row.hype <= candidate.breakoutLevel * (1 + atrPercent * 0.45);
          candidate.confirmations = holdingBreakout ? candidate.confirmations + 1 : 0;
          if (!holdingBreakout) candidate.breakoutLevel = null;
        }
      }
    }

    if (!candidate) {
      let candidateDirection = 0;
      const longTrendQuality = !useAuxIndicators || indicators.adx >= 18;
      const shortTrendQuality = !useAuxIndicators || indicators.adx >= 20;
      if (score >= params.entryScore - 6 && lockedDirection !== 1 && longTrendQuality) candidateDirection = 1;
      else if (score <= -(params.entryScore - 2) && lockedDirection !== -1 && shortTrendQuality) candidateDirection = -1;
      if (candidateDirection) {
        candidate = {
          direction: candidateDirection,
          startedAt: index,
          age: 0,
          breakoutLevel: null,
          confirmations: 0,
        };
      }
    }

    const trendQuality = candidate && (!useAuxIndicators || indicators.adx >= (candidate.direction > 0 ? 18 : 20));
    const momentumAligned = candidate && (!useAuxIndicators || candidate.direction * indicators.roc4h >= -0.0025);
    const strongContinuation = candidate && trendQuality && momentumAligned
      && candidate.direction * score >= params.entryScore + 4 && candidate.age >= 1;
    const confirmedBreakout = candidate?.breakoutLevel && candidate.confirmations >= params.confirmationBars
      && trendQuality && momentumAligned;
    if (candidate && (strongContinuation || confirmedBreakout)) {
      active = {
        direction: candidate.direction,
        entryIndex: index,
        entryTime: row.t,
        entryPrice: row.hype,
        extremePrice: row.hype,
        latestScore: score,
        latestAtrPercent: atrPercent,
      };
      candidate = null;
    }
  }

  if (active && closeAtEnd && endIndex > startIndex) {
    const trade = closeTrade(active, rows, endIndex - 1, "test-end");
    trades.push(trade);
    equity *= Math.max(0.01, 1 + trade.netReturn);
    peakEquity = Math.max(peakEquity, equity);
    maxDrawdown = Math.min(maxDrawdown, (equity / peakEquity) - 1);
    active = null;
  }
  const wins = trades.filter((trade) => trade.netReturn > 0).length;
  const givebacks = trades.filter((trade) => Number.isFinite(trade.giveback) && trade.bestGross >= 0.02);
  return {
    trades,
    active,
    candidate,
    netReturn: equity - 1,
    maxDrawdown,
    winRate: trades.length ? wins / trades.length : 0,
    averageGiveback: givebacks.length ? givebacks.reduce((sum, trade) => sum + trade.giveback, 0) / givebacks.length : 0,
    averageHoldBars: trades.length ? trades.reduce((sum, trade) => sum + trade.bars, 0) / trades.length : 0,
    coverage: Math.max(0, endIndex - startIndex) ? occupiedBars / (endIndex - startIndex) : 0,
  };
}

function referenceTrendSegments(rows, startIndex, endIndex, threshold = 0.05) {
  const segments = [];
  let direction = 0;
  let highIndex = startIndex;
  let lowIndex = startIndex;
  let segmentStart = startIndex;
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    if (rows[index].hype >= rows[highIndex].hype) highIndex = index;
    if (rows[index].hype <= rows[lowIndex].hype) lowIndex = index;
    if (direction === 0) {
      if ((rows[index].hype / rows[lowIndex].hype) - 1 >= threshold) {
        direction = 1;
        segmentStart = lowIndex;
        highIndex = index;
      } else if (1 - (rows[index].hype / rows[highIndex].hype) >= threshold) {
        direction = -1;
        segmentStart = highIndex;
        lowIndex = index;
      }
    } else if (direction > 0 && 1 - (rows[index].hype / rows[highIndex].hype) >= threshold) {
      segments.push({ direction, startIndex: segmentStart, endIndex: highIndex });
      direction = -1;
      segmentStart = highIndex;
      lowIndex = index;
    } else if (direction < 0 && (rows[index].hype / rows[lowIndex].hype) - 1 >= threshold) {
      segments.push({ direction, startIndex: segmentStart, endIndex: lowIndex });
      direction = 1;
      segmentStart = lowIndex;
      highIndex = index;
    }
  }
  return segments;
}

function evaluateTrendCapture(rows, trades, trends) {
  let detected = 0;
  let capturedMove = 0;
  let idealMove = 0;
  let entryDelayTotal = 0;
  let entryDelayCount = 0;
  let earlyExits = 0;
  let matchedTrades = 0;
  let repeatedEntries = 0;
  trends.forEach((trend) => {
    const duration = Math.max(1, trend.endIndex - trend.startIndex);
    const ideal = Math.abs((rows[trend.endIndex].hype / rows[trend.startIndex].hype) - 1);
    idealMove += ideal;
    let overlapBars = 0;
    let segmentCaptured = 0;
    const matching = trades.filter((trade) => (
      trade.direction === trend.direction
      && Math.min(trade.exitIndex, trend.endIndex) > Math.max(trade.entryIndex, trend.startIndex)
    ));
    matchedTrades += matching.length;
    repeatedEntries += Math.max(0, matching.length - 1);
    if (matching.length) {
      const earliest = Math.min(...matching.map((trade) => trade.entryIndex));
      entryDelayTotal += Math.max(0, earliest - trend.startIndex);
      entryDelayCount += 1;
    }
    matching.forEach((trade) => {
      const start = Math.max(trade.entryIndex, trend.startIndex);
      const end = Math.min(trade.exitIndex, trend.endIndex);
      overlapBars += end - start;
      segmentCaptured += Math.max(0, trend.direction * ((rows[end].hype / rows[start].hype) - 1));
      if (trade.exitIndex < trend.endIndex) {
        const continuedMove = trend.direction * ((rows[trend.endIndex].hype / rows[trade.exitIndex].hype) - 1);
        if (continuedMove >= 0.03) earlyExits += 1;
      }
    });
    if (overlapBars / duration >= 0.3) detected += 1;
    capturedMove += Math.min(ideal, segmentCaptured);
  });
  return {
    recall: trends.length ? detected / trends.length : 0,
    captureRate: idealMove > 0 ? capturedMove / idealMove : 0,
    detected,
    idealMove,
    averageEntryDelayBars: entryDelayCount ? entryDelayTotal / entryDelayCount : 0,
    earlyExitRate: matchedTrades ? earlyExits / matchedTrades : 0,
    signalsPerTrend: trends.length ? matchedTrades / trends.length : 0,
    repeatedEntries,
  };
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function evaluateTrendParameters(rows, params, foldRanges, useAuxIndicators) {
  const foldResults = foldRanges.map((range) => {
    const simulation = simulateTrendStrategy(rows, params, range.start, range.end, true, useAuxIndicators);
    const trends = referenceTrendSegments(rows, range.start, range.end);
    const capture = evaluateTrendCapture(rows, simulation.trades, trends);
    if (simulation.trades.length < 2 || trends.length < 2) return null;
    const score = simulation.netReturn
      - Math.abs(simulation.maxDrawdown) * 0.45
      + capture.captureRate * 0.8
      + capture.recall * 0.25
      - simulation.averageGiveback * 0.1
      - Math.min(0.08, capture.averageEntryDelayBars * 0.002)
      - Math.max(0, capture.signalsPerTrend - 1.5) * 0.025
      - capture.earlyExitRate * 0.03;
    return { score, simulation, capture };
  });
  if (!foldResults.length || foldResults.some((result) => !result)) return null;
  const scores = foldResults.map((result) => result.score);
  const meanScore = average(scores);
  const worstScore = Math.min(...scores);
  return {
    objective: meanScore * 0.75 + worstScore * 0.25,
    diagnostics: {
      captureRate: average(foldResults.map((result) => result.capture.captureRate)),
      recall: average(foldResults.map((result) => result.capture.recall)),
      maxDrawdown: Math.min(...foldResults.map((result) => result.simulation.maxDrawdown)),
      netReturn: average(foldResults.map((result) => result.simulation.netReturn)),
    },
  };
}

function selectTrendParameters(rows, trainingEnd, useAuxIndicators = false) {
  let best = null;
  const validationBars = 30 * 24;
  const foldRanges = [3, 2, 1]
    .map((offset) => ({
      start: Math.max(24, trainingEnd - offset * validationBars),
      end: trainingEnd - (offset - 1) * validationBars,
    }))
    .filter((range) => range.end - range.start >= 600);
  [18, 24, 30, 38].forEach((entryScore) => {
    [0, 10, 20].forEach((exitScore) => {
      [0.025, 0.035, 0.045].forEach((minDrawdown) => {
        [1.5, 2, 2.5].forEach((atrMultiplier) => {
          [4, 8, 12].forEach((breakoutLookback) => {
            [1, 2].forEach((confirmationBars) => {
              const params = {
                entryScore,
                exitScore,
                minDrawdown,
                atrMultiplier,
                breakoutLookback,
                confirmationBars,
                cooldownBars: 6,
                resetScore: 18,
              };
              const evaluation = evaluateTrendParameters(rows, params, foldRanges, useAuxIndicators);
              if (!evaluation) return;
              if (!best || evaluation.objective > best.objective) best = { params, ...evaluation };
            });
          });
        });
      });
    });
  });
  if (best) return best;
  const params = {
    entryScore: 46,
    exitScore: 10,
    minDrawdown: 0.035,
    atrMultiplier: 2,
    breakoutLookback: 12,
    confirmationBars: 2,
    cooldownBars: 6,
    resetScore: 18,
  };
  const fallback = evaluateTrendParameters(rows, params, foldRanges, useAuxIndicators);
  return { params, objective: fallback?.objective ?? -Infinity, diagnostics: fallback?.diagnostics || null };
}

function shouldPromoteAuxiliaryModel(candidate, baseline) {
  const next = candidate?.diagnostics;
  const current = baseline?.diagnostics;
  if (!next || !current) return false;
  return candidate.objective > baseline.objective
    && next.captureRate >= current.captureRate
    && next.recall >= current.recall - 0.05
    && Math.abs(next.maxDrawdown) <= Math.abs(current.maxDrawdown) + 0.005
    && next.netReturn >= current.netReturn - 0.005;
}

function setModelEvidence(id, value, tone = "neutral") {
  const element = $(id);
  if (!element) return;
  element.textContent = value;
  element.parentElement.dataset.tone = tone;
}

function directionScorePresentation(score) {
  if (score >= 40) return { label: "明显偏强 · 等待开多确认", tone: "positive" };
  if (score >= 15) return { label: "轻度偏强 · 尚非开多信号", tone: "positive" };
  if (score > -15) return { label: "中性分歧 · 暂无方向", tone: "neutral" };
  if (score > -40) return { label: "轻度偏弱 · 尚非开空信号", tone: "negative" };
  return { label: "明显偏弱 · 等待开空确认", tone: "negative" };
}

function renderWalkForwardModel() {
  const panel = $("model-lab");
  const rows = state.cache.get("1h")?.rows;
  if (!panel || !rows || rows.length < 3000) return;
  const cutoff = rows.at(-1).t - 30 * DAY;
  const testingStart = rows.findIndex((row) => row.t >= cutoff);
  if (testingStart < 2400 || rows.length - testingStart < 600) return;
  const baselineSelection = selectTrendParameters(rows, testingStart, false);
  const candidateSelection = selectTrendParameters(rows, testingStart, true);
  const auxiliaryPromoted = shouldPromoteAuxiliaryModel(candidateSelection, baselineSelection);
  const productionSelection = auxiliaryPromoted ? candidateSelection : baselineSelection;
  const useAuxIndicators = auxiliaryPromoted;
  const params = productionSelection.params;
  const testing = simulateTrendStrategy(rows, params, testingStart, rows.length, true, useAuxIndicators);
  const referenceTrends = referenceTrendSegments(rows, testingStart, rows.length);
  const capture = evaluateTrendCapture(rows, testing.trades, referenceTrends);
  const baselineTesting = simulateTrendStrategy(rows, baselineSelection.params, testingStart, rows.length, true, false);
  const baselineCapture = evaluateTrendCapture(rows, baselineTesting.trades, referenceTrends);
  const candidateTesting = simulateTrendStrategy(rows, candidateSelection.params, testingStart, rows.length, true, true);
  const candidateCapture = evaluateTrendCapture(rows, candidateTesting.trades, referenceTrends);
  const live = simulateTrendStrategy(rows, params, 24, rows.length, false, useAuxIndicators);
  const latest = rows.at(-1);
  const indicators = indicatorSnapshotAt(rows, rows.length - 1);
  const rawScore = trendScoreAt(rows, rows.length - 1, useAuxIndicators);
  const relativeScore = relativeReversalScoreAt(rows, rows.length - 1);
  const opinion = recentOpinionSignal(allOpinions());
  const opinionScore = opinion ? Math.round(opinion.score * 0.1) : 0;
  const marketStructure = marketStructureSignal(state.marketContext);
  const marketScore = marketStructure?.score || 0;
  const displayScore = Math.max(-100, Math.min(100, rawScore + opinionScore + marketScore));
  const scorePresentation = directionScorePresentation(displayScore);
  const active = live.active;
  const liveCandidate = live.candidate;
  let direction = "neutral";
  let title = displayScore <= -15 ? "震荡偏弱 · 暂不开仓" : displayScore >= 15 ? "震荡偏强 · 暂不开仓" : "震荡观望 · 等待趋势形成";
  let summary = `当前动量评分 ${displayScore > 0 ? "+" : ""}${displayScore}/100（${scorePresentation.label}），尚未形成经过价格确认的新趋势。`;
  let entryPrice = "尚未启动";
  let trendDrawdown = "--";
  let invalidation = "等待趋势启动";
  let existingTrend = "无有效趋势";
  let newEntry = "暂不开仓";
  let nextTrigger = `等待方向评分达到门槛并由1小时收盘确认`;
  if (active) {
    direction = active.direction > 0 ? "bullish" : "bearish";
    const pullback = active.direction > 0
      ? Math.max(0, 1 - (latest.hype / active.extremePrice))
      : Math.max(0, (latest.hype / active.extremePrice) - 1);
    const drawdownLimit = Math.max(params.minDrawdown, params.atrMultiplier * rollingAtrPercent(rows, rows.length - 1));
    const weakening = pullback >= drawdownLimit * 0.72 || (active.direction > 0 ? displayScore < 0 : displayScore > 0);
    const currentGross = active.direction * ((latest.hype / active.entryPrice) - 1);
    const hasProfit = currentGross > MODEL_ROUND_TRIP_COST;
    title = active.direction > 0
      ? (weakening ? `上涨趋势减弱 · ${hasProfit ? "保护浮盈" : "控制风险"}` : "上涨趋势持有 · 尚未失效")
      : (weakening ? `下跌趋势减弱 · ${hasProfit ? "保护浮盈" : "控制风险"}` : "下跌趋势持有 · 尚未失效");
    const extremeLabel = active.direction > 0 ? "峰值" : "谷值";
    entryPrice = `$${active.entryPrice.toFixed(3)} · ${formatTime.format(active.entryTime)}`;
    trendDrawdown = `${extremeLabel} $${active.extremePrice.toFixed(3)} · ${formatPercent(-pullback * 100)}`;
    const invalidationPrice = active.direction > 0
      ? active.extremePrice * (1 - drawdownLimit)
      : active.extremePrice * (1 + drawdownLimit);
    invalidation = `${active.direction > 0 ? "收盘低于" : "收盘高于"} $${invalidationPrice.toFixed(3)}`;
    const structureText = marketStructure ? `${marketStructure.label} ${marketScore > 0 ? "+" : ""}${marketScore} 分` : "市场结构正在积累";
    existingTrend = `${active.direction > 0 ? "已有多头" : "已有空头"} · ${weakening ? "减弱" : "有效"}`;
    newEntry = weakening ? "暂停新增 · 不反手" : "无新增信号 · 继续观察";
    nextTrigger = `${active.direction > 0 ? "收盘低于" : "收盘高于"} $${invalidationPrice.toFixed(3)} 则趋势失效`;
    summary = `已有${active.direction > 0 ? "多头" : "空头"}趋势尚未失效，但当前动量为 ${displayScore > 0 ? "+" : ""}${displayScore}/100。当前相对启动价 ${formatPercent(currentGross * 100)}，动态回撤 ${formatPercent(-pullback * 100)}；${opinion ? `观点修正 ${opinionScore > 0 ? "+" : ""}${opinionScore} 分` : "暂无观点修正"}，${structureText}。`;
  } else if (liveCandidate?.direction > 0 || displayScore >= params.entryScore - 6) {
    title = "开多候选 · 等待突破确认";
    summary = `趋势强度接近开多门槛；候选信号需保持并由1小时收盘突破最近 ${params.breakoutLookback} 小时高点确认。`;
    newEntry = "开多候选 · 尚未确认";
    nextTrigger = `1小时收盘突破最近 ${params.breakoutLookback} 小时高点`;
  } else if (liveCandidate?.direction < 0 || displayScore <= -(params.entryScore - 6)) {
    title = "开空候选 · 等待跌破确认";
    summary = `趋势强度接近开空门槛；候选信号需保持并由1小时收盘跌破最近 ${params.breakoutLookback} 小时低点确认。`;
    newEntry = "开空候选 · 尚未确认";
    nextTrigger = `1小时收盘跌破最近 ${params.breakoutLookback} 小时低点`;
  }
  const nextReviewTime = latest.t + 60 * 60 * 1000;
  const trainDays = Math.max(1, Math.round((rows[testingStart - 1].t - rows[24].t) / DAY));
  const testDays = Math.max(1, Math.round((latest.t - rows[testingStart].t) / DAY));

  panel.classList.remove("loading-block");
  panel.dataset.direction = direction;
  setText("model-now-title", title);
  setText("model-probability", `${displayScore > 0 ? "+" : ""}${displayScore}/100`);
  const scoreBlock = document.querySelector(".model-score");
  if (scoreBlock) scoreBlock.dataset.tone = scorePresentation.tone;
  setText("model-score-meaning", scorePresentation.label);
  setText("model-summary", summary);
  setText("model-existing-trend", existingTrend);
  setText("model-new-entry", newEntry);
  setText("model-next-trigger", nextTrigger);
  setText("model-entry-price", entryPrice);
  setText("model-trend-drawdown", trendDrawdown);
  setText("model-invalidation", invalidation);
  setText("model-window", `${formatTime.format(nextReviewTime)} 收盘后`);
  const adxLabel = indicators.adx >= 30 ? "趋势较强" : indicators.adx >= 18 ? "趋势形成中" : "震荡过滤";
  const rocTone = indicators.roc4h > 0.002 ? "positive" : indicators.roc4h < -0.002 ? "negative" : "neutral";
  const relativeTone = relativeScore > 10 ? "positive" : relativeScore < -10 ? "negative" : "neutral";
  const relativeLabel = relativeScore > 10 ? "HYPE偏强" : relativeScore < -10 ? "HYPE偏弱" : "相对中性";
  const volumeLabel = indicators.volumeZ >= 1 ? "放量" : indicators.volumeZ <= -1 ? "缩量" : "常态";
  setModelEvidence("model-adx", `${indicators.adx.toFixed(1)} · ${adxLabel}`, indicators.adx >= 18 ? "positive" : "neutral");
  setModelEvidence("model-atr", `${formatPercent(indicators.atrPercent * 100)} · 动态风控`);
  setModelEvidence("model-roc", `${formatPercent(indicators.roc4h * 100)} · ${indicators.roc4h >= 0 ? "向上" : "向下"}`, rocTone);
  setModelEvidence("model-volume-z", `${indicators.volumeZ >= 0 ? "+" : ""}${indicators.volumeZ.toFixed(2)} · ${volumeLabel}`);
  setModelEvidence("model-relative-strength", `${relativeLabel} ${relativeScore > 0 ? "+" : ""}${relativeScore}`, relativeTone);
  setModelEvidence("model-contract-structure", marketStructure ? `${marketStructure.label} ${marketScore > 0 ? "+" : ""}${marketScore}` : "等待结构快照",
    marketScore > 3 ? "positive" : marketScore < -3 ? "negative" : "neutral");
  setText("model-version-badge", auxiliaryPromoted ? "正式模型 · 指标增强" : "正式模型 · 稳定基线");
  setText("model-split-badge", `${trainDays}日训练 · ${testDays}日测试`);
  setText("model-samples", `${testing.trades.length} 次趋势信号`);
  setText("model-trend-recall", referenceTrends.length ? `${Math.round(capture.recall * 100)}%` : "事件不足");
  setText("model-capture-rate", referenceTrends.length ? `${Math.round(capture.captureRate * 100)}%` : "事件不足");
  setText("model-win-rate", testing.trades.length ? `${Math.round(testing.winRate * 100)}%` : "暂无交易");
  setText("model-giveback", testing.trades.length ? `${Math.round(testing.averageGiveback * 100)}%` : "--");
  const sampleConfidence = referenceTrends.length >= 20 ? "样本可信度较高" : referenceTrends.length >= 8 ? "样本可信度中等" : "样本仍有限";
  const modelNote = auxiliaryPromoted ? "辅助指标已通过训练期升级门槛" : "辅助指标候选未通过升级门槛，当前自动使用稳定基线";
  setText("model-validation-note", `测试期识别到 ${capture.detected}/${referenceTrends.length} 段，${sampleConfidence}；${modelNote}。动态回撤为 max(${(params.minDrawdown * 100).toFixed(1)}%，${params.atrMultiplier}倍ATR)。`);
  setText("model-net-return", formatPercent(testing.netReturn * 100));
  setText("model-strategy-drawdown", formatPercent(testing.maxDrawdown * 100));
  setText("model-hold-time", testing.trades.length ? `${testing.averageHoldBars.toFixed(1)} 小时` : "--");
  setText("model-reference-trends", `${referenceTrends.length} 段 · ${testing.trades.length} 次信号`);
  setText("model-entry-delay", referenceTrends.length ? `${capture.averageEntryDelayBars.toFixed(1)} 小时` : "--");
  setText("model-early-exit", testing.trades.length ? `${Math.round(capture.earlyExitRate * 100)}%` : "--");
  setText("model-repeat-signals", referenceTrends.length ? `${capture.signalsPerTrend.toFixed(1)} 次/趋势` : "--");
  const captureDelta = (candidateCapture.captureRate - baselineCapture.captureRate) * 100;
  const drawdownImprovement = (Math.abs(baselineTesting.maxDrawdown) - Math.abs(candidateTesting.maxDrawdown)) * 100;
  setText("model-aux-impact", `${auxiliaryPromoted ? "已升级" : "候选未升级"} · 捕获 ${captureDelta >= 0 ? "+" : ""}${captureDelta.toFixed(1)}pp · 回撤 ${drawdownImprovement >= 0 ? "改善" : "增加"}${Math.abs(drawdownImprovement).toFixed(1)}pp`);
  setText("model-market-context", marketStructure
    ? `${marketStructure.snapshots} 条快照 · ${marketStructure.fundingPoints} 资金费率点`
    : "等待首次免费采集");
}

function fourHourTradeDecision(components, score, confidence) {
  const marketSignals = components.slice(0, 3);
  const signalFor = (id) => marketSignals.find((component) => component.id === id)?.signal;
  const oneHour = signalFor("1h");
  const fourHour = signalFor("4h");
  const bullishCount = marketSignals.filter((component) => component.signal?.key === "bullish").length;
  const bearishCount = marketSignals.filter((component) => component.signal?.key === "bearish").length;
  const marketDataComplete = marketSignals.every((component) => component.signal);
  const canLong = marketDataComplete
    && score >= 40
    && confidence >= 65
    && bullishCount >= 2
    && oneHour?.key === "bullish"
    && fourHour?.key === "bullish";
  const canShort = marketDataComplete
    && score <= -40
    && confidence >= 65
    && bearishCount >= 2
    && oneHour?.key === "bearish"
    && fourHour?.key === "bearish";

  if (canLong) {
    return {
      key: "bullish",
      action: "long",
      label: "可以开多",
      condition: "行动参考：可以考虑分批、轻仓开多，等待15分钟回踩不转弱再执行，避免追高。若1小时或4小时转弱，或综合评分跌回 +20 以下，停止加仓并考虑减仓。",
    };
  }
  if (canShort) {
    return {
      key: "bearish",
      action: "short",
      label: "可以开空",
      condition: "行动参考：可以考虑分批、轻仓开空，等待15分钟反弹不转强再执行，避免追跌。若1小时或4小时转强，或综合评分回升至 -20 以上，停止加仓并考虑减仓。",
    };
  }

  const candidate = score >= 25
    ? "偏多候选，但尚未同时满足1小时、4小时确认和评分门槛"
    : score <= -25
      ? "偏空候选，但尚未同时满足1小时、4小时确认和评分门槛"
      : "多空证据不足或存在分歧";
  return {
    key: "neutral",
    action: "wait",
    label: "观望",
    condition: `行动参考：暂不开仓。${candidate}；等待综合评分达到 ±40，且1小时与4小时同向后再评估。`,
  };
}

function normalizedRiskProfile(profile = {}) {
  const numberWithin = (value, fallback, minimum, maximum) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
  };
  return {
    equity: numberWithin(profile.equity, DEFAULT_RISK_PROFILE.equity, 100, 10_000_000),
    marginAllocation: numberWithin(profile.marginAllocation, DEFAULT_RISK_PROFILE.marginAllocation, 0.1, 100),
    leverage: numberWithin(profile.leverage, DEFAULT_RISK_PROFILE.leverage, 1, 200),
    maxRisk: numberWithin(profile.maxRisk, DEFAULT_RISK_PROFILE.maxRisk, 0.1, 100),
    roundTripCost: numberWithin(profile.roundTripCost, DEFAULT_RISK_PROFILE.roundTripCost, 0, 2),
  };
}

function calculateExecutionRisk(profile, price, atrFraction, signalAction = "wait") {
  const config = normalizedRiskProfile(profile);
  const marginUsed = config.equity * config.marginAllocation / 100;
  const notional = marginUsed * config.leverage;
  const effectiveLeverage = notional / config.equity;
  const technicalStopFraction = Math.max(0.0035, Number(atrFraction || 0) * 1.25);
  const costFraction = config.roundTripCost / 100;
  const estimatedCost = notional * costFraction;
  const stopLoss = notional * technicalStopFraction;
  const projectedLoss = estimatedCost + stopLoss;
  const riskBudget = config.equity * config.maxRisk / 100;
  const maximumSafeNotional = riskBudget / Math.max(technicalStopFraction + costFraction, 0.000001);
  const maximumSafeMargin = maximumSafeNotional / config.leverage;
  const maximumSafeAllocation = maximumSafeMargin / config.equity * 100;
  const directionConfirmed = signalAction === "long" || signalAction === "short";
  const riskPassed = projectedLoss <= riskBudget;
  const quantity = price > 0 ? notional / price : 0;
  const direction = signalAction === "long" ? 1 : signalAction === "short" ? -1 : 0;
  const stopPrice = direction ? price * (1 - direction * technicalStopFraction) : null;
  const targetOne = direction ? price * (1 + direction * technicalStopFraction * 1.5) : null;
  const targetTwo = direction ? price * (1 + direction * technicalStopFraction * 2) : null;
  const status = !directionConfirmed ? "wait" : riskPassed ? "ready" : "blocked";
  return {
    config,
    marginUsed,
    notional,
    effectiveLeverage,
    technicalStopFraction,
    estimatedCost,
    projectedLoss,
    projectedRiskPercent: projectedLoss / config.equity * 100,
    riskBudget,
    maximumSafeNotional,
    maximumSafeMargin,
    maximumSafeAllocation,
    quantity,
    price,
    stopPrice,
    targetOne,
    targetTwo,
    signalAction,
    status,
  };
}

function formatRiskUsd(value) {
  return `$${Number(value || 0).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`;
}

function readRiskProfile() {
  try {
    return normalizedRiskProfile(JSON.parse(localStorage.getItem(RISK_PROFILE_STORAGE_KEY) || "{}"));
  } catch {
    return normalizedRiskProfile();
  }
}

function renderExecutionRisk() {
  const rows = state.cache.get("15m")?.rows;
  if (!rows?.length) return;
  const latest = rows.at(-1);
  const price = Number(latest.hype || 0);
  const atrFraction = Number(latest.hypeAtrPercent || rollingAtrPercent(rows, rows.length - 1));
  const signalAction = $("four-hour-brief")?.dataset.action || "wait";
  const plan = calculateExecutionRisk(state.riskProfile || DEFAULT_RISK_PROFILE, price, atrFraction, signalAction);
  const status = $("execution-status");
  status.className = `execution-status ${plan.status}`;
  const decision = plan.status === "ready"
    ? `可以执行${signalAction === "long" ? "开多" : "开空"}`
    : plan.status === "blocked"
      ? "暂不执行 · 仓位过大"
      : "观望 · 等待方向";
  setText("execution-decision", decision);
  setText("execution-direction", signalAction === "long" ? "方向允许开多" : signalAction === "short" ? "方向允许开空" : "方向信号尚未确认");
  setText("risk-margin-used", `${formatRiskUsd(plan.marginUsed)} · ${plan.config.marginAllocation.toFixed(1)}%`);
  setText("risk-notional", formatRiskUsd(plan.notional));
  setText("risk-effective-leverage", `${plan.effectiveLeverage.toFixed(1)}×`);
  setText("risk-quantity", `${plan.quantity.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} HYPE`);
  setText("risk-stop-distance", `${(plan.technicalStopFraction * 100).toFixed(2)}%`);
  setText("risk-projected-loss", `${formatRiskUsd(plan.projectedLoss)} · ${plan.projectedRiskPercent.toFixed(2)}%账户`);
  setText("risk-budget-value", `${formatRiskUsd(plan.riskBudget)} · ${plan.config.maxRisk.toFixed(1)}%`);
  setText("risk-safe-margin", `${formatRiskUsd(plan.maximumSafeMargin)} · ${plan.maximumSafeAllocation.toFixed(2)}%账户`);
  setText("risk-entry-price", price ? `$${price.toFixed(3)}` : "--");
  setText("risk-stop-price", plan.stopPrice ? `$${plan.stopPrice.toFixed(3)}` : "等待方向");
  setText("risk-target-one", plan.targetOne ? `$${plan.targetOne.toFixed(3)}` : "等待方向");
  setText("risk-target-two", plan.targetTwo ? `$${plan.targetTwo.toFixed(3)}` : "等待方向");

  const note = plan.status === "blocked"
    ? `当前计划预计亏损 ${formatRiskUsd(plan.projectedLoss)}，超过 ${formatRiskUsd(plan.riskBudget)} 风险预算。按当前波动，100倍参数下单次保证金建议不超过 ${formatRiskUsd(plan.maximumSafeMargin)}；先缩小仓位，再考虑执行。`
    : plan.status === "ready"
      ? `方向与风险预算同时通过。参考止损采用1.25倍15分钟ATR且不低于0.35%；预计损失含 ${plan.config.roundTripCost.toFixed(2)}% 往返成本，未含跳价、额外滑点和资金费率。`
      : `当前只做观察。按现有参数，技术止损加往返成本预计占账户 ${plan.projectedRiskPercent.toFixed(2)}%；全仓模式下单次保证金不是最大亏损。`;
  setText("execution-risk-note", note);
}

function initRiskControls() {
  state.riskProfile = readRiskProfile();
  const fields = {
    equity: $("risk-equity"),
    marginAllocation: $("risk-margin-allocation"),
    leverage: $("risk-leverage"),
    maxRisk: $("risk-budget"),
    roundTripCost: $("risk-round-trip-cost"),
  };
  Object.entries(fields).forEach(([key, element]) => {
    element.value = state.riskProfile[key];
    element.addEventListener("input", () => {
      state.riskProfile = normalizedRiskProfile({
        ...state.riskProfile,
        [key]: element.value,
      });
      localStorage.setItem(RISK_PROFILE_STORAGE_KEY, JSON.stringify(state.riskProfile));
      renderExecutionRisk();
    });
  });
}

function renderFourHourBrief() {
  const panel = $("four-hour-brief");
  if (!panel) return;
  const components = [
    { id: "15m", label: "15分钟", weight: 0.2, signal: relativePeriodSignal("15m") },
    { id: "1h", label: "1小时", weight: 0.25, signal: relativePeriodSignal("1h") },
    { id: "4h", label: "4小时", weight: 0.3, signal: relativePeriodSignal("4h") },
    { id: "opinion", label: "观点汇总", weight: 0.25, signal: recentOpinionSignal(allOpinions()) },
  ];
  const available = components.filter((component) => component.signal);
  const availableWeight = available.reduce((sum, component) => sum + component.weight, 0);
  if (!available.length || !availableWeight) return;

  const score = Math.round(available.reduce((sum, component) => (
    sum + component.signal.score * component.weight
  ), 0) / availableWeight);
  const directional = available.filter((component) => Math.abs(component.signal.score) >= 15);
  const positive = directional.filter((component) => component.signal.score > 0).length;
  const negative = directional.filter((component) => component.signal.score < 0).length;
  const alignment = directional.length ? Math.max(positive, negative) / directional.length : 0.5;
  const completeness = availableWeight;
  const confidence = Math.min(92, Math.round(32 + completeness * 24 + alignment * 23 + Math.min(Math.abs(score) * 0.22, 13)));
  const decision = fourHourTradeDecision(components, score, confidence);
  const marketLabels = components.slice(0, 3).map((component) => (
    `${component.label}${component.signal ? component.signal.label : "待更新"}`
  )).join("、");
  const opinion = components[3].signal;
  const opinionText = opinion ? `最近24小时观点为${opinion.label}` : "最近24小时观点数据不足";
  const summary = `当前信号：${decision.label}。${marketLabels}；${opinionText}。综合评分 ${score > 0 ? "+" : ""}${score}/100。`;

  panel.classList.remove("loading-block");
  panel.dataset.direction = decision.key;
  panel.dataset.action = decision.action;
  const stance = $("four-hour-stance");
  stance.className = `four-hour-stance ${decision.key}`;
  stance.textContent = decision.label;
  setText("four-hour-summary", summary);
  setText("four-hour-condition", decision.condition);
  setText("four-hour-score", `${score > 0 ? "+" : ""}${score}`);
  setText("four-hour-confidence", `置信度 ${confidence}%`);
  $("four-hour-signals").innerHTML = components.map((component) => {
    const signal = component.signal || { key: "neutral", label: "待更新", score: 0 };
    return `<span class="${signal.key}"><small>${component.label}</small><strong>${escapeHtml(signal.label)}</strong></span>`;
  }).join("");
  renderExecutionRisk();
}

function horizonBucket(horizon = "") {
  if (/月|周/.test(horizon)) return "中长期";
  if (/7 天|7天|数日|1 天|1天|3 天|3天/.test(horizon)) return "未来数日";
  return "未来数小时";
}

function topOpinionFactors(records, direction) {
  const counts = new Map();
  records
    .filter((record) => record.analysis?.direction === direction)
    .forEach((record) => {
      const label = record.analysis?.eventType || "一般市场观点";
      counts.set(label, (counts.get(label) || 0) + 1);
    });
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([label, count]) => `${label} · ${count}`);
}

function aggregateHorizon(records, bucket, now, windowSize) {
  const candidates = records.filter((record) => horizonBucket(record.analysis?.horizon) === bucket);
  if (!candidates.length) return { label: "暂无明确观点", key: "neutral" };
  let weightedScore = 0;
  let totalWeight = 0;
  candidates.forEach((record) => {
    const weight = opinionWeight(record, now, windowSize);
    weightedScore += Number(record.analysis?.directionScore || 0) * weight;
    totalWeight += weight;
  });
  const score = totalWeight ? Math.round(weightedScore / totalWeight) : 0;
  const direction = summaryDirection(score);
  return { label: `${direction.label} ${score > 0 ? "+" : ""}${score}`, key: direction.key };
}

function renderOpinionSummary(records) {
  const container = $("opinion-summary-content");
  if (!container) return;
  const windowConfig = SUMMARY_WINDOWS[state.summaryWindow] || SUMMARY_WINDOWS["24h"];
  const now = Date.now();
  const scoped = records.filter((record) => now - record.createdAt <= windowConfig.milliseconds);
  document.querySelectorAll("[data-summary-window]").forEach((button) => {
    const active = button.dataset.summaryWindow === state.summaryWindow;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  if (!scoped.length) {
    container.innerHTML = `<p class="summary-empty">最近${windowConfig.label}暂无可汇总的新观点，请切换更长时间范围。</p>`;
    return;
  }

  let weightedScore = 0;
  let totalWeight = 0;
  const counts = { bullish: 0, bearish: 0, neutral: 0 };
  scoped.forEach((record) => {
    const weight = opinionWeight(record, now, windowConfig.milliseconds);
    weightedScore += Number(record.analysis?.directionScore || 0) * weight;
    totalWeight += weight;
    counts[record.analysis?.direction || "neutral"] += 1;
  });
  const score = totalWeight ? Math.round(weightedScore / totalWeight) : 0;
  const direction = summaryDirection(score);
  const directionalTotal = counts.bullish + counts.bearish;
  const minorityShare = directionalTotal ? Math.min(counts.bullish, counts.bearish) / directionalTotal : 0;
  const disagreement = minorityShare >= 0.35 ? "分歧较高" : minorityShare >= 0.15 ? "存在分歧" : directionalTotal ? "方向较一致" : "方向信息不足";
  const authors = new Set(scoped.map((record) => String(record.author).toLowerCase())).size;
  const measurements = scoped.flatMap((record) => Object.values(record.measurements || {}));
  const hitRate = measurements.length
    ? Math.round(measurements.filter((measurement) => measurement.hit).length / measurements.length * 100)
    : null;
  const verification = hitRate === null ? "价格验证数据仍在积累" : `已有 ${measurements.length} 个验证点，${hitRate}% 符合原判断`;
  const latest = Math.max(...scoped.map((record) => record.createdAt));
  const bullishFactors = topOpinionFactors(scoped, "bullish");
  const bearishFactors = topOpinionFactors(scoped, "bearish");
  const summarySentence = `最近${windowConfig.label}综合判断为${direction.label}（${score > 0 ? "+" : ""}${score}/100），${disagreement}。${verification}。`;

  container.innerHTML = `
    <div class="summary-overview">
      <div class="summary-score ${direction.key}">
        <small>综合共识</small>
        <strong>${score > 0 ? "+" : ""}${score}</strong>
        <span>${direction.label}</span>
      </div>
      <div class="summary-narrative">
        <p>${escapeHtml(summarySentence)}</p>
        <div class="summary-meter" aria-label="综合共识分数 ${score}"><i style="--summary-score: ${Math.max(0, Math.min(100, (score + 100) / 2))}%"></i></div>
        <small>${scoped.length} 条帖子 · ${authors} 位博主 · 更新至 ${formatFullTime.format(latest)} 北京时间</small>
      </div>
    </div>
    <div class="summary-stat-grid">
      <button type="button" data-opinion-filter="bullish"><small>偏多</small><strong>${counts.bullish} 条</strong></button>
      <button type="button" data-opinion-filter="bearish"><small>偏空</small><strong>${counts.bearish} 条</strong></button>
      <button type="button" data-opinion-filter="neutral"><small>中性</small><strong>${counts.neutral} 条</strong></button>
      <button type="button" data-opinion-filter="all"><small>分歧程度</small><strong>${escapeHtml(disagreement)}</strong></button>
    </div>
    <div class="summary-detail-grid">
      <div class="summary-horizons">
        ${["未来数小时", "未来数日", "中长期"].map((bucket) => {
          const item = aggregateHorizon(scoped, bucket, now, windowConfig.milliseconds);
          return `<span><small>${bucket}</small><strong class="${item.key}">${escapeHtml(item.label)}</strong></span>`;
        }).join("")}
      </div>
      <div class="summary-factors bullish"><small>主要利多主题</small><p>${bullishFactors.length ? bullishFactors.map((item) => `<span>${escapeHtml(item)}</span>`).join("") : "暂未识别明确利多主题"}</p></div>
      <div class="summary-factors bearish"><small>主要利空主题</small><p>${bearishFactors.length ? bearishFactors.map((item) => `<span>${escapeHtml(item)}</span>`).join("") : "暂未识别明确利空主题"}</p></div>
    </div>`;
}

function renderXUsage(payload) {
  const usage = payload?.usage_today || {};
  const limits = payload?.daily_limits || { posts: 20, cost_usd: 0.15 };
  const analyses = Number(usage.analyses || 0);
  const cost = Number(usage.estimated_cost_usd || 0);
  setText("x-api-post-usage", `${analyses} / ${Number(limits.posts || 20)} 条`);
  setText("x-api-cost-usage", `$${cost.toFixed(3)} / $${Number(limits.cost_usd || 0.15).toFixed(2)}`);
  if (payload?.generated_at) {
    const updatedAt = Date.parse(payload.generated_at);
    setText("x-api-connection", "X API 自动采集已启用");
    setText("x-api-updated", Number.isFinite(updatedAt) ? `数据更新于 ${formatFullTime.format(updatedAt)} CST` : "自动数据已更新");
  } else {
    setText("x-api-connection", "等待首次自动采集");
    setText("x-api-updated", "只读权限 · 不执行 X 操作");
  }
}

async function loadAutomatedOpinions() {
  try {
    const response = await fetch(`${X_POSTS_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`自动观点接口返回 ${response.status}`);
    const payload = await response.json();
    state.automatedOpinions = Array.isArray(payload.posts)
      ? payload.posts.map(normalizeAutomatedOpinion)
      : [];
    state.xUsage = payload;
    renderXUsage(payload);
    evaluateOpinions();
    renderOpinions();
  } catch (error) {
    setText("x-api-connection", "自动观点暂时无法载入");
    setText("x-api-updated", "稍后会自动重试");
  }
}

function resultMarkup(record) {
  const analysis = record.analysis;
  return `
    <div class="analysis-result-head">
      <span class="direction-badge ${analysis.direction}">${escapeHtml(analysis.directionLabel)}</span>
      <span class="analysis-confidence">置信度 ${analysis.confidence}% · 已保存到本机</span>
    </div>
    <div class="analysis-score-row">
      <div><small>情绪分数</small><strong>${analysis.directionScore > 0 ? "+" : ""}${analysis.directionScore}</strong></div>
      <div><small>预计影响面</small><strong>${escapeHtml(analysis.impact)}</strong></div>
      <div><small>主要窗口</small><strong>${escapeHtml(analysis.horizon)}</strong></div>
    </div>
    <p class="analysis-summary">${escapeHtml(analysis.summary)}</p>
    <div class="analysis-factors">${analysis.factors.map((factor) => `<span>${escapeHtml(factor)}</span>`).join("")}</div>
  `;
}

function verificationMarkup(record) {
  return OPINION_HORIZONS.map((horizon) => {
    const measurement = record.measurements?.[horizon.key];
    if (!measurement) {
      return `<span class="verification-cell"><small>${horizon.label}</small><strong>待验证</strong></span>`;
    }
    const sign = measurement.hypeReturn > 0 ? "+" : "";
    return `<span class="verification-cell ${measurement.hit ? "hit" : "miss"}"><small>${horizon.label} · ${measurement.hit ? "符合" : "偏离"}</small><strong>${sign}${measurement.hypeReturn.toFixed(2)}%</strong></span>`;
  }).join("");
}

function renderOpinions() {
  const records = allOpinions();
  renderOpinionSummary(records);
  renderFourHourBrief();
  renderWalkForwardModel();
  const visibleRecords = state.opinionFilter === "all"
    ? records
    : records.filter((record) => record.analysis?.direction === state.opinionFilter);
  setText("opinion-count", state.opinionFilter === "all" ? `${records.length} 条记录` : `${visibleRecords.length} / ${records.length} 条记录`);
  const list = $("opinion-list");
  const toggle = $("toggle-opinions");
  if (!visibleRecords.length) {
    list.innerHTML = `
      <div class="opinion-empty">
        <span>◎</span>
        <strong>${records.length ? "当前筛选没有对应观点" : "等待首次自动采集"}</strong>
        <p>${records.length ? "可在汇总卡片中切换其他方向。" : "X API 每 15 分钟检查一次；也可以使用上方备用入口手动添加。"}</p>
      </div>`;
    toggle.hidden = true;
    return;
  }

  const renderedRecords = state.opinionsExpanded ? visibleRecords : visibleRecords.slice(0, 3);
  toggle.hidden = visibleRecords.length <= 3;
  toggle.textContent = state.opinionsExpanded ? "收起观点记录" : `查看全部 ${visibleRecords.length} 条观点`;
  toggle.setAttribute("aria-expanded", String(state.opinionsExpanded));
  list.innerHTML = renderedRecords.map((record) => {
    const analysis = record.analysis;
    const source = sourceFor(record.author);
    const baseline = record.baseline?.hype ? `基准 HYPE $${record.baseline.hype.toFixed(3)}` : "等待行情基准";
    const metrics = record.publicMetrics || {};
    const metricText = record.origin === "x-api"
      ? `<span>❤ ${Number(metrics.like_count || 0).toLocaleString("zh-CN")}</span><span>转帖 ${Number(metrics.retweet_count || 0).toLocaleString("zh-CN")}</span>`
      : "";
    const originAction = record.origin === "x-api"
      ? '<span class="auto-source-badge">X API 自动</span>'
      : `<button type="button" data-delete-opinion="${escapeHtml(record.id)}" aria-label="删除这条观点记录">删除</button>`;
    return `
      <article class="opinion-card${record.origin === "x-api" ? " automated" : ""}" data-opinion-id="${escapeHtml(record.id)}">
        <div class="opinion-card-head">
          <div class="opinion-author">
            <strong><a class="opinion-title-link" href="${escapeHtml(record.url)}" target="_blank" rel="noopener noreferrer" aria-label="在 X 打开 @${escapeHtml(record.author)} 的原帖">@${escapeHtml(record.author)} · ${escapeHtml(source.role)} ↗</a></strong>
            <span>${formatFullTime.format(record.createdAt)} 北京时间 · ${escapeHtml(baseline)}</span>
          </div>
          <div class="opinion-actions">
            <span class="direction-badge ${analysis.direction}">${escapeHtml(analysis.directionLabel)}</span>
            ${originAction}
            <a href="${escapeHtml(record.url)}" target="_blank" rel="noopener noreferrer" aria-label="打开 X 原帖">原帖 ↗</a>
          </div>
        </div>
        <p class="opinion-excerpt">${escapeHtml(record.text)}</p>
        <p class="opinion-analysis">${escapeHtml(analysis.summary)}</p>
        <div class="opinion-meta">
          <span>置信度 ${analysis.confidence}%</span>
          <span>影响 ${escapeHtml(analysis.impact)}</span>
          <span>${escapeHtml(analysis.eventType)}</span>
          <span>${escapeHtml(analysis.horizon)}</span>
          ${metricText}
        </div>
        <div class="verification-grid" aria-label="观点发布后的 HYPE 价格验证">${verificationMarkup(record)}</div>
      </article>`;
  }).join("");
}

function findMarketRow(targetTime, horizonKey) {
  const preferredPeriods = horizonKey === "7d" ? ["1h", "4h", "15m"] : ["15m", "1h"];
  const tolerance = horizonKey === "7d" ? 2 * 60 * 60 * 1000 : horizonKey === "24h" ? 60 * 60 * 1000 : 30 * 60 * 1000;
  for (const period of preferredPeriods) {
    const rows = state.cache.get(period)?.rows;
    if (!rows?.length) continue;
    const row = rows.find((candidate) => candidate.t >= targetTime);
    if (row && Number.isFinite(row.hype) && row.t - targetTime <= tolerance) return row;
  }
  return null;
}

function marketSnapshotAt(targetTime) {
  for (const [period, tolerance] of [["15m", 45 * 60 * 1000], ["1h", 2 * 60 * 60 * 1000], ["4h", 6 * 60 * 60 * 1000]]) {
    const rows = state.cache.get(period)?.rows;
    if (!rows?.length) continue;
    let closest = null;
    for (const row of rows) {
      const distance = Math.abs(row.t - targetTime);
      if (!closest || distance < closest.distance) closest = { row, distance };
    }
    if (closest && closest.distance <= tolerance && Number.isFinite(closest.row.hype)) {
      return { t: closest.row.t, hype: closest.row.hype, eth: closest.row.eth, btc: closest.row.btc };
    }
  }
  return null;
}

function evaluateOpinions() {
  const records = allOpinions();
  if (!records.length || !state.cache.has("15m")) return;
  let changed = false;
  records.forEach((record) => {
    if (!record.baseline) {
      record.baseline = record.origin === "x-api"
        ? marketSnapshotAt(record.createdAt)
        : latestMarketSnapshot();
      changed = Boolean(record.baseline) || changed;
    }
    if (!record.baseline?.hype) return;
    record.measurements ||= {};
    OPINION_HORIZONS.forEach((horizon) => {
      if (record.measurements[horizon.key]) return;
      const targetTime = record.baseline.t + horizon.milliseconds;
      const row = findMarketRow(targetTime, horizon.key);
      if (!row) return;
      const hypeReturn = ((row.hype / record.baseline.hype) - 1) * 100;
      const direction = record.analysis.direction;
      const hit = direction === "bullish" ? hypeReturn > 0 : direction === "bearish" ? hypeReturn < 0 : Math.abs(hypeReturn) < 0.75;
      record.measurements[horizon.key] = {
        measuredAt: row.t,
        hypeReturn,
        ethRatioChange: ((row.eth / record.baseline.eth) - 1) * 100,
        btcRatioChange: ((row.btc / record.baseline.btc) - 1) * 100,
        hit,
      };
      changed = true;
    });
  });
  if (changed) {
    saveOpinions();
    renderOpinions();
  }
}

function timelineFallback(source) {
  const frame = $("timeline-frame");
  if (state.activeSocialSource !== source.handle || frame.querySelector("iframe")) return;
  frame.innerHTML = `
    <div class="timeline-fallback">
      <strong>当前网络没有载入 X 时间线</strong>
      <p>部分网络或隐私设置会阻止第三方嵌入。可以直接打开账号查看最新帖子，再把链接和正文粘贴到右侧分析。</p>
      <a href="https://x.com/${encodeURIComponent(source.handle)}" target="_blank" rel="noopener noreferrer">打开 @${escapeHtml(source.handle)} ↗</a>
    </div>`;
}

function renderTimeline(handle) {
  const source = sourceFor(handle);
  state.activeSocialSource = source.handle;
  document.querySelectorAll(".source-tab").forEach((button) => {
    const active = button.dataset.handle === source.handle;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  const profileUrl = `https://x.com/${source.handle}`;
  const profileLink = $("active-x-profile");
  profileLink.href = profileUrl;
  const frame = $("timeline-frame");
  frame.innerHTML = `<a class="twitter-timeline" data-theme="dark" data-height="600" data-chrome="noheader nofooter noborders transparent" data-dnt="true" href="${profileUrl}">正在载入 @${escapeHtml(source.handle)} 的官方 X 时间线…</a>`;

  let attempts = 0;
  const loadWidget = () => {
    if (state.activeSocialSource !== source.handle) return;
    if (window.twttr?.widgets?.load) {
      Promise.resolve(window.twttr.widgets.load(frame)).catch(() => timelineFallback(source));
      window.setTimeout(() => timelineFallback(source), 12_000);
      return;
    }
    attempts += 1;
    if (attempts < 24) window.setTimeout(loadWidget, 400);
    else timelineFallback(source);
  };
  loadWidget();
}

function initSocial() {
  const tabs = $("source-tabs");
  tabs.innerHTML = SOCIAL_SOURCES.map((source, index) => `
    <button class="source-tab${index === 0 ? " active" : ""}" type="button" role="tab" aria-selected="${index === 0}" data-handle="${escapeHtml(source.handle)}">
      <span class="source-avatar">${escapeHtml(source.name.slice(0, 1).toUpperCase())}</span>
      <strong>@${escapeHtml(source.handle)}</strong>
      <small>${escapeHtml(source.role)}</small>
    </button>`).join("");
  tabs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-handle]");
    if (button) renderTimeline(button.dataset.handle);
  });

  const authorSelect = $("opinion-author");
  authorSelect.innerHTML = SOCIAL_SOURCES.map((source) => `<option value="${escapeHtml(source.handle)}">@${escapeHtml(source.handle)} · ${escapeHtml(source.role)}</option>`).join("") + '<option value="other">其他账号</option>';

  $("opinion-url").addEventListener("change", (event) => {
    const parsed = parseXPostUrl(event.target.value);
    if (!parsed) return;
    const known = SOCIAL_SOURCES.find((source) => source.handle.toLowerCase() === parsed.handle.toLowerCase());
    authorSelect.value = known?.handle || "other";
  });

  $("opinion-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const parsed = parseXPostUrl($("opinion-url").value.trim());
    if (!parsed) {
      showToast("请输入有效的 X 帖子链接，例如 https://x.com/账号/status/数字");
      return;
    }
    const text = $("opinion-text").value.trim();
    if (text.length < 12) {
      showToast("帖子正文太短，至少需要 12 个字符才能判断");
      return;
    }
    const selectedAuthor = authorSelect.value === "other" ? parsed.handle : authorSelect.value;
    const analysis = analyzeOpinion(text, selectedAuthor);
    const publishedAt = xSnowflakeTimestamp(parsed.postId);
    const record = {
      id: window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      createdAt: Number.isFinite(publishedAt) ? publishedAt : Date.now(),
      author: selectedAuthor,
      postId: parsed.postId,
      url: parsed.url,
      text,
      analysis,
      origin: "manual",
      baseline: latestMarketSnapshot(),
      measurements: {},
    };
    state.opinions.unshift(record);
    state.opinions = state.opinions.slice(0, 50);
    saveOpinions();
    renderOpinions();
    const result = $("analysis-result");
    result.innerHTML = resultMarkup(record);
    result.hidden = false;
    showToast("观点已加入验证记录");
  });

  $("opinion-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-delete-opinion]");
    if (!button) return;
    state.opinions = state.opinions.filter((record) => record.id !== button.dataset.deleteOpinion);
    saveOpinions();
    renderOpinions();
    showToast("观点记录已从本机删除");
  });

  $("opinion-summary").addEventListener("click", (event) => {
    const windowButton = event.target.closest("[data-summary-window]");
    if (windowButton) {
      state.summaryWindow = windowButton.dataset.summaryWindow;
      renderOpinions();
      return;
    }
    const filterButton = event.target.closest("[data-opinion-filter]");
    if (filterButton) {
      state.opinionFilter = filterButton.dataset.opinionFilter;
      state.opinionsExpanded = false;
      renderOpinions();
    }
  });

  $("toggle-opinions").addEventListener("click", () => {
    state.opinionsExpanded = !state.opinionsExpanded;
    renderOpinions();
    if (!state.opinionsExpanded) $("opinion-summary").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  document.querySelector(".social-settings").addEventListener("toggle", (event) => {
    if (event.currentTarget.open) renderTimeline(state.activeSocialSource);
  });

  state.opinions = readOpinions();
  renderOpinions();
  loadAutomatedOpinions();
}

document.querySelectorAll("[data-period]").forEach((button) => {
  button.addEventListener("click", () => switchPeriod(button.dataset.period));
});
document.addEventListener("click", (event) => {
  const help = event.target.closest(".stat-help");
  if (help?.dataset.help) showToast(help.dataset.help, 6500);
});
$("refresh-button").addEventListener("click", () => refreshAll(true));

window.addEventListener("online", () => {
  setConnection("online", "网络已恢复");
  refreshAll(true);
});
window.addEventListener("offline", () => setConnection("error", "网络离线"));

initSocial();
initPriceAlerts();
initDashboardTabs();
initRiskControls();
loadMarketContext();
refreshAll();
window.setInterval(() => refreshAll(true), 5 * 60 * 1000);
window.setInterval(loadAutomatedOpinions, 5 * 60 * 1000);
window.setInterval(loadMarketContext, 5 * 60 * 1000);
