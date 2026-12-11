
const https = require("https");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

const SYMBOL = "EUR/USD";
const INTERVAL = "5min";
const CANDLE_MS = 5 * 60 * 1000;
const POLL_MS = 5000;
const ALERT_OFFSET_MS = 60 * 1000;
const ALERT_WINDOW_MS = 20 * 1000;

let lastHandledEntry = null;
let busy = false;

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      let body = "";

      res.on("data", chunk => body += chunk);

      res.on("end", () => {
        try {
          const data = JSON.parse(body);

          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error("Market API HTTP " + res.statusCode));
            return;
          }

          resolve(data);
        } catch {
          reject(new Error("Invalid API response"));
        }
      });
    });

    req.setTimeout(15000, () => {
      req.destroy(new Error("Market API timeout"));
    });

    req.on("error", reject);
  });
}

function sendTelegramMessage(message) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      chat_id: CHAT_ID,
      text: message
    });

    const req = https.request({
      hostname: "api.telegram.org",
      path: `/bot${TOKEN}/sendMessage`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    }, (res) => {
      let response = "";

      res.on("data", chunk => response += chunk);

      res.on("end", () => {
        try {
          const result = JSON.parse(response);

          if (
            res.statusCode >= 200 &&
            res.statusCode < 300 &&
            result.ok
          ) {
            resolve(result);
          } else {
            reject(new Error("Telegram send failed"));
          }
        } catch {
          reject(new Error("Invalid Telegram response"));
        }
      });
    });

    req.setTimeout(15000, () => {
      req.destroy(new Error("Telegram request timeout"));
    });

    req.on("error", reject);
    req.end(body);
  });
}

function parseUtcTime(value) {
  const normalized = value.includes("T")
    ? value
    : value.replace(" ", "T");

  const timestamp = Date.parse(
    normalized.endsWith("Z")
      ? normalized
      : normalized + "Z"
  );

  if (!Number.isFinite(timestamp)) {
    throw new Error("Invalid candle timestamp");
  }

  return timestamp;
}

function formatYemenTime(timestamp) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Aden",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(timestamp));
}

async function getClosedCandles() {
  if (!API_KEY) {
    throw new Error("Missing TWELVE_DATA_API_KEY");
  }

  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

  url.searchParams.set("symbol", SYMBOL);
  url.searchParams.set("interval", INTERVAL);
  url.searchParams.set("outputsize", "80");
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("apikey", API_KEY);

  const data = await getJson(url);

  if (data.status === "error" || !Array.isArray(data.values)) {
    throw new Error(
      data.message || "No market candles received"
    );
  }

  const now = Date.now();

  const candles = data.values.map(item => ({
    time: parseUtcTime(item.datetime),
    open: Number(item.open),
    high: Number(item.high),
    low: Number(item.low),
    close: Number(item.close)
  }));

  const closed = candles
    .filter(c =>
      c.time + CANDLE_MS <= now &&
      c.time <= now &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.close > 0 &&
      c.high >= c.low &&
      c.high >= Math.max(c.open, c.close) &&
      c.low <= Math.min(c.open, c.close)
    )
    .sort((a, b) => a.time - b.time);

  if (closed.length < 30) {
    throw new Error(
      "Not enough valid closed candles"
    );
  }

  const latest = closed[closed.length - 1];
  const candleCloseTime = latest.time + CANDLE_MS;

  // Reject data that is too old or unexpectedly ahead.
  if (now - candleCloseTime > 10 * 60 * 1000) {
    throw new Error("Stale market data; signal blocked");
  }

  if (candleCloseTime > now) {
    throw new Error("Candle is not closed; signal blocked");
  }

  return closed;
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0)
    / values.length;
}

