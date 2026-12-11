
const PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "USD/CHF",
  "AUD/USD",
  "USD/CAD"
];

const TIMEZONE = "Asia/Aden";
const CANDLE_INTERVAL_MINUTES = 5;
const CANDLE_MS = 5 * 60 * 1000;
const ENTRY_INTERVAL_MS = 15 * 60 * 1000;
const ALERT_BEFORE_MS = 2 * 60 * 1000;
const POLL_MS = 5000;
const MAX_CANDLE_AGE_MS = 10 * 60 * 1000;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || !TWELVE_DATA_API_KEY) {
  throw new Error(
    "Missing environment variables: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TWELVE_DATA_API_KEY"
  );
}

let lastScannedEntry = 0;
let isScanning = false;

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function formatYemenTime(timestamp) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(timestamp));

  const get = (type) => parts.find((p) => p.type === type)?.value || "";

  return `${get("day")}/${get("month")}/${get("year")}, ${get("hour")}:${get("minute")}`;
}

function parseCandleTime(value) {
  if (!value) return NaN;

  // Twelve Data is requested in UTC.
  const normalized = String(value).replace(" ", "T");
  const withZone = /Z$|[+-]\d{2}:\d{2}$/.test(normalized)
    ? normalized
    : `${normalized}Z`;

  return Date.parse(withZone);
}

function getNextEntryTime(now) {
  // Entry is scheduled at the next 15-minute boundary.
  return (Math.floor(now / ENTRY_INTERVAL_MS) + 1) * ENTRY_INTERVAL_MS;
}

async function sendTelegramMessage(message) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: message
    })
  });

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(`Telegram error: ${JSON.stringify(result)}`);
  }
}

async function getCandles(pair) {
  const params = new URLSearchParams({
    symbol: pair,
    interval: `${CANDLE_INTERVAL_MINUTES}min`,
    outputsize: "80",
    timezone: "UTC",
    apikey: TWELVE_DATA_API_KEY
  });

  const response = await fetch(
    `https://api.twelvedata.com/time_series?${params.toString()}`
  );

  const data = await response.json();

  if (!response.ok || data.status === "error" || !Array.isArray(data.values)) {
    throw new Error(
      `${pair}: ${data.message || data.code || "Invalid Twelve Data response"}`
    );
  }

  const now = Date.now();

  const candles = data.values
    .map((item) => ({
      time: parseCandleTime(item.datetime),
      open: Number(item.open),
      high: Number(item.high),
      low: Number(item.low),
      close: Number(item.close)
    }))
    .filter((c) =>
      Number.isFinite(c.time) &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.close > 0 &&
      c.high >= c.low &&
      c.time + CANDLE_MS <= now
    )
    .sort((a, b) => a.time - b.time);

  if (candles.length < 22) {
    throw new Error(`${pair}: Not enough closed candles`);
  }

  const latest = candles[candles.length - 1];

  if (now - (latest.time + CANDLE_MS) > MAX_CANDLE_AGE_MS) {
    throw new Error(`${pair}: Candle data is too old`);
  }

  return candles;
}

function calculateSMA(values, period) {
  if (values.length < period) return null;

  const slice = values.slice(-period);
  return slice.reduce((sum, value) => sum + value, 0) / period;
}

function calculateRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;

  const changes = [];

  for (let i = closes.length - period; i < closes.length; i++) {
    changes.push(closes[i] - closes[i - 1]);
  }

  const gains = changes.reduce(
    (sum, change) => sum + Math.max(change, 0), 0
  );

  const losses = changes.reduce(
    (sum, change) => sum + Math.max(-change, 0), 0
  );

  const averageGain = gains / period;
  const averageLoss = losses / period;

  if (averageLoss === 0) {
    return averageGain === 0 ? 50 : 100;
  }

  const rs = averageGain / averageLoss;
  return 100 - 100 / (1 + rs);
}

