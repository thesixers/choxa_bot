import fs from "fs";

// ── Database Setup & Bot Start ──────────────────────────────────────────────
export default setupDB = async () => {
    try {
      const sql = fs.readFileSync("./db/schema.sql", "utf8");
      await db.query(sql);
      console.log("✅ Database Setup Complete!");
    } catch (err) {
      // Non-fatal — tables/types likely already exist from a previous run
      console.warn(
        "⚠️  DB setup warning (safe to ignore if tables already exist):",
        err.message,
      );
    }
  };