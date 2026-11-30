import path from "node:path";
import Database from "better-sqlite3";
import { createApplication, prepareLocalStorage } from "./application";
import { initializeDatabase } from "./db";
import { LocalFileStore } from "./local-file-store";
import { loadOrCreateSessionSecret } from "./session-secret";
import { createSmtpRegistrationMailer } from "./registration-mailer";

async function main(): Promise<void> {
  const dataDirectory = path.resolve(process.env.CAMPS_DATA_DIR ?? ".data");
  const sessionSecret = await loadOrCreateSessionSecret(dataDirectory, process.env.CAMPS_SESSION_SECRET);
  await prepareLocalStorage(dataDirectory);
  const db = new Database(path.join(dataDirectory, "camps.sqlite"));
  initializeDatabase(db);
  const app = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(dataDirectory, "uploads")),
    sessionSecret,
    publicUrl: process.env.CAMPS_PUBLIC_URL,
    ...(process.env.CAMPS_TRUST_PROXY === "1" ? { trustProxy: 1 } : {}),
    registrationMailer: createSmtpRegistrationMailer(),
    production: process.env.NODE_ENV === "production"
  });

  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, () => console.log(`Fussball-Camp-Planer läuft auf http://localhost:${port}`));
}

void main().catch((error: unknown) => {
  console.error("Start fehlgeschlagen:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
