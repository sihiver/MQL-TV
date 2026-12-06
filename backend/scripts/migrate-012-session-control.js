import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sqlPath = path.join(__dirname, "../migrations/012_session_control.sql");

const { Client } = pg;

async function migrate() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  const sql = fs.readFileSync(sqlPath, "utf8");
  console.log("Menjalankan migrasi 012 (session control: token_version & revoked)...");
  await client.query(sql);

  console.log("✅ Migrasi 012 berhasil!");
  await client.end();
}

migrate().catch((err) => {
  console.error("❌ Gagal menjalankan migrasi 012:", err.message);
  process.exit(1);
});
