import { cp, lstat, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";

const BACKUP_RETENTION_DAYS = 28;

/**
 * Erstellt ein konsistentes Backup über VACUUM INTO:
 * 1. SQLite-Datenbank in camps-backup-<timestamp>.sqlite sichern
 * 2. Uploads-Ordner als camps-uploads-<timestamp> kopieren
 * 3. Backups älter als BACKUP_RETENTION_DAYS aufräumen
 *
 * Gibt den Pfad zum Datenbank-Backup zurück.
 */
export async function createBackup(dataDirectory: string, database: Database.Database): Promise<{
  databasePath: string;
  uploadsPath: string;
  removedFiles: number;
}> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const backupDirectory = path.join(dataDirectory, "backups");
  await mkdir(backupDirectory, { recursive: true });

  const databasePath = path.join(backupDirectory, `camps-backup-${timestamp}.sqlite`);
  // VACUUM INTO erzeugt eine konsistente Snapshot-Kopie ohne die Datenbank zu sperren.
  database.exec(`VACUUM INTO '${databasePath.replace(/'/g, "''")}'`);

  const uploadsSource = path.join(dataDirectory, "uploads");
  const uploadsPath = path.join(backupDirectory, `camps-uploads-${timestamp}`);
  try {
    await stat(uploadsSource);
    await cp(uploadsSource, uploadsPath, { recursive: true });
  } catch {
    // Keine Uploads vorhanden oder nicht lesbar – Datenbank-Backup ist trotzdem gültig.
  }

  let removedFiles = 0;
  const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const entry of await readdir(backupDirectory)) {
    const fullPath = path.join(backupDirectory, entry);
    const info = await lstat(fullPath);
    if (info.mtimeMs < cutoff) {
      await rm(fullPath, { recursive: true, force: true });
      removedFiles += 1;
    }
  }

  return { databasePath, uploadsPath, removedFiles };
}
