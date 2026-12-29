
const express = require("express");
const path = require("path");
const fs = require("fs");
const webpush = require("web-push");

const app = express();
const PORT = process.env.PORT || 3000;

const API_KEY = process.env.TWELVE_DATA_API_KEY || "";
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_EMAIL = process.env.VAPID_EMAIL || "mailto:admin@example.com";

const SYMBOL = "XAU/USD";
const SCAN_INTERVAL_MINUTES = 1;
const MIN_SIGNAL_CONFIDENCE = 85;
const TIME_ZONE = "UTC";

const HISTORY_FILE = path.join(__dirname, "signal-history.json");
const SUBSCRIPTIONS_FILE = path.join(__dirname, "subscriptions.json");
const TRADES_FILE = path.join(__dirname, "active-trades.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

/* =========================
   JSON STORAGE
========================= */

function loadJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(fallback, null, 2));
      return fallback;
    }

    return JSON.parse(fs.readFileSync(file, "utf8"));

  } catch (error) {
    console.log("JSON load error:", error.message);
    return fallback;
  }
}

function saveJSON(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (error) {
    console.log("JSON save error:", error.message);
  }
}

let history = loadJSON(HISTORY_FILE, []);
let subscriptions = loadJSON(SUBSCRIPTIONS_FILE, []);
let activeTrades = loadJSON(TRADES_FILE, []);

let state = {
  scanning: false,
  lastScanAt: null,
  nextScanAt: null,
  lastError: null,

  market: {
    symbol: SYMBOL,
    price: null,
    updatedAt: null
  },

  signal: {
    type: "WAIT",
    confidence: 0,
    reason: "Waiting for scan",
    entry: null,
    sl: null,
    tp1: null,
    tp2: null,
    tp3: null,
    tradeType: "NORMAL"
  },

  signals: {
    normal: null,
    swing: null
  },

  analysis: {
    h1Trend: "WAIT",
    m15Trend: "WAIT",
    m5Trigger: "WAIT",
    liquiditySweep: "NONE",
    fvg: "NONE",
    srDirection: "NONE",
    srSetup: "WAIT",
    support: null,
    resistance: null,
    rsi: null,
    buyScore: 0,
    sellScore: 0
  }
};

/* =========================
   PUSH NOTIFICATIONS
========================= */

let pushReady = false;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      VAPID_EMAIL,
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );

    pushReady = true;
    console.log("Push notifications configured");

  } catch (error) {
    console.log("VAPID configuration error:", error.message);
  }
}

async function sendPushToAll(title, body) {
  if (!pushReady) return;

  const payload = JSON.stringify({
    title,
    body,
    url: "/"
  });

  const valid = [];

  for (const subscription of subscriptions) {
    try {
      await webpush.sendNotification(subscription, payload);
      valid.push(subscription);

    } catch (error) {
      if (error.statusCode !== 404 && error.statusCode !== 410) {
        valid.push(subscription);
      }
    }
  }

  subscriptions = valid;
  saveJSON(SUBSCRIPTIONS_FILE, subscriptions);
}

/* =========================
   INDICATORS
========================= */

function ema(values, period) {
  if (!values || values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let result =
    values.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result =
      values[i] * multiplier +
      result * (1 - multiplier);
  }

  return result;
}

function calculateRSI(closes, period = 14) {
  if (!closes || closes.length < period + 1) return null;

  let gains = 0;
  let losses = 0;

  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  if (losses === 0) return 100;

  const rs = gains / losses;

  return 100 - 100 / (1 + rs);
}

function detectLiquiditySweep(candles) {
  if (!candles || candles.length < 12) return "NONE";

  const current = candles[candles.length - 1];
  const previous = candles.slice(-11, -1);

  const previousHigh = Math.max(...previous.map(c => c.high));
  const previousLow = Math.min(...previous.map(c => c.low));

  if (
    current.low < previousLow &&
    current.close > previousLow
  ) {
    return "BULLISH";
  }

  if (
    current.high > previousHigh &&
    current.close < previousHigh
  ) {
    return "BEARISH";
  }

  return "NONE";
}

function detectFVG(candles) {
  if (!candles || candles.length < 3) return "NONE";

  const first = candles[candles.length - 3];
  const third = candles[candles.length - 1];

  if (third.low > first.high) return "BULLISH";

  if (third.high < first.low) return "BEARISH";

  return "NONE";
}

