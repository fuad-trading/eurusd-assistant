
const https = require("https");

// بيانات الاتصال من متغيرات Railway
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

// الأزواج الرئيسية السبعة
const PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "USD/CHF",
  "AUD/USD",
  "USD/CAD",
  "NZD/USD"
];

// إعدادات الفحص
const INTERVAL = "5min";
const CANDLE_MS = 5 * 60 * 1000;
const SCAN_INTERVAL_MS = 15 * 60 * 1000;
const POLL_MS = 5000;
const ALERT_OFFSET_MS = 60 * 1000;
const ALERT_WINDOW_MS = 20 * 1000;
const MAX_CANDLE_AGE_MS = 10 * 60 * 1000;

// منع تكرار الفحص لنفس موعد الدخول
let lastHandledEntry = null;
let busy = false;

// طلب بيانات بصيغة JSON
function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      let body = "";

      res.on("data", chunk => {
        body += chunk;
      });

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

// إرسال رسالة إلى Telegram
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

      res.on("data", chunk => {
        response += chunk;
      });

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
            reject(new Error(
              result.description || "Telegram send failed"
            ));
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

// تحويل وقت الشمعة من UTC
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

// عرض المواعيد بتوقيت Pocket Option المحدد UTC+2
function formatPocketOptionTime(timestamp) {
  const date = new Date(timestamp + 2 * 60 * 60 * 1000);

  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const year = date.getUTCFullYear();
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");

  return `${day}/${month}/${year}, ${hour}:${minute}`;
}

// تنسيق السعر حسب الزوج
function formatPrice(pair, price) {
  return price.toFixed(pair.includes("JPY") ? 3 : 5);
}

// موعد الدخول التالي عند حد شمعة خمس دقائق
function getNextEntryTime(now) {
  return (Math.floor(now / CANDLE_MS) + 1) * CANDLE_MS;
}

// فحص كل 15 دقيقة لتقليل استهلاك البيانات
function isScheduledEntry(entryTime) {
  return entryTime % SCAN_INTERVAL_MS === 0;
}

// جلب بيانات الأزواج السبعة
async function getAllPairsData() {
  if (!API_KEY) {
    throw new Error("Missing TWELVE_DATA_API_KEY");
  }

  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

  url.searchParams.set("symbol", PAIRS.join(","));
  url.searchParams.set("interval", INTERVAL);
  url.searchParams.set("outputsize", "80");
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("apikey", API_KEY);

  const data = await getJson(url);

  if (data.status === "error") {
    throw new Error(data.message || "Market API error");
  }

  return data;
}

// استخراج بيانات زوج من استجابة Twelve Data
function getPairSeries(data, pair) {
  if (Array.isArray(data.values)) {
    if (PAIRS.length === 1) return data;
  }

  const candidates = [
    pair,
    pair.replace("/", ""),
    pair.replace("/", "_")
  ];

  for (const key of candidates) {
    const item = data[key];

    if (item && Array.isArray(item.values)) {
      return item;
    }
  }

  for (const [key, item] of Object.entries(data)) {
    const normalizedKey = key.replace(/\s/g, "").toUpperCase();

    if (
      normalizedKey === pair.toUpperCase() &&
      item &&
      Array.isArray(item.values)
    ) {
      return item;
    }
  }

  return null;
}

// التحقق من الشموع المغلقة وحداثة البيانات
function getClosedCandles(series) {
  if (!series || !Array.isArray(series.values)) {
    throw new Error("No candle data for pair");
  }

  if (series.status === "error") {
    throw new Error(series.message || "Pair data error");
  }

  const now = Date.now();

  const candles = series.values.map(item => ({
    time: parseUtcTime(item.datetime),
    open: Number(item.open),
    high: Number(item.high),
    low: Number(item.low),
    close: Number(item.close)
  }));

  const closed = candles
    .filter(c =>
      c.time + CANDLE_MS <= now &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.open > 0 &&
      c.close > 0 &&
      c.high >= c.low &&
      c.high >= Math.max(c.open, c.close) &&
      c.low <= Math.min(c.open, c.close)
    )
    .sort((a, b) => a.time - b.time);

  if (closed.length < 30) {
    throw new Error("Not enough valid closed candles");
  }

  const latest = closed[closed.length - 1];
  const candleCloseTime = latest.time + CANDLE_MS;

  if (candleCloseTime > now) {
    throw new Error("Unclosed candle");
  }

  if (now - candleCloseTime > MAX_CANDLE_AGE_MS) {
    throw new Error("Stale market data");
  }

  return closed;
}

// حساب المتوسط الحسابي
function average(values) {
  return values.reduce((sum, value) => sum + value, 0)
    / values.length;
}

// حساب RSI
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

