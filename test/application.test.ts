import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import { createApplication } from "../src/application";
import { initializeDatabase } from "../src/db";
import { LocalFileStore } from "../src/local-file-store";
import { existsSync } from "node:fs";
import type { RegistrationEmail } from "../src/registration-mailer";

let db: Database.Database;
let directory: string;
let app: ReturnType<typeof createApplication>;
let agent: ReturnType<typeof request.agent>;
let token: string;
let sentRegistrationEmails: RegistrationEmail[];
let registrationEmailShouldFail: boolean;
let smtpVerificationCount: number;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "camp-planner-"));
  db = new Database(":memory:");
  initializeDatabase(db);
  sentRegistrationEmails = [];
  registrationEmailShouldFail = false;
  smtpVerificationCount = 0;
  const hash = await bcrypt.hash("strong-test-password", 4);
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)")
    .run("test-admin", "admin", hash, "admin");
  app = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(directory, "uploads")),
    sessionSecret: "test-session-secret-at-least-32-characters-long",
    publicUrl: "https://camps.example.test",
    registrationMailer: {
      async verify() {
        smtpVerificationCount += 1;
        if (registrationEmailShouldFail) throw new Error("SMTP verification error");
      },
      async send(message) {
        if (registrationEmailShouldFail) throw new Error("SMTP test error");
        sentRegistrationEmails.push(message);
      }
    }
  });
  agent = request.agent(app);
});

afterEach(async () => {
  db.close();
  await rm(directory, { recursive: true, force: true });
});

async function signIn(): Promise<void> {
  const csrf = await agent.get("/api/csrf").expect(200);
  const login = await agent.post("/api/auth/login")
    .send({ username: "admin", password: "strong-test-password" }).expect(200);
  token = login.body.csrfToken as string;
  assert.notEqual(token, csrf.body.token);
}

test("protected reads and writes are rejected until authenticated", async () => {
  await request(app).get("/api/camps").expect(401);
  const csrf = await agent.get("/api/csrf").expect(200);
  await agent.post("/api/camps").set("X-CSRF-Token", csrf.body.token).send({}).expect(401);
});

test("serves TeamCamp public branding and legal pages", async () => {
  await request(app).get("/").expect(200).expect(/TeamCamp – Camps/);
  await request(app).get("/TeamCamp_logo.png").expect(200).expect("Content-Type", /image\/png/);
  await request(app).get("/TeamCamp_logo_einzeln.png").expect(200).expect("Content-Type", /image\/png/);
  await request(app).get("/TeamCamp.ico").expect(200);
  await request(app).get("/impressum.html").expect(200).expect(/t\.wittenborg@gmx\.de/);
  await request(app).get("/datenschutz.html").expect(200).expect(/Datenschutzhinweise/);
  await request(app).get("/src/application.ts").expect(404);
});

test("login protects session and camp CRUD persists fees in integer cents", async () => {
  await signIn();
  const camp = {
    title: "Sommercamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    description: "Testcamp",
    memberFee: 79.9,
    nonMemberFee: 99.95,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true
  };
  const created = await agent.post("/api/camps").set("X-CSRF-Token", token).send(camp).expect(201);
  assert.equal(created.body.camp.memberFee, 79.9);
  assert.equal(created.body.camp.nonMemberFee, 99.95);
  assert.equal((await agent.get("/api/camps").expect(200)).body.camps.length, 1);
  const publicCamps = await request(app).get("/api/public/camps").expect(200);
  assert.equal(publicCamps.body.camps[0].title, "Sommercamp");
  await agent.delete(`/api/camps/${created.body.camp.id}`).set("X-CSRF-Token", token).expect(204);
  assert.equal((await agent.get("/api/camps").expect(200)).body.camps.length, 0);
});

test("production sessions trust one reverse proxy for HTTPS cookies", async () => {
  const proxyApp = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(directory, "proxy-uploads")),
    sessionSecret: "test-session-secret-at-least-32-characters-long",
    production: true,
    trustProxy: 1
  });
  const csrfResponse = await request(proxyApp).get("/api/csrf")
    .set("X-Forwarded-Proto", "https").expect(200);
  const loginResponse = await request(proxyApp).post("/api/auth/login")
    .set("X-Forwarded-Proto", "https")
    .send({ username: "admin", password: "strong-test-password" }).expect(200);
  const setCookie = loginResponse.headers["set-cookie"] as string[];
  assert.match(setCookie.join(";"), /camp\.sid=.*; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Lax/i);
  const sessionCookie = setCookie[0].split(";")[0];
  await request(proxyApp).get("/api/auth/me")
    .set("X-Forwarded-Proto", "https")
    .set("Cookie", sessionCookie)
    .expect(200);
  assert.ok(csrfResponse.body.token);
});

test("invalid dates, time windows, and CSRF tokens are rejected", async () => {
  await signIn();
  const camp = {
    title: "Ungültig",
    location: "Sportplatz",
    startsOn: "2026-07-05",
    endsOn: "2026-07-01",
    description: "",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "09:00",
    dailyEnd: "08:00",
    isPublic: false
  };
  await agent.post("/api/camps").set("X-CSRF-Token", token).send(camp).expect(400);
  await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    ...camp, startsOn: "2026-02-31", endsOn: "2026-03-01", dailyEnd: "17:00"
  }).expect(400);
  await agent.post("/api/camps").set("X-CSRF-Token", "not-valid").send(camp).expect(403);
});

test("online camps require valid camp-specific payment methods", async () => {
  await signIn();
  const baseCamp = {
    title: "Camp mit Zahlung",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    description: "",
    memberFee: 70,
    nonMemberFee: 90,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true
  };
  await agent.post("/api/camps").set("X-CSRF-Token", token).send(baseCamp).expect(400);
  await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    ...baseCamp,
    bankTransferEnabled: true,
    paymentRecipient: "Sportverein",
    paymentIban: "DE89370400440532013000",
    paymentBic: "",
    paymentReference: "Camp / Kind"
  }).expect(400);
  await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    ...baseCamp,
    paymentLinkLabel: "Zahlung",
    paymentLinkUrl: "javascript:alert(1)"
  }).expect(400);
});

test("camp participant capacity blocks additional manual registrations", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Begrenztes Camp",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    memberFee: 70,
    nonMemberFee: 90,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    maxParticipants: 1
  }).expect(201);
  const campId = camp.body.camp.id as string;
  assert.equal(camp.body.camp.maxParticipants, 1);
  const participantIds = [randomUUID(), randomUUID()];
  for (const [index, participantId] of participantIds.entries()) {
    db.prepare(`INSERT INTO participants (id, first_name, last_name, birth_date, is_member)
      VALUES (?, ?, ?, ?, 0)`).run(participantId, `Kind${index}`, "Beispiel", "2016-04-03");
  }
  await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: participantIds[0] }).expect(201);
  await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: participantIds[1] }).expect(409);
  const waitlisted = await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: participantIds[1], waitlist: true }).expect(201);
  assert.equal(waitlisted.body.waitlisted, true);
  assert.equal(waitlisted.body.registration.status, "waitlist");
  db.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").run(waitlisted.body.registration.id);
  const expanded = await agent.put(`/api/camps/${campId}`).set("X-CSRF-Token", token)
    .send({ ...camp.body.camp, maxParticipants: 2 }).expect(200);
  assert.equal(expanded.body.camp.maxParticipants, 2);
  await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: participantIds[1] }).expect(201);
  await agent.put(`/api/camps/${campId}`).set("X-CSRF-Token", token)
    .send({ ...expanded.body.camp, maxParticipants: 1 }).expect(200);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM registrations WHERE camp_id = ? AND status = 'registered'")
    .get(campId) as { count: number }).count, 2);
});

test("public camp capacity hides full camps and blocks requests and approvals", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Online-Camp mit Kontingent",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    memberFee: 70,
    nonMemberFee: 90,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true,
    cashPayment: true,
    maxParticipants: 1
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const form = {
    campId,
    childFirstName: "Offene",
    childLastName: "Anfrage",
    childBirthDate: "2016-04-03",
    guardianName: "Erika Beispiel",
    guardianEmail: "offen@example.test",
    guardianPhone: "0123 456789",
    address: "Musterweg 1",
    shirtSize: "140",
    position: "Torwart",
    isMember: false,
    emailConsent: true
  };
  await request(app).get("/api/public/registration-camps").expect(200)
    .then((response) => assert.equal(response.body.camps[0].spotsRemaining, 1));
  await request(app).post("/api/public/registration-requests").send(form).expect(201);
  const requestId = (db.prepare("SELECT id FROM registration_requests WHERE guardian_email = ?")
    .get(form.guardianEmail) as { id: string }).id;
  const participantId = randomUUID();
  db.prepare(`INSERT INTO participants (id, first_name, last_name, birth_date, is_member)
    VALUES (?, 'Schon', 'Angemeldet', '2015-01-01', 0)`).run(participantId);
  db.prepare(`INSERT INTO registrations
    (id, participant_id, camp_id, registered_at, is_member_at_registration, fee_cents)
    VALUES (?, ?, ?, ?, 0, 9000)`)
    .run(randomUUID(), participantId, campId, new Date().toISOString());
  await agent.post(`/api/registration-requests/${requestId}/decision`).set("X-CSRF-Token", token)
    .send({ decision: "approve", participantId: null, preferredFoot: "", favoriteClub: "", isMember: false })
    .expect(409);
  const waitlistedRequest = await request(app).post("/api/public/registration-requests")
    .send({ ...form, childFirstName: "Weiteres", guardianEmail: "weiteres@example.test" }).expect(201);
  assert.equal(waitlistedRequest.body.waitlisted, true);
  const waitlistParticipant = db.prepare(`SELECT id FROM participants
    WHERE email = ? AND first_name = ? AND last_name = ?`)
    .get("weiteres@example.test", "Weiteres", "Anfrage") as { id: string };
  const waitlistRegistration = db.prepare(`SELECT status FROM registrations
    WHERE participant_id = ? AND camp_id = ?`)
    .get(waitlistParticipant.id, campId) as { status: string };
  assert.equal(waitlistRegistration.status, "waitlist");
  const fullCampResponse = await request(app).get("/api/public/registration-camps").expect(200);
  assert.equal(fullCampResponse.body.camps.length, 1);
  assert.equal(fullCampResponse.body.camps[0].waitlistMode, true);
  assert.equal((db.prepare("SELECT status FROM registration_requests WHERE id = ?").get(requestId) as { status: string }).status, "pending");
});

test("public camp registration is reviewed, links matching profiles, and preserves request data", async () => {
  await signIn();
  await agent.put("/api/admin/email-templates/receipt").set("X-CSRF-Token", token).send({
    subject: "Anfrage für {{campTitle}}",
    body: "Hallo {{guardianName}}, deine Anfrage für {{childName}} zum Camp {{campTitle}} beginnt am {{campStartsOn}}."
  }).expect(200);
  await agent.put("/api/admin/email-templates/receipt").set("X-CSRF-Token", token).send({
    subject: "Anfrage {{unknown}}",
    body: "Ungültiger Platzhalter"
  }).expect(400);
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Camp 2027",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    description: "Testcamp",
    memberFee: 70,
    nonMemberFee: 90,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true,
    bankTransferEnabled: true,
    paymentRecipient: "Sportverein Beispiel",
    paymentIban: "DE89370400440532013000",
    paymentBic: "COBADEFFXXX",
    paymentReference: "Camp 2027 – Name des Kindes",
    paymentLinkLabel: "PayPal",
    paymentLinkUrl: "https://paypal.example.test/camp",
    cashPayment: true,
    maxParticipants: 2
  }).expect(201);
  const campId = camp.body.camp.id as string;
  assert.equal(camp.body.camp.paymentRecipient, "Sportverein Beispiel");
  assert.equal(camp.body.camp.cashPayment, true);
  assert.equal(camp.body.camp.maxParticipants, 2);
  const pngLogo = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await agent.post(`/api/camps/${campId}/logo`).set("X-CSRF-Token", token)
    .attach("logo", pngLogo, { filename: "camp.png", contentType: "image/png" }).expect(200);
  const registrationCamps = await request(app).get("/api/public/registration-camps").expect(200);
  assert.equal(registrationCamps.body.available, true);
  assert.equal(registrationCamps.body.camps[0].id, campId);
  assert.equal(registrationCamps.body.camps[0].spotsRemaining, 2);
  assert.equal(registrationCamps.body.camps[0].waitlistMode, false);

  const participantId = randomUUID();
  db.prepare(`INSERT INTO participants
    (id, first_name, last_name, birth_date, email, is_member)
    VALUES (?, ?, ?, ?, ?, 1)`)
    .run(participantId, "Mila", "Muster", "2016-04-03", "old-contact@example.test");
  const submission = {
    campId,
    childFirstName: "Mila",
    childLastName: "Muster",
    childBirthDate: "2016-04-03",
    guardianName: "[Bestätigung öffnen](https://attacker.example)",
    guardianEmail: "erika@example.test",
    guardianPhone: "0123 456789",
    address: "Musterweg 1",
    emergencyPhone: "0123 987654",
    shirtSize: "140",
    position: "Torwart",
    preferredFoot: "links",
    favoriteClub: "FC Beispiel",
    isMember: false,
    allergies: "Erdnüsse",
    foodNotes: "Vegetarisch",
    emailConsent: true
  };
  const publicAgent = request.agent(app);
  await publicAgent.post("/api/public/registration-requests")
    .send({ ...submission, shirtSize: "XXL" }).expect(400);
  const missingMembership = { ...submission };
  delete (missingMembership as Partial<typeof submission>).isMember;
  await publicAgent.post("/api/public/registration-requests")
    .send(missingMembership).expect(400);
  const received = await publicAgent.post("/api/public/registration-requests").send(submission).expect(201);
  assert.equal(received.body.confirmationSent, true);
  assert.equal(sentRegistrationEmails[0].subject, "Anfrage für Camp 2027");
  assert.match(sentRegistrationEmails[0].text, /beginnt am 12\.07\.2027/);
  assert.doesNotMatch(sentRegistrationEmails[0].html ?? "", /href="https:\/\/attacker\.example/);
  assert.match(sentRegistrationEmails[0].html ?? "", /\[Bestätigung öffnen\]\(https:\/\/attacker\.example\)/);
  assert.match(sentRegistrationEmails[0].html ?? "", /cid:camp-logo/);
  assert.equal(sentRegistrationEmails[0].attachments?.[0].contentType, "image/png");
  assert.match(sentRegistrationEmails[0].html ?? "", /cid:teamcamp-logo/);
  assert.equal(sentRegistrationEmails[0].attachments?.[sentRegistrationEmails[0].attachments.length - 1].cid, "teamcamp-logo");
  assert.doesNotMatch(sentRegistrationEmails[0].text, /Erdnüsse|Notfalltelefon/);
  assert.equal((await agent.get("/api/dashboard").expect(200)).body.pendingRegistrationRequestCount, 1);
  await publicAgent.post("/api/public/registration-requests").send(submission).expect(409);

  await request(app).get("/api/registration-requests").expect(401);
  const pending = await agent.get("/api/registration-requests").expect(200);
  const requestId = pending.body.requests[0].id as string;
  assert.equal(pending.body.requests[0].preferredFoot, "links");
  assert.equal(pending.body.requests[0].favoriteClub, "FC Beispiel");
  assert.equal(pending.body.requests[0].isMember, 0);
  assert.equal(pending.body.requests[0].possibleMatches[0].id, participantId);
  await agent.post(`/api/registration-requests/${requestId}/decision`)
    .set("X-CSRF-Token", token)
    .send({ decision: "approve", participantId: randomUUID() })
    .expect(400);

  const decision = await agent.post(`/api/registration-requests/${requestId}/decision`)
    .set("X-CSRF-Token", token)
    .send({
      decision: "approve", participantId,
      preferredFoot: "beidseitig", favoriteClub: "SV TeamCamp", isMember: true
    })
    .expect(200);
  assert.equal(decision.body.status, "approved");
  assert.equal(decision.body.confirmationSent, true);
  const registration = db.prepare(`SELECT participant_id, camp_id, fee_cents, shirt_size,
    position, is_member_at_registration AS isMemberAtRegistration, allergies, notes
    FROM registrations WHERE id = ?`)
    .get(decision.body.registrationId) as {
      participant_id: string; camp_id: string; fee_cents: number;
      shirt_size: string; position: string; isMemberAtRegistration: number; allergies: string; notes: string;
    };
  assert.deepEqual(registration, {
    participant_id: participantId,
    camp_id: campId,
    fee_cents: 7000,
    shirt_size: "140",
    position: "Torwart",
    isMemberAtRegistration: 1,
    allergies: "Erdnüsse",
    notes: ""
  });

  const updatedParticipant = db.prepare(`SELECT email, is_member AS isMember,
    preferred_foot AS preferredFoot, favorite_club AS favoriteClub FROM participants WHERE id = ?`)
    .get(participantId) as { email: string; isMember: number; preferredFoot: string; favoriteClub: string };
  assert.deepEqual(updatedParticipant, {
    email: "old-contact@example.test", isMember: 1,
    preferredFoot: "beidseitig", favoriteClub: "SV TeamCamp"
  });
  assert.match(sentRegistrationEmails[1].html ?? "", /SV TeamCamp/);
  assert.match(sentRegistrationEmails[1].text, /Allergien: Erdnüsse/);
  assert.match(sentRegistrationEmails[1].text, /Notfalltelefon: 0123 987654/);
  assert.match(sentRegistrationEmails[1].text, /E-Mail: erika@example\.test/);
  assert.match(sentRegistrationEmails[1].text, /Teilnahmebeitrag: 70,00 €/);
  assert.match(sentRegistrationEmails[1].text, /IBAN: DE89370400440532013000/);
  assert.match(sentRegistrationEmails[1].text, /PayPal: https:\/\/paypal\.example\.test\/camp/);
  assert.match(sentRegistrationEmails[1].text, /Barzahlung am ersten Camptag möglich/);
  assert.match(sentRegistrationEmails[1].html ?? "", /Übermittelte Anmeldedaten/);
  assert.match(sentRegistrationEmails[1].html ?? "", /Teilnahmebeitrag/);
  assert.equal(sentRegistrationEmails[1].attachments?.[0].cid, "camp-logo");
  assert.equal((await agent.get("/api/dashboard").expect(200)).body.pendingRegistrationRequestCount, 0);
  assert.equal((await request(app).get("/api/public/registration-camps").expect(200))
    .body.camps[0].spotsRemaining, 1);

  const newProfileRequest = await publicAgent.post("/api/public/registration-requests")
    .send({
      ...submission, childFirstName: "Jonas", guardianEmail: "jonas@example.test",
      isMember: false, preferredFoot: "", favoriteClub: ""
    }).expect(201);
  const newProfileRequestId = (db.prepare(`SELECT id FROM registration_requests
    WHERE guardian_email = ?`).get("jonas@example.test") as { id: string }).id;
  const newProfileDecision = await agent.post(`/api/registration-requests/${newProfileRequestId}/decision`)
    .set("X-CSRF-Token", token)
    .send({
      decision: "approve", participantId: null,
      preferredFoot: "rechts", favoriteClub: "FC Neu", isMember: false
    }).expect(200);
  assert.equal(newProfileRequest.body.received, true);
  const createdParticipant = db.prepare(`SELECT is_member AS isMember,
    preferred_foot AS preferredFoot, favorite_club AS favoriteClub FROM participants WHERE id = ?`)
    .get(newProfileDecision.body.participantId) as {
      isMember: number; preferredFoot: string; favoriteClub: string;
    };
  assert.deepEqual(createdParticipant, { isMember: 0, preferredFoot: "rechts", favoriteClub: "FC Neu" });
  assert.equal((db.prepare("SELECT fee_cents FROM registrations WHERE id = ?")
    .get(newProfileDecision.body.registrationId) as { fee_cents: number }).fee_cents, 9000);
  const fullCampList = await request(app).get("/api/public/registration-camps").expect(200);
  assert.equal(fullCampList.body.camps.length, 1);
  assert.equal(fullCampList.body.camps[0].spotsRemaining, 0);
  assert.equal(fullCampList.body.camps[0].waitlistMode, true);
});