function getTrend(candles, fastPeriod, slowPeriod) {
  const closes = candles.map(c => c.close);

  const fast = ema(closes, fastPeriod);
  const slow = ema(closes, slowPeriod);

  if (fast === null || slow === null) return "WAIT";

  if (fast > slow) return "BULLISH";

  if (fast < slow) return "BEARISH";

  return "SIDEWAYS";
}

function getTrigger(candles) {
  if (!candles || candles.length < 25) return "WAIT";

  const closes = candles.map(c => c.close);

  const fast = ema(closes, 9);
  const slow = ema(closes, 21);

  const current = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  if (
    fast > slow &&
    current.close > current.open &&
    current.close > previous.close
  ) {
    return "BUY";
  }

  if (
    fast < slow &&
    current.close < current.open &&
    current.close < previous.close
  ) {
    return "SELL";
  }

  return "WAIT";
}

/* =========================
   STRONG SUPPORT & RESISTANCE
========================= */

function findStrongZones(candles) {
  if (!candles || candles.length < 30) {
    return {
      support: null,
      resistance: null,
      tolerance: null
    };
  }

  const data = candles.slice(-100, -1);

  const ranges = data.map(c => c.high - c.low);

  const avgRange =
    ranges.reduce((a, b) => a + b, 0) / ranges.length;

  const tolerance = Math.max(avgRange * 0.4, 0.01);

  const lows = [];
  const highs = [];

  for (let i = 2; i < data.length - 2; i++) {
    const c = data[i];

    if (
      c.low < data[i - 1].low &&
      c.low < data[i - 2].low &&
      c.low < data[i + 1].low &&
      c.low < data[i + 2].low
    ) {
      lows.push(c.low);
    }

    if (
      c.high > data[i - 1].high &&
      c.high > data[i - 2].high &&
      c.high > data[i + 1].high &&
      c.high > data[i + 2].high
    ) {
      highs.push(c.high);
    }
  }

  function strongestLevel(levels, currentPrice) {
    const clusters = [];

    for (const price of levels) {
      let cluster = clusters.find(
        item => Math.abs(item.level - price) <= tolerance
      );

      if (!cluster) {
        cluster = {
          level: price,
          touches: 0
        };

        clusters.push(cluster);
      }

      cluster.level =
        (cluster.level * cluster.touches + price) /
        (cluster.touches + 1);

      cluster.touches++;
    }

    return clusters
      .filter(c => c.touches >= 2)
      .sort((a, b) => {
        return (
          b.touches - a.touches ||
          Math.abs(currentPrice - a.level) -
          Math.abs(currentPrice - b.level)
        );
      })[0] || null;
  }

  const currentPrice = candles[candles.length - 1].close;

  const support = strongestLevel(
    lows.filter(level => level < currentPrice),
    currentPrice
  );

  const resistance = strongestLevel(
    highs.filter(level => level > currentPrice),
    currentPrice
  );

  return {
    support,
    resistance,
    tolerance
  };
}

/* =========================
   SUPPORT & RESISTANCE SETUPS
========================= */

function analyzeSR(candles) {
  const zones = findStrongZones(candles);

  if (!zones.support || !zones.resistance) {
    return {
      direction: "NONE",
      support: zones.support,
      resistance: zones.resistance,
      setup: "NO_STRONG_ZONE"
    };
  }

  const current = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  const support = zones.support.level;
  const resistance = zones.resistance.level;
  const tolerance = zones.tolerance;

  const nearSupport =
    current.low <= support + tolerance &&
    current.low >= support - tolerance;

  const nearResistance =
    current.high >= resistance - tolerance &&
    current.high <= resistance + tolerance;

  if (
    nearSupport &&
    current.close > support &&
    current.close > current.open
  ) {
    return {
      direction: "BULLISH",
      support: zones.support,
      resistance: zones.resistance,
      setup: "SUPPORT_REVERSAL"
    };
  }

  if (
    nearResistance &&
    current.close < resistance &&
    current.close < current.open
  ) {
    return {
      direction: "BEARISH",
      support: zones.support,
      resistance: zones.resistance,
      setup: "RESISTANCE_REVERSAL"
    };
  }

  const bullishRetest =
    previous.close > resistance &&
    current.low <= resistance + tolerance &&
    current.close > resistance &&
    current.close > current.open;

  if (bullishRetest) {
    return {
      direction: "BULLISH",
      support: zones.support,
      resistance: zones.resistance,
      setup: "BREAKOUT_RETEST"
    };
  }

  const bearishRetest =
    previous.close < support &&
    current.high >= support - tolerance &&
    current.close < support &&
    current.close < current.open;

  if (bearishRetest) {
    return {
      direction: "BEARISH",
      support: zones.support,
      resistance: zones.resistance,
      setup: "BREAKDOWN_RETEST"
    };
  }

  return {
    direction: "NONE",
    support: zones.support,
    resistance: zones.resistance,
    setup: "WAIT"
  };
}