// تحليل اتجاه السوق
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
    close: latest.close,
    rsi,
    sma9,
    sma21
  };
}

// إعداد رسالة الإشارة بتوقيت Pocket Option UTC+2
function buildSignalMessage(pair, signal, entryTime) {
  const direction = signal.direction === "BUY"
    ? "🟢 شراء ⬆️"
    : "🔴 بيع ⬇️";

  return (
    "📊 إشارة تداول تجريبية\n\n" +
    "زوج العملة: " + pair + "\n" +
    "الاتجاه: " + direction + "\n" +
    "موعد الدخول المقترح: " +
    formatPocketOptionTime(entryTime) +
    " بتوقيت Pocket Option (UTC+2)\n" +
    "مدة الصفقة: 5 دقائق\n" +
    "موعد الانتهاء: " +
    formatPocketOptionTime(entryTime + CANDLE_MS) +
    " بتوقيت Pocket Option (UTC+2)\n\n" +
    "السعر عند آخر شمعة مغلقة: " +
    formatPrice(pair, signal.close) + "\n" +
    "RSI: " + signal.rsi.toFixed(1) + "\n" +
    "SMA 9: " + formatPrice(pair, signal.sma9) + "\n" +
    "SMA 21: " + formatPrice(pair, signal.sma21) + "\n\n" +
    "⚠️ إشارة آلية تجريبية وليست ضمانًا للربح. " +
    "تحقق من السعر على منصتك واختبرها بحساب تجريبي."
  );
}

// فحص فرص الدخول
async function checkForSignal() {
  if (busy) return;

  busy = true;

  try {
    const now = Date.now();
    const entryTime = getNextEntryTime(now);
    const alertTime = entryTime - ALERT_OFFSET_MS;
    const entryKey = String(entryTime);

    // لا نعمل إلا في نافذة الإرسال قبل الدخول
    if (
      now < alertTime ||
      now >= alertTime + ALERT_WINDOW_MS
    ) {
      return;
    }

    // الفحص المجدول كل 15 دقيقة
    if (!isScheduledEntry(entryTime)) {
      return;
    }

    if (lastHandledEntry === entryKey) return;

    // منع تكرار طلب البيانات للموعد نفسه
    lastHandledEntry = entryKey;

    const data = await getAllPairsData();

    // منع الإشارات إذا انتهت نافذة الإرسال
    if (
      Date.now() >= entryTime ||
      Date.now() >= alertTime + ALERT_WINDOW_MS
    ) {
      console.log("Signal window expired; skipped.");
      return;
    }

    const signals = [];

    for (const pair of PAIRS) {
      try {
        const series = getPairSeries(data, pair);

        if (!series) {
          console.log("No data returned for:", pair);
          continue;
        }

        const candles = getClosedCandles(series);
        const signal = analyzeMarket(candles);

        if (!signal) {
          console.log(
            "No qualifying setup:",
            pair,
            "Entry:",
            formatPocketOptionTime(entryTime)
          );
          continue;
        }

        signals.push({ pair, signal });
      } catch (error) {
        console.error(
          "Pair analysis failed:",
          pair,
          error.message
        );
      }
    }

    if (signals.length === 0) {
      console.log(
        "No qualifying setups for entry:",
        formatPocketOptionTime(entryTime)
      );
      return;
    }

    // إرسال الإشارات المؤهلة فقط ما دام موعد الدخول لم يأتِ
    for (const item of signals) {
      if (
        Date.now() >= entryTime ||
        Date.now() >= alertTime + ALERT_WINDOW_MS
      ) {
        console.log(
          "Remaining signals skipped; entry window expired."
        );
        break;
      }

      const message = buildSignalMessage(
        item.pair,
        item.signal,
        entryTime
      );

      try {
        await sendTelegramMessage(message);

        console.log(
          "Signal sent:",
          item.pair,
          item.signal.direction,
          "Entry:",
          formatPocketOptionTime(entryTime)
        );
      } catch (error) {
        console.error(
          "Telegram send failed for:",
          item.pair,
          error.message
        );
      }
    }
  } catch (error) {
    console.error("Signal check failed:", error.message);
  } finally {
    busy = false;
  }
}

// تشغيل البوت
async function start() {
  console.log("Multi-pair forex signal service started.");
  console.log("Pairs:", PAIRS.join(", "));
  console.log("Scan schedule: every 15 minutes.");
  console.log("Display timezone: Pocket Option UTC+2.");
  console.log("Signal duration: 5 minutes.");

  if (!TOKEN || !CHAT_ID || !API_KEY) {
    console.error("Missing required environment variables.");
    return;
  }

  await checkForSignal();
  setInterval(checkForSignal, POLL_MS);
}

start();
