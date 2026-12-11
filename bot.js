const https = require("https");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

function getJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let body = "";

      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        try {
          const data = JSON.parse(body);

          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error("HTTP " + res.statusCode));
            return;
          }

          resolve(data);
        } catch {
          reject(new Error("Invalid server response"));
        }
      });
    }).on("error", reject);
  });
}

function sendTelegramMessage(text) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      chat_id: CHAT_ID,
      text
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

          if (res.statusCode >= 200 &&
              res.statusCode < 300 &&
              result.ok) {
            resolve(result);
          } else {
            reject(new Error("Telegram send failed"));
          }
        } catch {
          reject(new Error("Invalid Telegram response"));
        }
      });
    });

    req.on("error", reject);
    req.end(body);
  });
}

async function checkMarket() {
  if (!API_KEY) {
    throw new Error("Missing TWELVE_DATA_API_KEY");
  }

  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

  url.searchParams.set("symbol", "EUR/USD");
  url.searchParams.set("interval", "5min");
  url.searchParams.set("outputsize", "5");
  url.searchParams.set("apikey", API_KEY);

  const data = await getJson(url);

  if (data.status === "error" ||
      !Array.isArray(data.values) ||
      data.values.length === 0) {
    throw new Error(
      data.message || "No market candles received"
    );
  }

  const candle = data.values[0];

  if (!candle.close || !candle.datetime) {
    throw new Error("Market data is incomplete");
  }

  return candle;
}

async function start() {
  console.log("Forex assistant started.");

  if (!TOKEN || !CHAT_ID) {
    console.error("Missing Telegram environment variables.");
    return;
  }

  try {
    const candle = await checkMarket();

    console.log("EUR/USD market data received.");
    console.log("Candle time:", candle.datetime);
    console.log("Close:", candle.close);

    await sendTelegramMessage(
      "✅ تم الاتصال بمصدر بيانات السوق.\n\n" +
      "الزوج: EUR/USD\n" +
      "إغلاق آخر شمعة مستلمة: " + candle.close + "\n" +
      "وقت الشمعة: " + candle.datetime + "\n\n" +
      "هذه رسالة اختبار للأسعار وليست إشارة تداول."
    );

    console.log("Market data test sent to Telegram.");
  } catch (error) {
    console.error("Market data check failed:", error.message);
  }

  // إعادة فحص الأسعار كل 15 دقيقة أثناء الاختبار.
  setInterval(async () => {
    try {
      const candle = await checkMarket();
      console.log(
        "EUR/USD | " + candle.datetime +
        " | Close: " + candle.close
      );
    } catch (error) {
      console.error("Market refresh failed:", error.message);
    }
  }, 15 * 60 * 1000);
}

start();