/* =========================
   MARKET DATA WITH SMART CACHE
========================= */

function candleDuration(interval) {
  const durations = {
    "5min": 5 * 60 * 1000,
    "15min": 15 * 60 * 1000,
    "1h": 60 * 60 * 1000,
    "4h": 4 * 60 * 60 * 1000
  };

  return durations[interval];
}

// Each timeframe has its own refresh schedule.
const MARKET_CACHE_TTL = {
  "5min": 5 * 60 * 1000,
  "15min": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000
};

// Successful market data is stored in memory.
const marketDataCache = {};

async function getMarketData(interval, outputsize) {
  if (!API_KEY) {
    throw new Error("TWELVE_DATA_API_KEY missing");
  }

  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

  url.searchParams.set("symbol", SYMBOL);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", String(outputsize));
  url.searchParams.set("timezone", TIME_ZONE);
  url.searchParams.set("apikey", API_KEY);

  let response;

  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(20000)
    });

  } catch (error) {
    throw new Error(
      `Twelve Data ${interval} connection failed: ${error.message}`
    );
  }

  let data;

  try {
    data = await response.json();

  } catch (error) {
    throw new Error(
      `Twelve Data ${interval} returned invalid JSON`
    );
  }

  if (!response.ok) {
    throw new Error(
      `Twelve Data ${interval} HTTP ${response.status}: ` +
      (data.message || "Request failed")
    );
  }

  if (data.status === "error" || !Array.isArray(data.values)) {
    throw new Error(
      `Twelve Data ${interval}: ` +
      (data.message || "No candle data returned")
    );
  }

  const duration = candleDuration(interval);
  const now = Date.now();

  const candles = data.values.map(item => ({
    datetime: item.datetime,

    timestamp: new Date(
      item.datetime.replace(" ", "T") + "Z"
    ).getTime(),

    open: Number(item.open),
    high: Number(item.high),
    low: Number(item.low),
    close: Number(item.close)

  })).filter(c =>
    Number.isFinite(c.timestamp) &&
    Number.isFinite(c.open) &&
    Number.isFinite(c.high) &&
    Number.isFinite(c.low) &&
    Number.isFinite(c.close) &&
    c.timestamp + duration <= now
  ).reverse();

  if (candles.length < 30) {
    throw new Error(
      `Not enough completed ${interval} candles`
    );
  }

  // Update cache only after successful retrieval.
  marketDataCache[interval] = {
    candles,
    fetchedAt: Date.now()
  };

  console.log(
    `Fresh ${interval} data downloaded successfully`
  );

  return candles;
}

async function getCachedMarketData(interval, outputsize) {
  const cached = marketDataCache[interval];

  if (
    cached &&
    Date.now() - cached.fetchedAt <
    MARKET_CACHE_TTL[interval]
  ) {
    console.log(
      `Using cached ${interval} candles`
    );

    return cached.candles;
  }

  return await getMarketData(interval, outputsize);
}

async function getAllMarketData() {
  const [m5, m15, h1, h4] = await Promise.all([
    getCachedMarketData("5min", 300),
    getCachedMarketData("15min", 200),
    getCachedMarketData("1h", 150),
    getCachedMarketData("4h", 100)
  ]);

  return { m5, m15, h1, h4 };
}

/* =========================
   COMBINED SETUP SCORING
========================= */

