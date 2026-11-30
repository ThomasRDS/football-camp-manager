import bcrypt from "bcryptjs";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { initializeDatabase } from "./db";

async function main(): Promise<void> {
  const username = process.env.CAMPS_BOOTSTRAP_ADMIN_USERNAME?.trim();
  const password = process.env.CAMPS_BOOTSTRAP_ADMIN_PASSWORD;
  if (!username || !password) {
    throw new Error("CAMPS_BOOTSTRAP_ADMIN_USERNAME und CAMPS_BOOTSTRAP_ADMIN_PASSWORD müssen einmalig gesetzt werden.");
  }
  if (username.length > 80 || password.length < 12 || password.length > 200) {
    throw new Error("Der Benutzername darf höchstens 80 Zeichen und das Passwort muss 12 bis 200 Zeichen lang sein.");
  }
  const dataDirectory = path.resolve(process.env.CAMPS_DATA_DIR ?? ".data");
  await mkdir(dataDirectory, { recursive: true });
  const db = new Database(path.join(dataDirectory, "camps.sqlite"));
  initializeDatabase(db);
  const count = (db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get() as { count: number }).count;
  if (count > 0) {
    throw new Error("Es existiert bereits ein Administrator. Das Bootstrap-Konto wird nur einmal angelegt.");
  }
  const hash = await bcrypt.hash(password, 12);
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, 'admin')")
    .run(randomUUID(), username, hash);
  console.log(`Administrator '${username}' wurde angelegt.`);
  db.close();
}

void main().catch((error: unknown) => {
  console.error("Administrator-Bootstrap fehlgeschlagen:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