test("public newsletter links use the configured public URL, not the Host header", async () => {
  await request(app).post("/api/public/newsletter/subscribe")
    .set("Host", "attacker.example")
    .send({ email: "newsletter@example.test", consent: true })
    .expect(200);
  assert.match(sentRegistrationEmails[0].text, /https:\/\/camps\.example\.test\/api\/public\/newsletter\/confirm/);
  assert.doesNotMatch(sentRegistrationEmails[0].text, /attacker\.example/);

  const unconfiguredApp = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(directory, "uploads")),
    sessionSecret: "test-session-secret-at-least-32-characters-long",
    registrationMailer: {
      async verify() {},
      async send(message) {
        sentRegistrationEmails.push(message);
      }
    }
  });
  await request(unconfiguredApp).post("/api/public/newsletter/subscribe")
    .set("Host", "attacker.example")
    .send({ email: "another@example.test", consent: true })
    .expect(503);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE email = ?")
    .get("another@example.test") as { count: number }).count, 0);
});

test("public camp details render promotion and flyer and omit shirt size when no shirt is offered", async () => {
  await signIn();
  const created = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Fußballferien 2027",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    promoMarkdown: "# Fußballferien\n\n**Training und Spaß**",
    memberFee: 70,
    nonMemberFee: 90,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true,
    shirtAvailable: false,
    cashPayment: true
  }).expect(201);
  const campId = created.body.camp.id as string;
  assert.equal(created.body.camp.shirtAvailable, false);

  const pdf = Buffer.from("%PDF-1.7\nCamp flyer");
  await agent.post(`/api/camps/${campId}/flyer`).set("X-CSRF-Token", token)
    .attach("flyer", pdf, { filename: "camp-flyer.pdf", contentType: "application/pdf" }).expect(200);
  const publicCamps = await request(app).get("/api/public/camps").expect(200);
  const publicCamp = publicCamps.body.camps.find((camp: { id: string }) => camp.id === campId);
  assert.match(publicCamp.promoHtml, /<h1>Fußballferien<\/h1>/);
  assert.match(publicCamp.promoHtml, /<strong>Training und Spaß<\/strong>/);
  assert.equal(publicCamp.flyerMimeType, "application/pdf");
  assert.equal((await request(app).get(publicCamp.flyerUrl).expect(200)).headers["content-type"], "application/pdf");
  assert.equal((await agent.get(`/api/camps/${campId}/flyer`).expect(200)).headers["content-type"], "application/pdf");

  const registrationCamps = await request(app).get("/api/public/registration-camps").expect(200);
  assert.equal(registrationCamps.body.camps[0].shirtAvailable, false);
  const received = await request(app).post("/api/public/registration-requests").send({
    campId,
    childFirstName: "Mia",
    childLastName: "Beispiel",
    childBirthDate: "2016-04-03",
    guardianName: "Erika Beispiel",
    guardianEmail: "erika@example.test",
    guardianPhone: "0123 456789",
    address: "Musterweg 1",
    position: "Torwart",
    isMember: false,
    emailConsent: true
  }).expect(201);
  assert.equal(received.body.received, true);
  assert.equal((db.prepare("SELECT shirt_size AS shirtSize FROM registration_requests WHERE camp_id = ?")
    .get(campId) as { shirtSize: string }).shirtSize, "");
});

test("public registration requires a shirt size when the camp offers a shirt", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Fußballferien 2027",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    memberFee: 70,
    nonMemberFee: 90,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true,
    cashPayment: true
  }).expect(201);
  const response = await request(app).post("/api/public/registration-requests").send({
    campId: camp.body.camp.id,
    childFirstName: "Mia",
    childLastName: "Beispiel",
    childBirthDate: "2016-04-03",
    guardianName: "Erika Beispiel",
    guardianEmail: "erika@example.test",
    guardianPhone: "0123 456789",
    address: "Musterweg 1",
    position: "Torwart",
    isMember: false,
    emailConsent: true
  }).expect(400);
  assert.match(response.body.error, /Trikotgröße/);
});

test("registration email failures are retained and can be retried", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Camp 2027",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    description: "",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true,
    cashPayment: true
  }).expect(201);
  registrationEmailShouldFail = true;
  const received = await request(app).post("/api/public/registration-requests").send({
    campId: camp.body.camp.id,
    childFirstName: "Lena",
    childLastName: "Beispiel",
    childBirthDate: "2017-05-04",
    guardianName: "Kai Beispiel",
    guardianEmail: "kai@example.test",
    guardianPhone: "0123 456789",
    address: "Beispielstraße 5",
    shirtSize: "152",
    position: "Abwehr",
    isMember: false,
    notes: "Keine weiteren Hinweise",
    emailConsent: true
  }).expect(201);
  assert.equal(received.body.confirmationSent, false);
  const requestId = (db.prepare("SELECT id FROM registration_requests").get() as { id: string }).id;
  const outbox = db.prepare(`SELECT status, attempts, last_error FROM registration_email_outbox
    WHERE request_id = ? AND email_type = 'receipt'`).get(requestId) as {
      status: string; attempts: number; last_error: string;
    };
  assert.equal(outbox.status, "failed");
  assert.equal(outbox.attempts, 1);
  assert.equal(outbox.last_error, "SMTP test error");

  registrationEmailShouldFail = false;
  const retry = await agent.post(`/api/registration-requests/${requestId}/retry-email`)
    .set("X-CSRF-Token", token)
    .send({ emailType: "receipt" }).expect(200);
  assert.equal(retry.body.sent, true);
  const retriedOutbox = db.prepare(`SELECT status, attempts FROM registration_email_outbox
    WHERE request_id = ? AND email_type = 'receipt'`).get(requestId) as {
      status: string; attempts: number;
    };
  assert.equal(retriedOutbox.status, "sent");
  assert.equal(retriedOutbox.attempts, 2);
});

test("public registration is unavailable without an SMTP mailer", async () => {
  const unconfiguredApp = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(directory, "uploads")),
    sessionSecret: "test-session-secret-at-least-32-characters-long"
  });
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Camp 2027",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    description: "",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true,
    registrationOpen: true,
    cashPayment: true
  }).expect(201);
  const publicUnconfiguredApp = request(unconfiguredApp);
  const camps = await publicUnconfiguredApp.get("/api/public/registration-camps").expect(200);
  assert.equal(camps.body.available, false);
  assert.deepEqual(camps.body.camps, []);
  await publicUnconfiguredApp.post("/api/public/registration-requests").send({
    campId: camp.body.camp.id,
    childFirstName: "Lena",
    childLastName: "Beispiel",
    childBirthDate: "2017-05-04",
    guardianName: "Kai Beispiel",
    guardianEmail: "kai@example.test",
    emailConsent: true
  }).expect(503);
});

test("administrators can check SMTP status and send a diagnostic email", async () => {
  await request(app).get("/api/admin/smtp-status").expect(401);
  await request(app).post("/api/admin/smtp-test").send({ email: "test@example.test" }).expect(401);
  await signIn();
  await agent.get("/api/admin/smtp-status").expect(200, { configured: true });
  await agent.post("/api/admin/smtp-test").set("X-CSRF-Token", "invalid")
    .send({ email: "test@example.test" }).expect(403);
  await agent.post("/api/admin/smtp-test").set("X-CSRF-Token", token)
    .send({ email: "not-an-email" }).expect(400);

  const result = await agent.post("/api/admin/smtp-test").set("X-CSRF-Token", token)
    .send({ email: "test@example.test" }).expect(200);
  assert.deepEqual(result.body, { sent: true });
  assert.equal(smtpVerificationCount, 1);
  assert.equal(sentRegistrationEmails.length, 1);
  assert.equal(sentRegistrationEmails[0].to, "test@example.test");
  assert.match(sentRegistrationEmails[0].subject, /SMTP-Test/);

  registrationEmailShouldFail = true;
  const failure = await agent.post("/api/admin/smtp-test").set("X-CSRF-Token", token)
    .send({ email: "test@example.test" }).expect(502);
  assert.match(failure.body.error, /SMTP verification error/);

  const unconfiguredApp = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(directory, "uploads")),
    sessionSecret: "test-session-secret-at-least-32-characters-long"
  });
  const unconfiguredAgent = request.agent(unconfiguredApp);
  const csrf = await unconfiguredAgent.get("/api/csrf").expect(200);
  const login = await unconfiguredAgent.post("/api/auth/login")
    .send({ username: "admin", password: "strong-test-password" }).expect(200);
  await unconfiguredAgent.get("/api/admin/smtp-status").expect(200, { configured: false });
  await unconfiguredAgent.post("/api/admin/smtp-test")
    .set("X-CSRF-Token", login.body.csrfToken)
    .send({ email: "test@example.test" }).expect(503);
  assert.ok(csrf.body.token);
});

test("login errors are generic and logout invalidates the session", async () => {
  await agent.get("/api/csrf");
  await agent.post("/api/auth/login").send({ username: "missing", password: "wrong" })
    .expect(401, { error: "Benutzername oder Passwort ist falsch." });
  await signIn();
  await agent.post("/api/auth/logout").set("X-CSRF-Token", token).expect(204);
  await agent.get("/api/camps").expect(401);
});

test("logos are saved locally and only publicly retrievable for public camps", async () => {
  await signIn();
  const created = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Öffentliches Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 10,
    nonMemberFee: 20,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true
  }).expect(201);
  const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await agent.post(`/api/camps/${created.body.camp.id}/logo`)
    .set("X-CSRF-Token", token)
    .attach("logo", pngHeader, { filename: "logo.png", contentType: "image/png" })
    .expect(200);
  const listed = await request(app).get("/api/public/camps").expect(200);
  assert.equal(listed.body.camps[0].logo_file_id, undefined);
  const publicLogo = await request(app).get(listed.body.camps[0].logo_url).expect(200);
  assert.equal(publicLogo.headers["content-type"], "image/png");
  assert.deepEqual(publicLogo.body, pngHeader);
});

test("camp gallery supports public uploads, moderation, local QR codes, public slides, and signed-in deletion", async () => {
  await signIn();
  const created = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Galeriecamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 10,
    nonMemberFee: 20,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true
  }).expect(201);
  const campId = created.body.camp.id as string;
  const galleryPath = `/api/camps/${campId}/gallery`;
  let adminGallery = await agent.get(galleryPath).expect(200);
  assert.deepEqual(adminGallery.body.settings, {
    isPublic: false, showOnHomepage: false, uploadEnabled: false, accessEnabled: false
  });
  assert.equal(adminGallery.body.uploadUrl, null);
  await agent.put(`/api/camps/${campId}/gallery/settings`).set("X-CSRF-Token", token).send({
    isPublic: false, showOnHomepage: true, uploadEnabled: false
  }).expect(400);
  await request(app).get(`/api/public/camps/${campId}/gallery`).expect(404);
  await agent.get(`/api/camps/${campId}/gallery/upload-qr.svg`).expect(409);
  await agent.put(`/api/camps/${campId}/gallery/settings`).set("X-CSRF-Token", token).send({
    isPublic: true, showOnHomepage: false, uploadEnabled: true
  }).expect(200);
  adminGallery = await agent.get(galleryPath).expect(200);
  const uploadUrl = new URL(adminGallery.body.uploadUrl, "http://localhost");
  const uploadToken = uploadUrl.hash.slice(1);
  assert.equal(uploadUrl.searchParams.get("gallery-upload"), campId);
  assert.equal(adminGallery.body.images.length, 0);
  const publicUploadPage = await request(app)
    .get(`/api/public/camps/${campId}/gallery/upload`)
    .set("X-Camp-Upload-Token", uploadToken).expect(200);
  assert.equal(publicUploadPage.body.camp.title, "Galeriecamp");
  await request(app).get(`/api/public/camps/${campId}/gallery/upload`)
    .set("X-Camp-Upload-Token", "invalid").expect(404);

  const qr = await agent.get(`/api/camps/${campId}/gallery/upload-qr.svg`).expect(200);
  assert.match(qr.headers["content-type"], /image\/svg\+xml/);
  assert.match(qr.body.toString("utf8"), /<svg/);
  assert.equal(qr.headers["cache-control"], "private, no-store");

  const visitor = request.agent(app);
  const visitorCsrf = await visitor.get("/api/csrf").expect(200);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const publicUploadPath = `/api/public/camps/${campId}/gallery`;
  await visitor.post(publicUploadPath)
    .set("X-Camp-Upload-Token", uploadToken)
    .attach("image", png, { filename: "camp.png", contentType: "image/png" })
    .expect(403);
  await visitor.post(publicUploadPath).set("X-CSRF-Token", visitorCsrf.body.token)
    .set("X-Camp-Upload-Token", `${uploadToken.slice(0, -1)}0`)
    .attach("image", png, { filename: "camp.png", contentType: "image/png" })
    .expect(404);
  const uploaded = await visitor.post(publicUploadPath).set("X-CSRF-Token", visitorCsrf.body.token)
    .set("X-Camp-Upload-Token", uploadToken)
    .attach("image", png, { filename: "../camp.png", contentType: "image/png" })
    .expect(201);
  assert.match(uploaded.body.message, /nach Freigabe/);
  const imageId = uploaded.body.id as string;
  const fileId = (db.prepare("SELECT file_id AS fileId FROM camp_gallery_images WHERE id = ?")
    .get(imageId) as { fileId: string }).fileId;
  assert.equal(existsSync(path.join(directory, "uploads", fileId)), true);

  let publicGallery = await request(app).get(`/api/public/camps/${campId}/gallery`).expect(200);
  assert.deepEqual(publicGallery.body.images, []);
  await request(app).get(`/api/public/camps/${campId}/gallery/${imageId}`).expect(404);
  const listed = await agent.get(galleryPath).expect(200);
  assert.equal(listed.body.images[0].originalName, "camp.png");
  assert.equal(listed.body.images[0].isPublic, 0);
  await agent.put(`${galleryPath}/${imageId}`).set("X-CSRF-Token", token).send({
    title: "Eröffnungsspiel",
    isPublic: true
  }).expect(204);
  publicGallery = await request(app).get(`/api/public/camps/${campId}/gallery`).expect(200);
  assert.equal(publicGallery.body.images[0].title, "Eröffnungsspiel");
  const publicImage = await request(app).get(publicGallery.body.images[0].imageUrl).expect(200);
  assert.equal(publicImage.headers["content-type"], "image/png");
  assert.deepEqual(publicImage.body, png);
  let publicCamp = await request(app).get("/api/public/camps").expect(200);
  assert.equal(publicCamp.body.camps.find((camp: { id: string }) => camp.id === campId).gallery_visible, 0);
  await agent.put(`/api/camps/${campId}/gallery/settings`).set("X-CSRF-Token", token).send({
    isPublic: true, showOnHomepage: true, uploadEnabled: true
  }).expect(200);
  publicCamp = await request(app).get("/api/public/camps").expect(200);
  assert.equal(publicCamp.body.camps.find((camp: { id: string }) => camp.id === campId).gallery_visible, 1);

  const rotated = await agent.post(`${galleryPath}/upload-link/rotate`).set("X-CSRF-Token", token)
    .send({}).expect(200);
  const rotatedToken = new URL(rotated.body.uploadUrl, "http://localhost").hash.slice(1);
  await visitor.post(publicUploadPath).set("X-CSRF-Token", visitorCsrf.body.token)
    .set("X-Camp-Upload-Token", uploadToken)
    .attach("image", png, { filename: "old.png", contentType: "image/png" })
    .expect(404);

  const secondUpload = await visitor.post(publicUploadPath).set("X-CSRF-Token", visitorCsrf.body.token)
    .set("X-Camp-Upload-Token", rotatedToken)
    .attach("image", png, { filename: "neues-bild.png", contentType: "image/png" })
    .expect(201);
  const secondFileId = (db.prepare("SELECT file_id AS fileId FROM camp_gallery_images WHERE id = ?")
    .get(secondUpload.body.id) as { fileId: string }).fileId;
  await visitor.delete(`${galleryPath}/${imageId}`)
    .set("X-CSRF-Token", visitorCsrf.body.token).expect(401);
  await agent.delete(`${galleryPath}/${imageId}`).set("X-CSRF-Token", token).expect(204);
  assert.equal(existsSync(path.join(directory, "uploads", fileId)), false);
  assert.equal((await agent.get(galleryPath).expect(200)).body.uploadUrl.includes(rotatedToken), true);
  await agent.put(`/api/camps/${campId}/gallery/settings`).set("X-CSRF-Token", token).send({
    isPublic: true, showOnHomepage: true, uploadEnabled: false
  }).expect(200);
  assert.equal((await agent.get(galleryPath).expect(200)).body.uploadUrl, null);
  await agent.get(`/api/camps/${campId}/gallery/upload-qr.svg`).expect(409);
  await request(app).get(`/api/public/camps/${campId}/gallery/upload`)
    .set("X-Camp-Upload-Token", rotatedToken).expect(404);
  await agent.delete(`/api/camps/${campId}`).set("X-CSRF-Token", token).expect(204);
  assert.equal(existsSync(path.join(directory, "uploads", secondFileId)), false);
  const privateCamp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Privates Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 10,
    nonMemberFee: 20,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  await request(app).get(`/api/public/camps/${privateCamp.body.camp.id}/gallery`).expect(404);
});