function calculateRsi(closes, period = 14) {
  if (closes.length < period + 1) return null;

  let gains = 0;
  let losses = 0;

  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];

    if (change > 0) gains += change;
    if (change < 0) losses -= change;
  }

  const avgGain = gains / period;
  const avgLoss = losses / period;

  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;

  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function analyzeMarket(candles) {
  const closes = candles.map(c => c.close);
  const latest = candles[candles.length - 1];

  const sma9 = average(closes.slice(-9));
  const sma21 = average(closes.slice(-21));
  const rsi = calculateRsi(closes, 14);

  if (rsi === null) return null;

  const buy =
    sma9 > sma21 &&
    latest.close > sma9 &&
    latest.close > latest.open &&
    rsi >= 54 &&
    rsi <= 67;

  const sell =
    sma9 < sma21 &&
    latest.close < sma9 &&
    latest.close < latest.open &&
    rsi >= 33 &&
    rsi <= 46;

  if (buy === sell) return null;

  return {
    direction: buy ? "BUY" : "SELL",
    candleTime: latest.time,
    close: latest.close,
    rsi,
    sma9,
    sma21
  };
}

function getNextEntryTime(now) {
  return (Math.floor(now / CANDLE_MS) + 1) * CANDLE_MS;
}

async function checkForSignal() {
  if (busy) return;

  busy = true;

  try {
    const now = Date.now();
    const entryTime = getNextEntryTime(now);
    const alertTime = entryTime - ALERT_OFFSET_MS;
    const entryKey = String(entryTime);

    // Only check in the short window around 60 seconds before entry.
    if (
      now < alertTime ||
      now >= alertTime + ALERT_WINDOW_MS
    ) {
      return;
    }

    if (lastHandledEntry === entryKey) return;

    const candles = await getClosedCandles();

    // Do not send if market-data retrieval took too long.
    const afterDataTime = Date.now();

    if (
      afterDataTime >= entryTime ||
      afterDataTime >= alertTime + 30 * 1000
    ) {
      lastHandledEntry = entryKey;
      console.log("Signal window expired; skipped.");
      return;
    }

    const signal = analyzeMarket(candles);

    // Mark this entry as handled even when no signal qualifies.
    if (!signal) {
      lastHandledEntry = entryKey;
      console.log(
        "No qualifying setup for entry:",
        formatYemenTime(entryTime)
      );
      return;
    }

    const direction = signal.direction === "BUY"
      ? "🟢 شراء ⬆️"
      : "🔴 بيع ⬇️";

    const message =
      "📊 إشارة تداول تجريبية\n\n" +
      "زوج العملة: EUR/USD\n" +
      "الاتجاه: " + direction + "\n" +
      "موعد الدخول المقترح: " +
      formatYemenTime(entryTime) + " بتوقيت اليمن\n" +
      "مدة الصفقة: 5 دقائق\n" +
      "موعد الانتهاء: " +
      formatYemenTime(entryTime + CANDLE_MS) +
      " بتوقيت اليمن\n\n" +
      "السعر عند آخر شمعة مغلقة: " +
      signal.close.toFixed(5) + "\n" +
      "RSI: " + signal.rsi.toFixed(1) + "\n" +
      "SMA 9: " + signal.sma9.toFixed(5) + "\n" +
      "SMA 21: " + signal.sma21.toFixed(5) + "\n\n" +
      "⚠️ إشارة آلية تجريبية وليست ضمانًا للربح. " +
      "تحقق من السعر على منصتك واختبرها بحساب تجريبي.";

    // Recheck immediately before sending.
    const beforeSend = Date.now();

    if (
      beforeSend >= entryTime ||
      beforeSend >= alertTime + 30 * 1000
    ) {
      lastHandledEntry = entryKey;
      console.log("Late signal blocked.");
      return;
    }

    await sendTelegramMessage(message);
    lastHandledEntry = entryKey;

    console.log(
      "Signal sent:",
      signal.direction,
      "Entry:",
      formatYemenTime(entryTime)
    );
  } catch (error) {
    console.error("Signal check failed:", error.message);
  } finally {
    busy = false;
  }
}

async function start() {
  console.log("Forex signal service started.");

  if (!TOKEN || !CHAT_ID || !API_KEY) {
    console.error("Missing required environment variables.");
    return;
  }

  await checkForSignal();
  setInterval(checkForSignal, POLL_MS);
}

start();
