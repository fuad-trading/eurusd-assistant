
const https = require("https");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

function sendTelegramMessage(text) {
  return new Promise((resolve, reject) => {
    if (!TOKEN || !CHAT_ID) {
      return reject(new Error("Missing Telegram environment variables"));
    }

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
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const result = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300 && result.ok) {
            resolve(result);
          } else {
            reject(new Error("Telegram API request failed"));
          }
        } catch {
          reject(new Error("Invalid Telegram API response"));
        }
      });
    });

    req.on("error", reject);
    req.end(body);
  });
}

async function start() {
  console.log("Telegram bot service started.");

  try {
    await sendTelegramMessage(
      "✅ تم تشغيل خدمة مساعد التداول بنجاح.\n" +
      "هذه رسالة اختبار فقط؛ لم يتم تفعيل إشارات السوق بعد."
    );
    console.log("Test message sent.");
  } catch (error) {
    console.error("Telegram test message failed:", error.message);
    process.exitCode = 1;
  }
}

start();