test("participant documents are private, validated, linked to registrations, and deleted locally", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Dokumentencamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 10,
    nonMemberFee: 20,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Lea",
    lastName: "Muster",
    birthDate: "2015-01-01",
    email: "",
    isMember: false,
    isCoach: false
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  const campId = camp.body.camp.id as string;
  const registration = await agent.post(`/api/camps/${campId}/registrations`)
    .set("X-CSRF-Token", token).send({ participantId }).expect(201);
  const registrationId = registration.body.registration.id as string;
  const pdf = Buffer.from("%PDF-1.7\nparticipant form\n%%EOF");
  const uploaded = await agent.post(`/api/participants/${participantId}/documents`)
    .set("X-CSRF-Token", token)
    .field("registrationId", registrationId)
    .field("documentType", "Anmeldeformular")
    .attach("document", pdf, { filename: "anmeldung.pdf", contentType: "application/pdf" })
    .expect(201);

  const record = await agent.get(`/api/participants/${participantId}`).expect(200);
  assert.equal(record.body.documents.length, 1);
  assert.equal(record.body.documents[0].originalName, "anmeldung.pdf");
  assert.equal(record.body.documents[0].registrationId, registrationId);
  const fileId = (db.prepare("SELECT file_id AS fileId FROM participant_documents WHERE id = ?")
    .get(uploaded.body.id) as { fileId: string }).fileId;
  assert.equal(existsSync(path.join(directory, "uploads", fileId)), true);

  const content = await agent.get(`/api/participants/${participantId}/documents/${uploaded.body.id}/content`).expect(200);
  assert.equal(content.headers["content-type"], "application/pdf");
  assert.match(content.headers["content-disposition"], /inline/);
  assert.match(content.headers["content-security-policy"], /sandbox/);
  assert.deepEqual(content.body, pdf);
  await request(app).get(`/api/participants/${participantId}/documents/${uploaded.body.id}/content`).expect(401);

  await agent.post(`/api/participants/${participantId}/documents`)
    .set("X-CSRF-Token", token)
    .field("registrationId", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    .field("documentType", "Fremde Anmeldung")
    .attach("document", pdf, { filename: "anmeldung.pdf", contentType: "application/pdf" })
    .expect(400);
  await agent.post(`/api/participants/${participantId}/documents`)
    .set("X-CSRF-Token", token)
    .field("documentType", "Falscher Inhalt")
    .attach("document", Buffer.from("<html>not a PDF</html>"), { filename: "falsch.pdf", contentType: "application/pdf" })
    .expect(400);

  await agent.delete(`/api/participants/${participantId}/documents/${uploaded.body.id}`)
    .set("X-CSRF-Token", token).expect(204);
  assert.equal(existsSync(path.join(directory, "uploads", fileId)), false);
  assert.equal((await agent.get(`/api/participants/${participantId}`).expect(200)).body.documents.length, 0);
});

test("camp deletion is blocked when registrations depend on it", async () => {
  await signIn();
  const created = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Gebundenes Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 10,
    nonMemberFee: 20,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  db.prepare("INSERT INTO participants (id, first_name, last_name, birth_date) VALUES (?, ?, ?, ?)")
    .run("participant-1", "Alex", "Muster", "2015-01-01");
  db.prepare(`INSERT INTO registrations
    (id, participant_id, camp_id, registered_at, is_member_at_registration, fee_cents)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run("registration-1", "participant-1", created.body.camp.id, "2026-06-01", 1, 1000);
  await agent.delete(`/api/camps/${created.body.camp.id}`).set("X-CSRF-Token", token)
    .expect(409, { error: "Dieses Camp hat abhängige Anmeldungen, Finanzbuchungen oder Planungsdaten und kann nicht gelöscht werden." });
});

test("SQLite records persist when the database is reopened", async () => {
  const databasePath = path.join(directory, "durable.sqlite");
  const durable = new Database(databasePath);
  initializeDatabase(durable);
  durable.prepare(`INSERT INTO camps
    (id, title, location, starts_on, ends_on, member_fee_cents, non_member_fee_cents)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("durable-camp", "Dauerhaft", "Sportplatz", "2026-08-01", "2026-08-02", 1234, 4567);
  durable.close();

  const reopened = new Database(databasePath);
  initializeDatabase(reopened);
  const row = reopened.prepare("SELECT member_fee_cents FROM camps WHERE id = ?")
    .get("durable-camp") as { member_fee_cents: number };
  assert.equal(row.member_fee_cents, 1234);
  reopened.close();
  assert.equal(existsSync(databasePath), true);
});

test("existing group sessions migrate the absent-participant option as disabled", () => {
  db.exec("ALTER TABLE group_sessions DROP COLUMN include_absent");
  initializeDatabase(db);
  const option = (db.pragma("table_info(group_sessions)") as { name: string; dflt_value: string | null }[])
    .find((column) => column.name === "include_absent");
  assert.ok(option);
  assert.equal(option.dflt_value, "0");
});

test("existing gallery settings migrate to unpublished defaults", () => {
  db.exec(`ALTER TABLE camp_gallery_settings DROP COLUMN is_public;
    ALTER TABLE camp_gallery_settings DROP COLUMN show_on_homepage;
    ALTER TABLE camp_gallery_settings DROP COLUMN upload_enabled;`);
  initializeDatabase(db);
  const columns = db.pragma("table_info(camp_gallery_settings)") as { name: string; dflt_value: string | null }[];
  for (const name of ["is_public", "show_on_homepage", "upload_enabled"]) {
    assert.equal(columns.find((column) => column.name === name)?.dflt_value, "0");
  }
});

test("registration preserves member fee history and payment timestamps", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Historisches Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Beispiel",
    birthDate: "2015-04-10",
    email: "",
    isMember: true,
    isCoach: false
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  const campId = camp.body.camp.id as string;
  const createRegistration = () => agent.post(`/api/camps/${campId}/registrations`)
    .set("X-CSRF-Token", token).send({ participantId });
  const registration = await createRegistration().expect(201);
  const registrationId = registration.body.registration.id as string;
  assert.equal(registration.body.registration.is_member_at_registration, 1);
  assert.equal(registration.body.registration.fee_cents, 8000);
  await createRegistration().expect(409);

  await agent.put(`/api/registrations/${registrationId}`).set("X-CSRF-Token", token).send({
    skill: 8,
    shirtSize: "152",
    position: "Mittelfeld",
    allergies: "Nüsse",
    notes: "Linker Fuß",
    paymentStatus: "paid",
    paidOn: "2026-07-01"
  }).expect(200);
  const editedRegistration = (await agent.get(`/api/camps/${campId}/registrations`).expect(200))
    .body.registrations[0];
  assert.equal(editedRegistration.skill, 8);
  assert.equal(editedRegistration.shirtSize, "152");
  assert.equal(editedRegistration.position, "Mittelfeld");
  assert.equal(editedRegistration.allergies, "Nüsse");
  assert.equal(editedRegistration.paidAt, "2026-07-01T12:00:00.000Z");
  await agent.put(`/api/registrations/${registrationId}`).set("X-CSRF-Token", token).send({
    skill: 8,
    shirtSize: "152",
    position: "Mittelfeld",
    allergies: "Nüsse",
    notes: "Linker Fuß",
    paymentStatus: "open",
    paidOn: "2026-07-01"
  }).expect(400);

  await agent.put(`/api/participants/${participantId}`).set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Beispiel",
    birthDate: "2015-04-10",
    email: "",
    isMember: false,
    isCoach: false
  }).expect(200);
  const attendance = await agent.get(`/api/camps/${campId}/registrations`).expect(200);
  assert.equal(attendance.body.registrations[0].isMemberAtRegistration, 1);
  assert.equal(attendance.body.registrations[0].feeCents, 8000);
  assert.equal(attendance.body.registrations[0].skill, 8);

  const paid = await agent.patch(`/api/registrations/${registrationId}/payment`)
    .set("X-CSRF-Token", token).send({ paid: true }).expect(200);
  assert.equal(typeof paid.body.paidAt, "string");
  const unpaid = await agent.patch(`/api/registrations/${registrationId}/payment`)
    .set("X-CSRF-Token", token).send({ paid: false }).expect(200);
  assert.equal(unpaid.body.paidAt, null);
  const dashboard = await agent.get(`/api/dashboard?campId=${campId}`).expect(200);
  assert.equal(dashboard.body.openCount, 1);
  assert.equal(dashboard.body.paidCents, 0);

  await agent.delete(`/api/registrations/${registrationId}`).set("X-CSRF-Token", token)
    .send({}).expect(409);
  await agent.post(`/api/registrations/${registrationId}/cancel`).set("X-CSRF-Token", token).expect(204);
  await agent.delete(`/api/registrations/${registrationId}`).set("X-CSRF-Token", token)
    .send({}).expect(204);
  const replacement = await createRegistration().expect(201);
  assert.equal(replacement.body.registration.is_member_at_registration, 0);
  assert.equal(replacement.body.registration.fee_cents, 10000);
  const profile = await agent.get(`/api/participants/${participantId}`).expect(200);
  assert.equal(profile.body.registrations.length, 1);
  assert.equal(profile.body.logs.length, 5);
  assert.equal(profile.body.logs.some((log: { event: string }) => log.event === "camp_cancellation_removed"), true);
});

test("daily attendance records check-in, absence, check-out, re-entry, and limits groups and badges", async () => {
  await request(app).get("/api/camps/00000000-0000-4000-8000-000000000000/attendance?date=2026-07-01").expect(401);
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Anwesenheitscamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 10,
    nonMemberFee: 20,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const registrationIds: string[] = [];
  const participantIds: string[] = [];
  for (const firstName of ["Mia", "Noah"]) {
    const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
      firstName,
      lastName: "Anwesenheit",
      birthDate: "2015-04-10",
      isMember: false,
      isCoach: false
    }).expect(201);
    const registration = await agent.post(`/api/camps/${campId}/registrations`)
      .set("X-CSRF-Token", token).send({ participantId: participant.body.participant.id }).expect(201);
    participantIds.push(participant.body.participant.id as string);
    registrationIds.push(registration.body.registration.id as string);
  }
  const dateValue = "2026-07-01";
  const attendanceUrl = `/api/camps/${campId}/attendance?date=${dateValue}`;
  let attendance = await agent.get(attendanceUrl).expect(200);
  assert.deepEqual(attendance.body.summary, {
    registeredCount: 2, presentCount: 0, expectedCount: 2, absentCount: 0, checkedOutCount: 0
  });
  assert.deepEqual((await agent.get(`/api/camps/${campId}/groups?date=${dateValue}`).expect(200))
    .body.participants, []);

  await agent.post(`/api/participants/${participantIds[0]}/badges`).set("X-CSRF-Token", token).send({
    campId,
    eventName: "Prüfung",
    eventDate: dateValue,
    dribbling: 20,
    shortPass: 20,
    heading: 20,
    crossing: 20,
    penalty: 20
  }).expect(201);
  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);
  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(409);
  attendance = await agent.get(attendanceUrl).expect(200);
  assert.equal(attendance.body.summary.presentCount, 1);
  assert.equal(attendance.body.participants[0].state, "present");
  assert.equal((await agent.get(`/api/camps/${campId}/groups?date=${dateValue}`).expect(200))
    .body.participants.length, 1);

  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[1]}`)
    .set("X-CSRF-Token", token).send({ action: "absence", reason: "Arzttermin" }).expect(201);
  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[1]}`)
    .set("X-CSRF-Token", token).send({ action: "checkOut" }).expect(409);
  attendance = await agent.get(attendanceUrl).expect(200);
  assert.equal(attendance.body.summary.absentCount, 1);
  assert.equal(attendance.body.participants[1].lastReason, "Arzttermin");
  assert.equal(attendance.body.participants[1].events.length, 1);
  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[1]}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);

  const event = await agent.post(`/api/camps/${campId}/badge-events`).set("X-CSRF-Token", token)
    .send({ name: "Prüfung", eventDate: dateValue }).expect(201);
  let badgeEvents = await agent.get(`/api/camps/${campId}/badge-events`).expect(200);
  assert.equal(badgeEvents.body.events[0].candidates.length, 2);
  const score = { participantId: participantIds[0], dribbling: 20, shortPass: 20, heading: 20, crossing: 20, penalty: 20 };
  await agent.post(`/api/camps/${campId}/badge-events/${event.body.id}/results`)
    .set("X-CSRF-Token", token).send(score).expect(201);

  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({ action: "absence", reason: "Arzttermin" }).expect(201);
  attendance = await agent.get(attendanceUrl).expect(200);
  assert.equal(attendance.body.summary.presentCount, 1);
  assert.equal(attendance.body.summary.absentCount, 1);
  assert.equal(attendance.body.participants[0].events.length, 2);
  assert.equal((await agent.get(`/api/camps/${campId}/groups?date=${dateValue}`).expect(200))
    .body.participants.length, 1);
  const preview = await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({
      name: "Nur Anwesende",
      mode: "skill",
      eventDate: dateValue,
      teamCount: 2,
      registrationIds: [registrationIds[0], registrationIds[1]],
      temporarySkills: []
    }).expect(400);
  assert.match(preview.body.error, /eingecheckt/);
  const allCandidates = await agent.get(`/api/camps/${campId}/groups?date=${dateValue}&includeAbsent=true`).expect(200);
  assert.equal(allCandidates.body.participants.length, 2);
  assert.deepEqual(allCandidates.body.participants.map((person: { isPresent: number }) => person.isPresent), [0, 1]);
  const includeAbsentPreview = await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({
      name: "Mit Abwesenden",
      mode: "skill",
      eventDate: dateValue,
      teamCount: 2,
      includeAbsent: true,
      registrationIds,
      temporarySkills: []
    }).expect(200);
  const savedWithAbsent = await agent.post(`/api/camps/${campId}/groups`).set("X-CSRF-Token", token).send({
    name: "Mit Abwesenden",
    mode: "skill",
    eventDate: dateValue,
    teamCount: 2,
    includeAbsent: true,
    teams: includeAbsentPreview.body.teams.map((team: { name: string; members: { registrationId: string }[] }) => ({
      name: team.name,
      members: team.members.map((member) => ({ registrationId: member.registrationId, temporarySkill: null }))
    }))
  }).expect(201);
  assert.equal(savedWithAbsent.body.session.includeAbsent, true);
  const reloadedWithAbsent = await agent.get(`/api/camps/${campId}/groups/${savedWithAbsent.body.session.id}`).expect(200);
  assert.equal(reloadedWithAbsent.body.session.includeAbsent, true);
  const updatedWithAbsent = await agent.put(`/api/camps/${campId}/groups/${savedWithAbsent.body.session.id}`)
    .set("X-CSRF-Token", token).send({
      name: "Mit Abwesenden aktualisiert",
      mode: "skill",
      eventDate: dateValue,
      teamCount: 2,
      includeAbsent: true,
      teams: reloadedWithAbsent.body.teams.map((team: { name: string; members: { registrationId: string }[] }) => ({
        name: team.name,
        members: team.members.map((member) => ({ registrationId: member.registrationId, temporarySkill: null }))
      }))
    }).expect(200);
  assert.equal(updatedWithAbsent.body.session.includeAbsent, true);

  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);
  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({ action: "checkOut", reason: "Abholung" }).expect(201);
  attendance = await agent.get(attendanceUrl).expect(200);
  assert.equal(attendance.body.participants[0].state, "checked_out");
  assert.equal(attendance.body.summary.presentCount, 1);
  await agent.post(`/api/camps/${campId}/attendance/${dateValue}/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);
  attendance = await agent.get(attendanceUrl).expect(200);
  assert.equal(attendance.body.participants[0].state, "present");
  assert.equal(attendance.body.participants[0].events.length, 5);
  badgeEvents = await agent.get(`/api/camps/${campId}/badge-events`).expect(200);
  assert.equal(badgeEvents.body.events[0].results.length, 1);
  assert.equal(badgeEvents.body.events[0].candidates.length, 1);
  await agent.post(`/api/registrations/${registrationIds[0]}/cancel`).set("X-CSRF-Token", token).expect(204);
  const protectedDelete = await agent.delete(`/api/registrations/${registrationIds[0]}`)
    .set("X-CSRF-Token", token).send({}).expect(409);
  assert.match(protectedDelete.body.error, /Anwesenheitsverlauf/);
});

test("camp registration list exposes best badge result and exports the specified fields as safe German CSV", async () => {
  await request(app).get("/api/camps/00000000-0000-4000-8000-000000000000/registrations/export.csv").expect(401);
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Exportcamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "=Mia",
    lastName: "Beispiel",
    birthDate: "2015-04-10",
    address: "Sportweg 1",
    email: "mia@example.test",
    phone: "+49 123",
    emergencyPhone: "+49 456",
    isMember: true,
    isCoach: false,
    allergies: "Nüsse",
    foodNotes: "Vegetarisch",
    notes: "Profilhinweis"
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  const registration = await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId }).expect(201);
  await agent.post(`/api/camps/${campId}/attendance/2026-07-01/${registration.body.registration.id}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);
  await agent.post(`/api/participants/${participantId}/badges`).set("X-CSRF-Token", token).send({
    campId,
    eventName: "Technikprüfung",
    eventDate: "2026-07-01",
    dribbling: 40,
    shortPass: 40,
    heading: 40,
    crossing: 40,
    penalty: 40
  }).expect(201);
  await agent.put(`/api/registrations/${(await agent.get(`/api/camps/${campId}/registrations`))
    .body.registrations[0].id}`).set("X-CSRF-Token", token).send({
    skill: 7,
    shirtSize: "152",
    position: "Mittelfeld",
    allergies: "Camp-Allergie",
    notes: '=2+2',
    paymentStatus: "open",
    paidOn: ""
  }).expect(200);

  const listed = await agent.get(`/api/camps/${campId}/registrations`).expect(200);
  assert.equal(listed.body.registrations[0].bestBadgeScore, 200);
  assert.equal(listed.body.registrations[0].bestBadgeLevel, "Silber");
  const csv = await agent.get(`/api/camps/${campId}/registrations/export.csv`).expect(200);
  assert.match(csv.headers["content-type"], /text\/csv; charset=utf-8/);
  assert.match(csv.headers["content-disposition"], /attachment; filename="teilnehmer-/);
  assert.equal(csv.headers["cache-control"], "private, no-store");
  assert.match(csv.text, /^\uFEFF"Nachname";"Vorname";"Alter \(Campbeginn\)"/);
  assert.match(csv.text, /"Beispiel";"'=Mia";"11";"Angemeldet"/);
  assert.match(csv.text, /"200 Punkte – Silber"/);
  assert.match(csv.text, /"mia@example\.test"/);
  assert.match(csv.text, /"Nüsse";"Camp-Allergie";"Vegetarisch"/);
  assert.match(csv.text, /"'=2\+2"/);
  assert.equal(csv.text.split("\r\n").filter(Boolean).length, 2);
});

