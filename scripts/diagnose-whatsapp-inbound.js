import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";

const AUTH_DIR = "auth-test";

function messageSummary(message) {
  const content = message.message || {};
  const kind = Object.keys(content)[0] || "no-message-content";
  const text = content.conversation || content.extendedTextMessage?.text || null;

  return {
    id: message.key?.id,
    remoteJid: message.key?.remoteJid,
    remoteJidAlt: message.key?.remoteJidAlt,
    fromMe: Boolean(message.key?.fromMe),
    kind,
    text,
  };
}

const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
const { version } = await fetchLatestBaileysVersion();
let activeSock = null;
let reconnectTimer = null;

console.log("\nWhatsApp inbound diagnostic");
console.log(`Using isolated credentials: ./${AUTH_DIR}`);
console.log("Do not delete the production ./auth directory for this test.\n");

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 1_000);
}

function connect() {
  const sock = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    keepAliveIntervalMs: 30_000,
    connectTimeoutMs: 60_000,
    getMessage: async () => undefined,
    browser: ["Choxa inbound diagnostic", "Chrome", "1.0"],
  });
  activeSock = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (sock !== activeSock) return;

    if (qr) {
      console.log("Scan this QR code from WhatsApp > Linked devices > Link a device:");
      qrcode.generate(qr, { small: true });
    }

    if (connection) {
      console.log(`[connection] ${connection}`);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || "unknown";
      console.log(`[connection] closed; status=${statusCode ?? "unknown"}; reason=${reason}`);
      activeSock = null;
      if (statusCode === DisconnectReason.loggedOut) {
        console.log("This diagnostic session was logged out. Remove auth-test and run it again to scan a new QR code.");
        return;
      }
      console.log("Restart requested; reconnecting diagnostic session in 1 second.");
      scheduleReconnect();
    }
  });

  sock.ev.on("messages.upsert", ({ type, messages }) => {
    console.log(`[messages.upsert] type=${type}; count=${messages.length}`);
    for (const message of messages) {
      console.log(JSON.stringify(messageSummary(message)));
    }
  });

  sock.ev.on("messages.update", (updates) => {
    console.log(`[messages.update] count=${updates.length}`);
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    console.log(`\nReceived ${signal}; closing diagnostic socket.`);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    activeSock?.end(new Error("diagnostic stopped"));
    process.exit(0);
  });
}

console.log("Waiting for a QR code or connection. After it opens, send a plain text message from a different number.");
connect();