function analyzeSetup({
  higherCandles,
  confirmationCandles,
  triggerCandles,
  zoneCandles,
  higherLabel,
  confirmationLabel,
  tradeType
}) {
  const higherTrend = getTrend(
    higherCandles,
    10,
    20
  );

  const confirmationTrend = getTrend(
    confirmationCandles,
    9,
    21
  );

  const trigger = getTrigger(triggerCandles);

  const closes = triggerCandles.map(c => c.close);

  const rsi = calculateRSI(closes);

  const liquiditySweep =
    detectLiquiditySweep(triggerCandles);

  const fvg = detectFVG(triggerCandles);

  const sr = analyzeSR(zoneCandles);

  let buyScore = 0;
  let sellScore = 0;

  // Higher timeframe direction: 20 points.
  if (higherTrend === "BULLISH") buyScore += 20;
  if (higherTrend === "BEARISH") sellScore += 20;

  // Confirmation timeframe: 15 points.
  if (confirmationTrend === "BULLISH") buyScore += 15;
  if (confirmationTrend === "BEARISH") sellScore += 15;

  // Entry confirmation: 15 points.
  if (trigger === "BUY") buyScore += 15;
  if (trigger === "SELL") sellScore += 15;

  // RSI: 5 points.
  if (rsi !== null) {
    if (rsi >= 50 && rsi <= 70) {
      buyScore += 5;
    }

    if (rsi <= 50 && rsi >= 30) {
      sellScore += 5;
    }
  }

  // Liquidity sweep: 10 points.
  if (liquiditySweep === "BULLISH") {
    buyScore += 10;
  }

  if (liquiditySweep === "BEARISH") {
    sellScore += 10;
  }

  // Fair Value Gap: 5 points.
  if (fvg === "BULLISH") {
    buyScore += 5;
  }

  if (fvg === "BEARISH") {
    sellScore += 5;
  }

  // Strong Support / Resistance: 30 points.
  if (sr.direction === "BULLISH") {
    buyScore += 30;
  }

  if (sr.direction === "BEARISH") {
    sellScore += 30;
  }

  let type = "WAIT";

  let confidence = Math.max(
    buyScore,
    sellScore
  );

  if (
    buyScore >= MIN_SIGNAL_CONFIDENCE &&
    buyScore > sellScore &&
    trigger === "BUY" &&
    sr.direction === "BULLISH" &&
    (
      liquiditySweep === "BULLISH" ||
      fvg === "BULLISH"
    )
  ) {
    type = "BUY";
    confidence = buyScore;
  }

  if (
    sellScore >= MIN_SIGNAL_CONFIDENCE &&
    sellScore > buyScore &&
    trigger === "SELL" &&
    sr.direction === "BEARISH" &&
    (
      liquiditySweep === "BEARISH" ||
      fvg === "BEARISH"
    )
  ) {
    type = "SELL";
    confidence = sellScore;
  }

  const current =
    triggerCandles[triggerCandles.length - 1];

  const recent = triggerCandles.slice(-12);

  const recentHigh = Math.max(
    ...recent.map(c => c.high)
  );

  const recentLow = Math.min(
    ...recent.map(c => c.low)
  );

  const entry = current.close;

  let sl = null;
  let tp1 = null;
  let tp2 = null;
  let tp3 = null;

  if (type === "BUY") {
    sl = recentLow;

    const risk = entry - sl;

    if (risk > 0) {
      tp1 = entry + risk;
      tp2 = entry + risk * 2;
      tp3 = entry + risk * 3;
    } else {
      type = "WAIT";
    }
  }

  if (type === "SELL") {
    sl = recentHigh;

    const risk = sl - entry;

    if (risk > 0) {
      tp1 = entry - risk;
      tp2 = entry - risk * 2;
      tp3 = entry - risk * 3;
    } else {
      type = "WAIT";
    }
  }

  let reason = "No confirmed setup yet";

  if (type === "BUY") {
    reason =
      `${higherLabel} and ${confirmationLabel} bullish` +
      " + bullish support/resistance confirmation";
  }

  if (type === "SELL") {
    reason =
      `${higherLabel} and ${confirmationLabel} bearish` +
      " + bearish support/resistance confirmation";
  }

  if (type !== "WAIT") {
    reason += ` + ${sr.setup}`;

    if (liquiditySweep !== "NONE") {
      reason += " + liquidity sweep";
    }

    if (fvg !== "NONE") {
      reason += " + FVG";
    }
  }

  return {
    tradeType,
    type,
    confidence,
    reason,

    entry: type === "WAIT" ? null : entry,
    sl: type === "WAIT" ? null : sl,
    tp1: type === "WAIT" ? null : tp1,
    tp2: type === "WAIT" ? null : tp2,
    tp3: type === "WAIT" ? null : tp3,

    candleTime: current.datetime,

    higherTrend,
    confirmationTrend,
    trigger,

    liquiditySweep,
    fvg,

    srDirection: sr.direction,
    srSetup: sr.setup,

    support: sr.support,
    resistance: sr.resistance,

    rsi: rsi === null
      ? null
      : Number(rsi.toFixed(2)),

    buyScore,
    sellScore
  };
}