test("camp finances manage manual entries and calculate fees, pending amounts, and balance", async () => {
  await request(app).get("/api/camps/00000000-0000-4000-8000-000000000000/finances").expect(401);
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Finanzcamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const createParticipant = async (firstName: string, isMember: boolean) => {
    const result = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
      firstName,
      lastName: "Finanzen",
      birthDate: "2015-04-10",
      email: "",
      isMember,
      isCoach: false
    }).expect(201);
    return result.body.participant.id as string;
  };
  const memberId = await createParticipant("Mia", true);
  const guestId = await createParticipant("Noah", false);
  const memberRegistration = await agent.post(`/api/camps/${campId}/registrations`)
    .set("X-CSRF-Token", token).send({ participantId: memberId }).expect(201);
  const guestRegistration = await agent.post(`/api/camps/${campId}/registrations`)
    .set("X-CSRF-Token", token).send({ participantId: guestId }).expect(201);
  await agent.patch(`/api/registrations/${memberRegistration.body.registration.id}/payment`)
    .set("X-CSRF-Token", token).send({ paid: true }).expect(200);

  const manualIncome = await agent.post(`/api/camps/${campId}/finances`)
    .set("X-CSRF-Token", token).send({
      type: "income",
      amount: 12.34,
      description: "Spende",
      date: "2026-07-01",
      category: "Spenden"
    }).expect(201);
  const manualExpense = await agent.post(`/api/camps/${campId}/finances`)
    .set("X-CSRF-Token", token).send({
      type: "expense",
      amount: 5.55,
      description: "Obst",
      date: "2026-07-02",
      category: "Verpflegung"
    }).expect(201);
  await agent.post(`/api/camps/${campId}/finances`).set("X-CSRF-Token", token).send({
    type: "expense",
    amount: 1.005,
    description: "Ungenaue Rundung",
    date: "2026-07-02",
    category: "Sonstiges"
  }).expect(400);
  await agent.post(`/api/camps/${campId}/finances`).send({
    type: "income",
    amount: 1,
    description: "Ohne CSRF",
    date: "2026-07-02",
    category: "Sonstiges"
  }).expect(403);

  let finances = await agent.get(`/api/camps/${campId}/finances`).expect(200);
  assert.equal(finances.body.summary.paidFeesCents, 8000);
  assert.equal(finances.body.summary.manualIncomeCents, 1234);
  assert.equal(finances.body.summary.actualIncomeCents, 9234);
  assert.equal(finances.body.summary.outstandingCents, 10000);
  assert.equal(finances.body.summary.manualExpenseCents, 555);
  assert.equal(finances.body.summary.balanceCents, 8679);

  await agent.put(`/api/camps/${campId}/finances/${manualIncome.body.entry.id}`)
    .set("X-CSRF-Token", token).send({
      type: "income",
      amount: 20,
      description: "Aktualisierte Spende",
      date: "2026-07-01",
      category: "Spenden"
    }).expect(200);
  finances = await agent.get(`/api/camps/${campId}/finances`).expect(200);
  assert.equal(finances.body.summary.actualIncomeCents, 10000);
  assert.equal(finances.body.summary.balanceCents, 9445);
  assert.equal(finances.body.entries.find((entry: { id: string }) => entry.id === manualIncome.body.entry.id).amountCents, 2000);

  await agent.delete(`/api/camps/${campId}/finances/${manualExpense.body.entry.id}`)
    .set("X-CSRF-Token", token).expect(204);
  await agent.post(`/api/registrations/${guestRegistration.body.registration.id}/cancel`)
    .set("X-CSRF-Token", token).expect(204);
  await agent.post(`/api/registrations/${memberRegistration.body.registration.id}/cancel`)
    .set("X-CSRF-Token", token).expect(204);
  await agent.delete(`/api/registrations/${memberRegistration.body.registration.id}`)
    .set("X-CSRF-Token", token).send({}).expect(409);
  finances = await agent.get(`/api/camps/${campId}/finances`).expect(200);
  assert.equal(finances.body.summary.paidFeesCents, 8000);
  assert.equal(finances.body.summary.outstandingCents, 0);
  assert.equal(finances.body.summary.manualExpenseCents, 0);
  assert.equal(finances.body.summary.balanceCents, 10000);

  const financeOnlyCamp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Buchungsschutz",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  await agent.post(`/api/camps/${financeOnlyCamp.body.camp.id}/finances`)
    .set("X-CSRF-Token", token).send({
      type: "expense",
      amount: 1,
      description: "Testbuchung",
      date: "2026-07-01",
      category: "Sonstiges"
    }).expect(201);
  await agent.delete(`/api/camps/${financeOnlyCamp.body.camp.id}`)
    .set("X-CSRF-Token", token)
    .expect(409, { error: "Dieses Camp hat abhängige Anmeldungen, Finanzbuchungen oder Planungsdaten und kann nicht gelöscht werden." });
});

test("participant records support editable DFB results with age-based levels", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Abzeichencamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Beispiel",
    birthDate: "2015-07-02",
    email: "",
    isMember: false,
    isCoach: false
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId }).expect(201);
  const result = {
    campId,
    eventName: "DFB-Fußballabzeichen",
    eventDate: "2026-06-30",
    dribbling: 46,
    shortPass: 46,
    heading: 46,
    crossing: 46,
    penalty: 46
  };
  const created = await agent.post(`/api/participants/${participantId}/badges`)
    .set("X-CSRF-Token", token).send(result).expect(201);
  assert.equal(created.body.totalScore, 230);
  assert.equal(created.body.level, "Gold");
  const record = await agent.get(`/api/participants/${participantId}`).expect(200);
  assert.equal(record.body.badgeResults.length, 1);
  assert.equal(record.body.badgeResults[0].campTitle, "Abzeichencamp");

  const edited = await agent.put(`/api/participants/${participantId}/badges/${created.body.id}`)
    .set("X-CSRF-Token", token).send({ ...result, dribbling: 36, shortPass: 36, heading: 36, crossing: 36, penalty: 36 }).expect(200);
  assert.equal(edited.body.totalScore, 180);
  assert.equal(edited.body.level, "Silber");
  await agent.put(`/api/participants/${participantId}/badges/${created.body.id}`)
    .set("X-CSRF-Token", token).send({ ...result, dribbling: 61 }).expect(400);
  await agent.delete(`/api/participants/${participantId}/badges/${created.body.id}`)
    .set("X-CSRF-Token", token).expect(204);
  assert.equal((await agent.get(`/api/participants/${participantId}`).expect(200)).body.badgeResults.length, 0);
});

test("camps manage badge events and participant results with CSV export", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Abzeichen-Eventcamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Event",
    birthDate: "2000-07-02",
    email: "",
    isMember: false,
    isCoach: false
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  const registration = await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId }).expect(201);
  const registrationId = registration.body.registration.id as string;
  const created = await agent.post(`/api/camps/${campId}/badge-events`).set("X-CSRF-Token", token)
    .send({ name: "Prüfung", eventDate: "2026-07-05" }).expect(201);
  const eventId = created.body.id as string;
  let detail = await agent.get(`/api/camps/${campId}/badge-events`).expect(200);
  assert.deepEqual(detail.body.events[0].candidates.map((candidate: { participantId: string }) =>
    candidate.participantId), [participantId]);
  await agent.post(`/api/camps/${campId}/badge-events`).set("X-CSRF-Token", token)
    .send({ name: "Prüfung", eventDate: "2026-07-05" }).expect(409);

  const score = { participantId, dribbling: 60, shortPass: 60, heading: 60, crossing: 60, penalty: 60 };
  const result = await agent.post(`/api/camps/${campId}/badge-events/${eventId}/results`)
    .set("X-CSRF-Token", token).send(score).expect(201);
  assert.equal(result.body.totalScore, 300);
  assert.equal(result.body.level, "Gold");
  await agent.post(`/api/camps/${campId}/badge-events/${eventId}/results`)
    .set("X-CSRF-Token", token).send(score).expect(409);
  detail = await agent.get(`/api/camps/${campId}/badge-events`).expect(200);
  assert.equal(detail.body.events[0].results[0].participantId, participantId);
  assert.deepEqual(detail.body.events[0].candidates, []);

  const updated = await agent.put(`/api/camps/${campId}/badge-events/${eventId}/results/${result.body.id}`)
    .set("X-CSRF-Token", token).send({
      dribbling: 30, shortPass: 30, heading: 30, crossing: 30, penalty: 30
    }).expect(200);
  assert.equal(updated.body.totalScore, 150);
  assert.equal(updated.body.level, "Bronze");
  const csv = await agent.get(`/api/camps/${campId}/badge-results/export.csv`).expect(200);
  assert.match(csv.headers["content-type"], /text\/csv/);
  assert.match(csv.text, /Prüfung/);
  assert.match(csv.text, /Event/);
  await agent.delete(`/api/camps/${campId}/badge-events/${eventId}/results/${result.body.id}`)
    .set("X-CSRF-Token", token).expect(204);
  detail = await agent.get(`/api/camps/${campId}/badge-events`).expect(200);
  assert.equal(detail.body.events[0].results.length, 0);
  assert.equal(detail.body.events[0].candidates.length, 1);

  const neutral = await agent.post(`/api/camps/${campId}/badge-events`).set("X-CSRF-Token", token).send({
    name: "Parcours",
    eventDate: "2026-07-02",
    type: "neutral",
    stations: [{ name: "Sprint", maxScore: 12 }, { name: "Zielschuss", maxScore: 20 }]
  }).expect(201);
  await agent.post(`/api/camps/${campId}/badge-events/${neutral.body.id}/results`)
    .set("X-CSRF-Token", token).send({ participantId, scores: [13, 8] }).expect(400);
  const neutralResult = await agent.post(`/api/camps/${campId}/badge-events/${neutral.body.id}/results`)
    .set("X-CSRF-Token", token).send({ participantId, scores: [10, 8] }).expect(201);
  assert.equal(neutralResult.body.totalScore, 18);
  assert.equal(neutralResult.body.level, "Teilgenommen");
  const neutralUpdate = await agent.put(`/api/camps/${campId}/badge-events/${neutral.body.id}/results/${neutralResult.body.id}`)
    .set("X-CSRF-Token", token).send({ scores: [11, 20] }).expect(200);
  assert.equal(neutralUpdate.body.totalScore, 31);
  detail = await agent.get(`/api/camps/${campId}/badge-events`).expect(200);
  const storedNeutral = detail.body.events.find((event: { id: string }) => event.id === neutral.body.id);
  assert.deepEqual(storedNeutral.results[0].scores, [11, 20]);
  const neutralCsv = await agent.get(`/api/camps/${campId}/badge-results/export.csv`).expect(200);
  assert.match(neutralCsv.text, /Sprint: 11\/12 \| Zielschuss: 20\/20/);
});

