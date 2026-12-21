import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm"
};

export class InvalidStoredFileError extends Error {}

export class LocalFileStore {
  constructor(private readonly root: string) {}

  async saveImage(buffer: Buffer, mimeType: string): Promise<string> {
    const extension = MIME_EXTENSIONS[mimeType];
    if (!extension || !hasImageSignature(buffer, mimeType)) {
      throw new Error("Erlaubt sind JPEG-, PNG- und GIF-Bilder mit passender Dateiinhalts-Signatur.");
    }
    return this.save(buffer, extension);
  }

  async saveDocument(buffer: Buffer, mimeType: string): Promise<string> {
    const extension = MIME_EXTENSIONS[mimeType];
    if (!extension || !(mimeType === "application/pdf" ? hasPdfSignature(buffer) : hasImageSignature(buffer, mimeType))) {
      throw new Error("Erlaubt sind PDF-, JPEG-, PNG- und GIF-Dateien mit passendem Dateiinhaltsformat.");
    }
    return this.save(buffer, extension);
  }

  async savePdfDocument(buffer: Buffer): Promise<string> {
    if (!hasPdfSignature(buffer)) {
      throw new Error("Erlaubt sind ausschließlich PDF-Dateien mit passender Dateiinhalts-Signatur.");
    }
    return this.save(buffer, MIME_EXTENSIONS["application/pdf"]);
  }

  async saveBeamerAd(buffer: Buffer, mimeType: string): Promise<string> {
    const extension = MIME_EXTENSIONS[mimeType];
    if (!extension || !hasBeamerAdSignature(buffer, mimeType)) {
      throw new InvalidStoredFileError("Das Werbemedium passt nicht zum ausgewählten Dateiformat.");
    }
    return this.save(buffer, extension);
  }

  private async save(buffer: Buffer, extension: string): Promise<string> {
    await mkdir(this.root, { recursive: true });
    const id = `${randomUUID()}${extension}`;
    await writeFile(this.pathFor(id), buffer, { flag: "wx", mode: 0o600 });
    return id;
  }

  async read(id: string): Promise<Buffer> {
    return readFile(this.pathFor(id));
  }

  async remove(id: string): Promise<void> {
    try {
      await unlink(this.pathFor(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private pathFor(id: string): string {
    if (!/^[0-9a-f-]{36}\.(pdf|jpg|png|gif|webp|mp4|webm)$/.test(id)) {
      throw new Error("Ungültige Datei-ID.");
    }
    const filePath = path.resolve(this.root, id);
    if (path.dirname(filePath) !== path.resolve(this.root)) {
      throw new Error("Ungültiger Dateipfad.");
    }
    return filePath;
  }
}

function hasPdfSignature(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-";
}

function hasImageSignature(buffer: Buffer, mimeType: string): boolean {
  if (mimeType === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === "image/png") {
    return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (mimeType === "image/gif") {
    const signature = buffer.subarray(0, 6).toString("ascii");
    return signature === "GIF87a" || signature === "GIF89a";
  }
  if (mimeType === "image/webp") {
    return buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP";
  }
  return false;
}

function hasBeamerAdSignature(buffer: Buffer, mimeType: string): boolean {
  if (mimeType.startsWith("image/")) return hasImageSignature(buffer, mimeType);
  if (mimeType === "video/mp4") {
    return buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
  }
  return mimeType === "video/webm" && buffer.length >= 4 &&
    buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
}