/* =========================
   NORMAL + SWING ANALYSIS
========================= */

function analyzeAll(data) {
  const normal = analyzeSetup({
    higherCandles: data.h1,
    confirmationCandles: data.m15,
    triggerCandles: data.m5,
    zoneCandles: data.m15,

    higherLabel: "H1",
    confirmationLabel: "M15",
    tradeType: "NORMAL"
  });

  const swing = analyzeSetup({
    higherCandles: data.h4,
    confirmationCandles: data.h1,
    triggerCandles: data.h1,
    zoneCandles: data.h1,

    higherLabel: "H4",
    confirmationLabel: "H1",
    tradeType: "SWING"
  });

  return {
    normal,
    swing
  };
}

/* =========================
   TRADE RECORDS
========================= */

function hasActiveTrade(setup) {
  return activeTrades.some(t =>
    t.tradeType === setup.tradeType &&
    t.type === setup.type &&
    t.status === "ACTIVE"
  );
}

function createTrade(setup) {
  if (
    setup.type === "WAIT" ||
    hasActiveTrade(setup)
  ) {
    return null;
  }

  const trade = {
    id:
      `${setup.tradeType}-${Date.now()}-` +
      Math.random().toString(36).slice(2, 8),

    time: new Date().toISOString(),

    symbol: SYMBOL,
    tradeType: setup.tradeType,
    type: setup.type,

    confidence: setup.confidence,
    reason: setup.reason,

    entry: setup.entry,
    sl: setup.sl,

    tp1: setup.tp1,
    tp2: setup.tp2,
    tp3: setup.tp3,

    candleTime: setup.candleTime,

    support: setup.support,
    resistance: setup.resistance,
    srSetup: setup.srSetup,

    tp1Status: "WAITING",
    tp2Status: "WAITING",
    tp3Status: "WAITING",

    status: "ACTIVE",
    lastCheckedAt: null
  };

  activeTrades.unshift(trade);

  activeTrades = activeTrades.slice(0, 100);

  saveJSON(TRADES_FILE, activeTrades);

  history.unshift({
    ...trade
  });

  history = history.slice(0, 100);

  saveJSON(HISTORY_FILE, history);

  return trade;
}

function updateHistoryTrade(trade) {
  const index = history.findIndex(
    item => item.id === trade.id
  );

  if (index !== -1) {
    history[index] = { ...trade };

    saveJSON(HISTORY_FILE, history);
  }
}

function candleTouchesLevel(candle, level) {
  return candle.low <= level &&
    candle.high >= level;
}

/* =========================
   TP MONITORING
========================= */