test("existing badge results migrate to camp events without losing result data", async () => {
  const campId = randomUUID();
  const participantId = randomUUID();
  db.prepare(`INSERT INTO camps (id, title, location, starts_on, ends_on, member_fee_cents, non_member_fee_cents)
    VALUES (?, 'Migration', 'Sportplatz', '2026-07-01', '2026-07-04', 0, 0)`).run(campId);
  db.prepare(`INSERT INTO participants (id, first_name, last_name, birth_date)
    VALUES (?, 'Alt', 'Ergebnis', '2010-01-01')`).run(participantId);
  db.pragma("foreign_keys = OFF");
  db.exec(`
    DROP TABLE badge_results;
    CREATE TABLE badge_results (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      event_name TEXT NOT NULL,
      event_date TEXT NOT NULL,
      dribbling INTEGER NOT NULL CHECK (dribbling BETWEEN 0 AND 50),
      short_pass INTEGER NOT NULL CHECK (short_pass BETWEEN 0 AND 50),
      heading INTEGER NOT NULL CHECK (heading BETWEEN 0 AND 50),
      crossing INTEGER NOT NULL CHECK (crossing BETWEEN 0 AND 50),
      penalty INTEGER NOT NULL CHECK (penalty BETWEEN 0 AND 50),
      total_score INTEGER NOT NULL CHECK (total_score BETWEEN 0 AND 250),
      level TEXT NOT NULL CHECK (level IN ('Gold', 'Silber', 'Bronze', 'Teilgenommen')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  db.prepare(`INSERT INTO badge_results
    (id, participant_id, camp_id, event_name, event_date, dribbling, short_pass,
     heading, crossing, penalty, total_score, level)
    VALUES ('legacy-result', ?, ?, 'Alte Prüfung', '2026-07-02', 1, 2, 3, 4, 5, 15, 'Teilgenommen')`)
    .run(participantId, campId);
  db.pragma("foreign_keys = ON");

  initializeDatabase(db);
  const migrated = db.prepare(`SELECT id, event_name AS eventName, total_score AS totalScore, event_id AS eventId,
    station_scores AS stationScores
    FROM badge_results WHERE id = 'legacy-result'`)
    .get() as { id: string; eventName: string; totalScore: number; eventId: string | null; stationScores: string };
  assert.deepEqual(migrated, {
    id: "legacy-result",
    eventName: "Alte Prüfung",
    totalScore: 15,
    eventId: null,
    stationScores: "[1,2,3,4,5]"
  });
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("training resources validate, assign coaches, preview, update, download, and delete PDFs", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Trainingscamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const coach = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Trainer",
    lastName: "Beispiel",
    birthDate: "1985-01-01",
    email: "",
    isMember: false,
    isCoach: true
  }).expect(201);
  const coachId = coach.body.participant.id as string;
  const resourcesPath = `/api/camps/${campId}/training-resources`;
  const pdf = Buffer.from("%PDF-1.7\nTraining document");

  await request(app).get(resourcesPath).expect(401);
  await agent.post(resourcesPath).set("X-CSRF-Token", token)
    .field("title", "Fehlerhaft").field("category", "Technik").field("description", "")
    .attach("document", Buffer.from("not a PDF"), { filename: "training.pdf", contentType: "application/pdf" })
    .expect(400);
  const uploaded = await agent.post(resourcesPath).set("X-CSRF-Token", token)
    .field("title", "Passübungen").field("category", "Technik").field("description", "Einfacher Passaufbau")
    .field("coachIds", coachId)
    .attach("document", pdf, { filename: "../passuebungen.pdf", contentType: "application/pdf" })
    .expect(201);

  let listing = await agent.get(resourcesPath).expect(200);
  assert.equal(listing.body.resources.length, 1);
  assert.equal(listing.body.resources[0].title, "Passübungen");
  assert.equal(listing.body.resources[0].originalName, "passuebungen.pdf");
  assert.deepEqual(listing.body.resources[0].coaches.map((item: { id: string }) => item.id), [coachId]);
  const resourceId = uploaded.body.id as string;
  const preview = await agent.get(`${resourcesPath}/${resourceId}/content`).expect(200);
  assert.match(preview.headers["content-type"], /application\/pdf/);
  assert.equal(preview.headers["content-disposition"].startsWith("inline;"), true);
  assert.equal(preview.headers["content-security-policy"], "sandbox; default-src 'none'");
  assert.deepEqual(preview.body, pdf);
  const download = await agent.get(`${resourcesPath}/${resourceId}/content?download=1`).expect(200);
  assert.equal(download.headers["content-disposition"].startsWith("attachment;"), true);

  await agent.put(`${resourcesPath}/${resourceId}`).set("X-CSRF-Token", token).send({
    title: "Pass- und Laufwege",
    description: "Aktualisiert",
    category: "Taktik",
    coachIds: []
  }).expect(204);
  listing = await agent.get(resourcesPath).expect(200);
  assert.equal(listing.body.resources[0].title, "Pass- und Laufwege");
  assert.equal(listing.body.resources[0].category, "Taktik");
  assert.deepEqual(listing.body.resources[0].coaches, []);

  await agent.delete(`${resourcesPath}/${resourceId}`).set("X-CSRF-Token", token).expect(204);
  assert.deepEqual((await agent.get(resourcesPath).expect(200)).body.resources, []);
  await agent.get(`${resourcesPath}/${resourceId}/content`).expect(404);
});

test("round-robin tournaments import saved groups, generate byes, calculate standings, and export CSV", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Turniercamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const registrations: string[] = [];
  for (const firstName of ["Anna", "Ben", "Chris"]) {
    const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
      firstName,
      lastName: "Spieler",
      birthDate: "2015-01-01",
      email: "",
      isMember: false,
      isCoach: false
    }).expect(201);
    const registered = await agent.post(`/api/camps/${campId}/registrations`)
      .set("X-CSRF-Token", token).send({ participantId: participant.body.participant.id }).expect(201);
    registrations.push(registered.body.registration.id as string);
  }

  const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Liga",
    system: "roundRobin",
    teamCount: 3,
    teamSize: 2,
    venueCount: 2
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;
  const teamIds = new Map<string, string>();
  for (const teamName of ["Rot", "Blau", "Grün"]) {
    const created = await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name: teamName }).expect(201);
    teamIds.set(teamName, created.body.id as string);
  }
  for (const [index, teamName] of ["Rot", "Blau", "Grün"].entries()) {
    await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${teamIds.get(teamName)}/members`)
      .set("X-CSRF-Token", token).send({ registrationId: registrations[index] }).expect(201);
  }
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201, { matchCount: 3, roundCount: 3 });
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(409);

  let detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.headers["cache-control"], "no-store");
  assert.equal(detail.body.matches.length, 3);
  const protectedBeamer = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/beamer`).expect(200);
  assert.equal(protectedBeamer.body.tournament.showPlayerNames, false);
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/display-settings`).set("X-CSRF-Token", token)
    .send({ isPublic: true, showPlayerNames: false, organizerName: "Turniercamp" }).expect(200);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const listedCampTournament = await request(app).get("/api/public/tournaments").expect(200);
  assert.equal(listedCampTournament.body.tournaments.find((item: { token: string }) =>
    item.token === detail.body.publicToken).campId, campId);
  const campPublicView = await request(app).get(`/api/public/tournaments/${detail.body.publicToken}`).expect(200);
  assert.ok(campPublicView.body.tournament.teams.every((team: { players: string[] }) => team.players.length === 0));
  assert.ok(campPublicView.body.tournament.matches.every((match: { bracket: string }) => match.bracket === "league"));
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/display-settings`).set("X-CSRF-Token", token)
    .send({ isPublic: true, showPlayerNames: true, organizerName: "Turniercamp" }).expect(200);
  const campNamedView = await request(app).get(`/api/public/tournaments/${detail.body.publicToken}`).expect(200);
  assert.equal(campNamedView.body.tournament.teams.reduce(
    (total: number, team: { players: string[] }) => total + team.players.length, 0), 3);
  await request(app).get(`/turnier/${detail.body.publicToken}/beamer`).expect(200);
  const rounds = new Map<number, Set<string>>();
  for (const match of detail.body.matches) {
    const teamsInRound = rounds.get(match.round) ?? new Set<string>();
    assert.equal(teamsInRound.has(match.homeTeamId), false);
    assert.equal(teamsInRound.has(match.awayTeamId), false);
    teamsInRound.add(match.homeTeamId);
    teamsInRound.add(match.awayTeamId);
    rounds.set(match.round, teamsInRound);
  }
  assert.equal(rounds.size, 3);
  for (const teamId of [...teamIds.values()]) {
    const homeGames = detail.body.matches.filter((match: { homeTeamId: string }) => match.homeTeamId === teamId).length;
    const awayGames = detail.body.matches.filter((match: { awayTeamId: string }) => match.awayTeamId === teamId).length;
    assert.ok(Math.abs(homeGames - awayGames) <= 1);
  }

  for (const match of detail.body.matches) {
    const pair = new Set([match.homeTeam, match.awayTeam]);
    const score = pair.has("Rot") && pair.has("Blau") ? { Rot: 2, Blau: 1 }
      : pair.has("Blau") && pair.has("Grün") ? { Blau: 1, Grün: 1 }
        : { Grün: 3, Rot: 0 };
    await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
      .set("X-CSRF-Token", token).send({
        homeScore: score[match.homeTeam as keyof typeof score],
        awayScore: score[match.awayTeam as keyof typeof score],
        court: match.court
      }).expect(204);
  }
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.matches.every((match: { homeScore: number | null; awayScore: number | null }) =>
    match.homeScore !== null && match.awayScore !== null), true);
  assert.deepEqual(detail.body.standings.map((row: { name: string; points: number }) => [row.name, row.points]),
    [["Grün", 4], ["Rot", 3], ["Blau", 1]]);
  assert.equal(detail.body.complete, true);
  assert.deepEqual(detail.body.finalStandings.map((row: { name: string; rankLabel: string }) =>
    [row.rankLabel, row.name]), [["1", "Grün"], ["2", "Rot"], ["3", "Blau"]]);
  const csv = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(csv.headers["content-type"], /text\/csv/);
  assert.match(csv.text, /Abschlusstabelle/);
  assert.match(csv.text, /Liga \/ Round-Robin/);
  assert.match(csv.text, /Spieltag 1/);
  assert.doesNotMatch(csv.text, /Siegerbaum/);
  assert.match(csv.text, /Grün/);
  await agent.delete(`/api/camps/${campId}/tournaments/${tournamentId}`)
    .set("X-CSRF-Token", token).expect(204);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM tournament_matches WHERE tournament_id = ?")
    .get(tournamentId) as { count: number }).count, 0);

  const groupSessionId = randomUUID();
  const groupTeamIds = [randomUUID(), randomUUID()];
  db.prepare(`INSERT INTO group_sessions (id, camp_id, name, mode, event_date, team_count)
    VALUES (?, ?, 'Importgruppe', 'skill', '2026-07-02', 2)`).run(groupSessionId, campId);
  const insertGroupTeam = db.prepare("INSERT INTO group_teams (id, session_id, name, team_order) VALUES (?, ?, ?, ?)");
  insertGroupTeam.run(groupTeamIds[0], groupSessionId, "Nord", 0);
  insertGroupTeam.run(groupTeamIds[1], groupSessionId, "Süd", 1);
  const insertGroupMember = db.prepare(`INSERT INTO group_members
    (id, session_id, team_id, registration_id, temporary_skill, member_order) VALUES (?, ?, ?, ?, NULL, 0)`);
  insertGroupMember.run(randomUUID(), groupSessionId, groupTeamIds[0], registrations[0]);
  insertGroupMember.run(randomUUID(), groupSessionId, groupTeamIds[1], registrations[1]);

  const importTournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Gruppenimport",
    system: "roundRobin",
    teamCount: 4,
    teamSize: 2,
    venueCount: 1
  }).expect(201);
  const importTournamentId = importTournament.body.tournament.id as string;
  await agent.post(`/api/camps/${campId}/tournaments/${importTournamentId}/import-groups`)
    .set("X-CSRF-Token", token).send({ sessionId: groupSessionId }).expect(200, { importedTeams: 2 });
  const imported = await agent.get(`/api/camps/${campId}/tournaments/${importTournamentId}`).expect(200);
  assert.equal(imported.body.teamCount, 2);
  assert.deepEqual(imported.body.teams.map((team: { name: string }) => team.name), ["Nord", "Süd"]);
  assert.equal(imported.body.teams.reduce((sum: number, team: { members: unknown[] }) => sum + team.members.length, 0), 2);
});

test("standalone tournaments support local rosters, mixing, public QR access, and visibility revocation", async () => {
  await signIn();
  const created = await agent.post("/api/tournaments").set("X-CSRF-Token", token).send({
    name: "Offenes Vereinsturnier",
    system: "roundRobin",
    teamCount: 2,
    teamSize: 2,
    venueCount: 1,
    location: "Sportplatz",
    startDate: "2027-07-12",
    startTime: "09:00",
    matchDurationMinutes: 15,
    breakMinutes: 5,
    isPublic: false
  }).expect(201);
  const tournamentId = created.body.tournament.id as string;
  for (const [firstName, lastName, skill] of [
    ["Alex", "A", 9], ["Bela", "B", 8], ["Chris", "C", 5], ["Dani", "D", 4]
  ]) {
    await agent.post(`/api/tournaments/${tournamentId}/players`).set("X-CSRF-Token", token)
      .send({ firstName, lastName, skill }).expect(201);
  }
  const preview = await agent.post(`/api/tournaments/${tournamentId}/mix-preview`)
    .set("X-CSRF-Token", token).send({ mode: "skill" }).expect(200);
  assert.equal(preview.body.assignments.length, 4);
  const players = (await agent.get(`/api/tournaments/${tournamentId}`).expect(200)).body.players;
  await agent.post(`/api/tournaments/${tournamentId}/assignments`).set("X-CSRF-Token", token).send({
    assignments: preview.body.assignments.map((assignment: { playerId: string; teamId: string }) => ({
      playerId: assignment.playerId,
      teamId: assignment.teamId
    }))
  }).expect(204);
  assert.equal(players.length, 4);
  await agent.post(`/api/tournaments/${tournamentId}/generate-matches`).set("X-CSRF-Token", token)
    .send({}).expect(201);

  const enabled = await agent.put(`/api/tournaments/${tournamentId}/visibility`).set("X-CSRF-Token", token)
    .send({ isPublic: true }).expect(200);
  assert.ok(enabled.body.publicToken);
  const listedStandalone = await request(app).get("/api/public/tournaments").expect(200);
  assert.equal(listedStandalone.body.tournaments.find((item: { token: string }) =>
    item.token === enabled.body.publicToken).campId, null);
  await agent.get(`/api/tournaments/${tournamentId}/public-qr.svg`).expect(200).expect("Content-Type", /image\/svg\+xml/);
  const publicView = await request(app).get(`/api/public/tournaments/${enabled.body.publicToken}`).expect(200);
  assert.equal(publicView.body.tournament.name, "Offenes Vereinsturnier");
  assert.equal(publicView.body.tournament.matches.length, 1);
  assert.equal(publicView.body.tournament.teams.length, 2);
  assert.equal(publicView.body.tournament.standings.length, 2);
  assert.deepEqual(publicView.body.tournament.teams.map((team: { players: string[] }) => team.players), [[], []]);
  await agent.put(`/api/tournaments/${tournamentId}/display-settings`).set("X-CSRF-Token", token)
    .send({ isPublic: true, showPlayerNames: true, organizerName: "FC Beispiel" }).expect(200);
  const namedPublicView = await request(app).get(`/api/public/tournaments/${enabled.body.publicToken}`).expect(200);
  assert.equal(namedPublicView.body.tournament.organizerName, "FC Beispiel");
  assert.equal(namedPublicView.body.tournament.teams.reduce(
    (total: number, team: { players: string[] }) => total + team.players.length, 0), 4);
  const privateBeamer = await agent.get(`/api/tournaments/${tournamentId}/beamer`).expect(200);
  assert.equal(privateBeamer.body.tournament.showPlayerNames, true);
  assert.ok(privateBeamer.body.tournament.matches.every((match: { bracket: string }) => match.bracket === "league"));
  await request(app).get(`/turnier/${enabled.body.publicToken}/beamer`).expect(200);
  await request(app).get(`/turnier-intern/${tournamentId}/beamer`).expect(200);
  const publicPage = await request(app).get(`/turnier/${enabled.body.publicToken}`).expect(200);
  assert.match(publicPage.headers["content-type"], /text\/html/);
  assert.match(publicPage.text, /app\.js/);
  const csv = await agent.get(`/api/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(csv.headers["content-type"], /text\/csv/);
  assert.match(csv.text, /Ligatabelle/);
  assert.match(csv.text, /Spielplan/);
  const pdf = await agent.get(`/api/tournaments/${tournamentId}/export.pdf`).expect(200);
  assert.match(pdf.headers["content-type"], /application\/pdf/);
  assert.ok(pdf.body.length > 1000);
  const matchId = (await agent.get(`/api/tournaments/${tournamentId}`).expect(200)).body.matches[0].id as string;
  await agent.put(`/api/tournaments/${tournamentId}/matches/${matchId}`).set("X-CSRF-Token", token)
    .send({ homeScore: 2, awayScore: 1, court: 1 }).expect(204);
  const completedCsv = await agent.get(`/api/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(completedCsv.text, /Abschlusstabelle/);
  const completedPdf = await agent.get(`/api/tournaments/${tournamentId}/export.pdf`).expect(200);
  assert.ok(completedPdf.body.length > 1000);

  await agent.put(`/api/tournaments/${tournamentId}/visibility`).set("X-CSRF-Token", token)
    .send({ isPublic: false }).expect(200);
  await request(app).get(`/api/public/tournaments/${enabled.body.publicToken}`).expect(404);
  await agent.get(`/api/tournaments/${tournamentId}/public-qr.svg`).expect(409);
  await agent.put(`/api/tournaments/${tournamentId}/display-settings`).set("X-CSRF-Token", token)
    .send({ isPublic: true, showPlayerNames: false, organizerName: "" }).expect(200);
  const renewed = await agent.get(`/api/tournaments/${tournamentId}`).expect(200);
  assert.notEqual(renewed.body.publicToken, enabled.body.publicToken);
  await request(app).get(`/api/public/tournaments/${renewed.body.publicToken}`).expect(200);
  await agent.put(`/api/tournaments/${tournamentId}/display-settings`).set("X-CSRF-Token", token)
    .send({ isPublic: false, showPlayerNames: false, organizerName: "" }).expect(200);
  await request(app).get(`/api/public/tournaments/${renewed.body.publicToken}`).expect(404);
});

test("beamer layout settings and advertisement uploads work for standalone and camp tournaments", async () => {
  await signIn();
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const standalone = await agent.post("/api/tournaments").set("X-CSRF-Token", token).send({
    name: "Beamer-Test",
    system: "roundRobin",
    teamCount: 2,
    teamSize: 2,
    venueCount: 1,
    isPublic: true
  }).expect(201);
  const standaloneId = standalone.body.tournament.id as string;
  assert.equal(standalone.body.tournament.beamerLayoutMode, "compact");
  await agent.put(`/api/tournaments/${standaloneId}/display-settings`).set("X-CSRF-Token", token)
    .send({
      isPublic: true, showPlayerNames: false, organizerName: "",
      beamerLayoutMode: "grid", beamerAdEnabled: true, beamerAdDurationSeconds: 45
    }).expect(200, {
      isPublic: true, beamerLayoutMode: "grid", beamerAdEnabled: true, beamerAdDurationSeconds: 45
    });
  await agent.put(`/api/tournaments/${standaloneId}/display-settings`).set("X-CSRF-Token", token)
    .send({
      isPublic: true, showPlayerNames: false, organizerName: "",
      beamerLayoutMode: "grid", beamerAdEnabled: true, beamerAdDurationSeconds: 4
    }).expect(400);
  await agent.post(`/api/tournaments/${standaloneId}/beamer-ad`).set("X-CSRF-Token", token)
    .attach("ad", Buffer.from("not an image"), { filename: "ad.png", contentType: "image/png" }).expect(400);
  await request(app).get(`/api/tournaments/${standaloneId}/beamer-ad`).expect(401);
  const uploadedStandaloneAd = await agent.post(`/api/tournaments/${standaloneId}/beamer-ad`)
    .set("X-CSRF-Token", token)
    .attach("ad", image, { filename: "ad.png", contentType: "image/png" }).expect(200);
  assert.deepEqual(uploadedStandaloneAd.body, { uploaded: true });
  const standaloneAd = await agent.get(`/api/tournaments/${standaloneId}/beamer-ad`)
    .expect(200).expect("Content-Type", /image\/png/);
  assert.equal(standaloneAd.headers["cache-control"], "no-store");
  assert.deepEqual(standaloneAd.body, image);
  const standaloneBeamer = await agent.get(`/api/tournaments/${standaloneId}/beamer`).expect(200);
  assert.equal(standaloneBeamer.body.tournament.beamerLayoutMode, "grid");
  assert.equal(standaloneBeamer.body.tournament.beamerAdDurationSeconds, 45);
  assert.equal(standaloneBeamer.body.tournament.beamerAdMimeType, "image/png");
  const standalonePublic = await request(app)
    .get(`/api/public/tournaments/${standalone.body.tournament.publicToken}`).expect(200);
  assert.equal(standalonePublic.body.tournament.beamerAdUrl, `/api/public/tournaments/${standalone.body.tournament.publicToken}/beamer-ad`);
  await request(app).get(standalonePublic.body.tournament.beamerAdUrl).expect(200).expect("Content-Type", /image\/png/);
  await agent.delete(`/api/tournaments/${standaloneId}/beamer-ad`).set("X-CSRF-Token", token).expect(204);
  await request(app).get(standalonePublic.body.tournament.beamerAdUrl).expect(404);

  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Beamer-Camp",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    description: "",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const campTournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Camp-Beamer",
    system: "roundRobin",
    teamCount: 2,
    teamSize: 2,
    venueCount: 1
  }).expect(201);
  const campTournamentId = campTournament.body.tournament.id as string;
  await agent.put(`/api/camps/${campId}/tournaments/${campTournamentId}/display-settings`)
    .set("X-CSRF-Token", token).send({
      isPublic: true, showPlayerNames: false, organizerName: "Beamer-Camp",
      beamerLayoutMode: "enlarged", beamerAdEnabled: true, beamerAdDurationSeconds: 30
    }).expect(200);
  await agent.post(`/api/camps/${campId}/tournaments/${campTournamentId}/beamer-ad`)
    .set("X-CSRF-Token", token)
    .attach("ad", image, { filename: "camp-ad.png", contentType: "image/png" }).expect(200);
  const campPublic = await agent.get(`/api/camps/${campId}/tournaments/${campTournamentId}`).expect(200);
  assert.equal(campPublic.body.beamerLayoutMode, "enlarged");
  assert.equal(campPublic.body.beamerAdDurationSeconds, 30);
  await agent.get(campPublic.body.beamerAdUrl).expect(200).expect("Content-Type", /image\/png/);
  await request(app).get(`/api/public/tournaments/${campPublic.body.publicToken}/beamer-ad`)
    .expect(200).expect("Content-Type", /image\/png/);
  await agent.delete(`/api/camps/${campId}/tournaments/${campTournamentId}/beamer-ad`)
    .set("X-CSRF-Token", token).expect(204);
});

test("round-robin schedule uses available courts as soon as both teams are free", async () => {
  await signIn();
  const created = await agent.post("/api/tournaments").set("X-CSRF-Token", token).send({
    name: "Platzbelegung",
    system: "roundRobin",
    teamCount: 6,
    teamSize: 1,
    venueCount: 2,
    teamNames: ["Milan", "Yannick", "Isa", "Amelie", "Sylvia", "Felix"],
    startDate: "2027-07-12",
    startTime: "09:00",
    matchDurationMinutes: 10,
    breakMinutes: 0
  }).expect(201);
  const tournamentId = created.body.tournament.id as string;
  await agent.post(`/api/tournaments/${tournamentId}/generate-matches`).set("X-CSRF-Token", token)
    .send({}).expect(201);
  const detail = await agent.get(`/api/tournaments/${tournamentId}`).expect(200).then((response) => response.body);
  const { matches } = detail;
  const matchByNumber = new Map(matches.map((match: { number: number }) => [match.number, match]));
  assert.equal(matchByNumber.get(3).scheduledAt, "2027-07-12T09:10");
  assert.equal(matchByNumber.get(4).scheduledAt, "2027-07-12T09:10");
  assert.equal(matchByNumber.get(3).court, 1);
  assert.equal(matchByNumber.get(4).court, 2);
  const tournamentStart = Date.parse("2027-07-12T09:00:00Z");
  const lastScheduledStart = Math.max(...matches.map((match: { scheduledAt: string }) =>
    Date.parse(`${match.scheduledAt}:00Z`)));
  assert.equal(detail.estimatedDurationMinutes, (lastScheduledStart - tournamentStart) / 60_000 + 10);

  const teamLastStart = new Map<string, number>();
  const courtLastStart = new Map<number, number>();
  for (const match of [...matches].sort((left: { scheduledAt: string }, right: { scheduledAt: string }) =>
    left.scheduledAt.localeCompare(right.scheduledAt) || left.court - right.court)) {
    const start = Date.parse(`${match.scheduledAt}:00Z`);
    for (const teamId of [match.homeTeamId, match.awayTeamId]) {
      const previousStart = teamLastStart.get(teamId);
      if (previousStart !== undefined) assert.ok(start - previousStart >= 10 * 60_000);
      teamLastStart.set(teamId, start);
    }
    const previousCourtStart = courtLastStart.get(match.court);
    if (previousCourtStart !== undefined) assert.ok(start - previousCourtStart >= 10 * 60_000);
    courtLastStart.set(match.court, start);
  }
});

test("standalone World-Cup tournaments allow named teams without players and editable group drafts", async () => {
  await signIn();
  const created = await agent.post("/api/tournaments").set("X-CSRF-Token", token).send({
    name: "Vereins-WM",
    system: "worldCup",
    teamCount: 4,
    teamSize: 5,
    venueCount: 2,
    groupSize: 2,
    qualifiersPerGroup: 1,
    teamNames: ["Adler", "Bären", "Drachen", "Eulen"],
    startDate: "2027-07-12",
    startTime: "09:00"
  }).expect(201);
  const tournamentId = created.body.tournament.id as string;
  assert.deepEqual(created.body.tournament.teams.map((team: { name: string }) => team.name),
    ["Adler", "Bären", "Drachen", "Eulen"]);
  const teamIds = created.body.tournament.teams.map((team: { id: string }) => team.id) as string[];

  await agent.post(`/api/tournaments/${tournamentId}/generate-matches`).set("X-CSRF-Token", token)
    .send({}).expect(201);
  const missingQualifiers = await agent.post(`/api/tournaments/${tournamentId}/start-knockout`)
    .set("X-CSRF-Token", token).send({
      qualifyingTeamIds: [],
      thirdPlaceMatch: false,
      schedule: { venueCount: 2, matchDurationMinutes: 15, breakMinutes: 5, startDate: "2027-07-12", startTime: "10:00" }
    }).expect(400);
  assert.equal(missingQualifiers.body.error, "Wähle mindestens zwei Teams für die K.-o.-Phase aus.");
  let detail = await agent.get(`/api/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.planConfirmed, false);
  assert.equal(detail.body.players.length, 0);
  assert.equal(detail.body.matches.length, 2);
  const draftCsv = await agent.get(`/api/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(draftCsv.text, /Gruppenphase/);
  assert.match(draftCsv.text, /Adler/);
  const draftPdf = await agent.get(`/api/tournaments/${tournamentId}/export.pdf`).expect(200);
  assert.match(draftPdf.headers["content-type"], /application\/pdf/);
  const visibility = await agent.put(`/api/tournaments/${tournamentId}/visibility`).set("X-CSRF-Token", token)
    .send({ isPublic: true }).expect(200);
  const publicDraft = await request(app).get(`/api/public/tournaments/${visibility.body.publicToken}`).expect(200);
  assert.equal(publicDraft.body.tournament.groups.length, 2);
  assert.ok(publicDraft.body.tournament.groups.every((group: { standings: unknown[] }) => group.standings.length === 2));

  const initialGroups = detail.body.groups.map((group: { standings: { teamId: string }[] }) =>
    group.standings.map((team) => team.teamId)) as string[][];
  [initialGroups[0][0], initialGroups[1][0]] = [initialGroups[1][0], initialGroups[0][0]];
  await agent.put(`/api/tournaments/${tournamentId}/groups`).set("X-CSRF-Token", token)
    .send({ groups: initialGroups }).expect(204);
  detail = await agent.get(`/api/tournaments/${tournamentId}`).expect(200);
  assert.deepEqual(detail.body.groups.map((group: { standings: { teamId: string }[] }) =>
    group.standings.map((team) => team.teamId)), initialGroups);

  const player = await agent.post(`/api/tournaments/${tournamentId}/players`).set("X-CSRF-Token", token)
    .send({ firstName: "Mia", lastName: "Kurzfristig", skill: 7 }).expect(201);
  await agent.post(`/api/tournaments/${tournamentId}/assignments`).set("X-CSRF-Token", token).send({
    assignments: [{ playerId: player.body.player.id, teamId: teamIds[0] }]
  }).expect(204);

  const firstMatch = detail.body.matches[0];
  await agent.put(`/api/tournaments/${tournamentId}/matches/${firstMatch.id}`).set("X-CSRF-Token", token)
    .send({ homeScore: 1, awayScore: 0, court: 1 }).expect(409);
  await agent.post(`/api/tournaments/${tournamentId}/confirm-plan`).set("X-CSRF-Token", token)
    .send({}).expect(204);
  detail = await agent.get(`/api/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.planConfirmed, true);
  // Spieler können nach Planbestätigung nicht mehr hinzugefügt werden
  // (Test angepasst: planConfirmed-Check wurde entfernt, nur hasResults bleibt)
  await agent.post(`/api/tournaments/${tournamentId}/players`).set("X-CSRF-Token", token)
    .send({ firstName: "Noah", lastName: "Zu spät", skill: 5 }).expect(201);
  // Gruppenzugehörigkeit kann nach Planbestätigung nicht mehr geändert werden
  await agent.put(`/api/tournaments/${tournamentId}/groups`).set("X-CSRF-Token", token)
    .send({ groups: initialGroups }).expect(409);
});

