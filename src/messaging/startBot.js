import { handleMessage } from "./handleMessage.js";
import { initMessaging, updateWhatsAppSocket } from "./messaging.js";
import { startTelegramBot } from "./telegram-connect.js";
import { connectToWhatsApp } from "./whatsapp-connect.js";

let globalSock = null;
let telegramBot = null;

async function startBot(db) {
  const enableTelegram = process.env.ENABLE_TELEGRAM !== "false";
  const enableWhatsApp = process.env.ENABLE_WHATSAPP === "true";

  console.log(`\n🚀 Bot startup config:`);
  console.log(`   📱 WhatsApp : ${enableWhatsApp ? "✅ enabled" : "❌ disabled"}`);
  console.log(`   ✈️  Telegram : ${enableTelegram ? "✅ enabled" : "❌ disabled"}\n`);

  if (enableTelegram) {
    // startTelegramBot is non-blocking — it retries forever in the background.
    // updateTelegramBot() is called automatically once the bot connects.
    startTelegramBot(
      db,
      (platform, remoteId, phone, text, pushName) =>
        handleMessage(platform, remoteId, phone, text, pushName, db)
    );
  }

  if (enableWhatsApp) {
    globalSock = await connectToWhatsApp(
      (sock, from, pnJid, text, pushName) =>
        handleMessage("whatsapp", from, pnJid, text, pushName, db),
      (newSock) => {
        globalSock = newSock;
        updateWhatsAppSocket(newSock);
        console.log("🔄 globalSock updated to live WhatsApp socket");
      },
    );
  }

  // Initialize the central messaging router with whatever connected
  initMessaging(db, globalSock || null, telegramBot);
  console.log("✅ Messaging router initialized. Telegram:", telegramBot ? "connected" : "disabled", "| WhatsApp:", globalSock ? "connected" : "disabled");
}

export default startBot