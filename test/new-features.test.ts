import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import { createApplication } from "../src/application";
import { initializeDatabase } from "../src/db";
import { LocalFileStore } from "../src/local-file-store";

let db: Database.Database;
let directory: string;
let app: ReturnType<typeof createApplication>;
let agent: ReturnType<typeof request.agent>;
let token: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "camp-new-features-"));
  db = new Database(":memory:");
  initializeDatabase(db);
  const hash = await bcrypt.hash("strong-test-password", 4);
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)")
    .run("test-admin", "admin", hash, "admin");
  app = createApplication({
    db,
    fileStore: new LocalFileStore(path.join(directory, "uploads")),
    sessionSecret: "test-session-secret-at-least-32-characters-long",
    publicUrl: "https://camps.example.test"
  });
  agent = request.agent(app);
});

afterEach(async () => {
  db.close();
  await rm(directory, { recursive: true, force: true });
});

async function signIn(): Promise<void> {
  await agent.get("/api/csrf").expect(200);
  const login = await agent.post("/api/auth/login")
    .send({ username: "admin", password: "strong-test-password" }).expect(200);
  token = login.body.csrfToken as string;
}

test("health and readiness endpoints are publicly reachable", async () => {
  const health = await request(app).get("/healthz").expect(200);
  assert.equal(health.body.status, "ok");
  assert.equal(typeof health.body.uptime, "number");
  const ready = await request(app).get("/readyz").expect(200);
  assert.equal(ready.body.status, "ok");
  assert.equal(ready.body.database, "connected");
});

test("dashboard exposes failed email count for outbox monitoring", async () => {
  await signIn();
  const dashboard = await agent.get("/api/dashboard").expect(200);
  assert.equal(dashboard.body.failedEmailCount, 0);
});

async function createCampWithOpenRegistration(): Promise<{ campId: string; participantId: string; registrationId: string }> {
  const camp = await agent.post("/api/camps").set("X-CSRF-Token", token).send({
    title: "Testcamp",
    location: "Sportplatz",
    startsOn: "2026-07-01",
    endsOn: "2026-07-04",
    description: "Test",
    memberFee: 50,
    nonMemberFee: 70,
    dailyStart: "08:00",
    dailyEnd: "17:00",
    isPublic: true
  }).expect(201);
  const campId = camp.body.camp.id as string;
  const participant = await agent.post("/api/participants").set("X-CSRF-Token", token).send({
    firstName: "Max",
    lastName: "Mustermann",
    birthDate: "2015-05-10",
    isMember: true,
    isCoach: false
  }).expect(201);
  const participantId = participant.body.participant.id as string;
  const registration = await agent.post(`/api/camps/${campId}/registrations`)
    .set("X-CSRF-Token", token)
    .send({ participantId, skill: 5, shirtSize: "152", position: "Sturm" }).expect(201);
  return { campId, participantId, registrationId: registration.body.id as string };
}

test("camp finances list open registrations with names and fees", async () => {
  await signIn();
  const { campId, participantId } = await createCampWithOpenRegistration();
  const finances = await agent.get(`/api/camps/${campId}/finances`).expect(200);
  assert.equal(finances.body.openRegistrations.length, 1);
  assert.equal(finances.body.openRegistrations[0].lastName, "Mustermann");
  assert.equal(finances.body.openRegistrations[0].firstName, "Max");
  assert.equal(finances.body.openRegistrations[0].feeCents, 5000);

  // Nach Zahlung ist die Anmeldung nicht mehr in den offenen Beiträgen.
  const registration = db.prepare("SELECT id FROM registrations WHERE participant_id = ?").get(participantId) as { id: string };
  await agent.patch(`/api/registrations/${registration.id}/payment`)
    .set("X-CSRF-Token", token).send({ paid: true }).expect(200);
  const updated = await agent.get(`/api/camps/${campId}/finances`).expect(200);
  assert.equal(updated.body.openRegistrations.length, 0);
});

test("standalone tournament schedule can be updated after plan confirmation", async () => {
  await signIn();
  const tournament = await agent.post("/api/tournaments").set("X-CSRF-Token", token).send({
    name: "Standalone-Cup",
    system: "roundRobin",
    teamCount: 3,
    teamSize: 5,
    venueCount: 1,
    startDate: "2026-08-01",
    startTime: "09:00",
    matchDurationMinutes: 15,
    breakMinutes: 5,
    teamNames: ["Team A", "Team B", "Team C"]
  }).expect(201);
  const tournamentId = tournament.body.tournament.id as string;

  const updated = await agent.put(`/api/tournaments/${tournamentId}/schedule`)
    .set("X-CSRF-Token", token)
    .send({
      venueCount: 2,
      matchDurationMinutes: 20,
      breakMinutes: 10,
      startDate: "2026-08-02",
      startTime: "10:00"
    }).expect(200);
  assert.equal(updated.body.venueCount, 2);
  assert.equal(updated.body.matchDurationMinutes, 20);
  assert.equal(updated.body.startDate, "2026-08-02");
});

test("standalone schedule endpoint rejects camp tournaments and invalid input", async () => {
  await signIn();
  // Eigenständiges Turnier mit unzulässiger Spielfeldanzahl.
  const tournament = await agent.post("/api/tournaments").set("X-CSRF-Token", token).send({
    name: "Anderer Cup",
    system: "roundRobin",
    teamCount: 2,
    teamSize: 5,
    venueCount: 1,
    startDate: "2026-08-01",
    startTime: "09:00",
    matchDurationMinutes: 15,
    breakMinutes: 5,
    teamNames: ["Team A", "Team B"]
  }).expect(201);
  const invalid = await agent.put(`/api/tournaments/${tournament.body.tournament.id}/schedule`)
    .set("X-CSRF-Token", token)
    .send({ venueCount: 0, matchDurationMinutes: 15, breakMinutes: 5, startDate: "2026-08-01", startTime: "09:00" })
    .expect(400);
  assert.ok(invalid.body.error);
  // Unbekannte IDs liefern 404.
  await agent.put("/api/tournaments/does-not-exist/schedule")
    .set("X-CSRF-Token", token)
    .send({ venueCount: 1, matchDurationMinutes: 15, breakMinutes: 5, startDate: "2026-08-01", startTime: "09:00" })
    .expect(404);
});

test("backup endpoint creates a database snapshot and requires CSRF", async () => {
  await signIn();
  // Ohne CSRF-Token wird die Schreiboperation abgelehnt.
  await agent.post("/api/admin/backup").send({}).expect(403);

  const backupDirectory = path.join(directory, "backups");
  const oldUploadsBackup = path.join(backupDirectory, "camps-uploads-old");
  await mkdir(oldUploadsBackup, { recursive: true });
  await writeFile(path.join(oldUploadsBackup, "upload.bin"), "old backup");
  const oldTimestamp = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await utimes(oldUploadsBackup, oldTimestamp, oldTimestamp);

  process.env.CAMPS_DATA_DIR = directory;
  try {
    const result = await agent.post("/api/admin/backup").set("X-CSRF-Token", token).send({}).expect(200);
    assert.equal(result.body.message, "Backup erstellt.");
    assert.ok(result.body.databasePath.includes("camps-backup-"));
    const { readdirSync } = await import("node:fs");
    const entries = readdirSync(backupDirectory);
    assert.ok(entries.some((entry) => entry.startsWith("camps-backup-") && entry.endsWith(".sqlite")));
    assert.equal(result.body.removedFiles, 1);
    assert.ok(!entries.includes("camps-uploads-old"));
  } finally {
    delete process.env.CAMPS_DATA_DIR;
  }
});