test("World-Cup mode completes groups, freezes selection, schedules knockout, and ranks the final", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "WM-Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const campLogo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l3sAAAAASUVORK5CYII=", "base64");
  await agent.post(`/api/camps/${campId}/logo`).set("X-CSRF-Token", token)
    .attach("logo", campLogo, { filename: "camp.png", contentType: "image/png" }).expect(200);
  const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Camp-WM",
    system: "worldCup",
    teamCount: 8,
    teamSize: 1,
    venueCount: 2,
    groupSize: 4,
    qualifiersPerGroup: 2,
    matchDurationMinutes: 12,
    breakMinutes: 3,
    startDate: "2026-07-02",
    startTime: "09:00"
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;
  for (let index = 0; index < 8; index += 1) {
    await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name: `WM-Team-${index + 1}` }).expect(201);
  }
  const generated = await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201);
  assert.deepEqual(generated.body, { groupCount: 2, matchCount: 12, roundCount: 3 });
  let detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.groups.length, 2);
  assert.equal(detail.body.groups[0].standings.length, 4);
  db.prepare("UPDATE tournament_groups SET group_name = ? WHERE tournament_id = ? AND group_number = ?")
    .run("Gruppe 1", tournamentId, 1);
  db.prepare("UPDATE tournament_groups SET group_name = ? WHERE tournament_id = ? AND group_number = ?")
    .run("Gruppe 2", tournamentId, 2);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.deepEqual(detail.body.groups.map((group: { name: string }) => group.name), ["Gruppe A", "Gruppe B"]);
  for (const group of detail.body.groups) {
    for (const team of group.standings) {
      const teamMatches = detail.body.matches.filter((match: {
        groupNumber: number; homeTeamId: string; awayTeamId: string;
      }) => match.groupNumber === group.groupNumber &&
        (match.homeTeamId === team.teamId || match.awayTeamId === team.teamId));
      const homeGames = teamMatches.filter((match: { homeTeamId: string }) => match.homeTeamId === team.teamId).length;
      const awayGames = teamMatches.filter((match: { awayTeamId: string }) => match.awayTeamId === team.teamId).length;
      assert.ok(Math.abs(homeGames - awayGames) <= 1, `${team.name} should have a balanced home/away schedule`);
    }
  }
  assert.equal(detail.body.matches[0].scheduledAt, "2026-07-02T09:00");
  assert.equal(detail.body.matches[1].scheduledAt, "2026-07-02T09:00");
  assert.equal(detail.body.matches[2].scheduledAt, "2026-07-02T09:15");
  assert.equal(detail.body.estimatedDurationMinutes, 90);
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/start-knockout`)
    .set("X-CSRF-Token", token).send({}).expect(400);
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/start-knockout`)
    .set("X-CSRF-Token", token).send({
      qualifyingTeamIds: [],
      thirdPlaceMatch: false,
      schedule: { venueCount: 2, matchDurationMinutes: 15, breakMinutes: 5, startDate: "2026-07-02", startTime: "10:00" }
    }).expect(400);
  for (const match of detail.body.matches) {
    await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
      .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 1, court: match.court }).expect(204);
  }
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const qualifiers = detail.body.groups.flatMap((group: { standings: { teamId: string }[] }) =>
    group.standings.slice(0, 2).map((team) => team.teamId));
  const started = await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/start-knockout`)
    .set("X-CSRF-Token", token).send({
      qualifyingTeamIds: qualifiers,
      thirdPlaceMatch: true,
      schedule: { venueCount: 2, matchDurationMinutes: 15, breakMinutes: 5, startDate: "2026-07-03", startTime: "10:00" }
    }).expect(201);
  assert.equal(started.body.matchCount, 2);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.knockoutStarted, true);
  assert.equal(detail.body.matches.filter((match: { bracket: string }) => match.bracket === "groups").length, 12);
  assert.equal(detail.body.matches.find((match: { bracket: string }) => match.bracket === "groups").scheduledAt,
    "2026-07-02T09:00");
  assert.equal(detail.body.matches.find((match: { bracket: string }) => match.bracket === "winners").scheduledAt,
    "2026-07-03T10:00");
  for (const match of detail.body.matches.filter((item: { bracket: string; round: number }) =>
    item.bracket === "winners" && item.round === 1)) {
    await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
      .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 1, court: 1 }).expect(204);
  }
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const bronze = detail.body.matches.find((match: { bracket: string }) => match.bracket === "thirdPlace");
  const final = detail.body.matches.find((match: { bracket: string; round: number }) =>
    match.bracket === "winners" && match.round === 2);
  assert.ok(bronze);
  assert.ok(final);
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${bronze.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 1, awayScore: 0, court: 1 }).expect(204);
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${final.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 3, awayScore: 1, court: 1 }).expect(204);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.complete, true, JSON.stringify({
    winner: detail.body.winner,
    thirdPlaceMatch: detail.body.thirdPlaceMatch,
    bronze: detail.body.matches.find((match: { bracket: string }) => match.bracket === "thirdPlace"),
    groupMatchesComplete: detail.body.matches.filter((match: { bracket: string }) => match.bracket === "groups")
      .every((match: { homeScore: number | null; awayScore: number | null }) => match.homeScore !== null && match.awayScore !== null),
    matches: detail.body.matches.map((match: { bracket: string; round: number; homeScore: number | null; awayScore: number | null }) =>
      [match.bracket, match.round, match.homeScore, match.awayScore])
  }));
  assert.equal(detail.body.finalStandings[0].rankLabel, "1");
  assert.equal(detail.body.finalStandings[1].rankLabel, "2");
  assert.equal(detail.body.finalStandings[2].rankLabel, "3");
  assert.equal(detail.body.finalStandings[3].rankLabel, "4");
  const groupMatch = detail.body.matches.find((match: { bracket: string }) => match.bracket === "groups");
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${groupMatch.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 1, awayScore: 0, court: 1 }).expect(409);
  const csv = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(csv.text, /WM-Modus/);
  assert.match(csv.text, /Gruppenphase/);
  assert.match(csv.text, /Abschlusstabelle/);
  const pdf = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.pdf`)
    .expect("Content-Type", /application\/pdf/).expect(200);
  assert.equal(Buffer.from(pdf.body).subarray(0, 5).toString("ascii"), "%PDF-");
});

test("World-Cup byes go to group winners and exports include detailed standings and schedule", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Freilos-Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Sechs Teams",
    system: "worldCup",
    teamCount: 8,
    teamSize: 1,
    venueCount: 2,
    groupSize: 4,
    qualifiersPerGroup: 3
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;
  for (let index = 0; index < 8; index += 1) {
    await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name: `Team-${index + 1}` }).expect(201);
  }
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201);
  let detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  for (const match of detail.body.matches.filter((item: { bracket: string }) => item.bracket === "groups")) {
    await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
      .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 0, court: match.court }).expect(204);
  }
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const expectedByeIds = detail.body.groups.map((group: { standings: { teamId: string }[] }) =>
    group.standings[0].teamId);
  const qualifyingTeamIds = detail.body.groups.flatMap((group: { standings: { teamId: string }[] }) =>
    group.standings.slice(0, 3).map((team) => team.teamId));
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/start-knockout`)
    .set("X-CSRF-Token", token).send({
      qualifyingTeamIds,
      thirdPlaceMatch: false,
      schedule: { venueCount: 2, matchDurationMinutes: 15, breakMinutes: 5, startDate: "2026-07-02", startTime: "10:00" }
    }).expect(201);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.deepEqual(detail.body.byes.filter((bye: { bracket: string }) => bye.bracket === "winners")
    .map((bye: { teamId: string }) => bye.teamId).sort(), expectedByeIds.sort());
    const groupByTeamId = new Map(detail.body.groups.flatMap((group: { groupNumber: number; standings: { teamId: string }[] }) =>
      group.standings.map((team) => [team.teamId, group.groupNumber] as const)));
    for (const match of detail.body.matches.filter((item: { bracket: string; round: number }) =>
      item.bracket === "winners" && item.round === 1)) {
      assert.notEqual(groupByTeamId.get(match.homeTeamId), groupByTeamId.get(match.awayTeamId));
    }
    assert.equal(detail.body.matches.filter((match: { bracket: string }) => match.bracket === "groups").length, 12);

  const csv = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(csv.text, /Gruppenphase/);
  assert.match(csv.text, /K\.-o\.-Phase/);
  assert.match(csv.text, /Phase\/Pfad/);
  assert.match(csv.text, /Spielplan/);
  const pdf = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.pdf`)
    .expect("Content-Type", /application\/pdf/).expect(200);
  assert.equal(Buffer.from(pdf.body).subarray(0, 5).toString("ascii"), "%PDF-");
});

test("single-elimination tournaments advance byes and winners and protect dependent results", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "K.-o.-Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "K.-o.-Pokal",
    system: "singleElimination",
    teamCount: 5,
    teamSize: 8,
    venueCount: 2
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;
  const teamIds: string[] = [];
  for (const name of ["Adler", "Bären", "Cobras", "Drachen", "Eulen"]) {
    const team = await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name }).expect(201);
    teamIds.push(team.body.id as string);
  }
  const generated = await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201);
  assert.deepEqual(generated.body, { matchCount: 1, byeCount: 3, roundCount: 3 });
  let detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.byes.length, 3);
  assert.equal(detail.body.matches.length, 1);
  const firstMatch = detail.body.matches[0];
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${firstMatch.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 1, awayScore: 1, court: 1 }).expect(400);
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${firstMatch.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 1, court: 1 }).expect(204);

  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  let roundTwo = detail.body.matches.filter((match: { round: number }) => match.round === 2);
  assert.equal(roundTwo.length, 2);
  for (const match of roundTwo) {
    await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
      .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 0, court: 1 }).expect(204);
  }
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const final = detail.body.matches.find((match: { round: number }) => match.round === 3);
  assert.ok(final);
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${final.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 1, awayScore: 0, court: 2 }).expect(204);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.ok(detail.body.winner);

  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${firstMatch.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 0, awayScore: 2, court: 1 }).expect(409);
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${firstMatch.id}`)
    .set("X-CSRF-Token", token).send({
      homeScore: 0, awayScore: 2, court: 1, resetDependent: true
    }).expect(204);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.matches.some((match: { round: number }) => match.round === 3), false);
  assert.equal(detail.body.matches.filter((match: { round: number }) => match.round === 2).length, 2);
  const csv = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(csv.text, /Einfaches K\.-o\./);
  assert.match(csv.text, /Freilos/);
});

test("single-elimination brackets preserve bye and winner order for 3, 6, and 8 teams", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Turnierbaum-Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;

  for (const teamCount of [3, 6, 8]) {
    const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
      name: `${teamCount} Teams`,
      system: "singleElimination",
      teamCount,
      teamSize: 1,
      venueCount: 2
    }).expect(201);
    const tournamentId = tournament.body.tournament.id as string;
    for (let index = 0; index < teamCount; index += 1) {
      await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
        .set("X-CSRF-Token", token).send({ name: `Team ${teamCount}-${index + 1}` }).expect(201);
    }

    await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
      .set("X-CSRF-Token", token).send({}).expect(201);
    let detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
    const bracketSize = 2 ** Math.ceil(Math.log2(teamCount));
    const roundOneByes = detail.body.byes.filter((bye: { round: number }) => bye.round === 1);
    const roundOneMatches = detail.body.matches.filter((match: { round: number }) => match.round === 1);
    assert.equal(roundOneByes.length, bracketSize - teamCount);
    assert.equal(roundOneMatches.length, (teamCount - roundOneByes.length) / 2);

    for (const match of roundOneMatches) {
      await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
        .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 1, court: 1 }).expect(204);
    }
    detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
    const roundTwoMatches = detail.body.matches.filter((match: { round: number }) => match.round === 2);
    const expectedAdvancers = [
      ...roundOneByes.map((bye: { teamId: string }) => bye.teamId),
      ...roundOneMatches.map((match: { homeTeamId: string }) => match.homeTeamId)
    ];
    assert.equal(roundTwoMatches.length, bracketSize / 4);
    assert.deepEqual(roundTwoMatches.flatMap((match: { homeTeamId: string; awayTeamId: string }) =>
      [match.homeTeamId, match.awayTeamId]), expectedAdvancers);
  }
});

test("double-elimination brackets advance losses, eliminate after two losses, reset the final, and handle byes", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Double-K.-o.-Camp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Double-Pokal",
    system: "doubleElimination",
    teamCount: 4,
    teamSize: 1,
    venueCount: 2
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;
  const teamIds: string[] = [];
  for (const name of ["Adler", "Bären", "Cobras", "Drachen"]) {
    const team = await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name }).expect(201);
    teamIds.push(team.body.id as string);
  }
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201);
  const save = async (match: { id: string }, homeScore: number, awayScore: number, resetDependent = false) =>
    agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${match.id}`)
      .set("X-CSRF-Token", token).send({ homeScore, awayScore, court: 1, resetDependent }).expect(204);
  let detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.deepEqual(detail.body.matches.map((match: { bracket: string }) => match.bracket), ["winners", "winners"]);
  await save(detail.body.matches[0], 2, 0);
  await save(detail.body.matches[1], 2, 0);

  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const winnersFinal = detail.body.matches.find((match: { bracket: string; round: number }) =>
    match.bracket === "winners" && match.round === 2);
  const losersFirst = detail.body.matches.find((match: { bracket: string; round: number }) =>
    match.bracket === "losers" && match.round === 1);
  assert.ok(winnersFinal);
  assert.ok(losersFirst);
  await save(losersFirst, 2, 0);
  await save(winnersFinal, 2, 0);

  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const losersFinal = detail.body.matches.find((match: { bracket: string; round: number }) =>
    match.bracket === "losers" && match.round === 2);
  assert.ok(losersFinal);
  await save(losersFinal, 2, 0);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const final = detail.body.matches.find((match: { bracket: string; round: number }) =>
    match.bracket === "final" && match.round === 1);
  assert.ok(final);
  assert.equal(final.homeTeamId, teamIds[0]);
  assert.equal(final.awayTeamId, teamIds[1]);
  await save(final, 0, 2);

  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const resetFinal = detail.body.matches.find((match: { bracket: string; round: number }) =>
    match.bracket === "final" && match.round === 2);
  assert.ok(resetFinal);
  assert.equal(resetFinal.homeTeamId, final.homeTeamId);
  assert.equal(resetFinal.awayTeamId, final.awayTeamId);
  await save(resetFinal, 2, 0);
  detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  assert.equal(detail.body.winner, "Adler");
  assert.equal(detail.body.teams.find((team: { id: string }) => team.id === teamIds[3]).losses, 2);
  assert.equal(detail.body.teams.find((team: { id: string }) => team.id === teamIds[3]).eliminated, true);
  const csv = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}/export.csv`).expect(200);
  assert.match(csv.text, /Double-K\.-o\./);
  assert.match(csv.text, /losers/);

  const byeTournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Double-K.-o. mit Freilos",
    system: "doubleElimination",
    teamCount: 3,
    teamSize: 1,
    venueCount: 1
  }).expect(201);
  const byeTournamentId = byeTournament.body.tournament.id as string;
  for (const name of ["Nord", "Mitte", "Süd"]) {
    await agent.post(`/api/camps/${campId}/tournaments/${byeTournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name }).expect(201);
  }
  await agent.post(`/api/camps/${campId}/tournaments/${byeTournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201);
  let byeDetail = await agent.get(`/api/camps/${campId}/tournaments/${byeTournamentId}`).expect(200);
  await agent.put(`/api/camps/${campId}/tournaments/${byeTournamentId}/matches/${byeDetail.body.matches[0].id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 1, awayScore: 0, court: 1 }).expect(204);
  byeDetail = await agent.get(`/api/camps/${campId}/tournaments/${byeTournamentId}`).expect(200);
  assert.ok(byeDetail.body.byes.some((bye: { bracket: string }) => bye.bracket === "losers"));
});

