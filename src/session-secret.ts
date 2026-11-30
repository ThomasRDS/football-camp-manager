import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const SECRET_FILE = "session-secret";
const MIN_SECRET_LENGTH = 32;

export async function loadOrCreateSessionSecret(dataDirectory: string, configuredSecret?: string): Promise<string> {
  if (configuredSecret !== undefined) {
    if (configuredSecret.length < MIN_SECRET_LENGTH) {
      throw new Error("CAMPS_SESSION_SECRET muss mindestens 32 Zeichen enthalten.");
    }
    return configuredSecret;
  }

  await mkdir(dataDirectory, { recursive: true });
  const secretPath = path.join(dataDirectory, SECRET_FILE);
  try {
    const stored = await readFile(secretPath, "utf8");
    if (stored.length < MIN_SECRET_LENGTH) {
      throw new Error(`Das lokale Sitzungsschlüssel-File ${secretPath} ist ungültig. Bitte sichere es und erzeuge es neu.`);
    }
    return stored;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const generated = randomBytes(48).toString("base64url");
  try {
    await writeFile(secretPath, generated, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return generated;
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    const stored = await readFile(secretPath, "utf8");
    if (stored.length < MIN_SECRET_LENGTH) {
      throw new Error(`Das lokale Sitzungsschlüssel-File ${secretPath} ist ungültig.`);
    }
    return stored;
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}
