import vibe, { cors } from "vibe-gx";
import { initMessaging } from "./src/messaging/messaging.js";
import pg from "pg";
import { processPendingQueue } from "./src/mikrotik/provisioningQueue.js";
import { startScheduler } from "./src/mikrotik/scheduler.js";
import config from "./src/config.js";
import setupDB from "./db/setupDB.js";
import startBot from "./src/messaging/startBot.js";
import { flutter_webhook } from "./controllers/main.js";

// Prevent third-party library errors (e.g. mikronode-ng socket callbacks) from crashing the server
process.on("uncaughtException", (err) => {
  console.error("⚠️  Uncaught Exception (non-fatal):", err.message);
});
process.on("unhandledRejection", (reason) => {
  console.error("⚠️  Unhandled Promise Rejection (non-fatal):", reason);
});

const app = vibe(config.vibe);

// Enable CORS for all origins (we strictly filter by origin header in production inside POST handlers)
app.plugin(cors({
  origin: "*",
  allowedHeaders: ["Content-Type", "Origin", "Accept"]
}));

const db = new pg.Pool({
  host: process.env.PGHOST,
  user: process.env.PGUSER,
  database: process.env.PGDATABASE,
  password: process.env.PGPASSWORD,
  port: process.env.PGPORT,
});

app.decorate("db", db);
app.decorateRequest("db", db);

app.get("/", () => `Welcome to ${config.ispName}`);

// Flutterwave Webhook
app.post("/webhook/flutterwave", flutter_webhook);

app.listen(process.env.PORT || 3001, async () => {
  // 1. Ensure DB tables exist before running anything else
  await setupDB(db);

  // 2. Pre-initialize the messaging router with db pool immediately
  // to avoid "DB pool not initialized" if schedulers run before bots connect
  initMessaging(db, null, null);

  // 3. Start bots in background
  startBot(db).catch(err => console.error("❌ Error starting bots:", err));

  // Expiry alerts + MikroTik cleanup + retry jobs
  startScheduler(db);
});