async function monitorTrades(candles) {
  if (!candles || !candles.length) return;

  const candle = candles[candles.length - 1];

  for (const trade of activeTrades) {
    if (trade.status !== "ACTIVE") continue;

    if (trade.lastCheckedAt === candle.datetime) {
      continue;
    }

    if (candle.datetime <= trade.candleTime) {
      continue;
    }

    const stopHit =
      candleTouchesLevel(candle, trade.sl);

    const tp1Hit =
      candleTouchesLevel(candle, trade.tp1);

    const tp2Hit =
      candleTouchesLevel(candle, trade.tp2);

    const tp3Hit =
      candleTouchesLevel(candle, trade.tp3);

    if (
      stopHit &&
      (tp1Hit || tp2Hit || tp3Hit)
    ) {
      trade.status = "STOPPED";

      trade.exitReason =
        "SL HIT — target order unclear on this candle";

      trade.closedAt = new Date().toISOString();

      await sendPushToAll(
        `⚠️ ${trade.tradeType} ${trade.type} — SL HIT`,
        "Price touched the stop-loss. Target order could not be confirmed."
      );

      trade.lastCheckedAt = candle.datetime;

      updateHistoryTrade(trade);

      continue;
    }

    if (stopHit) {
      trade.status = "STOPPED";
      trade.exitReason = "SL HIT";

      trade.closedAt = new Date().toISOString();

      await sendPushToAll(
        `⚠️ ${trade.tradeType} ${trade.type} — SL HIT`,
        `Stop-loss reached. Entry: ${trade.entry}`
      );

    } else {
      if (
        tp1Hit &&
        trade.tp1Status === "WAITING"
      ) {
        trade.tp1Status = "HIT — SUCCESSFUL";

        await sendPushToAll(
          `✅ ${trade.tradeType} ${trade.type} — TP1 HIT`,
          `TP1 reached at ${trade.tp1}`
        );
      }

      if (
        tp2Hit &&
        trade.tp2Status === "WAITING"
      ) {
        trade.tp2Status = "HIT — SUCCESSFUL";

        await sendPushToAll(
          `✅ ${trade.tradeType} ${trade.type} — TP2 HIT`,
          `TP2 reached at ${trade.tp2}`
        );
      }

      if (
        tp3Hit &&
        trade.tp3Status === "WAITING"
      ) {
        trade.tp3Status = "HIT — SUCCESSFUL";

        trade.status = "COMPLETED";

        trade.exitReason =
          "TP3 HIT — ALL TARGETS COMPLETED";

        trade.closedAt = new Date().toISOString();

        await sendPushToAll(
          `🏆 ${trade.tradeType} ${trade.type} — TP3 HIT`,
          "All three targets reached. Trade completed successfully."
        );
      }
    }

    trade.lastCheckedAt = candle.datetime;

    updateHistoryTrade(trade);
  }

  saveJSON(TRADES_FILE, activeTrades);
}

/* =========================
   WEEKDAY CHECK
   UGANDA TIME
========================= */

function isWeekdayInUganda() {
  const weekday = new Intl.DateTimeFormat(
    "en-US",
    {
      timeZone: "Africa/Kampala",
      weekday: "short"
    }
  ).format(new Date());

  return weekday !== "Sat" && weekday !== "Sun";
}

/* =========================
   BACKGROUND SCANNER
========================= */

async function backgroundScan() {
  if (state.scanning) return;

  state.scanning = true;
  state.lastError = null;

  try {
    if (!isWeekdayInUganda()) {
      state.signal = {
        type: "WAIT",
        confidence: 0,
        reason: "Weekend — scanner paused",
        entry: null,
        sl: null,
        tp1: null,
        tp2: null,
        tp3: null
      };

      state.lastScanAt = new Date().toISOString();

      return;
    }

    if (!API_KEY) {
      throw new Error("TWELVE_DATA_API_KEY missing");
    }

    console.log(`Scanning ${SYMBOL}...`);

    const data = await getAllMarketData();

    const price =
      data.m5[data.m5.length - 1].close;

    await monitorTrades(data.m5);

    const setups = analyzeAll(data);

    state.market = {
      symbol: SYMBOL,
      price,
      updatedAt: new Date().toISOString()
    };

    state.signals = {
      normal: setups.normal,
      swing: setups.swing
    };

    state.signal = setups.normal;

    state.analysis = {
      h1Trend: setups.normal.higherTrend,
      m15Trend: setups.normal.confirmationTrend,
      m5Trigger: setups.normal.trigger,
      liquiditySweep: setups.normal.liquiditySweep,
      fvg: setups.normal.fvg,
      srDirection: setups.normal.srDirection,
      srSetup: setups.normal.srSetup,
      support: setups.normal.support,
      resistance: setups.normal.resistance,
      rsi: setups.normal.rsi,
      buyScore: setups.normal.buyScore,
      sellScore: setups.normal.sellScore
    };

    for (const setup of [
      setups.normal,
      setups.swing
    ]) {
      if (setup.type === "WAIT") continue;

      const trade = createTrade(setup);

      if (trade) {
        const message =
          `${trade.tradeType} ${trade.type} ${SYMBOL}` +
          `\nScore: ${trade.confidence}%` +
          `\nEntry: ${trade.entry}` +
          `\nSL: ${trade.sl}` +
          `\nTP1: ${trade.tp1}` +
          `\nTP2: ${trade.tp2}` +
          `\nTP3: ${trade.tp3}` +
          `\nS/R setup: ${trade.srSetup}` +
          `\n${trade.reason}`;

        await sendPushToAll(
          "🔥 Sharp Entry V3",
          message
        );
      }
    }

    state.lastScanAt = new Date().toISOString();

    console.log("Scan completed successfully.");

  } catch (error) {
    state.lastError = error.message;

    console.log(
      "Scanner error:",
      error.message
    );

  } finally {
    state.scanning = false;

    state.nextScanAt = new Date(
      Date.now() +
      SCAN_INTERVAL_MINUTES * 60 * 1000
    ).toISOString();
  }
}

