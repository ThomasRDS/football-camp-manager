import assert from "node:assert/strict";
import { test } from "node:test";
import { createSmtpRegistrationMailer } from "../src/registration-mailer";

test("SMTP mailer is disabled when no settings are provided", () => {
  assert.equal(createSmtpRegistrationMailer({}), undefined);
});

test("SMTP mailer rejects partial configuration and invalid ports", () => {
  assert.throws(
    () => createSmtpRegistrationMailer({ CAMPS_SMTP_HOST: "smtp.example.test" }),
    /müssen .* vollständig gesetzt sein/
  );
  assert.throws(
    () => createSmtpRegistrationMailer({
      CAMPS_SMTP_HOST: "smtp.example.test",
      CAMPS_SMTP_PORT: "not-a-port",
      CAMPS_SMTP_USER: "camp",
      CAMPS_SMTP_PASSWORD: "secret",
      CAMPS_SMTP_FROM: "camp@example.test"
    }),
    /CAMPS_SMTP_PORT/
  );
});

test("SMTP mailer is created when all settings are valid", () => {
  const mailer = createSmtpRegistrationMailer({
    CAMPS_SMTP_HOST: "smtp.example.test",
    CAMPS_SMTP_PORT: "587",
    CAMPS_SMTP_USER: "camp",
    CAMPS_SMTP_PASSWORD: "secret",
    CAMPS_SMTP_FROM: "camp@example.test"
  });
  assert.equal(typeof mailer?.send, "function");
});