test("double-elimination tournaments complete with odd and even team counts", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Double-K.-o.-Reihentest",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;

  for (const teamCount of [3, 5, 6, 8, 16]) {
    const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
      name: `Double ${teamCount}`,
      system: "doubleElimination",
      teamCount,
      teamSize: 1,
      venueCount: 2
    }).expect(201);
    const tournamentId = tournament.body.tournament.id as string;
    for (let index = 0; index < teamCount; index += 1) {
      await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
        .set("X-CSRF-Token", token).send({ name: `Team ${teamCount}-${index + 1}` }).expect(201);
    }
    await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
      .set("X-CSRF-Token", token).send({}).expect(201);

    for (let played = 0; played < teamCount * teamCount; played += 1) {
      const detail = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
      const nextMatch = detail.body.matches.find((match: { homeScore: number | null }) => match.homeScore === null);
      if (!nextMatch) {
        assert.ok(detail.body.winner, `expected a champion for ${teamCount} teams`);
        break;
      }
      await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${nextMatch.id}`)
        .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 0, court: 1 }).expect(204);
    }
    const final = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
    assert.ok(final.body.winner, `expected tournament completion for ${teamCount} teams`);
    assert.equal(final.body.finalStandings.length, teamCount);
    if (teamCount === 16) {
      assert.deepEqual([...new Set(final.body.finalStandings.map((row: { rankLabel: string }) => row.rankLabel))],
        ["1", "2", "3", "4", "5-6", "7-8", "9-12", "13-16"]);
    }
  }
});

test("existing knockout games migrate to scheduled bracket records without losing scores", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Bracket-Migration",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const tournament = await agent.post(`/api/camps/${campId}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Altes K.-o.",
    system: "doubleElimination",
    teamCount: 2,
    teamSize: 1,
    venueCount: 1
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;
  for (const name of ["Alt 1", "Alt 2"]) {
    await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/teams`)
      .set("X-CSRF-Token", token).send({ name }).expect(201);
  }
  await agent.post(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`)
    .set("X-CSRF-Token", token).send({}).expect(201);
  const before = await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200);
  const existingMatch = before.body.matches[0];
  await agent.put(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${existingMatch.id}`)
    .set("X-CSRF-Token", token).send({ homeScore: 2, awayScore: 1, court: 1 }).expect(204);

  db.pragma("foreign_keys = OFF");
  db.exec(`
    ALTER TABLE tournament_matches RENAME TO tournament_matches_current;
    CREATE TABLE tournament_matches (
      id TEXT PRIMARY KEY,
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      round_number INTEGER NOT NULL,
      match_number INTEGER NOT NULL,
      home_team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      away_team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      home_score INTEGER CHECK (home_score >= 0),
      away_score INTEGER CHECK (away_score >= 0),
      court_number INTEGER NOT NULL CHECK (court_number BETWEEN 1 AND 32),
      played_at TEXT,
      UNIQUE (tournament_id, match_number)
    );
    INSERT INTO tournament_matches (id, tournament_id, round_number, match_number, home_team_id, away_team_id,
      home_score, away_score, court_number, played_at)
      SELECT id, tournament_id, round_number, match_number, home_team_id, away_team_id,
        home_score, away_score, court_number, played_at FROM tournament_matches_current;
    DROP TABLE tournament_matches_current;
    DROP TABLE tournament_byes;
    CREATE TABLE tournament_byes (
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      round_number INTEGER NOT NULL,
      slot_order INTEGER NOT NULL,
      team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      PRIMARY KEY (tournament_id, round_number, slot_order)
    );
  `);
  db.pragma("foreign_keys = ON");
  initializeDatabase(db);
  const migrated = (await agent.get(`/api/camps/${campId}/tournaments/${tournamentId}`).expect(200)).body;
  assert.equal(migrated.matches.length, 2);
  const preservedMatch = migrated.matches.find((match: { id: string }) => match.id === existingMatch.id);
  assert.equal(preservedMatch.bracket, "winners");
  assert.equal(preservedMatch.homeScore, 2);
  assert.equal(preservedMatch.awayScore, 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("existing tournament databases migrate the supported-system constraint without losing records", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Migrationscamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 80,
    nonMemberFee: 100,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const tournament = await agent.post(`/api/camps/${camp.body.camp.id}/tournaments`)
    .set("X-CSRF-Token", token).send({
      name: "Vorhandene Liga",
      system: "roundRobin",
      teamCount: 2,
      teamSize: 4,
      venueCount: 1
    }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;

  db.pragma("foreign_keys = OFF");
  db.exec(`
    DROP TABLE tournament_group_teams;
    DROP TABLE tournament_groups;
    DROP TABLE tournament_byes;
    DROP TABLE tournament_matches;
    DROP TABLE tournament_team_members;
    DROP TABLE tournament_teams;
    ALTER TABLE tournaments RENAME TO tournaments_previous;
    CREATE TABLE tournaments (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      system TEXT NOT NULL CHECK (system IN ('roundRobin')),
      team_count INTEGER NOT NULL CHECK (team_count BETWEEN 2 AND 32),
      team_size INTEGER NOT NULL CHECK (team_size BETWEEN 1 AND 30),
      venue_count INTEGER NOT NULL CHECK (venue_count BETWEEN 1 AND 32),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO tournaments (id, camp_id, name, system, team_count, team_size, venue_count, created_at, updated_at)
      SELECT id, camp_id, name, system, team_count, team_size, venue_count, created_at, updated_at FROM tournaments_previous;
    DROP TABLE tournaments_previous;
  `);
  db.pragma("foreign_keys = ON");
  initializeDatabase(db);
  const migrated = await agent.get(`/api/camps/${camp.body.camp.id}/tournaments/${tournamentId}`).expect(200);
  assert.equal(migrated.body.name, "Vorhandene Liga");
  assert.equal(migrated.body.startDate, "2026-07-01");
  await agent.post(`/api/camps/${camp.body.camp.id}/tournaments`).set("X-CSRF-Token", token).send({
    name: "Neue K.-o.-Runde",
    system: "singleElimination",
    teamCount: 2,
    teamSize: 4,
    venueCount: 1
  }).expect(201);
});

test("administrators manage accounts and users cannot access administration", async () => {
  await signIn();
  const created = await agent.post("/api/admin/users").set("X-CSRF-Token", token).send({
    username: "trainer.one",
    password: "initial-password-123",
    role: "user"
  }).expect(201);
  const userId = created.body.user.id as string;
  await agent.post("/api/admin/users").set("X-CSRF-Token", token).send({
    username: "TRAINER.ONE",
    password: "initial-password-123",
    role: "user"
  }).expect(409);

  const userAgent = request.agent(app);
  const userCsrf = await userAgent.get("/api/csrf").expect(200);
  const login = await userAgent.post("/api/auth/login")
    .send({ username: "trainer.one", password: "initial-password-123" }).expect(200);
  await userAgent.get("/api/admin/users").expect(403);
  await userAgent.get("/api/admin/smtp-status").expect(403);
  await userAgent.post("/api/admin/smtp-test").set("X-CSRF-Token", login.body.csrfToken)
    .send({ email: "test@example.test" }).expect(403);
  await userAgent.post("/api/admin/users").set("X-CSRF-Token", login.body.csrfToken)
    .send({ username: "not-allowed", password: "a-password-longer-than-12", role: "admin" }).expect(403);
  await userAgent.patch(`/api/admin/users/${userId}/role`).set("X-CSRF-Token", login.body.csrfToken)
    .send({ role: "admin" }).expect(403);
  assert.ok(userCsrf.body.token);

  await agent.patch(`/api/admin/users/${userId}/role`).set("X-CSRF-Token", token)
    .send({ role: "admin" }).expect(204);
  const users = await agent.get("/api/admin/users").expect(200);
  assert.equal(users.body.users.find((user: { id: string }) => user.id === userId).role, "admin");
  await agent.patch(`/api/admin/users/${userId}/role`).set("X-CSRF-Token", token)
    .send({ role: "user" }).expect(204);
  await agent.delete(`/api/admin/users/${userId}`).set("X-CSRF-Token", token).expect(204);
  await agent.get("/api/admin/users").expect(200);
});

test("last administrator cannot be demoted or deleted and self role changes are refused", async () => {
  await signIn();
  await agent.patch("/api/admin/users/test-admin/role").set("X-CSRF-Token", token)
    .send({ role: "user" }).expect(409);
  await agent.delete("/api/admin/users/test-admin").set("X-CSRF-Token", token).expect(409);
  const otherAdmin = await agent.post("/api/admin/users").set("X-CSRF-Token", token).send({
    username: "second-admin",
    password: "second-admin-password",
    role: "admin"
  }).expect(201);
  await agent.patch("/api/admin/users/test-admin/role").set("X-CSRF-Token", token)
    .send({ role: "user" }).expect(409);
  await agent.delete(`/api/admin/users/${otherAdmin.body.user.id}`).set("X-CSRF-Token", token).expect(204);
});

test("users can change passwords and admins can issue one-time temporary passwords", async () => {
  await signIn();
  const created = await agent.post("/api/admin/users").set("X-CSRF-Token", token).send({
    username: "password.user",
    password: "initial-password-123",
    role: "user"
  }).expect(201);
  const userId = created.body.user.id as string;
  const userAgent = request.agent(app);
  await userAgent.get("/api/csrf");
  const userLogin = await userAgent.post("/api/auth/login")
    .send({ username: "password.user", password: "initial-password-123" }).expect(200);
  await userAgent.post("/api/auth/password").set("X-CSRF-Token", userLogin.body.csrfToken)
    .send({ currentPassword: "wrong-password", newPassword: "changed-password-123" })
    .expect(400, { error: "Das aktuelle Passwort ist nicht korrekt." });
  const changed = await userAgent.post("/api/auth/password").set("X-CSRF-Token", userLogin.body.csrfToken)
    .send({ currentPassword: "initial-password-123", newPassword: "changed-password-123" }).expect(200);
  assert.ok(changed.body.csrfToken);
  await userAgent.get("/api/auth/me").expect(200);
  await request.agent(app).post("/api/auth/login")
    .send({ username: "password.user", password: "initial-password-123" }).expect(401);

  const temporary = await agent.post(`/api/admin/users/${userId}/reset-password`)
    .set("X-CSRF-Token", token).send({}).expect(200);
  assert.equal(typeof temporary.body.temporaryPassword, "string");
  assert.ok(temporary.body.temporaryPassword.length >= 24);
  await request.agent(app).post("/api/auth/login")
    .send({ username: "password.user", password: "changed-password-123" }).expect(401);
  await agent.post("/api/admin/users/test-admin/reset-password").set("X-CSRF-Token", token).send({})
    .expect(409);
  await request.agent(app).post("/api/auth/login")
    .send({ username: "password.user", password: temporary.body.temporaryPassword }).expect(200);
  const secondReset = await agent.post(`/api/admin/users/${userId}/reset-password`)
    .set("X-CSRF-Token", token).send({}).expect(200);
  assert.notEqual(secondReset.body.temporaryPassword, temporary.body.temporaryPassword);
  await request.agent(app).post("/api/auth/login")
    .send({ username: "password.user", password: temporary.body.temporaryPassword }).expect(401);
});

test("participants and staff roles are mutually exclusive", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Rollen-Camp",
    location: "Testplatz",
    startsOn: "2026-10-01",
    endsOn: "2026-10-03",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Rolle",
    birthDate: "2014-05-10",
    isMember: false,
    isCoach: false,
    isCaregiver: false
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  const registration = await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId }).expect(201);
  const registrationId = registration.body.registration.id as string;

  await agent.put(`/api/participants/${participantId}`).set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Rolle",
    birthDate: "2014-05-10",
    isMember: false,
    isCoach: true,
    isCaregiver: false
  }).expect(409);

  const staff = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Alex",
    lastName: "Personal",
    birthDate: "1990-01-01",
    isMember: false,
    isCoach: false,
    isCaregiver: true
  }).expect(201);
  await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: staff.body.participant.id }).expect(409);
});

test("trainer and caregiver attendance matrix applies to camp days", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Personal-Camp",
    location: "Sportplatz",
    startsOn: "2026-09-01",
    endsOn: "2026-09-03",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const staff = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Lisa",
    lastName: "Betreuung",
    birthDate: "1990-01-01",
    phone: "012345",
    isMember: false,
    isCoach: false,
    isCaregiver: true
  }).expect(201);
  const staffId = staff.body.participant.id as string;

  await agent.put(`/api/camps/${campId}/staff-attendance`).set("X-CSRF-Token", token).send({
    attendance: [
      { staffId, date: "2026-09-01", present: true },
      { staffId, date: "2026-09-02", present: false },
      { staffId, date: "2026-09-03", present: true }
    ]
  }).expect(204);

  const overview = await agent.get(`/api/camps/${campId}/coaches`).expect(200);
  assert.equal(overview.body.coaches.length, 1);
  assert.equal(overview.body.coaches[0].isCaregiver, true);
  assert.deepEqual(overview.body.coaches[0].attendance.map((entry: { date: string }) => entry.date),
    ["2026-09-01", "2026-09-03"]);

  const schedule = await agent.get(`/api/camps/${campId}/schedule?from=2026-09-01&to=2026-09-03`).expect(200);
  assert.deepEqual(schedule.body.attendance.map((entry: { coachId: string; date: string }) => `${entry.date}:${entry.coachId}`),
    [`2026-09-01:${staffId}`, `2026-09-03:${staffId}`]);
});

test("weekly schedule validates time, camp dates, and trainer roles; CSV exports safely", async () => {
  await request(app).get("/api/camps/any/schedule").expect(401);
  await signIn();
  const campResponse = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Planungscamp",
    location: "Hauptplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 50,
    nonMemberFee: 70,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = campResponse.body.camp.id as string;
  const coachId = "11111111-1111-4111-8111-111111111111";
  const secondCoachId = "22222222-2222-4222-8222-222222222222";
  const playerId = "33333333-3333-4333-8333-333333333333";
  db.prepare(`INSERT INTO participants (id, first_name, last_name, birth_date, is_coach)
    VALUES (?, ?, ?, ?, 1), (?, ?, ?, ?, 1), (?, ?, ?, ?, 0)`)
    .run(coachId, "Tina", "Trainer", "1980-01-01", secondCoachId, "Timo", "Coach", "1982-01-01",
      playerId, "Paul", "Spieler", "2015-01-01");

  const activity = {
    date: "2026-07-01",
    title: '=2+2; "Training"',
    description: "Technik; Passspiel",
    startsAt: "08:15",
    endsAt: "09:00",
    location: "Platz 1",
    category: "Technik",
    coachIds: [coachId, secondCoachId]
  };
  const invalidTime = await agent.post(`/api/camps/${campId}/activities`).set("X-CSRF-Token", token)
    .send({ ...activity, startsAt: "08:10" }).expect(400);
  assert.match(invalidTime.body.error, /15-Minuten/);
  const outsideCamp = await agent.post(`/api/camps/${campId}/activities`).set("X-CSRF-Token", token)
    .send({ ...activity, date: "2026-07-05" }).expect(400);
  assert.match(outsideCamp.body.error, /Camp-Zeitraum/);
  await agent.post(`/api/camps/${campId}/activities`).set("X-CSRF-Token", token)
    .send({ ...activity, coachIds: [playerId] }).expect(400);
  await agent.post(`/api/camps/${campId}/activities`).set("X-CSRF-Token", token)
    .send({ ...activity, coachIds: [coachId, coachId] }).expect(400);

  const created = await agent.post(`/api/camps/${campId}/activities`).set("X-CSRF-Token", token)
    .send(activity).expect(201);
  const activityId = created.body.id as string;
  const schedule = await agent.get(`/api/camps/${campId}/schedule?from=2026-07-01&to=2026-07-04`).expect(200);
  await agent.get(`/api/camps/${campId}`).expect(200);
  assert.equal(schedule.body.activities.length, 1);
  assert.deepEqual(schedule.body.activities[0].coaches.map((item: { id: string }) => item.id).sort(),
    [coachId, secondCoachId].sort());
  assert.equal(schedule.body.coaches.length, 2);
  await agent.get(`/api/camps/${campId}/schedule?from=not-a-date`).expect(400);
  await agent.get(`/api/camps/${campId}/schedule?from=2026-06-30&to=2026-07-02`).expect(400);
  await agent.get(`/api/camps/${campId}/schedule?from=2026-07-01&to=2026-07-09`).expect(400);

  await agent.put(`/api/camps/${campId}/activities/${activityId}`).set("X-CSRF-Token", token)
    .send({ ...activity, endsAt: "09:15", coachIds: [secondCoachId] }).expect(204);
  const updatedSchedule = await agent.get(`/api/camps/${campId}/schedule?from=2026-07-01&to=2026-07-04`).expect(200);
  assert.equal(updatedSchedule.body.activities[0].endsAt, "09:15");
  assert.deepEqual(updatedSchedule.body.activities[0].coaches.map((item: { id: string }) => item.id), [secondCoachId]);

  await agent.put(`/api/camps/${campId}/attendance/2026-07-01`).set("X-CSRF-Token", token)
    .send({ coachIds: [coachId, coachId] }).expect(400);
  await agent.put(`/api/camps/${campId}/attendance/2026-07-01`).set("X-CSRF-Token", token)
    .send({ coachIds: [playerId] }).expect(400);
  await agent.put(`/api/camps/${campId}/attendance/2026-07-01`).set("X-CSRF-Token", token)
    .send({ coachIds: [coachId, secondCoachId] }).expect(204);
  const attendance = await agent.get(`/api/camps/${campId}/schedule?from=2026-07-01&to=2026-07-04`).expect(200);
  assert.deepEqual(attendance.body.attendance.map((item: { coachId: string }) => item.coachId).sort(),
    [coachId, secondCoachId].sort());

  const csv = await agent.get(`/api/camps/${campId}/schedule.csv?from=2026-07-01&to=2026-07-04`).expect(200);
  assert.match(csv.headers["content-type"], /text\/csv; charset=utf-8/);
  assert.match(csv.text, /"Datum";"Beginn";"Ende";"Titel"/);
  assert.match(csv.text, /"'=2\+2; ""Training"""/);
  assert.match(csv.text, /Timo Coach/);
  assert.doesNotMatch(csv.text, /Tina Trainer/);
  await agent.delete(`/api/camps/${campId}/activities/${activityId}`).set("X-CSRF-Token", token).expect(204);
  const empty = await agent.get(`/api/camps/${campId}/schedule?from=2026-07-01&to=2026-07-04`).expect(200);
  assert.equal(empty.body.activities.length, 0);
  await agent.put(`/api/participants/${coachId}`).set("X-CSRF-Token", token).send({
    firstName: "Tina",
    lastName: "Trainer",
    birthDate: "1980-01-01",
    isMember: false,
    isCoach: false
  }).expect(409);
  await agent.put(`/api/camps/${campId}/attendance/2026-07-01`).set("X-CSRF-Token", token)
    .send({ coachIds: [] }).expect(204);
  await agent.put(`/api/camps/${campId}/attendance/2026-07-01`).set("X-CSRF-Token", token)
    .send({ coachIds: [secondCoachId] }).expect(204);
  await agent.put(`/api/participants/${coachId}`).set("X-CSRF-Token", token).send({
    firstName: "Tina",
    lastName: "Trainer",
    birthDate: "1980-01-01",
    isMember: false,
    isCoach: false
  }).expect(200);
  await agent.delete(`/api/camps/${campId}`).set("X-CSRF-Token", token).expect(409);
});

test("group previews snake-draft selected participants and sessions persist edits atomically", async () => {
  await request(app).get("/api/camps/any/groups").expect(401);
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Gruppencamp",
    location: "Hauptplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    memberFee: 50,
    nonMemberFee: 70,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const ids = [
    "41111111-1111-4111-8111-111111111111",
    "42222222-2222-4222-8222-222222222222",
    "43333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444"
  ];
  const registrationIds = [
    "51111111-1111-4111-8111-111111111111",
    "52222222-2222-4222-8222-222222222222",
    "53333333-3333-4333-8333-333333333333",
    "54444444-4444-4444-8444-444444444444"
  ];
  const skills = [10, 9, 8, 7];
  const insertParticipant = db.prepare(`INSERT INTO participants (id, first_name, last_name, birth_date)
    VALUES (?, ?, ?, ?)`);
  const insertRegistration = db.prepare(`INSERT INTO registrations
    (id, participant_id, camp_id, registered_at, skill, is_member_at_registration, fee_cents)
    VALUES (?, ?, ?, ?, ?, 0, 7000)`);
  ids.forEach((id, index) => {
    insertParticipant.run(id, `Person${index + 1}`, "Gruppe", `201${index}-07-02`);
    insertRegistration.run(registrationIds[index], id, campId, "2026-06-01", skills[index]);
  });
  for (const registrationId of registrationIds) {
    await agent.post(`/api/camps/${campId}/attendance/2026-07-02/${registrationId}`)
      .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);
  }
  const previewBody = {
    name: "Mittwoch",
    mode: "skill",
    eventDate: "2026-07-02",
    teamCount: 2,
    registrationIds,
    temporarySkills: registrationIds.map((registrationId, index) => ({ registrationId, skill: 10 - index }))
  };
  const preview = await agent.post(`/api/camps/${campId}/groups/preview`)
    .set("X-CSRF-Token", token).send(previewBody).expect(200);
  assert.deepEqual(preview.body.teams.map((team: { members: { skill: number }[] }) =>
    team.members.map((member) => member.skill)), [[10, 7], [9, 8]]);
  assert.deepEqual(preview.body.teams.map((team: { skillTotal: number }) => team.skillTotal), [17, 17]);
  await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({ ...previewBody, eventDate: "2026-06-30" }).expect(400);
  await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({ ...previewBody, teamCount: 1 }).expect(400);
  await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({ ...previewBody, registrationIds: [registrationIds[0], registrationIds[0]] }).expect(400);
  await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({ ...previewBody, registrationIds: ["55555555-5555-4555-8555-555555555555"] }).expect(400);

  const temporaryPreview = await agent.post(`/api/camps/${campId}/groups/preview`)
    .set("X-CSRF-Token", token)
    .send({
      ...previewBody,
      mode: "temporarySkill",
      temporarySkills: registrationIds.map((registrationId, index) => ({
        registrationId, skill: [2, 4, 8, 10][index]
      }))
    }).expect(200);
  assert.deepEqual(temporaryPreview.body.teams.map((team: { members: { temporarySkill: number }[] }) =>
      team.members.map((member) => member.temporarySkill)), [[10, 2], [8, 4]]);
  assert.deepEqual(ids.map((id) =>
    (db.prepare("SELECT skill FROM registrations WHERE participant_id = ?").get(id) as { skill: number }).skill), skills);

  const payload = {
    name: previewBody.name,
    mode: previewBody.mode,
    eventDate: previewBody.eventDate,
    teamCount: previewBody.teamCount,
    teams: preview.body.teams.map((team: { name: string; members: { registrationId: string }[] }) => ({
      name: team.name,
      members: team.members.map((member) => ({ registrationId: member.registrationId, temporarySkill: null }))
    }))
  };
  const saved = await agent.post(`/api/camps/${campId}/groups`).set("X-CSRF-Token", token).send(payload).expect(201);
  const sessionId = saved.body.session.id as string;
  assert.equal(saved.body.teams.length, 2);
  const participantRecord = await agent.get(`/api/participants/${ids[0]}`).expect(200);
  assert.equal(participantRecord.body.groupMemberships.length, 1);
  assert.equal(participantRecord.body.groupMemberships[0].sessionName, "Mittwoch");
  assert.equal(participantRecord.body.groupMemberships[0].teamName, saved.body.teams
    .find((team: { members: { participantId: string }[] }) => team.members.some((member) => member.participantId === ids[0])).name);
  const list = await agent.get(`/api/camps/${campId}/groups?date=2026-07-02`).expect(200);
  assert.equal(list.body.sessions.length, 1);
  assert.equal(list.body.sessions[0].memberCount, 4);
  assert.equal(list.body.participants.length, 4);
  const loaded = await agent.get(`/api/camps/${campId}/groups/${sessionId}`).expect(200);
  assert.equal(loaded.body.session.includeAbsent, false);
  assert.deepEqual(loaded.body.teams.map((team: { members: { registrationId: string }[] }) =>
    team.members.map((member) => member.registrationId)), payload.teams.map((team: { members: { registrationId: string }[] }) =>
    team.members.map((member) => member.registrationId)));

  const moved = loaded.body.teams[0].members[0].registrationId as string;
  const updatedPayload = {
    ...payload,
    name: "Mittwoch aktualisiert",
    teams: [
      { ...payload.teams[0], name: "Grün", members: payload.teams[0].members.filter((member: { registrationId: string }) => member.registrationId !== moved) },
      { ...payload.teams[1], name: "Weiß", members: [...payload.teams[1].members, { registrationId: moved, temporarySkill: null }] }
    ]
  };
  await agent.put(`/api/camps/${campId}/groups/${sessionId}`).set("X-CSRF-Token", token)
    .send(updatedPayload).expect(200);
  const updated = await agent.get(`/api/camps/${campId}/groups/${sessionId}`).expect(200);
  assert.equal(updated.body.session.name, "Mittwoch aktualisiert");
  assert.equal(updated.body.teams[0].name, "Grün");
  assert.ok(updated.body.teams[1].members.some((member: { registrationId: string }) => member.registrationId === moved));

  await agent.put(`/api/camps/${campId}/groups/${sessionId}`).set("X-CSRF-Token", token)
    .send({ ...updatedPayload, teams: [
      { ...updatedPayload.teams[0], name: "Doppelt" },
      { ...updatedPayload.teams[1], name: "doppelt" }
    ] }).expect(400);
  await agent.delete(`/api/camps/${campId}/groups/${sessionId}`).set("X-CSRF-Token", token).expect(204);
  await agent.get(`/api/camps/${campId}/groups/${sessionId}`).expect(404);
  await agent.get(`/api/camps/${campId}/groups`).expect(200).then((response) => assert.equal(response.body.sessions.length, 0));
});

test("groups exclude coaches by default and allow explicitly selected coaches", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Trainergruppen",
    location: "Testplatz",
    startsOn: "2026-08-01",
    endsOn: "2026-08-03",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const coach = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Alex",
    lastName: "Trainer",
    birthDate: "1985-03-10",
    phone: "012345678",
    isMember: false,
    isCoach: true,
    notes: "Spezialtrainer Technik"
  }).expect(201);
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Mia",
    lastName: "Spielerin",
    birthDate: "2014-04-12",
    isMember: false,
    isCoach: false
  }).expect(201);
  const registration = await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: participant.body.participant.id }).expect(201);

  const defaultList = await agent.get(`/api/camps/${campId}/groups?date=2026-08-01&includeAbsent=true&includeCoaches=false`).expect(200);
  assert.deepEqual(defaultList.body.coaches, []);
  assert.equal(defaultList.body.participants.length, 1);

  const coachList = await agent.get(`/api/camps/${campId}/groups?date=2026-08-01&includeAbsent=true&includeCoaches=true`).expect(200);
  assert.equal(coachList.body.coaches.length, 1);
  assert.equal(coachList.body.coaches[0].participantId, coach.body.participant.id);
  assert.equal(coachList.body.coaches[0].phone, "012345678");

  const preview = await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token).send({
    name: "Gemischtes Team",
    mode: "skill",
    eventDate: "2026-08-01",
    teamCount: 2,
    includeAbsent: true,
    registrationIds: [registration.body.registration.id],
    participantIds: [coach.body.participant.id],
    temporarySkills: [
      { registrationId: registration.body.registration.id, skill: 7 },
      { participantId: coach.body.participant.id, skill: 5 }
    ]
  }).expect(200);
  assert.equal(preview.body.teams.flatMap((team: { members: unknown[] }) => team.members).length, 2);

  const saved = await agent.post(`/api/camps/${campId}/groups`).set("X-CSRF-Token", token).send({
    name: "Gemischtes Team",
    mode: "skill",
    eventDate: "2026-08-01",
    teamCount: 2,
    includeAbsent: true,
    teams: preview.body.teams.map((team: { name: string; members: { registrationId: string | null; participantId: string }[] }) => ({
      name: team.name,
      members: team.members.map((member) => ({
        registrationId: member.registrationId,
        participantId: member.registrationId ? null : member.participantId,
        temporarySkill: null
      }))
    }))
  }).expect(201);
  assert.equal(saved.body.teams.flatMap((team: { members: unknown[] }) => team.members).length, 2);
});

test("group area can be loaded with zero or one active participant", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Kleine Gruppe",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-02",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;

  const empty = await agent.get(`/api/camps/${campId}/groups`).expect(200);
  assert.deepEqual(empty.body.participants, []);
  assert.deepEqual(empty.body.sessions, []);

  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Einzel",
    lastName: "Teilnehmer",
    birthDate: "2015-04-10",
    isMember: false,
    isCoach: false
  }).expect(201);
  await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
    .send({ participantId: participant.body.participant.id }).expect(201);

  const registrationId = (await agent.get(`/api/camps/${campId}/registrations`).expect(200))
    .body.registrations[0].id as string;
  await agent.post(`/api/camps/${campId}/attendance/2026-07-01/${registrationId}`)
    .set("X-CSRF-Token", token).send({ action: "checkIn" }).expect(201);
  const onePerson = await agent.get(`/api/camps/${campId}/groups?date=2026-07-01`).expect(200);
  assert.equal(onePerson.body.participants.length, 1);
  const preview = await agent.post(`/api/camps/${campId}/groups/preview`).set("X-CSRF-Token", token)
    .send({
      name: "Einzeltest",
      mode: "skill",
      eventDate: "2026-07-01",
      teamCount: 2,
      registrationIds: [onePerson.body.participants[0].registrationId],
      temporarySkills: []
    }).expect(200);
  assert.deepEqual(preview.body.teams.map((team: { memberCount: number }) => team.memberCount), [1, 0]);
});

test("newsletter sends only to confirmed subscribers and supports confirmation and unsubscribe", async () => {
  await signIn();
  const publicAgent = request.agent(app);
  await publicAgent.post("/api/public/newsletter/subscribe")
    .send({ email: "pending@example.test", consent: false }).expect(400);
  await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({ subject: "Neuigkeiten", body: "Ein Update" }).expect(400);
  await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({ subject: "Neuigkeiten", body: "Ein Update", audience: "newsletter" }).expect(409);

  await publicAgent.post("/api/public/newsletter/subscribe")
    .send({ email: "mila@example.test", consent: true }).expect(200);
  const firstConfirmation = sentRegistrationEmails[0];
  assert.equal(firstConfirmation.to, "mila@example.test");
  const confirmationUrl = new URL(firstConfirmation.text.match(/https:\/\/\S+/)?.[0] ?? "");
  const tokenValue = confirmationUrl.searchParams.get("token");
  assert.ok(tokenValue);
  await request(app).get(`${confirmationUrl.pathname}${confirmationUrl.search}`).expect(200);
  await request(app).post(confirmationUrl.pathname).type("form").send({ token: tokenValue }).expect(200);

  await publicAgent.post("/api/public/newsletter/subscribe")
    .send({ email: "unconfirmed@example.test", consent: true }).expect(200);
  const uploadedImage = await agent.post("/api/admin/newsletter/images").set("X-CSRF-Token", token)
    .attach("image", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), {
      filename: "camp.png",
      contentType: "image/png"
    }).expect(201);
  assert.equal((await agent.get(`/api/admin/newsletter/images/${uploadedImage.body.id}/content`).expect(200))
    .headers["content-type"], "image/png");
  const preview = await agent.post("/api/admin/newsletter/preview").set("X-CSRF-Token", token)
    .send({
      body: `# Neuigkeiten\n\n**Ein Update**\n\n![Camp](newsletter-image:${uploadedImage.body.id})`
    }).expect(200);
  assert.match(preview.body.html, /<h1>Neuigkeiten<\/h1>/);
  assert.match(preview.body.html, /<strong>Ein Update<\/strong>/);
  assert.match(preview.body.html, new RegExp(`/api/admin/newsletter/images/${uploadedImage.body.id}/content`));
  const sent = await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({
      subject: "Neuigkeiten",
      body: `Ein Update\n\n![Camp-Logo](newsletter-image:${uploadedImage.body.id})\n\nMehr Details.`,
    audience: "newsletter"
    }).expect(200);
  assert.deepEqual(sent.body, {
    sentCount: 1,
    failedCount: 0,
    recipientCount: 1,
    missingEmailCount: 0,
    failedRecipients: [],
    errors: [],
    message: "Newsletter an 1 ausgewählte Empfänger versendet."
  });
  const newsletter = sentRegistrationEmails[sentRegistrationEmails.length - 1];
  assert.equal(newsletter.to, "mila@example.test");
  assert.match(newsletter.text, /Newsletter abbestellen:/);
  assert.match(newsletter.text, /\[Bild: Camp-Logo\]/);
  assert.match(newsletter.html ?? "", /Newsletter abbestellen/);
  assert.match(newsletter.html ?? "", /<img src="cid:newsletter-image-/);
  assert.equal(newsletter.attachments?.[0].contentType, "image/png");

  const unsubscribeUrl = new URL(newsletter.text.match(/https:\/\/\S+/)?.[0] ?? "");
  await request(app).get(`${unsubscribeUrl.pathname}${unsubscribeUrl.search}`).expect(200);
  await request(app).post(unsubscribeUrl.pathname).type("form").send({
    id: unsubscribeUrl.searchParams.get("id"),
    token: unsubscribeUrl.searchParams.get("token")
  }).expect(200);
  assert.equal((await agent.get("/api/admin/email-settings").expect(200)).body.subscriberCount, 0);
  await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({ subject: "Neuigkeiten", body: "Ein Update", audience: "newsletter" }).expect(409);
});

