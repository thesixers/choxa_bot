import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";

import pino from "pino";
import qrcode from "qrcode-terminal";

const INITIAL_RETRY_DELAY = 5_000;
const MAX_RETRY_DELAY = 5 * 60 * 1000;
const VERSION_FETCH_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 60_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 30_000;
const HANDSHAKE_STALE_MS = 2 * 60 * 1000;
const DISCONNECTED_STALE_MS = 6 * 60 * 1000;
const INBOUND_STALE_MS = 10 * 60 * 1000;

let activeSock = null;
let isConnected = false;
let isLoggedOut = false;
let currentRetryDelay = INITIAL_RETRY_DELAY;
let reconnectTimer = null;
let watchdogTimer = null;
let connectStartedAt = 0;
let disconnectedSince = 0;
let cachedVersion = null;
let isConnecting = false;
let lastInboundAt = 0;

/**
 * Unwraps ephemeral/view-once wrappers and extracts plain text from a Baileys message.
 */
function extractMessageText(msg) {
  const inner =
    msg.message?.ephemeralMessage?.message ||
    msg.message?.viewOnceMessage?.message ||
    msg.message?.viewOnceMessageV2?.message ||
    msg.message;

  if (!inner) return null;

  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    null
  );
}

/**
 * Safely tears down listeners and closes a dead or replaced Baileys socket.
 */
function cleanupSocket(sock) {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners();
  } catch {}
  try {
    sock.end?.(undefined);
  } catch {}
  try {
    sock.ws?.close?.();
  } catch {}
}

/**
 * Fetches the WhatsApp Web version with a bounded timeout and cached fallback
 * so transient DNS/HTTP failures never hang or kill reconnects.
 */
async function resolveWaVersion() {
  try {
    const res = await Promise.race([
      fetchLatestWaWebVersion(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("WA Web version fetch timed out")), VERSION_FETCH_TIMEOUT_MS)
      ),
    ]);

    if (res?.error) {
      console.warn("Could not fetch live WhatsApp version:", res.error.message);
    }
    if (Array.isArray(res?.version) && res.version.length === 3) {
      cachedVersion = res.version;
      console.log(`WhatsApp Web version: ${res.version.join(".")} | Latest: ${res.isLatest}`);
      return res.version;
    }
  } catch (err) {
    console.warn("⚠️ WA Web version lookup failed:", err.message);
  }

  if (cachedVersion) {
    console.log(`ℹ️ Using cached WhatsApp Web version: ${cachedVersion.join(".")}`);
    return cachedVersion;
  }

  const fallback = await fetchLatestBaileysVersion();
  cachedVersion = fallback.version;
  return fallback.version;
}

/**
 * Schedules a single guarded reconnect attempt with exponential backoff.
 */
function scheduleReconnect(onMessage, onReconnect, delayOverride = null) {
  if (isLoggedOut) return;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const delay = delayOverride ?? currentRetryDelay;
  if (delayOverride === null) {
    currentRetryDelay = Math.min(currentRetryDelay * 2, MAX_RETRY_DELAY);
  }

  console.log(`⚠️ Scheduling WhatsApp reconnect in ${(delay / 1000).toFixed(1)}s...`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      await connectToWhatsApp(onMessage, onReconnect, currentRetryDelay);
    } catch (err) {
      console.error("❌ WhatsApp reconnect attempt failed:", err?.message || err);
      scheduleReconnect(onMessage, onReconnect);
    }
  }, delay);
}

/**
 * Periodically checks for half-open sockets or stalled handshakes/disconnects
 * and forces a clean recovery instead of leaving the bot silent for hours.
 */
function ensureWatchdog(onMessage, onReconnect) {
  if (watchdogTimer) return;

  watchdogTimer = setInterval(() => {
    if (isLoggedOut) return;

    // 1. Socket claims to be connected, but underlying WebSocket is closed/closing
    if (isConnected && activeSock) {
      const ws = activeSock.ws;
      if (ws && (ws.isClosed || ws.isClosing || ws.isOpen === false)) {
        console.warn("⚠️ Watchdog: WhatsApp WebSocket closed silently. Forcing reconnect...");
        isConnected = false;
        disconnectedSince = Date.now();
        cleanupSocket(activeSock);
        activeSock = null;
        scheduleReconnect(onMessage, onReconnect, INITIAL_RETRY_DELAY);
        return;
      }

      // A socket can remain nominally open while it no longer delivers events.
      // Rebuild it only after the session has received real inbound traffic.
      if (lastInboundAt && Date.now() - lastInboundAt > INBOUND_STALE_MS) {
        console.warn("⚠️ Watchdog: WhatsApp inbound events have gone stale. Forcing reconnect...");
        isConnected = false;
        disconnectedSince = Date.now();
        const staleSock = activeSock;
        activeSock = null;
        cleanupSocket(staleSock);
        scheduleReconnect(onMessage, onReconnect, INITIAL_RETRY_DELAY);
      }
      return;
    }

    // 2. Handshake hung before reaching "open" or "close"
    if (!isConnected && !isConnecting && connectStartedAt > 0) {
      if (Date.now() - connectStartedAt > HANDSHAKE_STALE_MS) {
        console.warn("⚠️ Watchdog: WhatsApp handshake stalled. Resetting socket...");
        connectStartedAt = 0;
        disconnectedSince = disconnectedSince || Date.now();
        cleanupSocket(activeSock);
        activeSock = null;
        scheduleReconnect(onMessage, onReconnect, INITIAL_RETRY_DELAY);
      }
      return;
    }

    // 3. Disconnected for too long or missing any pending reconnect timer
    if (!isConnected && !isConnecting && !reconnectTimer) {
      console.warn("⚠️ Watchdog: WhatsApp disconnected with no pending reconnect. Recovering...");
      currentRetryDelay = INITIAL_RETRY_DELAY;
      scheduleReconnect(onMessage, onReconnect, INITIAL_RETRY_DELAY);
      return;
    }

    if (
      !isConnected &&
      !isConnecting &&
      disconnectedSince > 0 &&
      Date.now() - disconnectedSince > DISCONNECTED_STALE_MS
    ) {
      console.warn("⚠️ Watchdog: WhatsApp disconnected over 6 minutes. Forcing immediate retry...");
      disconnectedSince = Date.now();
      currentRetryDelay = INITIAL_RETRY_DELAY;
      cleanupSocket(activeSock);
      activeSock = null;
      scheduleReconnect(onMessage, onReconnect, 1000);
    }
  }, WATCHDOG_INTERVAL_MS);
}

