import nodemailer from "nodemailer";

export interface RegistrationEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: {
    filename: string;
    content: Buffer;
    contentType: string;
    cid: string;
  }[];
}

export interface RegistrationMailer {
  verify(): Promise<void>;
  send(message: RegistrationEmail): Promise<void>;
}

export function createSmtpRegistrationMailer(
  environment: NodeJS.ProcessEnv = process.env
): RegistrationMailer | undefined {
  const host = environment.CAMPS_SMTP_HOST?.trim();
  const portValue = environment.CAMPS_SMTP_PORT?.trim();
  const username = environment.CAMPS_SMTP_USER?.trim();
  const password = environment.CAMPS_SMTP_PASSWORD;
  const from = environment.CAMPS_SMTP_FROM?.trim();
  const configuredValues = [host, portValue, username, password, from];
  if (configuredValues.every((value) => !value)) return undefined;
  if (configuredValues.some((value) => !value)) {
    throw new Error("Für SMTP müssen CAMPS_SMTP_HOST, CAMPS_SMTP_PORT, CAMPS_SMTP_USER, CAMPS_SMTP_PASSWORD und CAMPS_SMTP_FROM vollständig gesetzt sein.");
  }
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CAMPS_SMTP_PORT muss eine gültige Portnummer sein.");
  }
  if (!from || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
    throw new Error("CAMPS_SMTP_FROM muss eine gültige Absender-E-Mail-Adresse sein.");
  }
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user: username, pass: password }
  });
  return {
    async verify() {
      await transport.verify();
    },
    async send(message) {
      await transport.sendMail({
        from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        ...(message.attachments ? { attachments: message.attachments.map((attachment) => ({
          filename: attachment.filename,
          content: attachment.content,
          contentType: attachment.contentType,
          cid: attachment.cid,
          contentDisposition: "inline"
        })) } : {})
      });
    }
  };
}