function analyzeCandles(candles) {
  const closes = candles.map((c) => c.close);
  const latest = candles[candles.length - 1];

  const sma9 = calculateSMA(closes, 9);
  const sma21 = calculateSMA(closes, 21);
  const rsi = calculateRSI(closes, 14);

  if (sma9 === null || sma21 === null || rsi === null) {
    return null;
  }

  const bullishCandle = latest.close > latest.open;
  const bearishCandle = latest.close < latest.open;

  // Conservative experimental conditions.
  const buy =
    sma9 > sma21 &&
    latest.close > sma9 &&
    bullishCandle &&
    rsi >= 54 &&
    rsi <= 67;

  const sell =
    sma9 < sma21 &&
    latest.close < sma9 &&
    bearishCandle &&
    rsi >= 33 &&
    rsi <= 46;

  if (!buy && !sell) return null;

  return {
    direction: buy ? "BUY" : "SELL",
    arrow: buy ? "🟢 شراء ⬆️" : "🔴 بيع ⬇️",
    price: latest.close,
    rsi,
    sma9,
    sma21,
    candleTime: latest.time
  };
}

function buildSignalMessage(pair, signal, entryTime) {
  const expiryTime = entryTime + CANDLE_MS;

  return [
    "📊 إشارة تداول تجريبية",
    "",
    `زوج العملة: ${pair}`,
    `الاتجاه: ${signal.arrow}`,
    `موعد الدخول المقترح: ${formatYemenTime(entryTime)} بتوقيت اليمن (UTC+3)`,
    "مدة الصفقة: 5 دقائق",
    `موعد الانتهاء: ${formatYemenTime(expiryTime)} بتوقيت اليمن (UTC+3)`,
    "",
    `السعر عند آخر شمعة مغلقة: ${signal.price}`,
    `RSI: ${signal.rsi.toFixed(1)}`,
    `SMA 9: ${signal.sma9.toFixed(5)}`,
    `SMA 21: ${signal.sma21.toFixed(5)}`,
    "",
    "⚠️ إشارة آلية تجريبية وليست ضمانًا للربح.",
    "تحقق من توقيت المنصة والسعر، واختبر بحساب تجريبي."
  ].join("\n");
}

async function scanAllPairs(entryTime) {
  log(`Scanning six pairs for entry ${formatYemenTime(entryTime)} Yemen time`);

  // Six requests per scan. Failed pairs do not prevent the others from being checked.
  const results = await Promise.allSettled(
    PAIRS.map(async (pair) => {
      const candles = await getCandles(pair);
      const signal = analyzeCandles(candles);

      if (!signal) {
        log(`${pair}: No qualifying signal`);
        return;
      }

      const now = Date.now();

      // Never send a signal if it is too late or the entry has passed.
      if (
        now >= entryTime - 30 * 1000 ||
        entryTime <= now
      ) {
        log(`${pair}: Signal skipped because the entry is too close or has passed`);
        return;
      }

      const message = buildSignalMessage(pair, signal, entryTime);
      await sendTelegramMessage(message);

      log(`Signal sent: ${pair} ${signal.direction} Entry: ${formatYemenTime(entryTime)}`);
    })
  );

  results.forEach((result, index) => {
    if (result.status === "rejected") {
      log(`${PAIRS[index]} failed: ${result.reason?.message || result.reason}`);
    }
  });
}

async function checkSchedule() {
  if (isScanning) return;

  const now = Date.now();
  const entryTime = getNextEntryTime(now);
  const alertTime = entryTime - ALERT_BEFORE_MS;

  // Only scan during the 30-second window beginning two minutes before entry.
  if (now < alertTime || now > alertTime + 30 * 1000) return;

  if (lastScannedEntry === entryTime) return;

  // Mark the entry before requests to avoid duplicate messages.
  lastScannedEntry = entryTime;
  isScanning = true;

  try {
    await scanAllPairs(entryTime);
  } catch (error) {
    log(`Scan error: ${error.message}`);
  } finally {
    isScanning = false;
  }
}

log("Multi-pair forex signal service started.");
log(`Pairs: ${PAIRS.join(", ")}`);
log("Entry timezone: Asia/Aden (UTC+3).");
log("Alerts: approximately 2 minutes before entry.");
log("Entry schedule: every 15 minutes; trade duration: 5 minutes.");
log("Reminder: signals are experimental and are not guaranteed to be profitable.");

checkSchedule().catch((error) => log(error.message));
setInterval(() => {
  checkSchedule().catch((error) => log(error.message));
}, POLL_MS);