/* =========================
   API ROUTES
========================= */

app.get("/api/status", (req, res) => {
  res.json({
    online: true,

    scanning: state.scanning,

    lastScanAt: state.lastScanAt,

    nextScanAt: state.nextScanAt,

    lastError: state.lastError,

    market: state.market,

    signal: state.signal,

    signals: state.signals,

    analysis: state.analysis,

    activeTrades: activeTrades.filter(
      t => t.status === "ACTIVE"
    ),

    minimumConfidence: MIN_SIGNAL_CONFIDENCE,

    scanIntervalMinutes: SCAN_INTERVAL_MINUTES,

    notificationsConfigured: pushReady,

    marketCache: Object.fromEntries(
      Object.entries(marketDataCache).map(
        ([interval, cached]) => [
          interval,
          {
            fetchedAt: new Date(cached.fetchedAt).toISOString(),
            ageSeconds: Math.floor(
              (Date.now() - cached.fetchedAt) / 1000
            ),
            refreshAfterSeconds: Math.floor(
              MARKET_CACHE_TTL[interval] / 1000
            )
          }
        ]
      )
    )
  });
});

app.get("/api/history", (req, res) => {
  res.json(history);
});

app.get("/api/trades", (req, res) => {
  res.json(activeTrades);
});

app.post("/api/scan", async (req, res) => {
  await backgroundScan();

  res.json({
    success: !state.lastError,
    state,
    error: state.lastError
  });
});

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

app.post("/api/subscribe", (req, res) => {
  const subscription = req.body;

  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({
      error: "Invalid subscription"
    });
  }

  const exists = subscriptions.some(
    item => item.endpoint === subscription.endpoint
  );

  if (!exists) {
    subscriptions.push(subscription);

    saveJSON(
      SUBSCRIPTIONS_FILE,
      subscriptions
    );
  }

  res.json({
    success: true
  });
});

app.post("/api/test-notification", async (req, res) => {
  try {
    if (!pushReady) {
      return res.status(503).json({
        error: "Push notifications are not configured"
      });
    }

    await sendPushToAll(
      "🔥 Sharp Entry V3",
      "Test successful. Sharp Entry notifications are working."
    );

    res.json({
      success: true
    });

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

/* =========================
   START SERVER
========================= */

app.listen(PORT, () => {
  console.log(
    `Sharp Entry V3 running on port ${PORT}`
  );

  console.log(
    `Automatic scan every ${SCAN_INTERVAL_MINUTES} minute(s)`
  );

  console.log(
    `Minimum technical score: ${MIN_SIGNAL_CONFIDENCE}`
  );

  console.log("Normal setups: H1 / M15 / M5");
  console.log("Swing setups: H4 / H1");
  console.log("Support and Resistance enabled");
  console.log("Liquidity and FVG enabled");
  console.log("Breakout and retest analysis enabled");
  console.log("TP monitoring enabled");
  console.log("Weekend scanning disabled");
  console.log("Smart market-data caching enabled");
  console.log("M5 cache: 5 minutes");
  console.log("M15 cache: 15 minutes");
  console.log("H1 cache: 60 minutes");
  console.log("H4 cache: 240 minutes");
});

// Initial scan.
backgroundScan();

// Automatic one-minute scanning.
setInterval(
  backgroundScan,
  SCAN_INTERVAL_MINUTES * 60 * 1000
);