export async function connectToWhatsApp(onMessage, onReconnect, retryDelay = INITIAL_RETRY_DELAY) {
  if (isConnecting) return activeSock;
  isConnecting = true;

  try {
    isLoggedOut = false;
    isConnected = false;
    connectStartedAt = Date.now();
    currentRetryDelay = retryDelay;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (activeSock) {
      cleanupSocket(activeSock);
      activeSock = null;
    }

    ensureWatchdog(onMessage, onReconnect);

    const { state, saveCreds } = await useMultiFileAuthState("auth");
    const version = await resolveWaVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: "silent" }),
      auth: state,
      printQRInTerminal: true,
      syncFullHistory: false, // Memory Optimization: Do not download old chats
      markOnlineOnConnect: false, // Memory Optimization: Do not aggressively broadcast presence
      generateHighQualityLinkPreview: false,
      keepAliveIntervalMs: KEEPALIVE_INTERVAL_MS,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,

      getMessage: async () => {
        // Memory Optimization: Prevents Baileys from locally caching messages for replies
        return { conversation: "hello" };
      },
      browser: ["Chrome", "Windows", "10.0"],
    });

    activeSock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
      // Ignore stale events from a socket that was already replaced
      if (sock !== activeSock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrcode.generate(qr, { small: true });
      }

      if (connection === "close") {
        isConnected = false;
        connectStartedAt = 0;
        if (!disconnectedSince) disconnectedSince = Date.now();

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || "Unknown Error";
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        cleanupSocket(sock);
        activeSock = null;

        if (shouldReconnect) {
          console.log(`⚠️ Connection closed (Code: ${statusCode}, Reason: ${reason}).`);
          if (statusCode === DisconnectReason.restartRequired) {
            currentRetryDelay = INITIAL_RETRY_DELAY;
            scheduleReconnect(onMessage, onReconnect, 1000);
          } else {
            scheduleReconnect(onMessage, onReconnect);
          }
        } else {
          isLoggedOut = true;
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          if (watchdogTimer) {
            clearInterval(watchdogTimer);
            watchdogTimer = null;
          }
          console.log("❌ WhatsApp logged out. Please delete 'auth' folder and restart to scan QR.");
        }
      }

      if (connection === "open") {
        isConnected = true;
        isLoggedOut = false;
        currentRetryDelay = INITIAL_RETRY_DELAY;
        connectStartedAt = 0;
        disconnectedSince = 0;
        lastInboundAt = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }

        console.log("WhatsApp Connected ✔");
        // Notify caller that this socket is live (covers initial connect too)
        if (onReconnect) onReconnect(sock);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type && type !== "notify") return;
      if (!messages?.length) return;

      for (const msg of messages) {
        try {
          // Ignore messages sent by the bot itself
          if (!msg?.key || msg.key.fromMe) continue;

          const jid = msg.key.remoteJid;
          if (!jid) continue;

          // Reject groups, broadcasts, newsletters, status
          if (
            jid.endsWith("@g.us") ||
            jid.endsWith("@broadcast") ||
            jid.endsWith("@newsletter") ||
            jid === "status@broadcast"
          ) {
            continue;
          }

          // Only accept direct DMs — PN (@s.whatsapp.net) or LID (@lid)
          if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) continue;

          if (!msg.message) continue;

          const text = extractMessageText(msg);
          if (!text) continue;

          lastInboundAt = Date.now();

          // from  = the JID we reply to (could be LID or PN — use as-is)
          // pnJid = the phone-number JID for DB phone extraction
          //         if primary JID is LID, remoteJidAlt should be the PN JID
          const from = jid;
          const pnJid = jid.endsWith("@s.whatsapp.net")
            ? jid
            : msg.key.remoteJidAlt || jid; // fall back to LID if no alt available

          const pushName = msg.pushName || null; // WhatsApp display name

          await onMessage(sock, from, pnJid, text, pushName);
        } catch (err) {
          console.error("⚠️ Failed to process incoming WhatsApp message:", err?.message || err);
        }
      }
    });

    return sock;
  } catch (err) {
    isConnected = false;
    connectStartedAt = 0;
    if (!disconnectedSince) disconnectedSince = Date.now();
    cleanupSocket(activeSock);
    activeSock = null;
    console.error("❌ Failed to initialize WhatsApp socket:", err?.message || err);
    scheduleReconnect(onMessage, onReconnect);
    return null;
  } finally {
    isConnecting = false;
  }
}
