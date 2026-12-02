import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Database Setup ──────────────────────────────────────────────────────────
const setupDB = async (db) => {
  if (!db) {
    throw new Error("Database pool is required for setupDB(db)");
  }

  const schemaPath = path.join(__dirname, "schema.sql");
  const sql = fs.readFileSync(schemaPath, "utf8");
  await db.query(sql);
  console.log("✅ Database Setup Complete!");
};

// Allow running directly via CLI: node --env-file=.env db/setupDB.js
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const pool = new pg.Pool({
    host: process.env.PGHOST,
    user: process.env.PGUSER,
    database: process.env.PGDATABASE,
    password: process.env.PGPASSWORD,
    port: process.env.PGPORT,
  });

  try {
    await setupDB(pool);
  } catch (err) {
    console.error("❌ Database Setup Failed:", err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

export default setupDB;