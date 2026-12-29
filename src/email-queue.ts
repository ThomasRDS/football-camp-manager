import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { RegistrationMailer } from "./registration-mailer";

export interface QueuedEmail {
  id: string;
  recipient: string;
  subject: string;
  body: string;
  html: string;
  inlineLogo: Buffer | null;
  inlineLogoContentType: string | null;
}

export interface QueueEmailInput {
  kind: string;
  recipient: string;
  subject: string;
  body: string;
  html?: string;
  inlineLogo?: Buffer;
  inlineLogoContentType?: string;
  attachments?: { filename: string; content: Buffer; contentType: string; cid: string }[];
}

const MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [5, 15, 60, 240, 1440];

export function enqueueEmail(db: Database.Database, input: QueueEmailInput): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO email_queue
    (id, kind, recipient, subject, body, html_body, inline_logo, inline_logo_content_type,
     attachments_json, status, next_retry_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(id, input.kind, input.recipient, input.subject, input.body, input.html ?? "",
      input.inlineLogo ?? null, input.inlineLogoContentType ?? null,
      JSON.stringify(input.attachments ?? []), now, now, now);
  return id;
}

function retryAt(attempts: number): string {
  const minutes = RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length - 1)];
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

export async function processEmailQueue(
  db: Database.Database,
  mailer: RegistrationMailer | undefined,
  options: { limit?: number } = {}
): Promise<{ sent: number; failed: number }> {
  if (!mailer) return { sent: 0, failed: 0 };
  const limit = options.limit ?? 20;
  const rows = db.prepare(`SELECT id, recipient, subject, body, html_body,
      inline_logo, inline_logo_content_type, attachments_json, attempts
    FROM email_queue WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
    ORDER BY created_at LIMIT ?`).all(new Date().toISOString(), limit) as {
      id: string; recipient: string; subject: string; body: string; html_body: string;
      inline_logo: Buffer | null; inline_logo_content_type: string | null;
      attachments_json: string; attempts: number;
    }[];
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const claimed = db.prepare(`UPDATE email_queue SET attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'`).run(row.id);
    if (!claimed.changes) continue;
    try {
      const attachments = JSON.parse(row.attachments_json) as {
        filename: string; content: string; contentType: string; cid: string;
      }[];
      const attachmentList = [
        ...attachments.map((attachment) => ({
          filename: attachment.filename,
          content: Buffer.from(attachment.content, "base64"),
          contentType: attachment.contentType,
          cid: attachment.cid
        })),
        ...(row.inline_logo && row.inline_logo_content_type ? [{
          filename: "camp-logo",
          content: row.inline_logo,
          contentType: row.inline_logo_content_type,
          cid: "camp-logo"
        }] : [])
      ];
      await mailer.send({
        to: row.recipient,
        subject: row.subject,
        text: row.body,
        ...(row.html_body ? { html: row.html_body } : {}),
        ...(attachmentList.length ? { attachments: attachmentList } : {})
      });
      db.prepare(`UPDATE email_queue SET status = 'sent', sent_at = CURRENT_TIMESTAMP,
        last_error = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(row.id);
      sent += 1;
    } catch (error) {
      const attempts = row.attempts + 1;
      const detail = error instanceof Error ? error.message.slice(0, 500) : "Unbekannter SMTP-Fehler.";
      if (attempts >= MAX_ATTEMPTS) {
        db.prepare(`UPDATE email_queue SET status = 'failed', last_error = ?,
          updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(detail, row.id);
      } else {
        db.prepare(`UPDATE email_queue SET status = 'pending', next_retry_at = ?, last_error = ?,
          updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(retryAt(attempts), detail, row.id);
      }
      failed += 1;
    }
  }
  return { sent, failed };
}

export function startEmailQueueWorker(
  db: Database.Database,
  mailer: RegistrationMailer | undefined,
  intervalMs = 30_000
): () => void {
  if (!mailer) return () => undefined;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await processEmailQueue(db, mailer);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  return () => window.clearInterval(timer);
}