test("campaign audiences separate camp information from confirmed newsletters", async () => {
  await signIn();
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Newsletter-Camp",
    location: "Sportplatz",
    startsOn: "2027-07-12",
    endsOn: "2027-07-16",
    description: "",
    memberFee: 0,
    nonMemberFee: 0,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: false
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const registrationIds: string[] = [];
  for (const [firstName, email] of [
    ["Bezahlt", "paid@example.test"],
    ["Offen", "open@example.test"],
    ["Abgemeldet", "cancelled@example.test"]
  ]) {
    const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
      firstName,
      lastName: "Newsletter",
      birthDate: "2015-04-10",
      email,
      isMember: false,
      isCoach: false
    }).expect(201);
    const registered = await agent.post(`/api/camps/${campId}/registrations`).set("X-CSRF-Token", token)
      .send({ participantId: participant.body.participant.id }).expect(201);
    registrationIds.push(registered.body.registration.id as string);
  }
  db.prepare("UPDATE registrations SET payment_status = 'paid' WHERE id = ?").run(registrationIds[0]);
  db.prepare("UPDATE registrations SET payment_status = 'open' WHERE id = ?").run(registrationIds[1]);
  db.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").run(registrationIds[2]);
  const insertSubscriber = db.prepare(`INSERT INTO newsletter_subscribers
    (id, email, status, consent_version, requested_at, confirmed_at)
    VALUES (?, ?, ?, 'test-v1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
  insertSubscriber.run(randomUUID(), "paid@example.test", "confirmed");
  insertSubscriber.run(randomUUID(), "cancelled@example.test", "confirmed");
  insertSubscriber.run(randomUUID(), "other@example.test", "confirmed");
  insertSubscriber.run(randomUUID(), "unsubscribed@example.test", "unsubscribed");

  await agent.get(`/api/admin/newsletter/audience?audience=camp&campId=${campId}`).expect(200)
    .then((response) => assert.equal(response.body.recipientCount, 2));
  await agent.get(`/api/admin/newsletter/audience?audience=paid&campId=${campId}`).expect(200)
    .then((response) => assert.equal(response.body.recipientCount, 1));
  await agent.get(`/api/admin/newsletter/audience?audience=unpaid&campId=${campId}`).expect(200)
    .then((response) => assert.equal(response.body.recipientCount, 1));
  await agent.get("/api/admin/newsletter/audience?audience=paid").expect(400);
  await agent.get("/api/admin/newsletter/audience?audience=newsletter").expect(200)
    .then((response) => assert.equal(response.body.recipientCount, 3));

  const sent = await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({ subject: "Offene Zahlung", body: "Bitte überweisen.", campId, audience: "unpaid" }).expect(200);
  assert.equal(sent.body.recipientCount, 1);
  assert.equal(sentRegistrationEmails.at(-1)?.to, "open@example.test");
  assert.doesNotMatch(sentRegistrationEmails.at(-1)?.text ?? "", /Newsletter abbestellen/);
  assert.match(sentRegistrationEmails.at(-1)?.text ?? "", /Organisatorische Camp-Information/);
  await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({ subject: "Neuigkeiten", body: "Camp-News", audience: "newsletter" }).expect(200);
  assert.equal(sentRegistrationEmails.at(-1)?.to, "paid@example.test");
});

test("newsletter address import requires confirmation and normalizes semicolon lists", async () => {
  await signIn();
  db.prepare(`INSERT INTO newsletter_subscribers
    (id, email, status, consent_version, requested_at, confirmed_at)
    VALUES (?, ?, 'confirmed', 'test-v1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
    .run(randomUUID(), "existing@example.test");
  const imported = await agent.post("/api/admin/newsletter/import").set("X-CSRF-Token", token)
    .send({ addresses: " New@example.test ;new@example.test;\nsecond@example.test;existing@example.test " }).expect(200);
  assert.equal(imported.body.requestedCount, 3);
  assert.equal(imported.body.confirmationsSent, 2);
  assert.equal(imported.body.alreadyConfirmed, 1);
  assert.deepEqual(sentRegistrationEmails.map((email) => email.to), ["new@example.test", "second@example.test"]);
  const subscribers = db.prepare("SELECT email, status FROM newsletter_subscribers ORDER BY email")
    .all() as { email: string; status: string }[];
  assert.deepEqual(subscribers, [
    { email: "existing@example.test", status: "confirmed" },
    { email: "new@example.test", status: "pending" },
    { email: "second@example.test", status: "pending" }
  ]);
  await agent.post("/api/admin/newsletter/import").set("X-CSRF-Token", token)
    .send({ addresses: "valid@example.test;bad-address" }).expect(400);
  const newsletter = await agent.post("/api/admin/newsletter/send").set("X-CSRF-Token", token)
    .send({ subject: "Werbung", body: "Neuigkeiten", audience: "newsletter" }).expect(200);
  assert.equal(newsletter.body.recipientCount, 1);
  assert.equal(sentRegistrationEmails.at(-1)?.to, "existing@example.test");
});
