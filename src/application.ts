import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import express, { type ErrorRequestHandler, type NextFunction, type Response } from "express";
import session from "express-session";
import bcrypt from "bcryptjs";
import Database from "better-sqlite3";
import multer from "multer";
import QRCode from "qrcode";
import PDFDocument from "pdfkit";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { InvalidStoredFileError, LocalFileStore } from "./local-file-store";
import { ageOn, snakeDraft, type GroupMode } from "./groups";
import type { RegistrationEmail, RegistrationMailer } from "./registration-mailer";
import { enqueueEmail } from "./email-queue";
import { formatGermanDate, germanCalendarDate } from "./date-format";
import {
  defaultRegistrationEmailTemplates,
  registrationEmailPlaceholders,
  renderEmailTemplate,
  type RegistrationEmailTemplate,
  type RegistrationEmailType
} from "./email-templates";
import { renderNewsletterMarkdown, renderNewsletterPlainText } from "./newsletter-markdown";
import { createBackup } from "./backup";
import type { AppOptions, CampRecord, ParticipantRecord, UserRecord } from "./types";
import {
  asyncRoute, countAdmins, destroySession, invalidateUserSessions, isRealDate, likePattern,
  regenerateSession, requireAdmin, requireAuth, requireCsrf, routeId
} from "./helpers";
import { buildTournamentPdf } from "./tournament-pdf";
import type { EliminationBracket, TournamentMatch } from "./tournament-types";

declare module "express-session" {
  interface SessionData {
    userId?: string;
    role?: "user" | "admin";
    csrfToken?: string;
    galleryAccess?: Record<string, true>;
  }
}

const timePattern = /^([01]\d|2[0-3]):(00|15|30|45)$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const registrationPositions = ["Torwart", "Abwehr", "Mittelfeld", "Sturm"] as const;
const badgeThresholdsByAge = {
  child: [230, 180, 130],
  youth: [240, 190, 140],
  adult: [250, 200, 150]
} as const;
const scheduleCategories = [
  "Anreise", "Begrüßung", "Aufwärmen", "Training", "Technik", "Taktik",
  "Turnier", "Spiel", "Pause", "Essen", "Freizeit", "Abschluss", "Abreise"
] as const;
const scheduleActivityInput = z.object({
  date: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Datum eingeben."),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
  startsAt: z.string().regex(timePattern, "Uhrzeiten müssen im 15-Minuten-Raster liegen."),
  endsAt: z.string().regex(timePattern, "Uhrzeiten müssen im 15-Minuten-Raster liegen."),
  location: z.string().max(160).default(""),
  category: z.enum(scheduleCategories),
  coachIds: z.array(z.string().uuid()).max(20).default([])
}).refine((activity) => activity.endsAt > activity.startsAt, {
  message: "Die Endzeit muss nach der Startzeit liegen.",
  path: ["endsAt"]
}).refine((activity) => new Set(activity.coachIds).size === activity.coachIds.length, {
  message: "Trainer dürfen nicht doppelt zugewiesen werden.",
  path: ["coachIds"]
});
const groupModeSchema = z.enum(["skill", "temporarySkill", "age", "ageDescending", "skillDescending", "temporarySkillDescending", "random"]);
const groupPreviewInput = z.object({
  name: z.string().trim().min(1).max(120).default("Neue Gruppierung"),
  mode: groupModeSchema,
  eventDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Datum eingeben."),
  teamCount: z.number().int().min(2).max(16),
  includeAbsent: z.boolean().default(false),
  registrationIds: z.array(z.string().uuid()).max(300).default([]),
  participantIds: z.array(z.string().uuid()).max(300).default([]),
  temporarySkills: z.array(z.object({
    registrationId: z.string().uuid().optional(),
    participantId: z.string().uuid().optional(),
    skill: z.number().int().min(1).max(10)
  })).max(300).default([])
}).refine((input) => input.registrationIds.length + input.participantIds.length > 0, {
  message: "Wähle mindestens eine Person oder einen Trainer aus.",
  path: ["registrationIds"]
}).refine((input) => new Set(input.registrationIds).size === input.registrationIds.length, {
  message: "Teilnehmende dürfen nicht doppelt ausgewählt werden.",
  path: ["registrationIds"]
}).refine((input) => new Set(input.participantIds).size === input.participantIds.length, {
  message: "Trainer dürfen nicht doppelt ausgewählt werden.",
  path: ["participantIds"]
}).refine((input) => new Set(input.temporarySkills.map((entry) => entry.registrationId ?? entry.participantId)).size === input.temporarySkills.length, {
  message: "Temporäre Skills dürfen pro Anmeldung nur einmal angegeben werden.",
  path: ["temporarySkills"]
});
const groupSaveInput = z.object({
  name: z.string().trim().min(1).max(120),
  mode: groupModeSchema,
  eventDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Datum eingeben."),
  teamCount: z.number().int().min(2).max(16),
  includeAbsent: z.boolean().default(false),
  teams: z.array(z.object({
    name: z.string().trim().min(1).max(80),
    members: z.array(z.object({
      registrationId: z.string().uuid().nullable().optional(),
      participantId: z.string().uuid().nullable().optional(),
      temporarySkill: z.number().int().min(1).max(10).nullable()
    }).refine((member) => (Boolean(member.registrationId) !== Boolean(member.participantId)), {
      message: "Jedes Gruppenmitglied benötigt genau eine Teilnehmer- oder Trainer-ID."
    })).max(300)
  })).min(2).max(16)
}).refine((input) => input.teams.length === input.teamCount, {
  message: "Die Teamanzahl stimmt nicht mit der Konfiguration überein.",
  path: ["teams"]
}).refine((input) => {
  const ids = input.teams.flatMap((team) => team.members.map((member) =>
    member.registrationId ? `r:${member.registrationId}` : `p:${member.participantId}`));
  return new Set(ids).size === ids.length;
}, {
  message: "Jede Anmeldung oder jeder Trainer darf nur einem Team zugewiesen werden.",
  path: ["teams"]
});
const tournamentInput = z.object({
  name: z.string().trim().min(1).max(120),
  system: z.enum(["roundRobin", "singleElimination", "doubleElimination", "worldCup"]),
  teamCount: z.number().int().min(2).max(32),
  teamSize: z.number().int().min(1).max(30),
  venueCount: z.number().int().min(1).max(32),
  groupSize: z.number().int().min(2).max(16).default(4),
  qualifiersPerGroup: z.number().int().min(1).max(16).default(2),
  thirdPlaceMatch: z.boolean().default(false),
  matchDurationMinutes: z.number().int().min(1).max(300).default(15),
  breakMinutes: z.number().int().min(0).max(240).default(5),
  startDate: z.string().regex(datePattern).optional(),
  startTime: z.string().regex(timePattern).default("09:00")
});
const standaloneTournamentInput = tournamentInput.extend({
  location: z.string().trim().max(160).default(""),
  organizerName: z.string().trim().max(120).default(""),
  isPublic: z.boolean().default(false),
  teamNames: z.array(z.string().trim().min(1).max(80)).min(2).max(32).optional()
}).superRefine((input, context) => {
  if (input.teamNames && input.teamNames.length !== input.teamCount) {
    context.addIssue({ code: "custom", message: "Bitte für jede Mannschaft genau einen Namen angeben." });
  }
  if (input.teamNames && new Set(input.teamNames.map((name) => name.toLocaleLowerCase("de")).values()).size !== input.teamNames.length) {
    context.addIssue({ code: "custom", message: "Die Mannschaftsnamen müssen eindeutig sein." });
  }
});
const tournamentDisplaySettingsInput = z.object({
  isPublic: z.boolean(),
  showPlayerNames: z.boolean(),
  organizerName: z.string().trim().max(120),
  beamerLayoutMode: z.enum(["compact", "enlarged", "grid"]).optional(),
  beamerAdEnabled: z.boolean().optional(),
  beamerAdDurationSeconds: z.number().int().min(5).max(120).optional()
});
const tournamentPlayerInput = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  skill: z.number().int().min(1).max(10).default(5)
});
const tournamentAssignmentsInput = z.object({
  assignments: z.array(z.object({
    playerId: z.string().uuid(),
    teamId: z.string().uuid()
  })).min(1).max(300)
}).refine((input) => new Set(input.assignments.map((entry) => entry.playerId)).size === input.assignments.length, {
  message: "Jede Person darf nur einem Team zugewiesen werden."
});
const tournamentScheduleInput = z.object({
  venueCount: z.number().int().min(1).max(32),
  matchDurationMinutes: z.number().int().min(1).max(300),
  breakMinutes: z.number().int().min(0).max(240),
  startDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Turnierdatum eingeben."),
  startTime: z.string().regex(timePattern)
});
const startWorldCupKnockoutInput = z.object({
  qualifyingTeamIds: z.array(z.string().uuid()).min(2, "Wähle mindestens zwei Teams für die K.-o.-Phase aus.").max(32),
  thirdPlaceMatch: z.boolean(),
  schedule: tournamentScheduleInput
}).refine((input) => new Set(input.qualifyingTeamIds).size === input.qualifyingTeamIds.length, {
  message: "Ein Team darf nur einmal für die K.-o.-Phase ausgewählt werden."
});
const tournamentTeamInput = z.object({ name: z.string().trim().min(1).max(80) });
const tournamentMemberInput = z.object({ registrationId: z.string().uuid() });
const campInput = z.object({
  title: z.string().trim().min(1).max(120),
  location: z.string().trim().min(1).max(160),
  startsOn: z.string().regex(datePattern),
  endsOn: z.string().regex(datePattern),
  description: z.string().max(5000).default(""),
  promoMarkdown: z.string().max(10000).default(""),
  club: z.string().trim().max(160).default(""),
  memberFee: z.number().finite().min(0).max(99999.99),
  nonMemberFee: z.number().finite().min(0).max(99999.99),
  dailyStart: z.string().regex(timePattern),
  dailyEnd: z.string().regex(timePattern),
  maxParticipants: z.number().int().min(1).max(10000).nullable().default(null),
  shirtAvailable: z.boolean().default(true),
  isPublic: z.boolean().default(false),
  registrationOpen: z.boolean().default(false),
  bankTransferEnabled: z.boolean().default(false),
  paymentRecipient: z.string().trim().max(120).default(""),
  paymentIban: z.string().trim().max(34).default(""),
  paymentBic: z.string().trim().max(11).default(""),
  paymentReference: z.string().trim().max(140).default(""),
  paymentLinkLabel: z.string().trim().max(40).default(""),
  paymentLinkUrl: z.union([
    z.string().trim().url().max(500).refine((value) => /^https?:\/\//i.test(value), "Nur HTTP- oder HTTPS-Links sind erlaubt."),
    z.literal("")
  ]).default(""),
  cashPayment: z.boolean().default(false)
}).refine((input) => input.endsOn >= input.startsOn, {
  message: "Das Enddatum darf nicht vor dem Startdatum liegen.",
  path: ["endsOn"]
}).refine((input) => isRealDate(input.startsOn) && isRealDate(input.endsOn), {
  message: "Bitte gültige Kalenderdaten eingeben.",
  path: ["startsOn"]
}).refine((input) => input.dailyEnd > input.dailyStart, {
  message: "Die tägliche Endzeit muss nach der Anfangszeit liegen.",
  path: ["dailyEnd"]
}).refine((input) => !input.registrationOpen || input.isPublic, {
  message: "Anmeldungen über das öffentliche Portal sind nur für öffentlich freigegebene Camps möglich.",
  path: ["registrationOpen"]
}).refine((input) => !input.bankTransferEnabled ||
  Boolean(input.paymentRecipient && input.paymentIban && input.paymentBic && input.paymentReference), {
  message: "Für Überweisung müssen Empfänger, IBAN, BIC und Verwendungszweck ausgefüllt werden.",
  path: ["paymentIban"]
}).refine((input) => Boolean(input.paymentLinkLabel) === Boolean(input.paymentLinkUrl), {
  message: "Für den Zahlungslink müssen Anbieter und URL gemeinsam angegeben werden.",
  path: ["paymentLinkUrl"]
}).refine((input) => !input.registrationOpen ||
  input.bankTransferEnabled || Boolean(input.paymentLinkUrl) || input.cashPayment, {
  message: "Für Online-Anmeldungen muss mindestens eine Zahlungsart hinterlegt sein.",
  path: ["registrationOpen"]
});
const participantInput = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  birthDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Geburtsdatum eingeben."),
  address: z.string().max(250).default(""),
  email: z.union([z.string().email().max(254), z.literal("")]).default(""),
  phone: z.string().max(40).default(""),
  emergencyPhone: z.string().max(40).default(""),
  isMember: z.boolean().default(false),
  isCoach: z.boolean().default(false),
  isCaregiver: z.boolean().default(false),
  preferredFoot: z.enum(["", "links", "rechts", "beidseitig"]).default(""),
  favoriteClub: z.string().trim().max(120).default(""),
  homeClub: z.string().trim().max(120).default(""),
  team: z.string().trim().max(120).default(""),
  allergies: z.string().max(2000).default(""),
  foodNotes: z.string().max(2000).default(""),
  notes: z.string().max(5000).default("")
});
const publicRegistrationRequestInput = z.object({
  campId: z.string().uuid(),
  childFirstName: z.string().trim().min(1).max(80),
  childLastName: z.string().trim().min(1).max(80),
  childBirthDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Geburtsdatum eingeben."),
  guardianName: z.string().trim().min(1).max(120),
  guardianEmail: z.string().trim().email().max(254),
  guardianPhone: z.string().trim().min(1).max(40),
  address: z.string().trim().min(1).max(250),
  emergencyPhone: z.string().trim().max(40).default(""),
  shirtSize: z.enum(["140", "152", "164", "S", "M", "L"]).optional(),
  position: z.enum(registrationPositions),
  preferredFoot: z.enum(["", "links", "rechts", "beidseitig"]).default(""),
  favoriteClub: z.string().trim().max(120).default(""),
  homeClub: z.string().trim().max(120).default(""),
  team: z.string().trim().max(120).default(""),
  isMember: z.boolean(),
  allergies: z.string().trim().max(2000).default(""),
  foodNotes: z.string().trim().max(2000).default(""),
  notes: z.string().trim().max(5000).default(""),
  emailConsent: z.literal(true)
});
const newsletterSubscriptionInput = z.object({
  email: z.string().trim().email().max(254),
  consent: z.literal(true)
});
const newsletterCampaignInput = z.object({
  subject: z.string().trim().min(1).max(200).refine((value) => !/[\r\n]/.test(value), "Der Betreff darf keine Zeilenumbrüche enthalten."),
  body: z.string().trim().min(1).max(20000),
  audience: z.enum(["all", "camp", "paid", "unpaid", "newsletter"]),
  campId: z.string().uuid().optional()
}).superRefine((input, context) => {
  const campAudience = ["camp", "paid", "unpaid"].includes(input.audience);
  if (campAudience && !input.campId) {
    context.addIssue({ code: "custom", message: "Bitte für diese Empfängergruppe ein Camp auswählen.", path: ["campId"] });
  }
  if (!campAudience && input.campId) {
    context.addIssue({ code: "custom", message: "Für diese Empfängergruppe darf kein einzelnes Camp angegeben werden.", path: ["campId"] });
  }
}).refine((input) => [...input.body.matchAll(/!\[[^\]]*\]\(newsletter-image:[0-9a-f-]{36}\)/gi)].length <= 5, {
  message: "Ein Newsletter darf höchstens fünf Bilder enthalten.",
  path: ["body"]
});
const newsletterAddressImportInput = z.object({
  addresses: z.string().trim().min(1).max(30000)
});
const newsletterAudienceInput = z.object({
  audience: z.enum(["all", "camp", "paid", "unpaid", "newsletter"]),
  campId: z.string().uuid().optional()
}).superRefine((input, context) => {
  const campAudience = ["camp", "paid", "unpaid"].includes(input.audience);
  if (campAudience && !input.campId) {
    context.addIssue({ code: "custom", message: "Bitte für diese Empfängergruppe ein Camp auswählen.", path: ["campId"] });
  }
  if (!campAudience && input.campId) {
    context.addIssue({ code: "custom", message: "Für diese Empfängergruppe darf kein einzelnes Camp angegeben werden.", path: ["campId"] });
  }
});
const registrationEmailTemplateInput = z.object({
  subject: z.string().trim().min(1).max(200).refine((value) => !/[\r\n]/.test(value), "Der Betreff darf keine Zeilenumbrüche enthalten."),
  body: z.string().trim().min(1).max(20000)
});
const registrationRequestDecisionInput = z.union([
  z.object({
    decision: z.literal("approve"),
    participantId: z.string().uuid().nullable(),
    preferredFoot: z.enum(["", "links", "rechts", "beidseitig"]),
    favoriteClub: z.string().trim().max(120),
    isMember: z.boolean()
  }),
  z.object({ decision: z.literal("reject") })
]);
const registrationDetailsInput = z.object({
  skill: z.number().int().min(1).max(10),
  shirtSize: z.string().max(20),
  position: z.enum(registrationPositions),
  allergies: z.string().max(2000),
  notes: z.string().max(5000),
  paymentStatus: z.enum(["open", "paid"]),
  paidOn: z.string().refine((value) => value === "" || (datePattern.test(value) && isRealDate(value)), "Bitte ein gültiges Zahlungsdatum eingeben.")
}).refine((input) => input.paymentStatus === "paid" ? input.paidOn !== "" : input.paidOn === "", {
  message: "Für bezahlte Anmeldungen ist ein Zahlungsdatum erforderlich; offene Zahlungen haben kein Zahlungsdatum.",
  path: ["paidOn"]
});
const financeEntryInput = z.object({
  type: z.enum(["income", "expense"]),
  amount: z.number().finite().min(0).max(99_999_999.99)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-7,
      "Beträge dürfen höchstens zwei Nachkommastellen haben."),
  description: z.string().trim().min(1).max(240),
  date: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Buchungsdatum eingeben."),
  category: z.string().trim().min(1).max(80)
});
const badgeScoreInput = z.object({
  dribbling: z.number().int().min(0).max(60),
  shortPass: z.number().int().min(0).max(60),
  heading: z.number().int().min(0).max(60),
  crossing: z.number().int().min(0).max(60),
  penalty: z.number().int().min(0).max(60)
});
const dfbBadgeStations = [
  { name: "Dribbeln", maxScore: 60 },
  { name: "Kurzpass", maxScore: 60 },
  { name: "Kopfball", maxScore: 60 },
  { name: "Flanke", maxScore: 60 },
  { name: "Elfmeter", maxScore: 60 }
] as const;
type BadgeStation = { name: string; maxScore: number };
const badgeResultInput = z.object({
  campId: z.string().uuid(),
  eventName: z.string().trim().min(1).max(120),
  eventDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Prüfungsdatum eingeben.")
}).merge(badgeScoreInput);
const badgeEventInput = z.object({
  name: z.string().trim().min(1).max(120),
  eventDate: z.string().regex(datePattern).refine(isRealDate, "Bitte ein gültiges Prüfungsdatum eingeben."),
  type: z.enum(["dfb", "neutral"]).default("dfb"),
  stations: z.array(z.object({
    name: z.string().trim().min(1).max(80),
    maxScore: z.number().int().min(1).max(10000)
  })).min(1).max(10).optional()
}).refine((input) => input.type !== "neutral" || Boolean(input.stations?.length), {
  message: "Für ein neutrales Event müssen 1 bis 10 Stationen mit Punkte-Obergrenze angegeben werden.",
  path: ["stations"]
}).refine((input) => input.type !== "dfb" || input.stations === undefined, {
  message: "Die fünf DFB-Stationen sind fest vorgegeben.",
  path: ["stations"]
}).refine((input) => !input.stations ||
  new Set(input.stations.map((station) => station.name.toLocaleLowerCase("de"))).size === input.stations.length, {
  message: "Stationsnamen müssen eindeutig sein.",
  path: ["stations"]
});
const badgeEventScoresInput = z.object({
  participantId: z.string().uuid(),
  scores: z.array(z.number().int().min(0).max(10000)).min(1).max(10)
});
const badgeEventLegacyResultInput = badgeScoreInput.extend({ participantId: z.string().uuid() });
const badgeEventResultInput = z.union([badgeEventScoresInput, badgeEventLegacyResultInput]);
const campAttendanceInput = z.object({
  action: z.enum(["checkIn", "checkOut", "absence"]),
  reason: z.string().trim().max(250).default("")
});
const trainingCategories = ["Allgemein", "Aufwärmen", "Technik", "Taktik", "Kondition", "Spielformen"] as const;
const trainingResourceInput = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().max(4000).default(""),
  category: z.enum(trainingCategories),
  coachIds: z.preprocess((value) => Array.isArray(value) ? value
    : typeof value === "string" ? [value] : [], z.array(z.string().uuid()).max(20)
    .refine((ids) => new Set(ids).size === ids.length, "Trainer dürfen nicht doppelt zugewiesen werden."))
});
const galleryImageInput = z.object({
  title: z.string().trim().min(1).max(120),
  isPublic: z.boolean()
});
const gallerySettingsInput = z.object({
  isPublic: z.boolean(),
  showOnHomepage: z.boolean(),
  uploadEnabled: z.boolean(),
  accessEnabled: z.boolean().default(false),
  accessCode: z.string().trim().max(20).default("")
}).refine((settings) => !settings.showOnHomepage || settings.isPublic, {
  message: "Die Galerie muss veröffentlicht sein, bevor sie auf der Camp-Startseite angezeigt werden kann.",
  path: ["showOnHomepage"]
}).refine((settings) => !settings.accessEnabled || settings.accessCode.length > 0, {
  message: "Bitte einen Zugangscode oder eine PIN für den Passwortschutz angeben.",
  path: ["accessCode"]
});
const galleryUnlockInput = z.object({ code: z.string().trim().min(1).max(20) });
const publicGalleryUploadInput = z.object({
  title: z.string().trim().max(120).default("")
});
const participantDocumentInput = z.object({
  registrationId: z.union([z.string().uuid(), z.literal("")]).default(""),
  documentType: z.string().trim().min(1).max(80)
});

export function createApplication(options: AppOptions): express.Express {
  const app = express();
  const { db, fileStore } = options;
  const registrationMailer = options.registrationMailer
    ? withTeamCampBranding(options.registrationMailer)
    : undefined;
  const storage = createSqliteSessionStore(db);

  if (options.trustProxy) app.set("trust proxy", options.trustProxy);
  app.disable("x-powered-by");
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        "img-src": ["'self'", "data:"]
      }
    }
  }));
  app.use(express.json({ limit: "32kb" }));
  app.use(express.urlencoded({ extended: false, limit: "8kb" }));
  app.get("/turnier/:token", (_request, response) => {
    response.set("Cache-Control", "no-store")
      .sendFile("index.html", { root: path.resolve(__dirname, "../public") });
  });
  app.get("/turnier/:token/beamer", (_request, response) => {
    response.set("Cache-Control", "no-store")
      .sendFile("index.html", { root: path.resolve(__dirname, "../public") });
  });
  app.get("/turnier-intern/:id/beamer", (_request, response) => {
    response.set("Cache-Control", "no-store")
      .sendFile("index.html", { root: path.resolve(__dirname, "../public") });
  });
  app.use(express.static(path.resolve(__dirname, "../public"), { index: "index.html" }));
  app.use(session({
    name: "camp.sid",
    secret: options.sessionSecret,
    store: storage,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: options.production ?? false,
      maxAge: 8 * 60 * 60 * 1000
    }
  }));

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Zu viele Anmeldeversuche. Bitte später erneut versuchen." }
  });
  const logoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 3 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (!["image/jpeg", "image/png", "image/gif"].includes(file.mimetype)) {
        callback(new Error("Erlaubt sind JPEG-, PNG- und GIF-Bilder."));
        return;
      }
      callback(null, true);
    }
  }).single("logo");
  const beamerAdUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 30 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (!["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm"].includes(file.mimetype)) {
        callback(new Error("Erlaubt sind JPEG-, PNG-, WebP-, MP4- und WebM-Dateien."));
        return;
      }
      callback(null, true);
    }
  }).single("ad");
  const campFlyerUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 12 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (!["application/pdf", "image/jpeg", "image/png", "image/gif"].includes(file.mimetype)) {
        callback(new Error("Erlaubt sind für Camp-Flyer PDF-, JPEG-, PNG- oder GIF-Dateien."));
        return;
      }
      callback(null, true);
    }
  }).single("flyer");
  const participantDocumentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (!["application/pdf", "image/jpeg", "image/png", "image/gif"].includes(file.mimetype)) {
        callback(new Error("Erlaubt sind PDF-, JPEG-, PNG- und GIF-Dateien."));
        return;
      }
      callback(null, true);
    }
  }).single("document");
  const trainingDocumentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (file.mimetype !== "application/pdf") {
        callback(new Error("Für Trainingsmaterial sind ausschließlich PDF-Dateien erlaubt."));
        return;
      }
      callback(null, true);
    }
  }).single("document");
  const galleryImageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (!["image/jpeg", "image/png", "image/gif"].includes(file.mimetype)) {
        callback(new Error("Erlaubt sind JPEG-, PNG- und GIF-Bilder."));
        return;
      }
      callback(null, true);
    }
  }).single("image");
  const newsletterImageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 4 * 1024 * 1024, files: 1 },
    fileFilter: (_request, file, callback) => {
      if (!["image/jpeg", "image/png", "image/gif"].includes(file.mimetype)) {
        callback(new Error("Für Newsletter-Bilder sind JPEG, PNG oder GIF erlaubt."));
        return;
      }
      callback(null, true);
    }
  }).single("image");
  const publicGalleryUploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 12,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Zu viele Uploads. Bitte später erneut versuchen." }
  });
  const publicRegistrationRequestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Zu viele Anmeldeanfragen. Bitte später erneut versuchen." }
  });
  const newsletterSubscriptionLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Zu viele Newsletter-Anfragen. Bitte später erneut versuchen." }
  });

  app.get("/healthz", (request, response) => {
    response.json({ status: "ok", uptime: process.uptime() });
  });

  app.post("/api/admin/backup", requireAdmin(db), requireCsrf, asyncRoute(async (request, response) => {
    const dataDirectory = path.resolve(process.env.CAMPS_DATA_DIR ?? ".data");
    const result = await createBackup(dataDirectory, db);
    response.json({
      message: "Backup erstellt.",
      databasePath: result.databasePath,
      removedFiles: result.removedFiles
    });
  }));

  app.get("/readyz", (request, response) => {
    try {
      db.prepare("SELECT 1").get();
      response.json({ status: "ok", database: "connected" });
    } catch {
      response.status(503).json({ status: "error", database: "unreachable" });
    }
  });

  app.get("/api/csrf", (request, response) => {
    request.session.csrfToken ??= randomBytes(32).toString("hex");
    response.json({ token: request.session.csrfToken });
  });

  app.post("/api/auth/login", loginLimiter, asyncRoute(async (request, response) => {
    const input = z.object({
      username: z.string().trim().min(1).max(80),
      password: z.string().min(1).max(200)
    }).safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: "Benutzername und Passwort sind erforderlich." });
      return;
    }

    const user = db.prepare("SELECT id, username, password_hash, role FROM users WHERE username = ?")
      .get(input.data.username) as UserRecord | undefined;
    if (!user || !(await bcrypt.compare(input.data.password, user.password_hash))) {
      response.status(401).json({ error: "Benutzername oder Passwort ist falsch." });
      return;
    }

    await regenerateSession(request);
    request.session.userId = user.id;
    request.session.role = user.role;
    request.session.csrfToken = randomBytes(32).toString("hex");
    response.json({ user: { id: user.id, username: user.username, role: user.role }, csrfToken: request.session.csrfToken });
  }));

  app.post("/api/auth/logout", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    await destroySession(request);
    response.clearCookie("camp.sid", { httpOnly: true, sameSite: "lax", secure: options.production ?? false });
    response.status(204).end();
  }));

  app.get("/api/auth/me", (request, response) => {
    if (!request.session.userId) {
      response.status(401).json({ error: "Anmeldung erforderlich." });
      return;
    }
    const user = db.prepare("SELECT id, username, role FROM users WHERE id = ?")
      .get(request.session.userId) as Pick<UserRecord, "id" | "username" | "role"> | undefined;
    if (!user) {
      response.status(401).json({ error: "Sitzung ist nicht mehr gültig." });
      return;
    }
    response.json({ user });
  });

  app.post("/api/auth/password", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const input = z.object({
      currentPassword: z.string().min(1).max(200),
      newPassword: z.string().min(12).max(200)
    }).safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: "Das neue Passwort muss mindestens 12 Zeichen lang sein." });
      return;
    }
    const user = db.prepare("SELECT id, password_hash FROM users WHERE id = ?")
      .get(request.session.userId) as { id: string; password_hash: string } | undefined;
    if (!user || !(await bcrypt.compare(input.data.currentPassword, user.password_hash))) {
      response.status(400).json({ error: "Das aktuelle Passwort ist nicht korrekt." });
      return;
    }
    const passwordHash = await bcrypt.hash(input.data.newPassword, 12);
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, user.id);
    invalidateUserSessions(db, user.id);
    const role = db.prepare("SELECT role FROM users WHERE id = ?").get(user.id) as { role: "user" | "admin" };
    await regenerateSession(request);
    request.session.userId = user.id;
    request.session.role = role.role;
    request.session.csrfToken = randomBytes(32).toString("hex");
    response.json({ csrfToken: request.session.csrfToken });
  }));

  app.get("/api/admin/users", requireAdmin(db), (_request, response) => {
    const users = db.prepare("SELECT id, username, role, created_at AS createdAt FROM users ORDER BY username COLLATE NOCASE")
      .all();
    response.json({ users });
  });

  app.post("/api/admin/users", requireAdmin(db), requireCsrf, asyncRoute(async (request, response) => {
    const input = z.object({
      username: z.string().trim().min(3).max(80).regex(/^[\p{L}\p{N}._-]+$/u),
      password: z.string().min(12).max(200),
      role: z.enum(["user", "admin"])
    }).safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: input.error.issues[0]?.message ?? "Ungültige Benutzerangaben." });
      return;
    }
    const passwordHash = await bcrypt.hash(input.data.password, 12);
    const user = { id: randomUUID(), username: input.data.username, role: input.data.role };
    try {
      db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)")
        .run(user.id, user.username, passwordHash, user.role);
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: users.username")) {
        response.status(409).json({ error: "Dieser Benutzername ist bereits vergeben." });
        return;
      }
      throw error;
    }
    response.status(201).json({ user });
  }));

  app.patch("/api/admin/users/:id/role", requireAdmin(db), requireCsrf, (request, response) => {
    const userId = routeId(request, "id");
    if (request.session.userId === userId) {
      response.status(409).json({ error: "Die eigene Rolle kann nicht geändert werden." });
      return;
    }
    const input = z.object({ role: z.enum(["user", "admin"]) }).safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: "Ungültige Rolle." });
      return;
    }
    const target = db.prepare("SELECT role FROM users WHERE id = ?").get(userId) as { role: string } | undefined;
    if (!target) {
      response.status(404).json({ error: "Benutzerkonto nicht gefunden." });
      return;
    }
    if (target.role === "admin" && input.data.role === "user" && countAdmins(db) <= 1) {
      response.status(409).json({ error: "Der letzte Administrator kann nicht herabgestuft werden." });
      return;
    }
    db.prepare("UPDATE users SET role = ? WHERE id = ?").run(input.data.role, userId);
    invalidateUserSessions(db, userId);
    response.status(204).end();
  });

  app.post("/api/admin/users/:id/reset-password", requireAdmin(db), requireCsrf, asyncRoute(async (request, response) => {
    const userId = routeId(request, "id");
    if (request.session.userId === userId) {
      response.status(409).json({ error: "Das eigene Passwort kannst du über die Passwortänderung aktualisieren." });
      return;
    }
    const exists = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
    if (!exists) {
      response.status(404).json({ error: "Benutzerkonto nicht gefunden." });
      return;
    }
    const temporaryPassword = randomBytes(18).toString("base64url");
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, userId);
    invalidateUserSessions(db, userId);
    response.json({ temporaryPassword });
  }));

  app.delete("/api/admin/users/:id", requireAdmin(db), requireCsrf, (request, response) => {
    const userId = routeId(request, "id");
    if (request.session.userId === userId) {
      response.status(409).json({ error: "Das eigene Administratorkonto kann hier nicht gelöscht werden." });
      return;
    }
    const target = db.prepare("SELECT role FROM users WHERE id = ?").get(userId) as { role: string } | undefined;
    if (!target) {
      response.status(404).json({ error: "Benutzerkonto nicht gefunden." });
      return;
    }
    if (target.role === "admin" && countAdmins(db) <= 1) {
      response.status(409).json({ error: "Der letzte Administrator kann nicht gelöscht werden." });
      return;
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    invalidateUserSessions(db, userId);
    response.status(204).end();
  });

  app.get("/api/admin/smtp-status", requireAdmin(db), (_request, response) => {
    response.set("Cache-Control", "private, no-store").json({ configured: Boolean(registrationMailer) });
  });

  app.post("/api/admin/smtp-test", requireAdmin(db), requireCsrf, asyncRoute(async (request, response) => {
    const input = z.object({ email: z.string().trim().email().max(254) }).safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: "Bitte eine gültige Empfänger-E-Mail-Adresse eingeben." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "SMTP ist nicht konfiguriert." });
      return;
    }
    try {
      await registrationMailer.verify();
      await registrationMailer.send({
        to: input.data.email,
        subject: "SMTP-Test: TeamCamp",
        text: "Diese Testnachricht bestätigt, dass der SMTP-Mailversand von TeamCamp funktioniert."
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 300) : "Unbekannter SMTP-Fehler.";
      response.status(502).json({ error: `SMTP-Verbindung oder Testmail fehlgeschlagen: ${detail}` });
      return;
    }
    response.json({ sent: true });
  }));

  app.get("/api/admin/email-settings", requireAdmin(db), (_request, response) => {
    const storedTemplates = db.prepare("SELECT email_type AS type, subject, body FROM registration_email_templates")
      .all() as { type: RegistrationEmailType; subject: string; body: string }[];
    const templates = { ...defaultRegistrationEmailTemplates };
    for (const template of storedTemplates) templates[template.type] = {
      subject: template.subject,
      body: template.body
    };
    const campaigns = db.prepare(`SELECT nc.id, nc.subject, nc.recipient_count AS recipientCount,
      nc.sent_count AS sentCount, nc.failed_count AS failedCount, nc.status,
      nc.campaign_type AS campaignType, nc.audience, c.title AS campTitle,
      nc.created_at AS createdAt FROM newsletter_campaigns nc
      LEFT JOIN camps c ON c.id = nc.camp_id ORDER BY nc.created_at DESC LIMIT 20`).all();
    const subscribers = (db.prepare("SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE status = 'confirmed'")
      .get() as { count: number }).count;
    response.set("Cache-Control", "private, no-store").json({
      smtpConfigured: Boolean(registrationMailer),
      templates,
      placeholders: registrationEmailPlaceholders,
      subscriberCount: subscribers,
      camps: db.prepare("SELECT id, title FROM camps ORDER BY starts_on DESC, title COLLATE NOCASE").all(),
      campaigns
    });
  });

  app.put("/api/camps/:id/staff-attendance", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const camp = getScheduleCamp(db, campId);
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const schema = z.object({
      attendance: z.array(z.object({
        staffId: z.string().uuid(),
        date: z.string().regex(datePattern).refine(isRealDate),
        present: z.boolean()
      })).max(10000)
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Ungültige Anwesenheitsdaten." });
      return;
    }
    const save = db.transaction(() => {
      for (const entry of parsed.data.attendance) {
        if (entry.date < camp.starts_on || entry.date > camp.ends_on) continue;
        const staff = db.prepare("SELECT id FROM participants WHERE id = ? AND (is_coach = 1 OR is_caregiver = 1)")
          .get(entry.staffId);
        if (!staff) continue;
        if (entry.present) {
          db.prepare(`INSERT OR IGNORE INTO camp_day_coaches
            (id, camp_id, activity_date, coach_id) VALUES (?, ?, ?, ?)`)
            .run(randomUUID(), campId, entry.date, entry.staffId);
        } else {
          db.prepare("DELETE FROM camp_day_coaches WHERE camp_id = ? AND activity_date = ? AND coach_id = ?")
            .run(campId, entry.date, entry.staffId);
        }
      }
    });
    save();
    response.status(204).end();
  });

  app.get("/api/admin/newsletter/audience", requireAdmin(db), (request, response) => {
    const parsed = newsletterAudienceInput.safeParse({
      ...(typeof request.query.audience === "string" ? { audience: request.query.audience } : {}),
      ...(typeof request.query.campId === "string" && request.query.campId ? { campId: request.query.campId } : {}),
    });
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Newsletter-Zielgruppe." });
      return;
    }
    if (parsed.data.campId && !db.prepare("SELECT 1 FROM camps WHERE id = ?").get(parsed.data.campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const result = getCampaignAudience(db, parsed.data);
    response.set("Cache-Control", "private, no-store").json({
      recipientCount: result.recipients.length,
      missingEmailCount: result.missingEmailCount
    });
  });

  app.post("/api/admin/newsletter/import", requireAdmin(db), requireCsrf, asyncRoute(async (request, response) => {
    const parsed = newsletterAddressImportInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine durch Semikolon getrennte E-Mail-Liste eingeben." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "SMTP ist nicht konfiguriert." });
      return;
    }
    const addresses = [...new Set(parsed.data.addresses.split(/[;\r\n]+/)
      .map((address) => address.trim().toLowerCase()).filter(Boolean))];
    if (!addresses.length || addresses.length > 500) {
      response.status(400).json({ error: "Bitte zwischen 1 und 500 unterschiedliche Adressen eingeben." });
      return;
    }
    const invalidAddresses = addresses.filter((address) => !z.string().email().max(254).safeParse(address).success);
    if (invalidAddresses.length) {
      response.status(400).json({
        error: "Die Liste enthält ungültige E-Mail-Adressen. Bitte korrigiere sie und versuche es erneut.",
        invalidAddresses: invalidAddresses.slice(0, 20)
      });
      return;
    }
    const publicBaseUrl = getPublicBaseUrl(options.publicUrl);
    let alreadyConfirmed = 0;
    let confirmationsSent = 0;
    const failedAddresses: { email: string; error: string }[] = [];
    for (const email of addresses) {
      const existing = db.prepare("SELECT id, status FROM newsletter_subscribers WHERE email = ?")
        .get(email) as { id: string; status: string } | undefined;
      if (existing?.status === "confirmed") {
        alreadyConfirmed += 1;
        continue;
      }
      const id = existing?.id ?? randomUUID();
      const confirmationToken = randomBytes(32).toString("hex");
      const requestedAt = new Date().toISOString();
      db.prepare(`INSERT INTO newsletter_subscribers
        (id, email, status, consent_version, requested_at, confirmed_at, unsubscribed_at, confirmation_token_hash)
        VALUES (?, ?, 'pending', 'newsletter-opt-in-v1', ?, NULL, NULL, ?)
        ON CONFLICT(email) DO UPDATE SET status = 'pending',
          consent_version = excluded.consent_version, requested_at = excluded.requested_at,
          confirmed_at = NULL, unsubscribed_at = NULL,
          confirmation_token_hash = excluded.confirmation_token_hash`)
        .run(id, email, requestedAt, hashToken(confirmationToken));
      const confirmationUrl = `${publicBaseUrl}/api/public/newsletter/confirm?token=${confirmationToken}`;
      try {
        await registrationMailer.send({
          to: email,
          subject: "Newsletter-Anmeldung bestätigen",
          text: `Du wurdest zum TeamCamp-Newsletter eingeladen. Bitte bestätige dein Abo über diesen Link:\n${confirmationUrl}\n\n` +
            "Das Abo wird erst nach deiner Bestätigung aktiviert. Falls du keine Newsletter erhalten möchtest, ignoriere diese E-Mail.",
          html: `<!doctype html><html lang="de"><body><p>Du wurdest zum TeamCamp-Newsletter eingeladen.</p>` +
            `<p>Das Abo wird erst nach deiner Bestätigung aktiviert.</p>` +
            `<p><a href="${escapeEmailHtml(confirmationUrl)}">Newsletter-Anmeldung bestätigen</a></p>` +
            "<p>Falls du keine Newsletter erhalten möchtest, ignoriere diese E-Mail.</p></body></html>"
        });
        confirmationsSent += 1;
      } catch (error) {
        failedAddresses.push({
          email,
          error: error instanceof Error ? error.message.slice(0, 200) : "Unbekannter SMTP-Fehler."
        });
      }
    }
    response.json({
      requestedCount: addresses.length,
      confirmationsSent,
      alreadyConfirmed,
      failedAddresses,
      message: `Bestätigungsmails: ${confirmationsSent} versendet, ${alreadyConfirmed} bereits bestätigt, ${failedAddresses.length} fehlgeschlagen.`
    });
  }));

  app.post("/api/admin/newsletter/preview", requireAdmin(db), requireCsrf, (request, response) => {
    const parsed = z.object({ body: z.string().max(20000) }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Der Nachrichtentext ist zu lang oder ungültig." });
      return;
    }
    const imageIds = [...parsed.data.body.matchAll(/!\[[^\]]*\]\(newsletter-image:([0-9a-f-]{36})\)/gi)]
      .map((match) => match[1]);
    const validImages = imageIds.length
      ? new Set((db.prepare(`SELECT id FROM newsletter_images
        WHERE id IN (${[...new Set(imageIds)].map(() => "?").join(",")})`)
        .all(...new Set(imageIds)) as { id: string }[]).map((image) => image.id))
      : new Set<string>();
    response.set("Cache-Control", "private, no-store").json({
      html: renderNewsletterMarkdown(parsed.data.body, (id) =>
        validImages.has(id) ? `/api/admin/newsletter/images/${id}/content` : undefined)
    });
  });

  app.post("/api/admin/newsletter/images", requireAdmin(db), requireCsrf, (request, response, next) => {
    newsletterImageUpload(request, response, async (error) => {
      if (error) {
        next(error);
        return;
      }
      const upload = request.file;
      if (!upload) {
        response.status(400).json({ error: "Bitte ein Bild auswählen." });
        return;
      }
      try {
        const fileId = await fileStore.saveImage(upload.buffer, upload.mimetype);
        const id = randomUUID();
        try {
          db.prepare(`INSERT INTO newsletter_images (id, file_id, content_type, original_name)
            VALUES (?, ?, ?, ?)`).run(id, fileId, upload.mimetype, path.basename(upload.originalname).slice(0, 180));
        } catch (databaseError) {
          await fileStore.remove(fileId);
          throw databaseError;
        }
        response.status(201).json({ id, originalName: path.basename(upload.originalname).slice(0, 180) });
      } catch (uploadError) {
        next(uploadError);
      }
    });
  });

  app.get("/api/admin/newsletter/images/:id/content", requireAdmin(db), asyncRoute(async (request, response) => {
    const imageId = routeId(request, "id");
    const image = db.prepare(`SELECT file_id AS fileId, content_type AS contentType
      FROM newsletter_images WHERE id = ?`).get(imageId) as { fileId: string; contentType: string } | undefined;
    if (!image) {
      response.status(404).json({ error: "Newsletter-Bild nicht gefunden." });
      return;
    }
    const content = await fileStore.read(image.fileId);
    response.set({
      "Content-Type": image.contentType,
      "Content-Length": String(content.length),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff"
    }).send(content);
  }));

  app.put("/api/admin/email-templates/:type", requireAdmin(db), requireCsrf, (request, response) => {
    const type = registrationEmailType(request.params.type);
    if (!type) {
      response.status(400).json({ error: "Ungültiger Typ für automatische E-Mail." });
      return;
    }
    const parsed = registrationEmailTemplateInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Bitte Betreff und Nachrichtentext prüfen." });
      return;
    }
    const placeholderNames = new Set(Object.keys(registrationEmailPlaceholders[type]));
    const unknownPlaceholder = [...`${parsed.data.subject}\n${parsed.data.body}`.matchAll(/\{\{\s*([a-zA-Z]+)\s*\}\}/g)]
      .map((match) => match[1]).find((name) => !placeholderNames.has(name));
    if (unknownPlaceholder) {
      response.status(400).json({ error: `Unbekannter Platzhalter: {{${unknownPlaceholder}}}.` });
      return;
    }
    db.prepare(`INSERT INTO registration_email_templates (email_type, subject, body, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(email_type) DO UPDATE SET subject = excluded.subject,
        body = excluded.body, updated_at = CURRENT_TIMESTAMP`)
      .run(type, parsed.data.subject, parsed.data.body);
    response.json({ saved: true });
  });

  app.post("/api/admin/newsletter/send", requireAdmin(db), requireCsrf, asyncRoute(async (request, response) => {
    const parsed = newsletterCampaignInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Bitte Betreff und Nachrichtentext prüfen." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "SMTP ist nicht konfiguriert." });
      return;
    }
    if (parsed.data.campId && !db.prepare("SELECT 1 FROM camps WHERE id = ?").get(parsed.data.campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const publicBaseUrl = parsed.data.audience === "newsletter"
      ? getPublicBaseUrl(options.publicUrl)
      : undefined;
    const campaignAudience = getCampaignAudience(db, parsed.data);
    const { recipients, missingEmailCount } = campaignAudience;
    if (!recipients.length) {
      response.status(409).json({
        error: parsed.data.audience === "newsletter"
          ? "Es gibt noch keine bestätigten Newsletter-Abos in dieser Auswahl."
          : "Für diese Camp-Zielgruppe wurde keine erreichbare E-Mail-Adresse gefunden.",
        missingEmailCount
      });
      return;
    }
    const imageReferences = [...parsed.data.body.matchAll(/!\[([^\]]*)\]\(newsletter-image:([0-9a-f-]{36})\)/gi)];
    const imageIds = [...new Set(imageReferences.map((match) => match[2]))];
    const newsletterImages = imageIds.length
      ? db.prepare(`SELECT id, file_id AS fileId, content_type AS contentType
        FROM newsletter_images WHERE id IN (${imageIds.map(() => "?").join(",")})`)
        .all(...imageIds) as { id: string; fileId: string; contentType: string }[]
      : [];
    if (newsletterImages.length !== imageIds.length) {
      response.status(400).json({ error: "Ein eingefügtes Newsletter-Bild wurde nicht gefunden. Bitte füge es erneut ein." });
      return;
    }
    const imageContents = await Promise.all(newsletterImages.map(async (image) => ({
      ...image,
      content: await fileStore.read(image.fileId)
    })));
    const inlineImages = new Map(imageContents.map((image) => [image.id, `newsletter-image-${image.id}`]));
    const attachments = imageContents.map((image) => ({
      filename: `newsletter-image-${image.id}`,
      content: image.content,
      contentType: image.contentType,
      cid: `newsletter-image-${image.id}`
    }));

    const campaignId = randomUUID();
    const createdAt = new Date().toISOString();
    const campaignType = parsed.data.audience === "newsletter" ? "newsletter" : "camp";
    db.prepare(`INSERT INTO newsletter_campaigns
      (id, subject, body, recipient_count, status, created_at, campaign_type, audience, camp_id)
      VALUES (?, ?, ?, ?, 'sending', ?, ?, ?, ?)`)
      .run(campaignId, parsed.data.subject, parsed.data.body, recipients.length, createdAt,
        campaignType, parsed.data.audience, parsed.data.campId ?? null);
    let sentCount = 0;
    let failedCount = 0;
    const failureMessages = new Set<string>();
    const failedRecipients: { email: string; error: string }[] = [];
    for (const recipient of recipients) {
      try {
        const unsubscribeUrl = parsed.data.audience === "newsletter"
          ? newsletterUnsubscribeUrl(publicBaseUrl!, options.sessionSecret, recipient.id!)
          : undefined;
        const htmlBody = newsletterHtml(parsed.data.body, unsubscribeUrl ?? "", inlineImages,
          parsed.data.audience === "newsletter");
        const footerText = unsubscribeUrl
          ? `\n\n---\nDu erhältst diese Nachricht, weil du den Newsletter abonniert hast.\nNewsletter abbestellen: ${unsubscribeUrl}`
          : "\n\n---\nOrganisatorische Camp-Information.";
        await registrationMailer.send({
          to: recipient.email,
          subject: parsed.data.subject,
          text: `${newsletterPlainText(parsed.data.body)}${footerText}`,
          html: htmlBody,
          ...(attachments.length ? { attachments } : {})
        });
        sentCount += 1;
      } catch (error) {
        failedCount += 1;
        const message = error instanceof Error ? error.message.slice(0, 250) : "Unbekannter SMTP-Fehler.";
        failureMessages.add(message);
        failedRecipients.push({ email: recipient.email, error: message });
      }
      db.prepare(`UPDATE newsletter_campaigns SET sent_count = ?, failed_count = ? WHERE id = ?`)
        .run(sentCount, failedCount, campaignId);
    }
    const status = sentCount === recipients.length ? "sent" : sentCount === 0 ? "failed" : "partial";
    db.prepare(`UPDATE newsletter_campaigns SET status = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(status, campaignId);
    response.json({
      sentCount,
      failedCount,
      recipientCount: recipients.length,
      missingEmailCount,
      failedRecipients,
      errors: [...failureMessages],
      message: failedCount
        ? `E-Mail teilweise versendet: ${sentCount} erfolgreich, ${failedCount} fehlgeschlagen.`
        : `${campaignType === "newsletter" ? "Newsletter" : "Camp-Mitteilung"} an ${sentCount} ausgewählte Empfänger versendet.`
    });
  }));

  app.get("/api/public/camps", (_request, response) => {
    const camps = (db.prepare(`
      SELECT id, title, location, starts_on, ends_on, promo_markdown AS promoMarkdown,
        flyer_file_id AS flyerFileId, flyer_mime_type AS flyerMimeType,
        flyer_original_name AS flyerOriginalName,
        club,
        CASE WHEN logo_file_id IS NOT NULL THEN '/api/public/camps/' || id || '/logo' ELSE NULL END AS logo_url,
        EXISTS(SELECT 1 FROM camp_gallery_settings settings
          WHERE settings.camp_id = camps.id AND settings.is_public = 1 AND settings.show_on_homepage = 1)
          AS gallery_visible
      FROM camps WHERE is_public = 1 ORDER BY starts_on, title
    `).all() as {
      id: string; title: string; location: string; starts_on: string; ends_on: string;
      promoMarkdown: string; flyerFileId: string | null; flyerMimeType: string;
      flyerOriginalName: string; club: string; logo_url: string | null; gallery_visible: number;
    }[]).map((camp) => ({
      id: camp.id,
      title: camp.title,
      location: camp.location,
      starts_on: camp.starts_on,
      ends_on: camp.ends_on,
      club: camp.club,
      logo_url: camp.logo_url,
      gallery_visible: camp.gallery_visible,
      promoHtml: renderNewsletterMarkdown(camp.promoMarkdown, () => undefined),
      flyerUrl: camp.flyerFileId ? `/api/public/camps/${camp.id}/flyer` : null,
      flyerMimeType: camp.flyerMimeType,
      flyerOriginalName: camp.flyerOriginalName
    }));
    response.set("Cache-Control", "no-store").json({ camps, singleCamp: camps.length === 1 });
  });

  app.get("/api/public/tournaments", (_request, response) => {
    const tournaments = db.prepare(`SELECT t.public_token AS token, t.camp_id AS campId,
      t.name, t.system, t.start_date AS startDate,
      t.start_time AS startTime, t.event_location AS location, c.title AS campTitle
      FROM tournaments t LEFT JOIN camps c ON c.id = t.camp_id
      WHERE t.is_public = 1 AND t.public_token IS NOT NULL
        AND (t.camp_id IS NULL OR c.is_public = 1)
      ORDER BY t.start_date, t.name COLLATE NOCASE`)
      .all();
    response.set("Cache-Control", "no-store").json({ tournaments });
  });

  app.get("/api/public/tournaments/:token", (request, response) => {
    const tournament = db.prepare(`SELECT id FROM tournaments
      WHERE public_token = ? AND is_public = 1`)
      .get(routeId(request, "token")) as { id: string } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Dieses öffentliche Turnier ist nicht verfügbar." });
      return;
    }
    response.set("Cache-Control", "no-store").json({ tournament: publicTournamentDto(loadTournament(db, tournament.id)!) });
  });

  app.get("/api/public/tournaments/:token/qr.svg", asyncRoute(async (request, response) => {
    const token = routeId(request, "token");
    const visible = db.prepare("SELECT 1 FROM tournaments WHERE public_token = ? AND is_public = 1")
      .get(token);
    if (!visible) {
      response.status(404).json({ error: "Dieses öffentliche Turnier ist nicht verfügbar." });
      return;
    }
    // Fallback-Kette: CAMPS_PUBLIC_URL > Request-Origin (lokal/Dev) > 503
    let baseUrl: string;
    try {
      baseUrl = getPublicBaseUrl(options.publicUrl);
    } catch (error) {
      if (!(error instanceof PublicUrlConfigurationError)) throw error;
      const host = request.get("host");
      if (!host) {
        response.status(503).json({ error: error.message });
        return;
      }
      const forwardedProto = request.get("x-forwarded-proto");
      const protocol = forwardedProto === "http" || forwardedProto === "https"
        ? forwardedProto
        : request.protocol;
      baseUrl = `${protocol}://${host}`;
    }
    const url = `${baseUrl}/turnier/${encodeURIComponent(token)}`;
    const svg = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 3, width: 400 });
    response.set({ "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" }).send(svg);
  }));

  app.get("/api/public/tournaments/:token/logo", asyncRoute(async (request, response) => {
    const tournament = db.prepare(`SELECT t.logo_file_id AS logoFileId, c.logo_file_id AS campLogoFileId
      FROM tournaments t LEFT JOIN camps c ON c.id = t.camp_id
      WHERE t.public_token = ? AND t.is_public = 1`).get(routeId(request, "token")) as
      { logoFileId: string | null; campLogoFileId: string | null } | undefined;
    const logoFileId = tournament?.logoFileId ?? tournament?.campLogoFileId;
    if (!logoFileId) {
      response.status(404).json({ error: "Für dieses Turnier ist kein Logo hinterlegt." });
      return;
    }
    await sendLogo(logoFileId, fileStore, response);
  }));

  app.get("/api/public/tournaments/:token/beamer-ad", asyncRoute(async (request, response) => {
    const tournament = db.prepare(`SELECT beamer_ad_file_id AS fileId, beamer_ad_mime_type AS mimeType
      FROM tournaments WHERE public_token = ? AND is_public = 1 AND beamer_ad_enabled = 1`)
      .get(routeId(request, "token")) as { fileId: string | null; mimeType: string } | undefined;
    if (!tournament?.fileId) {
      response.status(404).json({ error: "Für dieses Turnier ist kein aktives Werbemedium hinterlegt." });
      return;
    }
    await sendBeamerAd(tournament.fileId, tournament.mimeType, fileStore, response);
  }));

  app.get("/api/public/registration-camps", (_request, response) => {
    const available = Boolean(registrationMailer);
    const today = germanCalendarDate();
    const camps: Array<{
      id: string; title: string; location: string; startsOn: string; endsOn: string;
      shirtAvailable: number; club: string; memberFee: number; nonMemberFee: number; spotsRemaining: number | null;
    }> = available ? db.prepare(`SELECT c.id, c.title, c.location,
      c.starts_on AS startsOn, c.ends_on AS endsOn,
      c.shirt_available AS shirtAvailable,
      c.club,
      c.member_fee_cents / 100.0 AS memberFee, c.non_member_fee_cents / 100.0 AS nonMemberFee,
      CASE WHEN c.max_participants IS NULL THEN NULL ELSE c.max_participants -
        (SELECT COUNT(*) FROM registrations r WHERE r.camp_id = c.id AND r.status = 'registered') END
        AS spotsRemaining
      FROM camps c WHERE c.is_public = 1 AND c.registration_open = 1 AND c.ends_on >= ?
        AND (bank_transfer_enabled = 1 OR payment_link_url <> '' OR cash_payment = 1)
      ORDER BY starts_on, title`).all(today) as Array<{
        id: string; title: string; location: string; startsOn: string; endsOn: string;
        shirtAvailable: number; club: string; memberFee: number; nonMemberFee: number; spotsRemaining: number | null;
      }> : [];
    response.set("Cache-Control", "no-store").json({
      available,
      camps: camps.map((camp) => ({
        ...camp,
        shirtAvailable: Boolean(camp.shirtAvailable),
        waitlistMode: camp.spotsRemaining !== null && camp.spotsRemaining <= 0
      }))
    });
  });

  app.post("/api/public/newsletter/subscribe", newsletterSubscriptionLimiter, asyncRoute(async (request, response) => {
    const parsed = newsletterSubscriptionInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gültige E-Mail-Adresse und die Newsletter-Einwilligung angeben." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "Der Newsletter ist derzeit nicht verfügbar." });
      return;
    }
    const email = parsed.data.email.toLocaleLowerCase("de-DE");
    const existing = db.prepare("SELECT status FROM newsletter_subscribers WHERE email = ?")
      .get(email) as { status: string } | undefined;
    if (existing?.status !== "confirmed") {
      const publicBaseUrl = getPublicBaseUrl(options.publicUrl);
      const token = randomBytes(32).toString("hex");
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO newsletter_subscribers
        (id, email, status, consent_version, requested_at, confirmed_at, unsubscribed_at, confirmation_token_hash)
        VALUES (?, ?, 'pending', 'newsletter-opt-in-v1', ?, NULL, NULL, ?)
        ON CONFLICT(email) DO UPDATE SET id = excluded.id, status = 'pending',
          consent_version = excluded.consent_version, requested_at = excluded.requested_at,
          confirmed_at = NULL, unsubscribed_at = NULL,
          confirmation_token_hash = excluded.confirmation_token_hash`)
        .run(randomUUID(), email, now, hashToken(token));
      const confirmationUrl = `${publicBaseUrl}/api/public/newsletter/confirm?token=${token}`;
      try {
        await registrationMailer.send({
          to: email,
          subject: "Newsletter-Anmeldung bestätigen",
          text: `Bitte bestätige deine Anmeldung zum TeamCamp-Newsletter über diesen Link:\n${confirmationUrl}\n\n` +
            "Falls du den Newsletter nicht angefordert hast, kannst du diese Nachricht ignorieren.",
          html: `<!doctype html><html lang="de"><body><p>Bitte bestätige deine Anmeldung zum TeamCamp-Newsletter.</p>` +
            `<p><a href="${escapeEmailHtml(confirmationUrl)}">Newsletter-Anmeldung bestätigen</a></p>` +
            "<p>Falls du den Newsletter nicht angefordert hast, kannst du diese Nachricht ignorieren.</p></body></html>"
        });
      } catch {
        response.status(502).json({ error: "Die Bestätigungsmail konnte nicht versendet werden. Bitte später erneut versuchen." });
        return;
      }
    }
    response.json({ message: "Falls die Adresse für ein Abo verwendet werden kann, erhältst du eine Bestätigungsmail." });
  }));

  app.get("/api/public/newsletter/confirm", (request, response) => {
    const token = typeof request.query.token === "string" ? request.query.token : "";
    const matched = /^[a-f0-9]{64}$/.test(token)
      ? db.prepare(`SELECT id FROM newsletter_subscribers
        WHERE status = 'pending' AND confirmation_token_hash = ?`).get(hashToken(token)) as { id: string } | undefined
      : undefined;
    response.set("Cache-Control", "no-store").type("html");
    if (!matched) {
      response.status(400).send(newsletterActionPage(
        "Dieser Bestätigungslink ist ungültig oder wurde bereits verwendet.", "", ""
      ));
      return;
    }
    response.send(newsletterActionPage(
      "Bitte bestätige dein Newsletter-Abo.",
      "/api/public/newsletter/confirm",
      `<input type="hidden" name="token" value="${escapeEmailHtml(token)}">`
    ));
  });

  app.post("/api/public/newsletter/confirm", (request, response) => {
    const token = typeof request.body?.token === "string" ? request.body.token : "";
    if (!/^[a-f0-9]{64}$/.test(token)) {
      response.status(400).type("html").send(newsletterActionPage("Der Bestätigungslink ist ungültig.", "", ""));
      return;
    }
    const matched = db.prepare(`SELECT id FROM newsletter_subscribers
      WHERE status = 'pending' AND confirmation_token_hash = ?`).get(hashToken(token)) as { id: string } | undefined;
    if (!matched) {
      response.status(400).type("html").send(newsletterActionPage(
        "Dieser Bestätigungslink ist ungültig oder wurde bereits verwendet.", "", ""
      ));
      return;
    }
    db.prepare(`UPDATE newsletter_subscribers SET status = 'confirmed', confirmed_at = ?,
      confirmation_token_hash = NULL WHERE id = ? AND status = 'pending'`)
      .run(new Date().toISOString(), matched.id);
    response.set("Cache-Control", "no-store").type("html")
      .send(newsletterActionPage("Dein Newsletter-Abo ist jetzt bestätigt.", "", ""));
  });

  app.get("/api/public/newsletter/unsubscribe", (request, response) => {
    const id = typeof request.query.id === "string" ? request.query.id : "";
    const signature = typeof request.query.token === "string" ? request.query.token : "";
    const subscriber = db.prepare(`SELECT id FROM newsletter_subscribers
      WHERE id = ? AND status = 'confirmed'`).get(id) as { id: string } | undefined;
    response.set("Cache-Control", "no-store").type("html");
    if (!subscriber || !constantTimeStringMatches(signature, newsletterUnsubscribeSignature(options.sessionSecret, id))) {
      response.status(400).send(newsletterActionPage("Dieser Abmeldelink ist ungültig oder wurde bereits verwendet.", "", ""));
      return;
    }
    response.send(newsletterActionPage(
      "Möchtest du den Newsletter wirklich abbestellen?",
      "/api/public/newsletter/unsubscribe",
      `<input type="hidden" name="id" value="${escapeEmailHtml(id)}">` +
        `<input type="hidden" name="token" value="${escapeEmailHtml(signature)}">`
    ));
  });

  app.post("/api/public/newsletter/unsubscribe", (request, response) => {
    const id = typeof request.body?.id === "string" ? request.body.id : "";
    const signature = typeof request.body?.token === "string" ? request.body.token : "";
    const validId = z.string().uuid().safeParse(id).success;
    const subscriber = validId ? db.prepare(`SELECT id FROM newsletter_subscribers
      WHERE id = ? AND status = 'confirmed'`).get(id) as { id: string } | undefined : undefined;
    if (!subscriber || !constantTimeStringMatches(signature, newsletterUnsubscribeSignature(options.sessionSecret, id))) {
      response.status(400).type("html").send(newsletterActionPage(
        "Dieser Abmeldelink ist ungültig oder wurde bereits verwendet.", "", ""
      ));
      return;
    }
    db.prepare(`UPDATE newsletter_subscribers SET status = 'unsubscribed',
      unsubscribed_at = ?, confirmation_token_hash = NULL WHERE id = ?`)
      .run(new Date().toISOString(), id);
    response.set("Cache-Control", "no-store").type("html")
      .send(newsletterActionPage("Du hast den Newsletter erfolgreich abbestellt.", "", ""));
  });

  app.get("/api/tournaments", requireAuth, (_request, response) => {
    const tournaments = db.prepare(`SELECT t.id, t.name, t.system, t.team_count AS teamCount,
      t.team_size AS teamSize, t.start_date AS startDate, t.event_location AS location,
      t.is_public AS isPublic, (SELECT COUNT(*) FROM tournament_players p WHERE p.tournament_id = t.id) AS playerCount,
      (SELECT COUNT(*) FROM tournament_matches m WHERE m.tournament_id = t.id) AS matchCount
      FROM tournaments t WHERE t.camp_id IS NULL ORDER BY t.created_at DESC`).all() as {
        id: string; name: string; system: string; teamCount: number; teamSize: number; startDate: string;
        location: string; isPublic: number; playerCount: number; matchCount: number;
      }[];
    response.json({ tournaments: tournaments.map((tournament) => ({
      ...tournament, isPublic: Boolean(tournament.isPublic)
    })) });
  });

  app.post("/api/tournaments", requireAuth, requireCsrf, (request, response) => {
    const parsed = standaloneTournamentInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Turnierdaten." });
      return;
    }
    if (parsed.data.system === "worldCup" &&
        (parsed.data.qualifiersPerGroup >= parsed.data.groupSize ||
          parsed.data.qualifiersPerGroup * Math.ceil(parsed.data.teamCount / parsed.data.groupSize) < 2)) {
      response.status(400).json({ error: "Bitte eine gültige Gruppengröße und eine kleinere Anzahl Qualifizierte pro Gruppe wählen." });
      return;
    }
    const startDate = parsed.data.startDate ?? germanCalendarDate();
    if (!isRealDate(startDate)) {
      response.status(400).json({ error: "Bitte ein gültiges Turnierdatum eingeben." });
      return;
    }
    const tournamentId = randomUUID();
    const publicToken = parsed.data.isPublic ? randomBytes(32).toString("base64url") : null;
    const create = db.transaction(() => {
      db.prepare(`INSERT INTO tournaments (id, camp_id, name, system, team_count, team_size, venue_count,
        event_location, is_public, public_token, group_size, qualifiers_per_group, third_place_match,
        plan_confirmed, organizer_name, match_duration_minutes, break_minutes, start_date, start_time)
        VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` )
        .run(tournamentId, parsed.data.name, parsed.data.system, parsed.data.teamCount,
          parsed.data.teamSize, parsed.data.venueCount, parsed.data.location, Number(parsed.data.isPublic),
          publicToken, parsed.data.groupSize, parsed.data.qualifiersPerGroup, Number(parsed.data.thirdPlaceMatch),
          Number(parsed.data.system !== "worldCup"), parsed.data.organizerName,
          parsed.data.matchDurationMinutes, parsed.data.breakMinutes,
          startDate, parsed.data.startTime);
      const insertTeam = db.prepare(`INSERT INTO tournament_teams
        (id, tournament_id, name, team_order) VALUES (?, ?, ?, ?)`);
      for (let index = 0; index < parsed.data.teamCount; index += 1) {
        insertTeam.run(randomUUID(), tournamentId, parsed.data.teamNames?.[index] ?? `Team ${index + 1}`, index);
      }
    });
    create();
    response.status(201).json({ tournament: loadTournament(db, tournamentId) });
  });

  app.get("/api/tournaments/:id", requireAuth, (request, response) => {
    const tournament = loadTournament(db, routeId(request, "id"));
    if (!tournament || tournament.campId !== null) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const players = db.prepare(`SELECT p.id, p.first_name AS firstName, p.last_name AS lastName,
      p.skill, p.team_id AS teamId, p.player_order AS playerOrder
      FROM tournament_players p WHERE p.tournament_id = ? ORDER BY p.player_order, p.id`)
      .all(tournament.id) as {
        id: string; firstName: string; lastName: string; skill: number; teamId: string | null; playerOrder: number;
      }[];
    response.set("Cache-Control", "no-store").json({ ...tournament, players });
  });

  app.get("/api/tournaments/:id/beamer", requireAuth, (request, response) => {
    const tournament = loadTournament(db, routeId(request, "id"));
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    response.set("Cache-Control", "no-store").json({ tournament: publicTournamentDto(tournament) });
  });

  app.put("/api/tournaments/:id/display-settings", requireAuth, requireCsrf, (request, response) => {
    const parsed = tournamentDisplaySettingsInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Anzeigeeinstellungen." });
      return;
    }
    const tournamentId = routeId(request, "id");
    const tournament = db.prepare(`SELECT public_token AS publicToken, beamer_layout_mode AS beamerLayoutMode,
      beamer_ad_enabled AS beamerAdEnabled, beamer_ad_duration_seconds AS beamerAdDurationSeconds
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as {
        publicToken: string | null; beamerLayoutMode: "compact" | "enlarged" | "grid";
        beamerAdEnabled: number; beamerAdDurationSeconds: number;
      } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const publicToken = parsed.data.isPublic
      ? tournament.publicToken ?? randomBytes(32).toString("base64url")
      : null;
    const beamerLayoutMode = parsed.data.beamerLayoutMode ?? tournament.beamerLayoutMode;
    const beamerAdEnabled = parsed.data.beamerAdEnabled ?? Boolean(tournament.beamerAdEnabled);
    const beamerAdDurationSeconds = parsed.data.beamerAdDurationSeconds ?? tournament.beamerAdDurationSeconds;
    db.prepare(`UPDATE tournaments SET organizer_name = ?, show_player_names = ?, is_public = ?, public_token = ?,
      beamer_layout_mode = ?, beamer_ad_enabled = ?, beamer_ad_duration_seconds = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(parsed.data.organizerName, Number(parsed.data.showPlayerNames), Number(parsed.data.isPublic),
        publicToken, beamerLayoutMode, Number(beamerAdEnabled), beamerAdDurationSeconds, tournamentId);
    response.set("Cache-Control", "no-store").json({
      isPublic: parsed.data.isPublic, beamerLayoutMode, beamerAdEnabled, beamerAdDurationSeconds
    });
  });

  app.post("/api/tournaments/:id/logo", requireAuth, requireCsrf, (request, response, next) => {
    logoUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const tournamentId = routeId(request, "id");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id IS NULL").get(tournamentId)) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte eine Bilddatei auswählen." });
      return;
    }
    await saveTournamentLogo(db, fileStore, tournamentId, request.file.buffer, request.file.mimetype);
    response.json({ uploaded: true });
  }));

  app.get("/api/tournaments/:id/logo", requireAuth, asyncRoute(async (request, response) => {
    const tournamentId = routeId(request, "id");
    const row = db.prepare("SELECT logo_file_id AS logoFileId FROM tournaments WHERE id = ? AND camp_id IS NULL")
      .get(tournamentId) as { logoFileId: string | null } | undefined;
    if (!row?.logoFileId) {
      response.status(404).json({ error: "Für dieses Turnier ist kein eigenes Logo hinterlegt." });
      return;
    }
    await sendLogo(row.logoFileId, fileStore, response);
  }));

  app.post("/api/tournaments/:id/beamer-ad", requireAuth, requireCsrf, (request, response, next) => {
    beamerAdUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const tournamentId = routeId(request, "id");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id IS NULL").get(tournamentId)) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte ein Werbemedium auswählen." });
      return;
    }
    try {
      await saveTournamentBeamerAd(db, fileStore, tournamentId, request.file.buffer, request.file.mimetype);
    } catch (error) {
      if (error instanceof InvalidStoredFileError) {
        response.status(400).json({ error: error.message });
        return;
      }
      throw error;
    }
    response.json({ uploaded: true });
  }));

  app.delete("/api/tournaments/:id/beamer-ad", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const deleted = await deleteTournamentBeamerAd(db, fileStore, routeId(request, "id"), null);
    if (!deleted) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    response.status(204).end();
  }));

  app.get("/api/tournaments/:id/beamer-ad", requireAuth, asyncRoute(async (request, response) => {
    const row = db.prepare(`SELECT beamer_ad_file_id AS fileId, beamer_ad_mime_type AS mimeType
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(routeId(request, "id")) as
      { fileId: string | null; mimeType: string } | undefined;
    if (!row?.fileId) {
      response.status(404).json({ error: "Für dieses Turnier ist kein Werbemedium hinterlegt." });
      return;
    }
    await sendBeamerAd(row.fileId, row.mimeType, fileStore, response);
  }));

  app.put("/api/tournaments/:id/visibility", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = z.object({ isPublic: z.boolean() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte die Sichtbarkeit gültig auswählen." });
      return;
    }
    const exists = db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id IS NULL")
      .get(tournamentId);
    if (!exists) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const publicToken = parsed.data.isPublic ? randomBytes(32).toString("base64url") : null;
    db.prepare("UPDATE tournaments SET is_public = ?, public_token = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(Number(parsed.data.isPublic), publicToken, tournamentId);
    response.set("Cache-Control", "no-store").json({ isPublic: parsed.data.isPublic, publicToken });
  });

  app.get("/api/tournaments/:id/public-qr.svg", requireAuth, asyncRoute(async (request, response) => {
    const tournament = db.prepare(`SELECT public_token AS publicToken, is_public AS isPublic
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(routeId(request, "id")) as
      { publicToken: string | null; isPublic: number } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    if (!tournament.isPublic || !tournament.publicToken) {
      response.status(409).json({ error: "Aktiviere zuerst den öffentlichen Lesezugang dieses Turniers." });
      return;
    }
    const baseUrl = getPublicBaseUrl(options.publicUrl);
    const url = `${baseUrl}/turnier/${encodeURIComponent(tournament.publicToken)}`;
    const svg = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 3, width: 400 });
    response.set({
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "private, no-store"
    }).send(svg);
  }));

  app.post("/api/tournaments/:id/players", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = tournamentPlayerInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Spielerdaten." });
      return;
    }
    const tournament = db.prepare(`SELECT id, team_count AS teamCount, team_size AS teamSize FROM tournaments
      WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as
      { id: string; teamCount: number; teamSize: number } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    // Spieler können nach dem ersten Ergebnis nicht mehr geändert werden
    if (hasResults) {
      response.status(409).json({ error: "Spieler können nach dem ersten Spielergebnis nicht mehr geändert werden." });
      return;
    }
    const playerCount = (db.prepare("SELECT COUNT(*) AS count FROM tournament_players WHERE tournament_id = ?")
      .get(tournamentId) as { count: number }).count;
    if (playerCount >= tournament.teamCount * tournament.teamSize) {
      response.status(409).json({ error: "Die konfigurierte Gesamtkadergröße ist erreicht." });
      return;
    }
    const id = randomUUID();
    db.prepare(`INSERT INTO tournament_players
      (id, tournament_id, first_name, last_name, skill, player_order) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, tournamentId, parsed.data.firstName, parsed.data.lastName, parsed.data.skill, playerCount);
    response.status(201).json({ player: {
      id, firstName: parsed.data.firstName, lastName: parsed.data.lastName, skill: parsed.data.skill,
      teamId: null, playerOrder: playerCount
    } });
  });

  app.delete("/api/tournaments/:id/players/:playerId", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id IS NULL").get(tournamentId)) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const plan = db.prepare("SELECT plan_confirmed AS planConfirmed FROM tournaments WHERE id = ?")
      .get(tournamentId) as { planConfirmed: number };
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (plan.planConfirmed || hasResults) {
      response.status(409).json({ error: "Spieler können nach der Bestätigung des Turnierplans oder nach dem ersten Ergebnis nicht mehr geändert werden." });
      return;
    }
    const deleted = db.prepare("DELETE FROM tournament_players WHERE id = ? AND tournament_id = ?")
      .run(routeId(request, "playerId"), tournamentId);
    if (!deleted.changes) {
      response.status(404).json({ error: "Turnierspieler nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.post("/api/tournaments/:id/mix-preview", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = z.object({ mode: z.enum(["skill", "random"]) }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gültige Mischmethode auswählen." });
      return;
    }
    const tournament = db.prepare("SELECT team_count AS teamCount FROM tournaments WHERE id = ? AND camp_id IS NULL")
      .get(tournamentId) as { teamCount: number } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const plan = db.prepare("SELECT plan_confirmed AS planConfirmed FROM tournaments WHERE id = ?")
      .get(tournamentId) as { planConfirmed: number };
    const hasMatches = Boolean(db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ? LIMIT 1").get(tournamentId));
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (hasMatches && (plan.planConfirmed || hasResults)) {
      response.status(409).json({ error: "Teams können nach der Bestätigung des Turnierplans oder nach dem ersten Ergebnis nicht mehr gemischt werden." });
      return;
    }
    const players = db.prepare(`SELECT id, skill FROM tournament_players
      WHERE tournament_id = ? ORDER BY player_order, id`).all(tournamentId) as { id: string; skill: number }[];
    if (players.length < 2) {
      response.status(400).json({ error: "Bitte zunächst mindestens zwei Spieler eintragen." });
      return;
    }
    if (parsed.data.mode === "random") {
      for (let index = players.length - 1; index > 0; index -= 1) {
        const swapIndex = randomInt(index + 1);
        [players[index], players[swapIndex]] = [players[swapIndex], players[index]];
      }
    } else {
      players.sort((left, right) => right.skill - left.skill || left.id.localeCompare(right.id));
    }
    const assignments = players.map((player, index) => {
      const round = Math.floor(index / tournament.teamCount);
      const offset = index % tournament.teamCount;
      const teamIndex = round % 2 === 0 ? offset : tournament.teamCount - offset - 1;
      return { playerId: player.id, teamIndex, skill: player.skill };
    });
    const teams = db.prepare("SELECT id, name, team_order AS teamOrder FROM tournament_teams WHERE tournament_id = ? ORDER BY team_order")
      .all(tournamentId) as { id: string; name: string; teamOrder: number }[];
    response.json({ assignments: assignments.map((assignment) => ({
      ...assignment, teamId: teams[assignment.teamIndex]?.id
    })), teams });
  });

  app.post("/api/tournaments/:id/assignments", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = tournamentAssignmentsInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Teamzuordnung." });
      return;
    }
    const tournament = db.prepare(`SELECT team_count AS teamCount, team_size AS teamSize,
      plan_confirmed AS planConfirmed FROM tournaments WHERE id = ? AND camp_id IS NULL`)
      .get(tournamentId) as { teamCount: number; teamSize: number; planConfirmed: number } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const hasMatches = Boolean(db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ? LIMIT 1").get(tournamentId));
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (hasMatches && (tournament.planConfirmed || hasResults)) {
      response.status(409).json({ error: "Teamzuordnungen sind nach der Bestätigung des Turnierplans oder nach dem ersten Ergebnis gesperrt." });
      return;
    }
    const players = db.prepare("SELECT id FROM tournament_players WHERE tournament_id = ?").all(tournamentId) as { id: string }[];
    const teams = db.prepare("SELECT id FROM tournament_teams WHERE tournament_id = ?").all(tournamentId) as { id: string }[];
    const teamIds = new Set(teams.map((team) => team.id));
    const playerIds = new Set(players.map((player) => player.id));
    if (parsed.data.assignments.length !== players.length ||
        parsed.data.assignments.some((assignment) => !playerIds.has(assignment.playerId) || !teamIds.has(assignment.teamId))) {
      response.status(400).json({ error: "Die Zuordnung muss alle Turnierspieler genau einmal und nur Teams dieses Turniers enthalten." });
      return;
    }
    const counts = new Map<string, number>();
    for (const assignment of parsed.data.assignments) {
      counts.set(assignment.teamId, (counts.get(assignment.teamId) ?? 0) + 1);
    }
    if ([...counts.values()].some((count) => count > tournament.teamSize)) {
      response.status(400).json({ error: "Eine Teamzuordnung überschreitet die konfigurierte Mannschaftsgröße." });
      return;
    }
    const update = db.prepare("UPDATE tournament_players SET team_id = ? WHERE id = ? AND tournament_id = ?");
    db.transaction(() => parsed.data.assignments.forEach((assignment) =>
      update.run(assignment.teamId, assignment.playerId, tournamentId)))();
    response.status(204).end();
  });

  app.put("/api/tournaments/:id/visibility", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = z.object({ isPublic: z.boolean() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte die Sichtbarkeit festlegen." });
      return;
    }
    const tournament = db.prepare(`SELECT id, public_token AS publicToken FROM tournaments
      WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as { id: string; publicToken: string | null } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const publicToken = parsed.data.isPublic ? tournament.publicToken ?? randomBytes(32).toString("base64url") : tournament.publicToken;
    db.prepare("UPDATE tournaments SET is_public = ?, public_token = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(Number(parsed.data.isPublic), publicToken, tournamentId);
    response.json({ isPublic: parsed.data.isPublic });
  });

  app.delete("/api/tournaments/:id", requireAuth, requireCsrf, (request, response) => {
    const deleted = db.prepare("DELETE FROM tournaments WHERE id = ? AND camp_id IS NULL")
      .run(routeId(request, "id"));
    if (!deleted.changes) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.post("/api/tournaments/:id/generate-matches", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = db.prepare(`SELECT team_count AS teamCount, team_size AS teamSize,
      venue_count AS venueCount, group_size AS groupSize, system,
      plan_confirmed AS planConfirmed
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as {
        teamCount: number; teamSize: number; venueCount: number; groupSize: number;
        planConfirmed: number;
        system: "roundRobin" | "singleElimination" | "doubleElimination" | "worldCup";
      } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ?").get(tournamentId)) {
      response.status(409).json({ error: "Für dieses Turnier wurden bereits Spiele erzeugt." });
      return;
    }
    const teams = db.prepare("SELECT id FROM tournament_teams WHERE tournament_id = ? ORDER BY team_order")
      .all(tournamentId) as { id: string }[];
    if (teams.length !== tournament.teamCount) {
      response.status(400).json({ error: "Die Anzahl der angelegten Mannschaften passt nicht zur Turnierkonfiguration." });
      return;
    }
    if (tournament.system === "worldCup") {
      if (tournament.planConfirmed) {
        response.status(409).json({ error: "Der bestätigte Turnierplan kann nicht erneut erzeugt werden." });
        return;
      }
      const result = createWorldCupGroupStage(db, tournamentId, teams.map((team) => team.id),
        tournament.groupSize, tournament.venueCount);
      assignTournamentSchedule(db, tournamentId);
      response.status(201).json(result);
      return;
    }
    if (tournament.system === "singleElimination" || tournament.system === "doubleElimination") {
      const result = createKnockoutFirstRound(db, tournamentId, teams.map((team) => team.id), tournament.venueCount);
      if (tournament.system === "doubleElimination") {
        progressDoubleElimination(db, tournamentId, tournament.teamCount, tournament.venueCount);
      }
      assignTournamentSchedule(db, tournamentId);
      response.status(201).json(result);
      return;
    }
    const fixtures = roundRobinFixtures(teams.map((team) => team.id), tournament.venueCount);
    const insertMatch = db.prepare(`INSERT INTO tournament_matches
      (id, tournament_id, round_number, match_number, home_team_id, away_team_id, court_number)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    db.transaction(() => fixtures.forEach((fixture) => insertMatch.run(randomUUID(), tournamentId,
      fixture.round, fixture.number, fixture.homeTeamId, fixture.awayTeamId, fixture.court)))();
    assignTournamentSchedule(db, tournamentId);
    response.status(201).json({ matchCount: fixtures.length, roundCount: Math.ceil(teams.length / 2) * 2 - 1 });
  });

  app.put("/api/tournaments/:id/groups", requireAuth, requireCsrf, (request, response) => {
    // Erlaubt nachträgliche Änderung der Gruppenzugehörigkeit vor dem ersten Spielergebnis
    const tournamentId = routeId(request, "id");
    const parsed = z.object({
      groups: z.array(z.array(z.string().uuid()).min(2).max(16)).min(1).max(16)
    }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte die Gruppen mit mindestens zwei Mannschaften vollständig angeben." });
      return;
    }
    const tournament = db.prepare(`SELECT system, team_count AS teamCount, group_size AS groupSize,
      venue_count AS venueCount, plan_confirmed AS planConfirmed
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as {
        system: string; teamCount: number; groupSize: number; venueCount: number; planConfirmed: number;
      } | undefined;
    if (!tournament || tournament.system !== "worldCup") {
      response.status(404).json({ error: "Eigenständiges WM-Turnier nicht gefunden." });
      return;
    }
    if (tournament.planConfirmed) {
      response.status(409).json({ error: "Der bestätigte Turnierplan kann nicht mehr geändert werden." });
      return;
    }
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (hasResults) {
      response.status(409).json({ error: "Gruppenzugehörigkeit kann nach dem ersten Spielergebnis nicht mehr geändert werden." });
      return;
    }
    const teams = db.prepare("SELECT id FROM tournament_teams WHERE tournament_id = ? ORDER BY team_order")
      .all(tournamentId) as { id: string }[];
    const submittedIds = parsed.data.groups.flat();
    const expectedGroupCount = Math.ceil(tournament.teamCount / tournament.groupSize);
    const expectedSizes = Array.from({ length: expectedGroupCount }, (_, index) =>
      Math.floor(tournament.teamCount / expectedGroupCount) + (index < tournament.teamCount % expectedGroupCount ? 1 : 0));
    if (parsed.data.groups.length !== expectedGroupCount ||
        submittedIds.length !== teams.length ||
        new Set(submittedIds).size !== teams.length ||
        teams.some((team) => !submittedIds.includes(team.id)) ||
        parsed.data.groups.some((group, index) => group.length !== expectedSizes[index])) {
      response.status(400).json({ error: "Jede Mannschaft muss genau einmal in einer Gruppe liegen; die Gruppengrößen müssen ausgeglichen bleiben." });
      return;
    }
    const save = db.transaction(() => {
      db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'groups'").run(tournamentId);
      db.prepare("DELETE FROM tournament_groups WHERE tournament_id = ?").run(tournamentId);
      createWorldCupGroupStage(db, tournamentId, [], tournament.groupSize, tournament.venueCount, parsed.data.groups);
      assignTournamentSchedule(db, tournamentId);
    });
    save();
    response.status(204).end();
  });

  app.post("/api/tournaments/:id/confirm-plan", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = db.prepare(`SELECT system, plan_confirmed AS planConfirmed
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as {
        system: string; planConfirmed: number;
      } | undefined;
    if (!tournament || tournament.system !== "worldCup") {
      response.status(404).json({ error: "Eigenständiges WM-Turnier nicht gefunden." });
      return;
    }
    if (tournament.planConfirmed) {
      response.status(409).json({ error: "Der Turnierplan ist bereits bestätigt." });
      return;
    }
    const matchCount = (db.prepare(`SELECT COUNT(*) AS count FROM tournament_matches
      WHERE tournament_id = ? AND bracket = 'groups'`).get(tournamentId) as { count: number }).count;
    if (!matchCount) {
      response.status(409).json({ error: "Erzeuge zuerst den Gruppen- und Spielplan." });
      return;
    }
    db.prepare("UPDATE tournaments SET plan_confirmed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(tournamentId);
    response.status(204).end();
  });

  app.post("/api/tournaments/:id/start-knockout", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = startWorldCupKnockoutInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige K.-o.-Konfiguration." });
      return;
    }
    const tournament = db.prepare(`SELECT system, team_count AS teamCount, knockout_started AS knockoutStarted,
      plan_confirmed AS planConfirmed
      FROM tournaments WHERE id = ? AND camp_id IS NULL`).get(tournamentId) as {
        system: string; teamCount: number; knockoutStarted: number; planConfirmed: number;
      } | undefined;
    if (!tournament || tournament.system !== "worldCup") {
      response.status(404).json({ error: "Eigenständiges WM-Turnier nicht gefunden." });
      return;
    }
    if (tournament.knockoutStarted) {
      response.status(409).json({ error: "Die K.-o.-Phase wurde bereits gestartet." });
      return;
    }
    if (!tournament.planConfirmed) {
      response.status(409).json({ error: "Bitte zuerst den Gruppen- und Spielplan bestätigen." });
      return;
    }
    const groupMatches = db.prepare(`SELECT home_score AS homeScore, away_score AS awayScore
      FROM tournament_matches WHERE tournament_id = ? AND bracket = 'groups'`).all(tournamentId) as
      { homeScore: number | null; awayScore: number | null }[];
    if (!groupMatches.length || groupMatches.some((match) => match.homeScore === null || match.awayScore === null)) {
      response.status(409).json({ error: "Bitte erst alle Gruppenspiele abschließen." });
      return;
    }
    const groups = loadWorldCupGroups(db, tournamentId);
    const eligible = new Map(groups.flatMap((group) => group.standings.map((row) => [row.teamId, group.groupNumber] as const)));
    if (parsed.data.qualifyingTeamIds.some((id) => !eligible.has(id)) ||
        (parsed.data.thirdPlaceMatch && parsed.data.qualifyingTeamIds.length < 4)) {
      response.status(400).json({ error: "Die Team- oder Platz-3-Auswahl passt nicht zu dieser Gruppenphase." });
      return;
    }
    const ordered = [...parsed.data.qualifyingTeamIds].sort((left, right) => {
      const leftGroup = eligible.get(left)!;
      const rightGroup = eligible.get(right)!;
      if (leftGroup !== rightGroup) return leftGroup - rightGroup;
      const group = groups.find((entry) => entry.groupNumber === leftGroup)!;
      return group.standings.findIndex((team) => team.teamId === left) -
        group.standings.findIndex((team) => team.teamId === right);
    });
    const bracketSize = 2 ** Math.ceil(Math.log2(ordered.length));
    const byeCount = bracketSize - ordered.length;
    const byeIds = groups.flatMap((group) => group.standings
      .filter((team) => ordered.includes(team.teamId))
      .map((team) => ({
        teamId: team.teamId,
        place: group.standings.findIndex((entry) => entry.teamId === team.teamId) + 1,
        points: team.points,
        goalDifference: team.goalDifference,
        goalsFor: team.goalsFor,
        groupNumber: group.groupNumber
      })))
      .sort((left, right) => left.place - right.place || right.points - left.points ||
        right.goalDifference - left.goalDifference || right.goalsFor - left.goalsFor ||
        left.groupNumber - right.groupNumber)
      .slice(0, byeCount).map((team) => team.teamId);
    const byeSet = new Set(byeIds);
    const waiting = ordered.filter((id) => !byeSet.has(id));
    const roundTeams: string[] = [];
    while (waiting.length) {
      const home = waiting.shift()!;
      let opponentIndex = -1;
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (eligible.get(waiting[index]) !== eligible.get(home)) {
          opponentIndex = index;
          break;
        }
      }
      roundTeams.push(home, waiting.splice(opponentIndex < 0 ? 0 : opponentIndex, 1)[0]);
    }
    const update = db.prepare(`UPDATE tournaments SET venue_count = ?, match_duration_minutes = ?,
      break_minutes = ?, start_date = ?, start_time = ?, third_place_match = ?, knockout_started = 1,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`);
    const result = db.transaction(() => {
      update.run(parsed.data.schedule.venueCount, parsed.data.schedule.matchDurationMinutes,
        parsed.data.schedule.breakMinutes, parsed.data.schedule.startDate, parsed.data.schedule.startTime,
        Number(parsed.data.thirdPlaceMatch), tournamentId);
      const generated = createKnockoutFirstRound(db, tournamentId, [...byeIds, ...roundTeams],
        parsed.data.schedule.venueCount, byeIds);
      if (parsed.data.thirdPlaceMatch) maybeCreateWorldCupThirdPlaceMatch(db, tournamentId, ordered.length);
      assignTournamentSchedule(db, tournamentId);
      return generated;
    })();
    response.status(201).json(result);
  });

  app.put("/api/tournaments/:id/matches/:matchId", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const matchId = routeId(request, "matchId");
    const parsed = z.object({
      homeScore: z.number().int().min(0).max(99).nullable(),
      awayScore: z.number().int().min(0).max(99).nullable(),
      court: z.number().int().min(1).max(32),
      resetDependent: z.boolean().default(false)
    }).refine((input) => (input.homeScore === null) === (input.awayScore === null), {
      message: "Bitte beide Tore eintragen oder beide Felder leeren."
    }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültiges Spielergebnis." });
      return;
    }
    const tournament = db.prepare(`SELECT system, team_count AS teamCount, venue_count AS venueCount,
      knockout_started AS knockoutStarted, plan_confirmed AS planConfirmed
      FROM tournaments WHERE id = ? AND camp_id IS NULL`)
      .get(tournamentId) as {
        system: string; teamCount: number; venueCount: number; knockoutStarted: number; planConfirmed: number;
      } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const match = db.prepare(`SELECT bracket, round_number AS round, home_team_id AS homeTeamId,
      away_team_id AS awayTeamId, home_score AS homeScore, away_score AS awayScore
      FROM tournament_matches WHERE id = ? AND tournament_id = ?`).get(matchId, tournamentId) as {
        bracket: "groups" | "winners" | "losers" | "final" | "thirdPlace";
        round: number; homeTeamId: string; awayTeamId: string;
        homeScore: number | null; awayScore: number | null;
      } | undefined;
    if (!match) {
      response.status(404).json({ error: "Turnierspiel nicht gefunden." });
      return;
    }
    if (tournament.system === "worldCup" && match.bracket === "groups" && tournament.knockoutStarted) {
      response.status(409).json({ error: "Die Gruppenphase ist nach dem Start der K.-o.-Phase gesperrt." });
      return;
    }
    if (!tournament.planConfirmed) {
      response.status(409).json({ error: "Bitte zuerst den Gruppen- und Spielplan bestätigen, bevor Ergebnisse eingetragen werden." });
      return;
    }
    if (parsed.data.court > tournament.venueCount) {
      response.status(400).json({ error: "Der gewählte Platz liegt außerhalb der konfigurierten Spielfeldanzahl." });
      return;
    }
    const elimination = tournament.system !== "roundRobin" && match.bracket !== "groups";
    if (elimination && parsed.data.homeScore !== null && parsed.data.homeScore === parsed.data.awayScore) {
      response.status(400).json({ error: "Ein K.-o.-Spiel braucht einen Sieger." });
      return;
    }
    const previousWinner = match.homeScore === null || match.awayScore === null ? null
      : match.homeScore > match.awayScore ? match.homeTeamId : match.awayTeamId;
    const nextWinner = parsed.data.homeScore === null || parsed.data.awayScore === null ? null
      : parsed.data.homeScore > parsed.data.awayScore ? match.homeTeamId : match.awayTeamId;
    const winnerChanged = elimination && match.bracket !== "thirdPlace" && previousWinner !== nextWinner;
    const hasLaterResults = tournament.system === "doubleElimination"
      ? hasScoredDoubleEliminationDependents(db, tournamentId,
        match.bracket === "winners" || match.bracket === "losers" ? match.bracket : "final", match.round)
      : Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND
        ((bracket = 'winners' AND round_number > ?) OR (? = 'worldCup' AND bracket = 'thirdPlace'))
        AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`)
        .get(tournamentId, match.round, tournament.system));
    if (winnerChanged && hasLaterResults && !parsed.data.resetDependent) {
      response.status(409).json({ error: "Spätere Runden enthalten Ergebnisse. Bestätige das Zurücksetzen." });
      return;
    }
    const save = db.transaction(() => {
      if (winnerChanged && hasLaterResults) {
        if (tournament.system === "doubleElimination") {
          resetDoubleEliminationDependents(db, tournamentId,
            match.bracket === "winners" || match.bracket === "losers" ? match.bracket : "final", match.round);
        } else {
          db.prepare(`DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?`)
            .run(tournamentId, match.round);
          db.prepare(`DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?`)
            .run(tournamentId, match.round);
          if (tournament.system === "worldCup") {
            db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'thirdPlace'").run(tournamentId);
          }
        }
      }
      if (winnerChanged && (tournament.system === "singleElimination" || tournament.system === "worldCup")) {
        const latestWinnerRound = (db.prepare(`SELECT MAX(round_number) AS round FROM tournament_matches
          WHERE tournament_id = ? AND bracket = 'winners'`).get(tournamentId) as { round: number | null }).round;
        db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?")
          .run(tournamentId, match.round);
        db.prepare("DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?")
          .run(tournamentId, match.round);
        if (tournament.system === "worldCup" && latestWinnerRound !== null && match.round < latestWinnerRound) {
          db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'thirdPlace'").run(tournamentId);
        }
      }
      db.prepare(`UPDATE tournament_matches SET home_score = ?, away_score = ?, court_number = ?
        WHERE id = ? AND tournament_id = ?`)
        .run(parsed.data.homeScore, parsed.data.awayScore, parsed.data.court, matchId, tournamentId);
      if (tournament.system === "singleElimination" && winnerChanged) {
        createNextKnockoutRound(db, tournamentId, match.round, parsed.data.court, tournament.venueCount);
      }
      if (tournament.system === "worldCup" && match.bracket === "winners") {
        if (winnerChanged) createNextKnockoutRound(db, tournamentId, match.round, parsed.data.court, tournament.venueCount);
        const knockoutTeamCount = (db.prepare(`SELECT COUNT(DISTINCT team_id) AS count FROM (
          SELECT home_team_id AS team_id FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners'
          UNION SELECT away_team_id AS team_id FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners'
          UNION SELECT team_id FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners'
        )`).get(tournamentId, tournamentId, tournamentId) as { count: number }).count;
        maybeCreateWorldCupThirdPlaceMatch(db, tournamentId, knockoutTeamCount);
      }
      if (tournament.system === "doubleElimination") {
        progressDoubleElimination(db, tournamentId, tournament.teamCount, tournament.venueCount);
      }
      assignTournamentSchedule(db, tournamentId);
    });
    save();
    response.status(204).end();
  });

  app.post("/api/public/registration-requests", publicRegistrationRequestLimiter, asyncRoute(async (request, response) => {
    if (!registrationMailer) {
      response.status(503).json({ error: "Das Anmeldeportal ist derzeit nicht verfügbar. Bitte wende dich direkt an den Camp-Veranstalter." });
      return;
    }
    const parsed = publicRegistrationRequestInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Bitte prüfe die Anmeldedaten." });
      return;
    }
    const camp = db.prepare(`SELECT id, title, location, starts_on AS startsOn, ends_on AS endsOn,
        logo_file_id AS logoFileId, max_participants AS maxParticipants,
        shirt_available AS shirtAvailable, member_fee_cents AS memberFeeCents,
        non_member_fee_cents AS nonMemberFeeCents
      FROM camps WHERE id = ? AND is_public = 1 AND registration_open = 1 AND ends_on >= ?
        AND (bank_transfer_enabled = 1 OR payment_link_url <> '' OR cash_payment = 1)`)
      .get(parsed.data.campId, germanCalendarDate()) as {
        id: string; title: string; location: string; startsOn: string; endsOn: string;
        logoFileId: string | null; maxParticipants: number | null; shirtAvailable: number;
        memberFeeCents: number; nonMemberFeeCents: number;
      } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Dieses Camp nimmt derzeit keine Anmeldungen über das Portal an." });
      return;
    }
    const capacityAvailable = campHasCapacity(db, camp.id, camp.maxParticipants);
    if (camp.shirtAvailable && !parsed.data.shirtSize) {
      response.status(400).json({ error: "Bitte wähle eine Trikotgröße für dieses Camp aus." });
      return;
    }
    const duplicate = db.prepare(`SELECT id FROM registration_requests
      WHERE camp_id = ? AND status = 'pending' AND child_birth_date = ?
        AND lower(child_first_name) = lower(?) AND lower(child_last_name) = lower(?)`)
      .get(camp.id, parsed.data.childBirthDate, parsed.data.childFirstName, parsed.data.childLastName);
    if (duplicate) {
      response.status(409).json({ error: "Für dieses Kind liegt bereits eine offene Anfrage für das Camp vor." });
      return;
    }

    const submittedAt = new Date().toISOString();
    const requestId = randomUUID();
    const input = parsed.data;
    const logo = camp.logoFileId ? await readMailLogo(camp.logoFileId, fileStore) : undefined;
    const emailType: RegistrationEmailType = capacityAvailable ? "receipt" : "waitlist";
    const email = emailType === "receipt"
      ? registrationReceiptEmail(input, camp, Boolean(logo), getRegistrationEmailTemplate(db, "receipt"))
      : registrationWaitlistEmail(input, camp, Boolean(logo), getRegistrationEmailTemplate(db, "waitlist"));
    let waitlistParticipantId: string | null = null;
    db.transaction(() => {
      db.prepare(`INSERT INTO registration_requests
        (id, camp_id, child_first_name, child_last_name, child_birth_date, guardian_name,
         guardian_email, guardian_phone, address, emergency_phone, shirt_size, position,
         preferred_foot, favorite_club, home_club, team, is_member, allergies, food_notes, notes,
         email_consent_at, email_consent_version, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(requestId, camp.id, input.childFirstName, input.childLastName, input.childBirthDate,
          input.guardianName, input.guardianEmail, input.guardianPhone, input.address,
          input.emergencyPhone, camp.shirtAvailable ? parsed.data.shirtSize! : "", input.position, input.preferredFoot,
          input.favoriteClub, input.homeClub, input.team, Number(input.isMember), input.allergies,
          input.foodNotes, input.notes, submittedAt, "registration-email-v1", submittedAt);
      if (!capacityAvailable) {
        waitlistParticipantId = randomUUID();
        db.prepare(`INSERT INTO participants
          (id, first_name, last_name, birth_date, address, email, phone, emergency_phone,
           is_member, preferred_foot, favorite_club, home_club, team, allergies, food_notes, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(waitlistParticipantId, input.childFirstName, input.childLastName, input.childBirthDate,
            input.address, input.guardianEmail, input.guardianPhone, input.emergencyPhone,
            Number(input.isMember), input.preferredFoot, input.favoriteClub, input.homeClub,
            input.team, input.allergies, input.foodNotes, input.notes);
        db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
          VALUES (?, ?, 'profile_created', ?, ?)`)
          .run(randomUUID(), waitlistParticipantId, "Teilnehmerprofil aus Wartelisten-Anfrage angelegt", submittedAt);
        db.prepare(`INSERT INTO registrations
          (id, participant_id, camp_id, registered_at, status, is_member_at_registration, fee_cents,
           shirt_size, position, allergies, notes)
          VALUES (?, ?, ?, ?, 'waitlist', ?, ?, ?, ?, ?, ?)`)
          .run(randomUUID(), waitlistParticipantId, camp.id, submittedAt, Number(input.isMember),
            input.isMember ? camp.memberFeeCents : camp.nonMemberFeeCents,
            camp.shirtAvailable ? parsed.data.shirtSize! : "", input.position, input.allergies, input.notes);
        db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
          VALUES (?, ?, 'waitlist_registration', ?, ?)`)
          .run(randomUUID(), waitlistParticipantId, `Auf die Warteliste für Camp „${camp.title}“ gesetzt`, submittedAt);
      }
      enqueueRegistrationEmail(db, requestId, emailType, input.guardianEmail, email, submittedAt, logo);
    })();
    const emailSent = await deliverRegistrationEmail(db, registrationMailer, requestId, emailType);
    response.status(201).json({
      received: true,
      waitlisted: !capacityAvailable,
      confirmationSent: emailSent,
      message: capacityAvailable
        ? (emailSent
          ? "Deine Anfrage ist eingegangen. Wir haben dir eine Eingangsbestätigung per E-Mail geschickt."
          : "Deine Anfrage ist gespeichert, aber die Eingangsbestätigung konnte gerade nicht versendet werden. Das Camp-Team kann sie erneut verschicken.")
        : (emailSent
          ? "Das Camp ist ausgebucht. Du stehst jetzt auf der Warteliste und erhältst eine Bestätigung per E-Mail."
          : "Das Camp ist ausgebucht. Du stehst auf der Warteliste, die Bestätigungsmail konnte aber gerade nicht versendet werden.")
    });
  }));

  app.get("/api/registration-requests", requireAuth, (request, response) => {
    const status = typeof request.query.status === "string" ? request.query.status : "pending";
    if (!["pending", "approved", "rejected", "all"].includes(status)) {
      response.status(400).json({ error: "Ungültiger Filter für Anmeldeanfragen." });
      return;
    }
    const rows = db.prepare(`SELECT rr.id, rr.camp_id AS campId, c.title AS campTitle,
      c.starts_on AS campStartsOn, c.ends_on AS campEndsOn, rr.status,
      rr.child_first_name AS childFirstName, rr.child_last_name AS childLastName,
      rr.child_birth_date AS childBirthDate, rr.guardian_name AS guardianName,
      rr.guardian_email AS guardianEmail, rr.guardian_phone AS guardianPhone,
      rr.address, rr.emergency_phone AS emergencyPhone, rr.shirt_size AS shirtSize,
      rr.position, rr.preferred_foot AS preferredFoot, rr.favorite_club AS favoriteClub,
      rr.home_club AS homeClub, rr.team,
      rr.is_member AS isMember, rr.allergies, rr.food_notes AS foodNotes, rr.notes,
      rr.participant_id AS participantId, rr.registration_id AS registrationId,
      rr.submitted_at AS submittedAt, rr.reviewed_at AS reviewedAt,
      (SELECT status FROM registration_email_outbox e WHERE e.request_id = rr.id
        AND e.email_type = 'receipt' ORDER BY e.created_at DESC LIMIT 1) AS receiptEmailStatus,
      (SELECT status FROM registration_email_outbox e WHERE e.request_id = rr.id
        AND e.email_type = CASE rr.status WHEN 'approved' THEN 'approved' ELSE 'rejected' END
        ORDER BY e.created_at DESC LIMIT 1) AS decisionEmailStatus
      FROM registration_requests rr JOIN camps c ON c.id = rr.camp_id
      WHERE (? = 'all' OR rr.status = ?)
      ORDER BY CASE rr.status WHEN 'pending' THEN 0 ELSE 1 END, rr.submitted_at DESC`)
      .all(status, status);
    const requests = (rows as {
      id: string; campId: string; childFirstName: string; childLastName: string;
      childBirthDate: string; preferredFoot: string; favoriteClub: string; homeClub: string;
      team: string; isMember: number;
    }[]).map((registrationRequest) => ({
      ...registrationRequest,
      possibleMatches: db.prepare(`SELECT id, first_name AS firstName, last_name AS lastName,
        birth_date AS birthDate, email
        FROM participants WHERE birth_date = ? AND lower(first_name) = lower(?)
          AND lower(last_name) = lower(?)
          AND is_coach = 0 AND is_caregiver = 0
        ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE`)
        .all(registrationRequest.childBirthDate, registrationRequest.childFirstName, registrationRequest.childLastName)
    }));
    response.set("Cache-Control", "private, no-store").json({ requests });
  });

  app.post("/api/registration-requests/:id/decision", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const requestId = routeId(request, "id");
    const parsed = registrationRequestDecisionInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Entscheidung." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "SMTP ist nicht konfiguriert. Die Anfrage kann erst nach Einrichtung des Mailversands entschieden werden." });
      return;
    }
    const registrationRequest = db.prepare(`SELECT rr.*, c.title AS camp_title,
      c.location AS camp_location, c.starts_on AS camp_starts_on,
      c.ends_on AS camp_ends_on, c.member_fee_cents, c.non_member_fee_cents,
      c.logo_file_id AS camp_logo_file_id, c.bank_transfer_enabled, c.payment_recipient,
      c.payment_iban, c.payment_bic, c.payment_reference, c.payment_link_label,
      c.payment_link_url, c.cash_payment, c.shirt_available
      FROM registration_requests rr JOIN camps c ON c.id = rr.camp_id
      WHERE rr.id = ? AND rr.status = 'pending'`)
      .get(requestId) as {
        id: string; camp_id: string; status: "pending"; child_first_name: string;
        child_last_name: string; child_birth_date: string; guardian_name: string;
        guardian_email: string; guardian_phone: string; address: string; emergency_phone: string;
        shirt_size: string; position: string; preferred_foot: string; favorite_club: string;
        is_member: number; allergies: string; food_notes: string; notes: string;
        camp_title: string; camp_location: string; camp_starts_on: string; camp_ends_on: string;
        member_fee_cents: number; non_member_fee_cents: number;
        camp_logo_file_id: string | null; bank_transfer_enabled: number; payment_recipient: string;
        payment_iban: string; payment_bic: string; payment_reference: string;
        payment_link_label: string; payment_link_url: string; cash_payment: number; shirt_available: number;
      } | undefined;
    if (!registrationRequest) {
      response.status(404).json({ error: "Offene Anmeldeanfrage nicht gefunden." });
      return;
    }
    if (registrationRequest.camp_ends_on < germanCalendarDate()) {
      response.status(409).json({ error: "Das Camp ist bereits beendet; die Anfrage kann nicht mehr freigegeben werden." });
      return;
    }
    if (parsed.data.decision === "approve" &&
        !registrationRequest.bank_transfer_enabled && !registrationRequest.payment_link_url && !registrationRequest.cash_payment) {
      response.status(409).json({ error: "Für dieses Camp ist noch keine Zahlungsart eingerichtet. Hinterlege die Zahlungsangaben in der Camp-Verwaltung und versuche es erneut." });
      return;
    }
    const decidedAt = new Date().toISOString();
    let participantId: string | null = null;
    let registrationId: string | null = null;
    const logo = registrationRequest.camp_logo_file_id
      ? await readMailLogo(registrationRequest.camp_logo_file_id, fileStore)
      : undefined;
    const emailType = parsed.data.decision === "approve" ? "approved" : "rejected";
    let email: Omit<RegistrationEmail, "to" | "attachments"> | undefined = parsed.data.decision === "reject"
      ? registrationRejectionEmail(registrationRequest, Boolean(logo), getRegistrationEmailTemplate(db, "rejected"))
      : undefined;
    const decide = db.transaction(() => {
      if (parsed.data.decision === "approve") {
        const capacity = db.prepare("SELECT max_participants AS maxParticipants FROM camps WHERE id = ?")
          .get(registrationRequest.camp_id) as { maxParticipants: number | null };
        if (!campHasCapacity(db, registrationRequest.camp_id, capacity.maxParticipants)) {
          throw new RegistrationDecisionError(409, "Das Camp hat sein Teilnehmerkontingent erreicht. Die Anfrage wurde nicht freigegeben.");
        }
        if (parsed.data.participantId) {
          const participant = db.prepare(`SELECT id, first_name AS firstName, last_name AS lastName,
            birth_date AS birthDate, is_member AS isMember, is_coach AS isCoach,
            is_caregiver AS isCaregiver FROM participants WHERE id = ?`)
            .get(parsed.data.participantId) as {
              id: string; firstName: string; lastName: string; birthDate: string; isMember: number;
              isCoach: number; isCaregiver: number;
            } | undefined;
          if (!participant || !sameRegistrationIdentity(participant, registrationRequest)) {
            throw new RegistrationDecisionError(400,
              "Das gewählte Teilnehmerprofil stimmt nicht mit Name, Vorname und Geburtsdatum der Anfrage überein.");
          }
          if (participant.isCoach === 1 || participant.isCaregiver === 1) {
            throw new RegistrationDecisionError(409,
              "Dieses Profil ist als Trainer oder Betreuer hinterlegt und kann nicht als Teilnehmende/r angemeldet werden.");
          }
          participantId = participant.id;
          db.prepare(`UPDATE participants SET is_member = ?, preferred_foot = ?, favorite_club = ?,
            updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
            .run(Number(parsed.data.isMember), parsed.data.preferredFoot, parsed.data.favoriteClub, participantId);
        } else {
          participantId = randomUUID();
          db.prepare(`INSERT INTO participants
            (id, first_name, last_name, birth_date, address, email, phone, emergency_phone,
             is_member, preferred_foot, favorite_club, allergies, food_notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(participantId, registrationRequest.child_first_name, registrationRequest.child_last_name,
              registrationRequest.child_birth_date, registrationRequest.address, registrationRequest.guardian_email,
              registrationRequest.guardian_phone, registrationRequest.emergency_phone, Number(parsed.data.isMember),
              parsed.data.preferredFoot, parsed.data.favoriteClub,
              registrationRequest.allergies, registrationRequest.food_notes);
          db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
            VALUES (?, ?, 'profile_created', ?, ?)`)
            .run(randomUUID(), participantId, "Teilnehmerprofil aus freigegebener Camp-Anfrage angelegt", decidedAt);
        }
        const isMember = parsed.data.isMember;
        const feeCents = isMember
          ? registrationRequest.member_fee_cents : registrationRequest.non_member_fee_cents;
        email = registrationApprovalEmail({
          ...registrationRequest,
          preferred_foot: parsed.data.preferredFoot,
          favorite_club: parsed.data.favoriteClub,
          is_member: Number(isMember),
          fee_cents: feeCents
        },
          Boolean(logo), getRegistrationEmailTemplate(db, "approved"));
        registrationId = randomUUID();
        try {
          db.prepare(`INSERT INTO registrations
            (id, participant_id, camp_id, registered_at, is_member_at_registration, fee_cents,
             shirt_size, position, allergies, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(registrationId, participantId, registrationRequest.camp_id, decidedAt, Number(isMember),
              isMember ? registrationRequest.member_fee_cents : registrationRequest.non_member_fee_cents,
              registrationRequest.shirt_size, registrationRequest.position, registrationRequest.allergies,
              registrationRequest.notes);
        } catch (error) {
          if (error instanceof Error && error.message.includes("UNIQUE constraint failed: registrations.participant_id, registrations.camp_id")) {
            throw new RegistrationDecisionError(409, "Dieses Kind ist bereits für das Camp angemeldet.");
          }
          throw error;
        }
        db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
          VALUES (?, ?, 'camp_registration', ?, ?)`)
          .run(randomUUID(), participantId, `Zu Camp „${registrationRequest.camp_title}“ angemeldet`, decidedAt);
      }
      if (parsed.data.decision === "approve") {
        db.prepare(`UPDATE registration_requests SET preferred_foot = ?, favorite_club = ?, is_member = ?
          WHERE id = ?`).run(parsed.data.preferredFoot, parsed.data.favoriteClub,
          Number(parsed.data.isMember), requestId);
      }
      db.prepare(`UPDATE registration_requests SET status = ?, participant_id = ?,
        registration_id = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'`)
        .run(parsed.data.decision === "approve" ? "approved" : "rejected", participantId,
          registrationId, request.session.userId, decidedAt, requestId);
      if (!email) throw new Error("Die Entscheidungs-E-Mail konnte nicht erstellt werden.");
      enqueueRegistrationEmail(db, requestId, emailType, registrationRequest.guardian_email,
        email, decidedAt, logo);
    });
    try {
      decide();
    } catch (error) {
      if (error instanceof RegistrationDecisionError) {
        response.status(error.status).json({ error: error.message });
        return;
      }
      throw error;
    }
    const emailSent = await deliverRegistrationEmail(db, registrationMailer, requestId, emailType);
    response.json({
      status: parsed.data.decision === "approve" ? "approved" : "rejected",
      participantId,
      registrationId,
      confirmationSent: emailSent,
      message: emailSent
        ? parsed.data.decision === "approve" ? "Anmeldung freigegeben und Bestätigung versendet." : "Anfrage abgelehnt und Eltern benachrichtigt."
        : "Entscheidung gespeichert, aber die E-Mail konnte nicht versendet werden. Du kannst den Versand erneut versuchen."
    });
  }));

  app.post("/api/registration-requests/:id/retry-email", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const requestId = routeId(request, "id");
    const parsed = z.object({ emailType: z.enum(["receipt", "approved", "rejected"]) }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte einen gültigen E-Mail-Typ angeben." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "SMTP ist nicht konfiguriert." });
      return;
    }
    const email = db.prepare(`SELECT id FROM registration_email_outbox
      WHERE request_id = ? AND email_type = ? ORDER BY created_at DESC LIMIT 1`)
      .get(requestId, parsed.data.emailType) as { id: string } | undefined;
    if (!email) {
      response.status(404).json({ error: "Für diese Anfrage wurde keine entsprechende E-Mail gefunden." });
      return;
    }
    const emailSent = await deliverRegistrationEmail(db, registrationMailer, requestId, parsed.data.emailType);
    if (!emailSent) {
      response.status(502).json({ error: "Der E-Mail-Versand ist fehlgeschlagen. Die Anfrage und der Versandfehler bleiben gespeichert." });
      return;
    }
    response.json({ sent: true });
  }));

  app.get("/api/public/camps/:id/logo", asyncRoute(async (request, response) => {
    const camp = db.prepare("SELECT logo_file_id FROM camps WHERE id = ? AND is_public = 1")
      .get(request.params.id) as { logo_file_id: string | null } | undefined;
    if (!camp?.logo_file_id) {
      response.status(404).json({ error: "Kein öffentliches Camp-Logo gefunden." });
      return;
    }
    await sendLogo(camp.logo_file_id, fileStore, response);
  }));

  app.get("/api/public/camps/:campId/flyer", asyncRoute(async (request, response) => {
    const flyer = db.prepare(`SELECT flyer_file_id AS fileId, flyer_mime_type AS mimeType,
        flyer_original_name AS originalName
      FROM camps WHERE id = ? AND is_public = 1`)
      .get(routeId(request, "campId")) as {
        fileId: string | null; mimeType: string; originalName: string;
      } | undefined;
    if (!flyer?.fileId) {
      response.status(404).json({ error: "Für dieses öffentliche Camp ist kein Flyer verfügbar." });
      return;
    }
    await sendCampFlyer(flyer.fileId, flyer.mimeType, flyer.originalName, fileStore, response, "public, max-age=300");
  }));

  app.get("/api/public/camps/:campId/gallery", (request, response) => {
    const campId = routeId(request, "campId");
    const camp = db.prepare(`SELECT c.id, c.title FROM camps c
      JOIN camp_gallery_settings settings ON settings.camp_id = c.id
      WHERE c.id = ? AND c.is_public = 1 AND settings.is_public = 1`).get(campId) as
      { id: string; title: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Öffentliche Camp-Galerie nicht gefunden." });
      return;
    }
    const settings = db.prepare(`SELECT access_enabled AS accessEnabled, access_code AS accessCode
      FROM camp_gallery_settings WHERE camp_id = ?`).get(campId) as
      { accessEnabled: number; accessCode: string } | undefined;
    const locked = settings?.accessEnabled === 1 && !request.session.galleryAccess?.[campId];
    const images = locked ? [] : db.prepare(`SELECT id, title, mime_type AS mimeType,
      uploaded_at AS uploadedAt,
      '/api/public/camps/' || camp_id || '/gallery/' || id AS imageUrl
      FROM camp_gallery_images WHERE camp_id = ? AND is_public = 1
      ORDER BY uploaded_at, id`).all(campId);
    response.set("Cache-Control", "no-store").json({ camp, images, locked: Boolean(locked) });
  });

  app.post("/api/public/camps/:campId/gallery/unlock", (request, response) => {
    const campId = routeId(request, "campId");
    const parsed = galleryUnlockInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte einen gültigen Zugangscode eingeben." });
      return;
    }
    const settings = db.prepare(`SELECT access_enabled AS accessEnabled, access_code AS accessCode
      FROM camp_gallery_settings WHERE camp_id = ?`).get(campId) as
      { accessEnabled: number; accessCode: string } | undefined;
    if (!settings || settings.accessEnabled !== 1 || !settings.accessCode) {
      response.status(404).json({ error: "Für diese Galerie ist kein Passwortschutz aktiv." });
      return;
    }
    if (!constantTimeStringMatches(parsed.data.code, settings.accessCode)) {
      response.status(403).json({ error: "Zugangscode ist nicht korrekt." });
      return;
    }
    request.session.galleryAccess ??= {};
    request.session.galleryAccess[campId] = true;
    response.json({ unlocked: true });
  });

  app.get("/api/public/camps/:campId/gallery/upload", (request, response) => {
    const campId = routeId(request, "campId");
    const token = request.get("x-camp-upload-token") ?? "";
    const settings = db.prepare(`SELECT upload_token AS uploadToken, is_public AS isPublic
      FROM camp_gallery_settings
      WHERE camp_id = ? AND upload_enabled = 1`)
      .get(campId) as { uploadToken: string; isPublic: number } | undefined;
    if (!settings || !tokensMatch(token, settings.uploadToken)) {
      response.status(404).json({ error: "Dieser Camp-Upload-Link ist ungültig oder wurde widerrufen." });
      return;
    }
    const camp = db.prepare("SELECT id, title, is_public AS isPublic FROM camps WHERE id = ?")
      .get(campId) as { id: string; title: string; isPublic: number } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const images = camp.isPublic && settings.isPublic ? db.prepare(`SELECT id, title,
      '/api/public/camps/' || camp_id || '/gallery/' || id AS imageUrl
      FROM camp_gallery_images WHERE camp_id = ? AND is_public = 1 ORDER BY uploaded_at, id`).all(campId) : [];
    response.set("Cache-Control", "no-store").json({ camp, images });
  });

  app.get("/api/public/camps/:campId/gallery/:imageId", asyncRoute(async (request, response) => {
    const campId = routeId(request, "campId");
    const settings = db.prepare(`SELECT access_enabled AS accessEnabled FROM camp_gallery_settings
      WHERE camp_id = ?`).get(campId) as { accessEnabled: number } | undefined;
    if (settings?.accessEnabled === 1 && !request.session.galleryAccess?.[campId]) {
      response.status(403).json({ error: "Für diese Galerie ist ein Zugangscode erforderlich." });
      return;
    }
    const image = db.prepare(`SELECT gi.file_id AS fileId, gi.original_name AS originalName,
      gi.mime_type AS mimeType FROM camp_gallery_images gi
      JOIN camps c ON c.id = gi.camp_id
      JOIN camp_gallery_settings settings ON settings.camp_id = c.id
      WHERE gi.id = ? AND gi.camp_id = ? AND gi.is_public = 1
        AND c.is_public = 1 AND settings.is_public = 1`)
      .get(routeId(request, "imageId"), campId) as { fileId: string; originalName: string; mimeType: string } | undefined;
    if (!image) {
      response.status(404).json({ error: "Öffentliches Galeriebild nicht gefunden." });
      return;
    }
    try {
      const buffer = await fileStore.read(image.fileId);
      response.set({
        "Content-Type": image.mimeType,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(image.originalName)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=300"
      }).send(buffer);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        response.status(404).json({ error: "Die gespeicherte Bilddatei wurde nicht gefunden." });
        return;
      }
      throw error;
    }
  }));

  app.post("/api/public/camps/:campId/gallery", publicGalleryUploadLimiter, requireCsrf, (request, response, next) => {
    const campId = routeId(request, "campId");
    const providedToken = request.get("x-camp-upload-token") ?? "";
    const setting = db.prepare(`SELECT upload_token AS uploadToken FROM camp_gallery_settings
      WHERE camp_id = ? AND upload_enabled = 1`)
      .get(campId) as { uploadToken: string } | undefined;
    if (!setting || !tokensMatch(providedToken, setting.uploadToken)) {
      response.status(404).json({ error: "Dieser Camp-Upload-Link ist ungültig oder wurde widerrufen." });
      return;
    }
    next();
  },
    (request, response, next) => {
      galleryImageUpload(request, response, (error) => error ? next(error) : next());
    }, asyncRoute(async (request, response) => {
      const campId = routeId(request, "campId");
      const parsed = publicGalleryUploadInput.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Upload-Daten." });
        return;
      }
      if (!request.file) {
        response.status(400).json({ error: "Bitte ein JPEG-, PNG- oder GIF-Bild auswählen." });
        return;
      }
      const camp = db.prepare("SELECT id FROM camps WHERE id = ?").get(campId);
      if (!camp) {
        response.status(404).json({ error: "Camp nicht gefunden." });
        return;
      }
      const fileId = await fileStore.saveImage(request.file.buffer, request.file.mimetype);
      const imageId = randomUUID();
      const originalName = sanitizeUploadName(request.file.originalname, "Camp-Bild");
      const title = (parsed.data.title || originalName.replace(/\.[^.]+$/, "")).trim().slice(0, 120) || "Camp-Bild";
      try {
        db.prepare(`INSERT INTO camp_gallery_images
          (id, camp_id, file_id, original_name, title, mime_type, size_bytes, is_public)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
          .run(imageId, campId, fileId, originalName, title, request.file.mimetype, request.file.size);
      } catch (error) {
        await fileStore.remove(fileId);
        throw error;
      }
      response.status(201).json({
        id: imageId,
        message: "Bild hochgeladen. Es wird nach Freigabe durch die Camp-Verwaltung in der Galerie angezeigt."
      });
    }));

  app.use("/api", (request, response, next) => {
    if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS" &&
        request.path !== "/auth/login" && request.path !== "/csrf" &&
        request.headers["x-csrf-token"] !== request.session.csrfToken) {
      response.status(403).json({ error: "Ungültiges oder fehlendes CSRF-Token." });
      return;
    }
    next();
  });

  app.get("/api/dashboard", requireAuth, (_request, response) => {
    const campCount = (db.prepare("SELECT COUNT(*) AS count FROM camps").get() as { count: number }).count;
    const participantCount = (db.prepare("SELECT COUNT(*) AS count FROM participants").get() as { count: number }).count;
    const pendingRegistrationRequestCount = (db.prepare(
      "SELECT COUNT(*) AS count FROM registration_requests WHERE status = 'pending'"
    ).get() as { count: number }).count;
    const failedEmailCount = (db.prepare(
      "SELECT COUNT(*) AS count FROM registration_email_outbox WHERE status = 'failed'"
    ).get() as { count: number }).count;
    const result: Record<string, number> = { campCount, participantCount, pendingRegistrationRequestCount, failedEmailCount };
    if (_request.query.campId && typeof _request.query.campId === "string") {
      const campId = _request.query.campId;
      const stats = db.prepare(`
        SELECT
          COUNT(CASE WHEN status = 'registered' THEN 1 END) AS registered_count,
          COALESCE(SUM(CASE WHEN status = 'registered' AND payment_status = 'paid' THEN fee_cents ELSE 0 END), 0) AS paid_cents,
          COUNT(CASE WHEN status = 'registered' AND payment_status = 'paid' THEN 1 END) AS paid_count,
          COUNT(CASE WHEN status = 'registered' AND payment_status = 'open' THEN 1 END) AS open_count
        FROM registrations WHERE camp_id = ?
      `).get(campId) as { registered_count: number; paid_cents: number; paid_count: number; open_count: number };
      result.registeredCount = stats.registered_count;
      result.paidCount = stats.paid_count;
      result.paidCents = stats.paid_cents;
      result.openCount = stats.open_count;
    }
    response.json(result);
  });

  app.get("/api/participants", requireAuth, (request, response) => {
    const search = typeof request.query.search === "string" ? request.query.search.trim().slice(0, 100) : "";
    const participants = search
      ? db.prepare(`SELECT * FROM participants
          WHERE first_name LIKE ? ESCAPE '\\' OR last_name LIKE ? ESCAPE '\\'
          ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE`)
        .all(likePattern(search), likePattern(search)) as ParticipantRecord[]
      : db.prepare("SELECT * FROM participants ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE")
        .all() as ParticipantRecord[];
    response.json({ participants: participants.map(toParticipantDto) });
  });

  app.get("/api/participants/:id", requireAuth, (request, response) => {
    const participantId = routeId(request, "id");
    const participant = getParticipant(db, participantId);
    if (!participant) {
      response.status(404).json({ error: "Teilnehmerprofil nicht gefunden." });
      return;
    }
    const logs = db.prepare("SELECT event, detail, occurred_at AS occurredAt FROM participant_logs WHERE participant_id = ? ORDER BY occurred_at DESC")
      .all(participantId);
    const registrations = db.prepare(`
      SELECT r.id, r.camp_id AS campId, c.title AS campTitle, c.starts_on AS startsOn, r.registered_at AS registeredAt,
        c.ends_on AS endsOn, r.status, r.payment_status AS paymentStatus, r.paid_at AS paidAt,
        r.fee_cents AS feeCents, r.skill, r.shirt_size AS shirtSize, r.position,
        r.allergies, r.notes, r.participant_id AS participantId
      FROM registrations r JOIN camps c ON c.id = r.camp_id
      WHERE r.participant_id = ? ORDER BY r.registered_at DESC
    `).all(participantId);
    const groupMemberships = db.prepare(`
      SELECT gs.id AS sessionId, gs.name AS sessionName, gs.event_date AS eventDate,
        gt.name AS teamName, c.id AS campId, c.title AS campTitle, c.ends_on AS campEndsOn,
        r.status AS registrationStatus
      FROM group_members gm
      JOIN registrations r ON r.id = gm.registration_id
      JOIN group_sessions gs ON gs.id = gm.session_id
      JOIN group_teams gt ON gt.id = gm.team_id AND gt.session_id = gm.session_id
      JOIN camps c ON c.id = r.camp_id AND c.id = gs.camp_id
      WHERE r.participant_id = ?
      ORDER BY gs.event_date DESC, c.title, gs.name
    `).all(participantId);
    const badgeResults = db.prepare(`
      SELECT br.id, br.camp_id AS campId, c.title AS campTitle,
        br.event_name AS eventName, br.event_date AS eventDate,
        br.dribbling, br.short_pass AS shortPass, br.heading,
        br.crossing, br.penalty, br.total_score AS totalScore, br.level,
        COALESCE(e.event_type, 'dfb') AS type, e.stations_json AS stationsJson,
        br.station_scores AS stationScores
      FROM badge_results br JOIN camps c ON c.id = br.camp_id
      LEFT JOIN badge_events e ON e.id = br.event_id
      WHERE br.participant_id = ?
      ORDER BY br.event_date DESC, br.created_at DESC
    `).all(participantId).map((row) => {
      const badge = row as {
        type: "dfb" | "neutral"; stationsJson: string | null; stationScores: string;
        dribbling: number; shortPass: number; heading: number; crossing: number; penalty: number;
      };
      const stations = badge.stationsJson ? parseBadgeEventStations(badge.stationsJson) : dfbBadgeStations;
      return {
        ...badge,
        stations,
        scores: parseBadgeScores(badge.stationScores, [
          badge.dribbling, badge.shortPass, badge.heading, badge.crossing, badge.penalty
        ]).slice(0, stations.length)
      };
    });
    const documents = db.prepare(`
      SELECT id, registration_id AS registrationId, original_name AS originalName,
        mime_type AS mimeType, size_bytes AS sizeBytes, document_type AS documentType,
        uploaded_at AS uploadedAt
      FROM participant_documents
      WHERE participant_id = ?
      ORDER BY uploaded_at DESC
    `).all(participantId);
    response.json({ participant: toParticipantDto(participant), logs, registrations, groupMemberships, badgeResults, documents });
  });

  app.post("/api/participants/:id/documents", requireAuth, requireCsrf, (request, response, next) => {
    participantDocumentUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const participantId = routeId(request, "id");
    const parsed = participantDocumentInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Dokumentdaten." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte eine PDF- oder Bilddatei auswählen." });
      return;
    }
    if (!db.prepare("SELECT id FROM participants WHERE id = ?").get(participantId)) {
      response.status(404).json({ error: "Teilnehmerprofil nicht gefunden." });
      return;
    }
    const registrationId = parsed.data.registrationId || null;
    if (registrationId && !db.prepare("SELECT id FROM registrations WHERE id = ? AND participant_id = ?")
      .get(registrationId, participantId)) {
      response.status(400).json({ error: "Die ausgewählte Anmeldung gehört nicht zu dieser Person." });
      return;
    }
    const fileId = await fileStore.saveDocument(request.file.buffer, request.file.mimetype);
    const id = randomUUID();
    const originalName = request.file.originalname.replace(/\\/g, "/").split("/").pop()!
      .replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180) || "Dokument";
    try {
      db.prepare(`INSERT INTO participant_documents
        (id, participant_id, registration_id, file_id, original_name, mime_type, size_bytes, document_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, participantId, registrationId, fileId, originalName, request.file.mimetype,
          request.file.size, parsed.data.documentType);
    } catch (error) {
      await fileStore.remove(fileId);
      throw error;
    }
    response.status(201).json({ id });
  }));

  app.get("/api/participants/:participantId/documents/:id/content", requireAuth, asyncRoute(async (request, response) => {
    const participantId = routeId(request, "participantId");
    const documentId = routeId(request, "id");
    const document = db.prepare("SELECT file_id AS fileId, original_name AS originalName, mime_type AS mimeType FROM participant_documents WHERE id = ? AND participant_id = ?")
      .get(documentId, participantId) as { fileId: string; originalName: string; mimeType: string } | undefined;
    if (!document) {
      response.status(404).json({ error: "Teilnehmerdokument nicht gefunden." });
      return;
    }
    try {
      const buffer = await fileStore.read(document.fileId);
      response.set({
        "Content-Type": document.mimeType,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(document.originalName)}`,
        "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store"
      }).send(buffer);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        response.status(404).json({ error: "Die gespeicherte Dokumentdatei wurde nicht gefunden." });
        return;
      }
      throw error;
    }
  }));

  app.delete("/api/participants/:participantId/documents/:id", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const participantId = routeId(request, "participantId");
    const documentId = routeId(request, "id");
    const document = db.prepare("SELECT file_id AS fileId FROM participant_documents WHERE id = ? AND participant_id = ?")
      .get(documentId, participantId) as { fileId: string } | undefined;
    if (!document) {
      response.status(404).json({ error: "Teilnehmerdokument nicht gefunden." });
      return;
    }
    db.prepare("DELETE FROM participant_documents WHERE id = ? AND participant_id = ?").run(documentId, participantId);
    await fileStore.remove(document.fileId);
    response.status(204).end();
  }));

  app.post("/api/participants/:id/badges", requireAuth, requireCsrf, (request, response) => {
    const participantId = routeId(request, "id");
    const parsed = badgeResultInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Abzeichendaten." });
      return;
    }
    const participant = db.prepare("SELECT birth_date AS birthDate FROM participants WHERE id = ?")
      .get(participantId) as { birthDate: string } | undefined;
    if (!participant) {
      response.status(404).json({ error: "Teilnehmerprofil nicht gefunden." });
      return;
    }
    const camp = db.prepare("SELECT id FROM camps WHERE id = ?")
      .get(parsed.data.campId) as { id: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const registration = db.prepare(`SELECT id FROM registrations WHERE participant_id = ?
      AND camp_id = ? AND status = 'registered'`).get(participantId, camp.id) as { id: string } | undefined;
    if (!registration) {
      response.status(400).json({ error: "Die Person muss für dieses Camp aktiv angemeldet sein." });
      return;
    }
    const totalScore = parsed.data.dribbling + parsed.data.shortPass + parsed.data.heading +
      parsed.data.crossing + parsed.data.penalty;
    const level = badgeLevel(ageOn(participant.birthDate, parsed.data.eventDate), totalScore);
    const id = randomUUID();
    db.prepare(`INSERT INTO badge_results
      (id, participant_id, camp_id, event_name, event_date, dribbling, short_pass, heading, crossing, penalty, total_score, level, station_scores)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, participantId, camp.id, parsed.data.eventName, parsed.data.eventDate,
        parsed.data.dribbling, parsed.data.shortPass, parsed.data.heading, parsed.data.crossing,
        parsed.data.penalty, totalScore, level, JSON.stringify([
          parsed.data.dribbling, parsed.data.shortPass, parsed.data.heading, parsed.data.crossing, parsed.data.penalty
        ]));
    response.status(201).json({ id, totalScore, level });
  });

  app.put("/api/participants/:participantId/badges/:id", requireAuth, requireCsrf, (request, response) => {
    const participantId = routeId(request, "participantId");
    const badgeId = routeId(request, "id");
    const parsed = badgeResultInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Abzeichendaten." });
      return;
    }
    const participant = db.prepare("SELECT birth_date AS birthDate FROM participants WHERE id = ?")
      .get(participantId) as { birthDate: string } | undefined;
    const existing = db.prepare(`SELECT br.id, e.id AS eventId, e.camp_id AS eventCampId,
      e.name AS eventName, e.event_date AS eventDate, e.event_type AS eventType
      FROM badge_results br LEFT JOIN badge_events e ON e.id = br.event_id
      WHERE br.id = ? AND br.participant_id = ?`)
      .get(badgeId, participantId) as {
        id: string; eventId: string | null; eventCampId: string | null;
        eventName: string | null; eventDate: string | null; eventType: "dfb" | "neutral" | null;
      } | undefined;
    if (!participant || !existing) {
      response.status(404).json({ error: "Teilnehmerprofil oder Abzeichenergebnis nicht gefunden." });
      return;
    }
    if (existing.eventId && (parsed.data.campId !== existing.eventCampId ||
      parsed.data.eventName !== existing.eventName ||
      parsed.data.eventDate !== existing.eventDate)) {
      response.status(400).json({ error: "Name, Datum und Camp eines angelegten Events können nur in der Camp-Abzeichenverwaltung geändert werden." });
      return;
    }
    if (existing.eventType === "neutral") {
      response.status(400).json({ error: "Neutrale Event-Ergebnisse können nur in der Camp-Abzeichenverwaltung bearbeitet werden." });
      return;
    }
    const camp = db.prepare("SELECT id FROM camps WHERE id = ?")
      .get(parsed.data.campId) as { id: string } | undefined;
    if (!camp || !db.prepare(`SELECT id FROM registrations WHERE participant_id = ? AND camp_id = ?
      AND status = 'registered'`)
          .get(participantId, parsed.data.campId)) {
      response.status(400).json({ error: "Die Person muss für dieses Camp angemeldet sein." });
      return;
    }
    const totalScore = parsed.data.dribbling + parsed.data.shortPass + parsed.data.heading +
      parsed.data.crossing + parsed.data.penalty;
    const level = badgeLevel(ageOn(participant.birthDate, parsed.data.eventDate), totalScore);
    db.prepare(`UPDATE badge_results SET camp_id = ?, event_name = ?, event_date = ?, dribbling = ?,
      short_pass = ?, heading = ?, crossing = ?, penalty = ?, total_score = ?, level = ?,
      station_scores = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND participant_id = ?`)
      .run(parsed.data.campId, parsed.data.eventName, parsed.data.eventDate, parsed.data.dribbling,
        parsed.data.shortPass, parsed.data.heading, parsed.data.crossing, parsed.data.penalty,
        totalScore, level, JSON.stringify([
          parsed.data.dribbling, parsed.data.shortPass, parsed.data.heading, parsed.data.crossing, parsed.data.penalty
        ]), badgeId, participantId);
    response.json({ id: badgeId, totalScore, level });
  });

  app.delete("/api/participants/:participantId/badges/:id", requireAuth, requireCsrf, (request, response) => {
    const result = db.prepare("DELETE FROM badge_results WHERE id = ? AND participant_id = ?")
      .run(routeId(request, "id"), routeId(request, "participantId"));
    if (result.changes === 0) {
      response.status(404).json({ error: "Abzeichenergebnis nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.get("/api/camps/:campId/badge-events", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const events = db.prepare(`SELECT id, name, event_date AS eventDate,
      event_type AS type, stations_json AS stationsJson
      FROM badge_events WHERE camp_id = ? ORDER BY event_date DESC, name COLLATE NOCASE`)
      .all(campId) as { id: string; name: string; eventDate: string; type: "dfb" | "neutral"; stationsJson: string }[];
    const loadResults = db.prepare(`SELECT br.id, br.participant_id AS participantId,
      p.first_name AS firstName, p.last_name AS lastName, br.dribbling,
      br.short_pass AS shortPass, br.heading, br.crossing, br.penalty,
      br.total_score AS totalScore, br.level, br.station_scores AS stationScores
      FROM badge_results br JOIN participants p ON p.id = br.participant_id
      WHERE br.event_id = ?
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`);
    const registrations = db.prepare(`SELECT p.id AS participantId,
      p.first_name AS firstName, p.last_name AS lastName
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      WHERE r.camp_id = ? AND r.status = 'registered'
        AND p.is_coach = 0 AND p.is_caregiver = 0
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(campId) as { participantId: string; firstName: string; lastName: string }[];
    response.json({
      events: events.map((event) => {
        const stations = parseBadgeEventStations(event.stationsJson);
        const storedResults = loadResults.all(event.id) as {
          participantId: string; stationScores: string; dribbling: number; shortPass: number;
          heading: number; crossing: number; penalty: number;
        }[];
        const results = storedResults.map((result) => ({
          ...result,
          scores: parseBadgeScores(result.stationScores, [result.dribbling, result.shortPass,
            result.heading, result.crossing, result.penalty]).slice(0, stations.length)
        }));
        const completedParticipants = new Set(results.map((result) => result.participantId));
        return {
          id: event.id,
          name: event.name,
          eventDate: event.eventDate,
          type: event.type,
          stations,
          results,
          candidates: registrations.filter((registration) => !completedParticipants.has(registration.participantId))
        };
      })
    });
  });

  app.post("/api/camps/:campId/badge-events", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const parsed = badgeEventInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Prüfungsdaten." });
      return;
    }
    const camp = db.prepare("SELECT id FROM camps WHERE id = ?")
      .get(campId) as { id: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const stations = parsed.data.type === "dfb" ? dfbBadgeStations : parsed.data.stations!;
    const id = randomUUID();
    try {
      db.prepare(`INSERT INTO badge_events
        (id, camp_id, name, event_date, event_type, stations_json) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, campId, parsed.data.name, parsed.data.eventDate, parsed.data.type, JSON.stringify(stations));
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        response.status(409).json({ error: "Dieses Abzeichen-Event mit diesem Namen und Datum existiert bereits." });
        return;
      }
      throw error;
    }
    response.status(201).json({ id, name: parsed.data.name, eventDate: parsed.data.eventDate,
      type: parsed.data.type, stations });
  });

  app.post("/api/camps/:campId/badge-events/:eventId/results", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const eventId = routeId(request, "eventId");
    const parsed = badgeEventResultInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Prüfungsergebnisse." });
      return;
    }
    const event = db.prepare(`SELECT e.name, e.event_date AS eventDate, e.event_type AS type,
      e.stations_json AS stationsJson
      FROM badge_events e JOIN camps c ON c.id = e.camp_id
      WHERE e.id = ? AND e.camp_id = ?`).get(eventId, campId) as {
        name: string; eventDate: string; type: "dfb" | "neutral"; stationsJson: string;
      } | undefined;
    if (!event) {
      response.status(404).json({ error: "Abzeichen-Event nicht gefunden." });
      return;
    }
    const participant = db.prepare(`SELECT p.birth_date AS birthDate FROM participants p
      JOIN registrations r ON r.participant_id = p.id
      WHERE p.id = ? AND r.camp_id = ? AND r.status = 'registered'`)
      .get(parsed.data.participantId, campId) as { birthDate: string } | undefined;
    if (!participant) {
      response.status(400).json({ error: "Die Person muss für dieses Camp aktiv angemeldet sein." });
      return;
    }
    const stations = parseBadgeEventStations(event.stationsJson);
    if (!("scores" in parsed.data) && event.type !== "dfb") {
      response.status(400).json({ error: "Für neutrale Events müssen die Punktwerte als Stationsliste übermittelt werden." });
      return;
    }
    const scores = "scores" in parsed.data ? parsed.data.scores
      : [parsed.data.dribbling, parsed.data.shortPass, parsed.data.heading, parsed.data.crossing, parsed.data.penalty];
    const scoreError = validateBadgeScores(scores, stations);
    if (scoreError) {
      response.status(400).json({ error: scoreError });
      return;
    }
    const totalScore = scores.reduce((sum, score) => sum + score, 0);
    const level = event.type === "dfb" ? badgeLevel(ageOn(participant.birthDate, event.eventDate), totalScore) : "Teilgenommen";
    const resultId = randomUUID();
    try {
      db.prepare(`INSERT INTO badge_results
        (id, participant_id, camp_id, event_id, event_name, event_date, dribbling, short_pass,
         heading, crossing, penalty, total_score, level, station_scores)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(resultId, parsed.data.participantId, campId, eventId, event.name, event.eventDate,
          ...dfbScoreColumns(scores), totalScore, level, JSON.stringify(scores));
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        response.status(409).json({ error: "Für diese Person wurde in diesem Event bereits ein Ergebnis erfasst." });
        return;
      }
      throw error;
    }
    response.status(201).json({ id: resultId, totalScore, level, scores });
  });

  app.put("/api/camps/:campId/badge-events/:eventId/results/:resultId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const eventId = routeId(request, "eventId");
    const resultId = routeId(request, "resultId");
    const parsed = z.union([
      z.object({ scores: z.array(z.number().int().min(0).max(10000)).min(1).max(10) }),
      badgeScoreInput
    ]).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Prüfungsergebnisse." });
      return;
    }
    const result = db.prepare(`SELECT br.participant_id AS participantId, p.birth_date AS birthDate,
      e.name, e.event_date AS eventDate, e.event_type AS type, e.stations_json AS stationsJson
      FROM badge_results br JOIN participants p ON p.id = br.participant_id
      JOIN badge_events e ON e.id = br.event_id
      WHERE br.id = ? AND br.event_id = ? AND br.camp_id = ?`)
      .get(resultId, eventId, campId) as {
        participantId: string; birthDate: string; name: string; eventDate: string;
        type: "dfb" | "neutral"; stationsJson: string;
      } | undefined;
    if (!result) {
      response.status(404).json({ error: "Prüfungsergebnis nicht gefunden." });
      return;
    }
    const stations = parseBadgeEventStations(result.stationsJson);
    if (!("scores" in parsed.data) && result.type !== "dfb") {
      response.status(400).json({ error: "Für neutrale Events müssen die Punktwerte als Stationsliste übermittelt werden." });
      return;
    }
    const scores = "scores" in parsed.data ? parsed.data.scores
      : [parsed.data.dribbling, parsed.data.shortPass, parsed.data.heading, parsed.data.crossing, parsed.data.penalty];
    const scoreError = validateBadgeScores(scores, stations);
    if (scoreError) {
      response.status(400).json({ error: scoreError });
      return;
    }
    const totalScore = scores.reduce((sum, score) => sum + score, 0);
    const level = result.type === "dfb" ? badgeLevel(ageOn(result.birthDate, result.eventDate), totalScore) : "Teilgenommen";
    db.prepare(`UPDATE badge_results SET dribbling = ?, short_pass = ?, heading = ?, crossing = ?,
      penalty = ?, total_score = ?, level = ?, station_scores = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(...dfbScoreColumns(scores), totalScore, level, JSON.stringify(scores), resultId);
    response.json({ id: resultId, totalScore, level, name: result.name, scores });
  });

  app.delete("/api/camps/:campId/badge-events/:eventId/results/:resultId", requireAuth, requireCsrf, (request, response) => {
    const result = db.prepare(`DELETE FROM badge_results
      WHERE id = ? AND event_id = ? AND camp_id = ?`)
      .run(routeId(request, "resultId"), routeId(request, "eventId"), routeId(request, "campId"));
    if (!result.changes) {
      response.status(404).json({ error: "Prüfungsergebnis nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.get("/api/camps/:campId/badge-results/export.csv", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const results = db.prepare(`SELECT COALESCE(e.name, br.event_name) AS name,
      COALESCE(e.event_date, br.event_date) AS eventDate, p.last_name AS lastName,
      p.first_name AS firstName, br.dribbling, br.short_pass AS shortPass, br.heading,
      br.crossing, br.penalty, br.total_score AS totalScore, br.level,
      COALESCE(e.event_type, 'dfb') AS type, e.stations_json AS stationsJson,
      br.station_scores AS stationScores
      FROM badge_results br JOIN participants p ON p.id = br.participant_id
      LEFT JOIN badge_events e ON e.id = br.event_id
      WHERE br.camp_id = ?
      ORDER BY COALESCE(e.event_date, br.event_date) DESC, COALESCE(e.name, br.event_name),
        p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(campId) as Record<string, string | number | null>[];
    const rows = [
      ["Event", "Datum", "Nachname", "Vorname", "Dribbeln", "Kurzpass", "Kopfball", "Flanke", "Elfmeter", "Gesamt", "Stufe", "Eventtyp", "Stationspunkte"],
      ...results.map((result) => {
        const legacyScores = [result.dribbling, result.shortPass, result.heading, result.crossing, result.penalty]
          .map((score) => Number(score ?? 0));
        const stations = typeof result.stationsJson === "string"
          ? parseBadgeEventStations(result.stationsJson) : dfbBadgeStations;
        const scores = parseBadgeScores(String(result.stationScores ?? "[]"), legacyScores).slice(0, stations.length);
        return [
          result.name ?? "", result.eventDate ?? "", result.lastName ?? "", result.firstName ?? "",
          ...legacyScores, result.totalScore ?? "", result.level ?? "", result.type ?? "dfb",
          stations.map((station, index) => `${station.name}: ${scores[index] ?? 0}/${station.maxScore}`).join(" | ")
        ];
      })
    ];
    response.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="abzeichen-${campId}.csv"`,
      "Cache-Control": "no-store"
    }).send(`\uFEFF${rows.map((row) => row.map((value) => csvCell(String(value))).join(";")).join("\r\n")}\r\n`);
  });

  app.post("/api/participants", requireAuth, requireCsrf, (request, response) => {
    const parsed = participantInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Teilnehmerdaten." });
      return;
    }
    const input = parsed.data;
    const id = randomUUID();
    const now = new Date().toISOString();
    const createProfile = db.transaction(() => {
      db.prepare(`INSERT INTO participants
        (id, first_name, last_name, birth_date, address, email, phone, emergency_phone,
         is_member, is_coach, is_caregiver, preferred_foot, favorite_club, home_club, team, allergies, food_notes, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.firstName, input.lastName, input.birthDate, input.address, input.email, input.phone,
          input.emergencyPhone, Number(input.isMember), Number(input.isCoach), Number(input.isCaregiver),
          input.preferredFoot, input.favoriteClub, input.homeClub, input.team, input.allergies, input.foodNotes, input.notes);
      db.prepare("INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at) VALUES (?, ?, ?, ?, ?)")
        .run(randomUUID(), id, "profile_created", "Teilnehmerprofil angelegt", now);
    });
    createProfile();
    const participant = getParticipant(db, id);
    if (!participant) throw new Error("Das neu angelegte Teilnehmerprofil konnte nicht erneut gelesen werden.");
    response.status(201).json({ participant: toParticipantDto(participant) });
  });

  app.put("/api/participants/:id", requireAuth, requireCsrf, (request, response) => {
    const parsed = participantInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Teilnehmerdaten." });
      return;
    }
    const participantId = routeId(request, "id");
    const input = parsed.data;
    if (input.isCoach || input.isCaregiver) {
      const activeRegistration = db.prepare(`SELECT id FROM registrations
        WHERE participant_id = ? AND status = 'registered' LIMIT 1`)
        .get(participantId);
      if (activeRegistration) {
        response.status(409).json({
          error: "Eine Person mit aktiver Camp-Anmeldung kann nicht Trainer/in oder Betreuer/in werden. Entferne zuerst die Camp-Anmeldung."
        });
        return;
      }
    } else {
      const assignment = db.prepare(`SELECT
        EXISTS(SELECT 1 FROM schedule_activity_coaches WHERE coach_id = ?) OR
        EXISTS(SELECT 1 FROM camp_day_coaches WHERE coach_id = ?) AS assigned`)
        .get(participantId, participantId) as { assigned: number };
      if (assignment.assigned) {
        response.status(409).json({ error: "Entferne die Trainer-/Betreuerzuweisungen aus Zeitplan und Tagesanwesenheit, bevor du die Rolle änderst." });
        return;
      }
    }
    const result = db.prepare(`UPDATE participants SET first_name = ?, last_name = ?, birth_date = ?,
      address = ?, email = ?, phone = ?, emergency_phone = ?, is_member = ?, is_coach = ?, is_caregiver = ?,
      preferred_foot = ?, favorite_club = ?, home_club = ?, team = ?, allergies = ?, food_notes = ?, notes = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(input.firstName, input.lastName, input.birthDate, input.address, input.email, input.phone,
        input.emergencyPhone, Number(input.isMember), Number(input.isCoach), Number(input.isCaregiver),
        input.preferredFoot, input.favoriteClub, input.homeClub, input.team, input.allergies, input.foodNotes, input.notes, participantId);
    if (result.changes === 0) {
      response.status(404).json({ error: "Teilnehmerprofil nicht gefunden." });
      return;
    }
    response.json({ participant: toParticipantDto(getParticipant(db, participantId)!) });
  });

  app.delete("/api/participants/:id", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const participantId = routeId(request, "id");
    const documentIds = db.prepare("SELECT file_id AS fileId FROM participant_documents WHERE participant_id = ?")
      .all(participantId) as { fileId: string }[];
    try {
      const result = db.prepare("DELETE FROM participants WHERE id = ?").run(participantId);
      if (result.changes === 0) {
        response.status(404).json({ error: "Teilnehmerprofil nicht gefunden." });
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("FOREIGN KEY constraint failed")) {
        response.status(409).json({ error: "Dieses Profil hat noch Camp-Anmeldungen oder Trainerzuweisungen und kann nicht gelöscht werden." });
        return;
      }
      throw error;
    }
    for (const document of documentIds) await fileStore.remove(document.fileId);
    response.status(204).end();
  }));

  app.get("/api/camps", requireAuth, (_request, response) => {
    response.json({ camps: listCamps(db) });
  });

  app.get("/api/camps/:id", requireAuth, (request, response) => {
    const camp = getCamp(db, routeId(request, "id"));
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    response.json({ camp });
  });

  app.get("/api/camps/:id/registrations", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    const camp = db.prepare("SELECT id, starts_on AS startsOn FROM camps WHERE id = ?").get(campId) as
      { id: string; startsOn: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const registrations = db.prepare(`
      SELECT r.id, r.participant_id AS participantId, p.first_name AS firstName, p.last_name AS lastName,
        p.birth_date AS birthDate, p.address, p.email, p.phone, p.emergency_phone AS emergencyPhone,
        p.allergies AS profileAllergies, p.food_notes AS foodNotes, p.notes AS profileNotes,
        p.home_club AS homeClub, p.team,
        r.registered_at AS registeredAt, r.status, r.payment_status AS paymentStatus, r.paid_at AS paidAt,
        r.skill, r.is_member_at_registration AS isMemberAtRegistration, r.fee_cents AS feeCents,
        r.shirt_size AS shirtSize, r.position, r.allergies, r.notes,
        (SELECT br.total_score FROM badge_results br WHERE br.participant_id = r.participant_id
          AND br.camp_id = r.camp_id ORDER BY br.total_score DESC, br.event_date DESC LIMIT 1) AS bestBadgeScore,
        (SELECT br.level FROM badge_results br WHERE br.participant_id = r.participant_id
          AND br.camp_id = r.camp_id ORDER BY br.total_score DESC, br.event_date DESC LIMIT 1) AS bestBadgeLevel
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      WHERE r.camp_id = ? ORDER BY r.registered_at DESC
    `).all(campId);
    response.json({ registrations });
  });

  // Trainer/Betreuer zum Camp hinzufügen (aus dem Teilnehmer-Pool)
  app.get("/api/camps/:campId/staff", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT 1 FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const staff = db.prepare(`SELECT cs.id, cs.role, cs.added_at AS addedAt,
      p.id AS participantId, p.first_name AS firstName, p.last_name AS lastName,
      p.email, p.phone, p.is_coach AS isCoach, p.is_caregiver AS isCaregiver
      FROM camp_staff cs JOIN participants p ON p.id = cs.participant_id
      WHERE cs.camp_id = ? ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(campId) as {
        id: string; role: "coach" | "caregiver"; addedAt: string; participantId: string;
        firstName: string; lastName: string; email: string; phone: string;
        isCoach: number; isCaregiver: number;
      }[];
    const candidates = db.prepare(`SELECT p.id, p.first_name AS firstName, p.last_name AS lastName,
      p.is_coach AS isCoach, p.is_caregiver AS isCaregiver
      FROM participants p
      WHERE (p.is_coach = 1 OR p.is_caregiver = 1)
        AND NOT EXISTS (SELECT 1 FROM camp_staff cs WHERE cs.camp_id = ? AND cs.participant_id = p.id)
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(campId) as { id: string; firstName: string; lastName: string; isCoach: number; isCaregiver: number }[];
    response.json({ staff, candidates });
  });

  app.post("/api/camps/:campId/staff", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const parsed = z.object({ participantId: z.string().uuid() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gültige Person auswählen." });
      return;
    }
    if (!db.prepare("SELECT 1 FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const person = db.prepare("SELECT id, is_coach AS isCoach, is_caregiver AS isCaregiver FROM participants WHERE id = ?")
      .get(parsed.data.participantId) as { id: string; isCoach: number; isCaregiver: number } | undefined;
    if (!person || (!person.isCoach && !person.isCaregiver)) {
      response.status(400).json({ error: "Nur Trainer und Betreuer können zum Camp hinzugefügt werden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM camp_staff WHERE camp_id = ? AND participant_id = ?").get(campId, person.id)) {
      response.status(409).json({ error: "Diese Person ist bereits zum Camp hinzugefügt." });
      return;
    }
    const role = person.isCoach ? "coach" : "caregiver";
    db.prepare("INSERT INTO camp_staff (id, camp_id, participant_id, role) VALUES (?, ?, ?, ?)")
      .run(randomUUID(), campId, person.id, role);
    response.status(201).json({ added: true, role });
  });

  app.delete("/api/camps/:campId/staff/:participantId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT 1 FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    db.prepare("DELETE FROM camp_staff WHERE camp_id = ? AND participant_id = ?")
      .run(campId, routeId(request, "participantId"));
    response.status(204).end();
  });

  app.get("/api/camps/:campId/registrations/export.csv", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    const camp = db.prepare("SELECT id, starts_on AS startsOn FROM camps WHERE id = ?").get(campId) as
      { id: string; startsOn: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const registrations = db.prepare(`SELECT r.registered_at AS registeredAt, r.status,
      r.payment_status AS paymentStatus, r.paid_at AS paidAt, r.skill,
      r.is_member_at_registration AS isMemberAtRegistration, r.fee_cents AS feeCents,
      r.shirt_size AS shirtSize, r.position, r.allergies AS registrationAllergies,
      r.notes AS registrationNotes, p.first_name AS firstName, p.last_name AS lastName,
      p.birth_date AS birthDate, p.email, p.phone, p.emergency_phone AS emergencyPhone,
      p.allergies AS profileAllergies, p.food_notes AS foodNotes, p.notes AS profileNotes,
      p.home_club AS homeClub, p.team,
      (SELECT br.total_score FROM badge_results br WHERE br.participant_id = r.participant_id
        AND br.camp_id = r.camp_id ORDER BY br.total_score DESC, br.event_date DESC LIMIT 1) AS bestBadgeScore,
      (SELECT br.level FROM badge_results br WHERE br.participant_id = r.participant_id
        AND br.camp_id = r.camp_id ORDER BY br.total_score DESC, br.event_date DESC LIMIT 1) AS bestBadgeLevel
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      WHERE r.camp_id = ? ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE,
        r.registered_at DESC`).all(campId) as {
      registeredAt: string; status: string; paymentStatus: string; paidAt: string | null;
      skill: number; isMemberAtRegistration: number; feeCents: number; shirtSize: string;
      position: string; registrationAllergies: string; registrationNotes: string;
      firstName: string; lastName: string; birthDate: string; email: string; phone: string;
      emergencyPhone: string; profileAllergies: string; foodNotes: string; profileNotes: string;
      homeClub: string; team: string;
      bestBadgeScore: number | null; bestBadgeLevel: string | null;
    }[];
    const statusLabel = (status: string) => status === "registered" ? "Angemeldet"
      : status === "waitlist" ? "Warteliste" : "Abgemeldet";
    const rows = [
      ["Nachname", "Vorname", "Alter (Campbeginn)", "Status", "Anmeldedatum", "Mitglied (Anmeldung)",
        "Zahlungsstatus", "Zahlungsdatum", "Gebühr (EUR)", "Skill", "Bestes Abzeichenergebnis",
        "Trikotgröße", "Lieblingsposition", "Heimatverein", "Mannschaft", "E-Mail", "Telefon", "Notfalltelefon",
        "Allergien (Profil)", "Allergien (Camp)", "Essenshinweise", "Anmerkungen (Profil)", "Anmerkungen (Camp)"],
      ...registrations.map((row) => [
        row.lastName, row.firstName, String(ageOn(row.birthDate, camp.startsOn)),
        statusLabel(row.status),
        row.registeredAt.slice(0, 10), row.isMemberAtRegistration ? "Ja" : "Nein",
        row.paymentStatus === "paid" ? "Bezahlt" : "Offen", row.paidAt?.slice(0, 10) ?? "",
        (row.feeCents / 100).toFixed(2).replace(".", ","), String(row.skill),
        row.bestBadgeScore === null ? "" : `${row.bestBadgeScore} Punkte – ${row.bestBadgeLevel ?? ""}`,
        row.shirtSize, row.position, row.homeClub, row.team, row.email, row.phone, row.emergencyPhone,
        row.profileAllergies, row.registrationAllergies, row.foodNotes,
        row.profileNotes, row.registrationNotes
      ])
    ];
    response.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="teilnehmer-${campId}.csv"`,
      "Cache-Control": "private, no-store"
    }).send(`\uFEFF${rows.map((row) => row.map((value) => csvCell(String(value))).join(";")).join("\r\n")}\r\n`);
  });

  app.get("/api/camps/:campId/attendance", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    const dateValue = typeof request.query.date === "string" ? request.query.date : "";
    if (!datePattern.test(dateValue) || !isRealDate(dateValue)) {
      response.status(400).json({ error: "Bitte einen gültigen Anwesenheitstag angeben." });
      return;
    }
    const camp = db.prepare("SELECT id, starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(campId) as { id: string; startsOn: string; endsOn: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (dateValue < camp.startsOn || dateValue > camp.endsOn) {
      response.status(400).json({ error: "Der Anwesenheitstag muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const registrations = db.prepare(`SELECT r.id AS registrationId, p.id AS participantId,
      p.first_name AS firstName, p.last_name AS lastName, p.birth_date AS birthDate,
      p.emergency_phone AS emergencyPhone, ae.event_type AS lastEventType,
      ae.reason AS lastReason, ae.recorded_at AS lastRecordedAt
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      LEFT JOIN camp_attendance_events ae ON ae.id = (
        SELECT event.id FROM camp_attendance_events event
        WHERE event.registration_id = r.id AND event.attendance_date = ?
        ORDER BY event.recorded_at DESC, event.id DESC LIMIT 1
      )
      WHERE r.camp_id = ? AND r.status = 'registered'
        AND p.is_coach = 0 AND p.is_caregiver = 0
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(dateValue, campId) as {
        registrationId: string; participantId: string; firstName: string; lastName: string;
        birthDate: string; emergencyPhone: string; lastEventType: "check_in" | "check_out" | "absence" | null;
        lastReason: string | null; lastRecordedAt: string | null;
      }[];
    const staffMembers = db.prepare(`SELECT cs.id AS staffId, cs.role, p.id AS participantId,
      p.first_name AS firstName, p.last_name AS lastName, p.emergency_phone AS emergencyPhone,
      ae.event_type AS lastEventType, ae.reason AS lastReason, ae.recorded_at AS lastRecordedAt
      FROM camp_staff cs JOIN participants p ON p.id = cs.participant_id
      LEFT JOIN camp_attendance_events ae ON ae.id = (
        SELECT event.id FROM camp_attendance_events event
        WHERE event.registration_id = (
          SELECT r.id FROM registrations r
          WHERE r.participant_id = p.id AND r.camp_id = cs.camp_id AND r.status = 'registered'
          LIMIT 1
        ) AND event.attendance_date = ?
        ORDER BY event.recorded_at DESC, event.id DESC LIMIT 1
      )
      WHERE cs.camp_id = ?
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(dateValue, campId) as {
        staffId: string; role: "coach" | "caregiver"; participantId: string;
        firstName: string; lastName: string; emergencyPhone: string;
        lastEventType: "check_in" | "check_out" | "absence" | null;
        lastReason: string | null; lastRecordedAt: string | null;
      }[];
    const events = db.prepare(`SELECT event.registration_id AS registrationId,
      event.event_type AS type, event.reason, event.recorded_at AS recordedAt
      FROM camp_attendance_events event JOIN registrations r ON r.id = event.registration_id
      WHERE r.camp_id = ? AND event.attendance_date = ?
      ORDER BY event.recorded_at, event.id`).all(campId, dateValue) as {
        registrationId: string; type: "check_in" | "check_out" | "absence"; reason: string; recordedAt: string;
      }[];
    const historyByRegistration = new Map<string, typeof events>();
    for (const event of events) {
      const history = historyByRegistration.get(event.registrationId) ?? [];
      history.push(event);
      historyByRegistration.set(event.registrationId, history);
    }
    const participants = registrations.map((registration) => ({
      ...registration,
      state: registration.lastEventType === "check_in" ? "present"
        : registration.lastEventType === "check_out" ? "checked_out"
          : registration.lastEventType === "absence" ? "absent" : "expected",
      events: historyByRegistration.get(registration.registrationId) ?? []
    }));
    const staff = staffMembers.map((member) => ({
      ...member,
      state: member.lastEventType === "check_in" ? "present"
        : member.lastEventType === "check_out" ? "checked_out"
          : member.lastEventType === "absence" ? "absent" : "expected",
      events: [] as typeof events
    }));
    const summaryCounts = (list: { state: string }[]) => ({
      registeredCount: list.length,
      presentCount: list.filter((participant) => participant.state === "present").length,
      expectedCount: list.filter((participant) => participant.state === "expected").length,
      absentCount: list.filter((participant) => participant.state === "absent").length,
      checkedOutCount: list.filter((participant) => participant.state === "checked_out").length
    });
    response.set("Cache-Control", "private, no-store").json({
      date: dateValue,
      participants,
      staff,
      summary: summaryCounts(participants),
      staffSummary: summaryCounts(staff)
    });
  });

  app.post("/api/camps/:campId/attendance/:date/:registrationId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const dateValue = routeId(request, "date");
    const registrationId = routeId(request, "registrationId");
    const parsed = campAttendanceInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Anwesenheitsaktion." });
      return;
    }
    const camp = db.prepare("SELECT starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(campId) as { startsOn: string; endsOn: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (!datePattern.test(dateValue) || !isRealDate(dateValue) ||
        dateValue < camp.startsOn || dateValue > camp.endsOn) {
      response.status(400).json({ error: "Der Anwesenheitstag muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const registration = db.prepare(`SELECT id FROM registrations
      WHERE id = ? AND camp_id = ? AND status = 'registered'`).get(registrationId, campId);
    if (!registration) {
      response.status(404).json({ error: "Aktive Camp-Anmeldung nicht gefunden." });
      return;
    }
    const lastEvent = db.prepare(`SELECT event_type AS eventType FROM camp_attendance_events
      WHERE registration_id = ? AND attendance_date = ?
      ORDER BY recorded_at DESC, id DESC LIMIT 1`)
      .get(registrationId, dateValue) as { eventType: "check_in" | "check_out" | "absence" } | undefined;
    const currentState = lastEvent?.eventType ?? null;
    if (parsed.data.action === "checkIn" && currentState === "check_in") {
      response.status(409).json({ error: "Diese Person ist bereits als anwesend eingecheckt." });
      return;
    }
    if (parsed.data.action === "checkOut" && currentState !== "check_in") {
      response.status(409).json({ error: "Abmelden kann nur, wer derzeit eingecheckt ist." });
      return;
    }
    if (parsed.data.action === "absence" && (currentState === "absence" || currentState === "check_out")) {
      response.status(409).json({ error: "Für diese Person ist bereits eine Abwesenheit oder Abmeldung erfasst." });
      return;
    }
    const eventType = parsed.data.action === "checkIn" ? "check_in"
      : parsed.data.action === "checkOut" ? "check_out" : "absence";
    const id = randomUUID();
    const recordedAt = new Date().toISOString();
    db.prepare(`INSERT INTO camp_attendance_events
      (id, registration_id, attendance_date, event_type, reason, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, registrationId, dateValue, eventType, parsed.data.reason, recordedAt);
    response.status(201).json({ id, registrationId, date: dateValue, type: eventType, reason: parsed.data.reason, recordedAt });
  });

  app.get("/api/camps/:campId/finances", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const entries = db.prepare(`SELECT id, type, amount_cents AS amountCents,
      description, entry_date AS date, category, created_at AS createdAt, updated_at AS updatedAt
      FROM camp_finance_entries WHERE camp_id = ?
      ORDER BY entry_date DESC, created_at DESC, id DESC`).all(campId);
    const manual = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS incomeCents,
      COALESCE(SUM(CASE WHEN type = 'expense' THEN amount_cents ELSE 0 END), 0) AS expenseCents
      FROM camp_finance_entries WHERE camp_id = ?`)
      .get(campId) as { incomeCents: number; expenseCents: number };
    const registrations = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN fee_cents ELSE 0 END), 0) AS paidFeesCents,
      COALESCE(SUM(CASE WHEN status = 'registered' AND payment_status = 'open' THEN fee_cents ELSE 0 END), 0) AS outstandingCents
      FROM registrations WHERE camp_id = ?`)
      .get(campId) as { paidFeesCents: number; outstandingCents: number };
    const paymentRows = db.prepare(`SELECT r.id, r.fee_cents AS feeCents, r.payment_status AS paymentStatus,
      r.paid_at AS paidAt, r.registered_at AS registeredAt,
      p.first_name AS firstName, p.last_name AS lastName
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      WHERE r.camp_id = ? AND r.status = 'registered'
      ORDER BY p.last_name, p.first_name`).all(campId) as {
      id: string; feeCents: number; paymentStatus: string; paidAt: string | null;
      registeredAt: string; firstName: string; lastName: string;
    }[];
    const openRegistrations = paymentRows.filter((row) => row.paymentStatus === "open");
    const paidFeeEntries = paymentRows
      .filter((row) => row.paymentStatus === "paid")
      .map((row) => ({
        id: row.id,
        amountCents: row.feeCents,
        date: row.paidAt ?? row.registeredAt,
        paymentStatus: row.paymentStatus,
        firstName: row.firstName,
        lastName: row.lastName,
        category: "Teilnahmebeitrag",
        description: `Teilnahmebeitrag: ${row.lastName}, ${row.firstName}`
      }));
    const actualIncomeCents = registrations.paidFeesCents + manual.incomeCents;
    response.json({
      entries,
      paidFeeEntries,
      paymentRows,
      openRegistrations,
      summary: {
        paidFeesCents: registrations.paidFeesCents,
        manualIncomeCents: manual.incomeCents,
        actualIncomeCents,
        outstandingCents: registrations.outstandingCents,
        manualExpenseCents: manual.expenseCents,
        balanceCents: actualIncomeCents - manual.expenseCents
      }
    });
  });

  app.post("/api/camps/:campId/finances", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const parsed = financeEntryInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Buchungsdaten." });
      return;
    }
    const id = randomUUID();
    db.prepare(`INSERT INTO camp_finance_entries
      (id, camp_id, type, amount_cents, description, entry_date, category)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, campId, parsed.data.type, Math.round(parsed.data.amount * 100),
        parsed.data.description, parsed.data.date, parsed.data.category);
    response.status(201).json({ entry: db.prepare(`SELECT id, type, amount_cents AS amountCents,
      description, entry_date AS date, category, created_at AS createdAt, updated_at AS updatedAt
      FROM camp_finance_entries WHERE id = ?`).get(id) });
  });

  app.put("/api/camps/:campId/finances/:entryId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const entryId = routeId(request, "entryId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const parsed = financeEntryInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Buchungsdaten." });
      return;
    }
    const updated = db.prepare(`UPDATE camp_finance_entries SET type = ?, amount_cents = ?,
      description = ?, entry_date = ?, category = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND camp_id = ?`)
      .run(parsed.data.type, Math.round(parsed.data.amount * 100), parsed.data.description,
        parsed.data.date, parsed.data.category, entryId, campId);
    if (updated.changes === 0) {
      response.status(404).json({ error: "Buchung nicht gefunden." });
      return;
    }
    response.json({ entry: db.prepare(`SELECT id, type, amount_cents AS amountCents,
      description, entry_date AS date, category, created_at AS createdAt, updated_at AS updatedAt
      FROM camp_finance_entries WHERE id = ?`).get(entryId) });
  });

  app.delete("/api/camps/:campId/finances/:entryId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const entryId = routeId(request, "entryId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const deleted = db.prepare("DELETE FROM camp_finance_entries WHERE id = ? AND camp_id = ?")
      .run(entryId, campId);
    if (deleted.changes === 0) {
      response.status(404).json({ error: "Buchung nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.post("/api/camps/:id/registrations", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const parsed = z.object({ participantId: z.string().uuid(), waitlist: z.boolean().optional() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte ein gültiges Teilnehmerprofil auswählen." });
      return;
    }
    const participant = db.prepare("SELECT id, is_member, is_coach, is_caregiver FROM participants WHERE id = ?")
      .get(parsed.data.participantId) as {
        id: string; is_member: number; is_coach: number; is_caregiver: number;
      } | undefined;
    const camp = db.prepare(`SELECT title, member_fee_cents, non_member_fee_cents,
      max_participants AS maxParticipants FROM camps WHERE id = ?`)
      .get(campId) as {
        title: string; member_fee_cents: number; non_member_fee_cents: number; maxParticipants: number | null;
      } | undefined;
    if (!participant || !camp) {
      response.status(404).json({ error: !camp ? "Camp nicht gefunden." : "Teilnehmerprofil nicht gefunden." });
      return;
    }
    if (participant.is_coach === 1 || participant.is_caregiver === 1) {
      response.status(409).json({ error: "Trainerinnen, Trainer, Betreuerinnen und Betreuer können nicht als Teilnehmende angemeldet werden." });
      return;
    }
    const isMember = participant.is_member === 1;
    const capacityAvailable = campHasCapacity(db, campId, camp.maxParticipants);
    if (!capacityAvailable && !parsed.data.waitlist) {
      response.status(409).json({
        error: "Das Camp hat sein Teilnehmerkontingent erreicht. Du kannst die Person ausdrücklich nur auf die Warteliste setzen."
      });
      return;
    }
    const id = randomUUID();
    const registeredAt = new Date().toISOString();
    const waitlist = Boolean(parsed.data.waitlist);
    const status = waitlist ? "waitlist" : "registered";
    try {
      db.transaction(() => {
        db.prepare(`INSERT INTO registrations
          (id, participant_id, camp_id, registered_at, status, is_member_at_registration, fee_cents)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, participant.id, campId, registeredAt, status, Number(isMember),
            isMember ? camp.member_fee_cents : camp.non_member_fee_cents);
      })();
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: registrations.participant_id, registrations.camp_id")) {
        response.status(409).json({ error: "Diese Person ist bereits zu diesem Camp angemeldet." });
        return;
      }
      throw error;
    }
    db.prepare("INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at) VALUES (?, ?, ?, ?, ?)")
      .run(randomUUID(), participant.id, waitlist ? "waitlist_registration" : "camp_registration",
        waitlist ? `Auf die Warteliste für Camp „${camp.title}“ gesetzt` : `Zu Camp „${camp.title}“ angemeldet`,
        registeredAt);
    response.status(201).json({ registration: db.prepare("SELECT * FROM registrations WHERE id = ?").get(id), waitlisted: waitlist });
  });

  app.post("/api/camps/:campId/waitlist/promote", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const campId = routeId(request, "campId");
    const parsed = z.object({ registrationId: z.string().uuid() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gültige Wartelisten-Anmeldung auswählen." });
      return;
    }
    const registration = db.prepare(`SELECT r.id, r.participant_id AS participantId, r.status,
      r.is_member_at_registration AS isMember, r.shirt_size AS shirtSize, r.position,
      r.allergies, r.notes, p.first_name AS childFirstName, p.last_name AS childLastName,
      p.email AS guardianEmail, p.home_club AS homeClub, p.team,
      c.title AS campTitle, c.location AS campLocation, c.starts_on AS campStartsOn, c.ends_on AS campEndsOn,
      c.member_fee_cents, c.non_member_fee_cents, c.logo_file_id AS campLogoFileId,
      c.bank_transfer_enabled, c.payment_recipient, c.payment_iban, c.payment_bic, c.payment_reference,
      c.payment_link_label, c.payment_link_url, c.cash_payment
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      JOIN camps c ON c.id = r.camp_id
      WHERE r.id = ? AND r.camp_id = ? AND r.status = 'waitlist'`)
      .get(parsed.data.registrationId, campId) as {
        id: string; participantId: string; status: string; isMember: number; shirtSize: string;
        position: string; allergies: string; notes: string; childFirstName: string; childLastName: string;
        guardianEmail: string; homeClub: string; team: string; campTitle: string; campLocation: string;
        campStartsOn: string; campEndsOn: string; member_fee_cents: number; non_member_fee_cents: number;
        campLogoFileId: string | null; bank_transfer_enabled: number; payment_recipient: string;
        payment_iban: string; payment_bic: string; payment_reference: string; payment_link_label: string;
        payment_link_url: string; cash_payment: number;
      } | undefined;
    if (!registration) {
      response.status(404).json({ error: "Wartelisten-Anmeldung nicht gefunden." });
      return;
    }
    const camp = db.prepare("SELECT max_participants AS maxParticipants FROM camps WHERE id = ?")
      .get(campId) as { maxParticipants: number | null };
    if (!campHasCapacity(db, campId, camp.maxParticipants)) {
      response.status(409).json({ error: "Das Camp hat weiterhin kein freies Kontingent. Bitte zuerst eine Abmeldung vornehmen." });
      return;
    }
    const promotedAt = new Date().toISOString();
    const logo = registration.campLogoFileId ? await readMailLogo(registration.campLogoFileId, fileStore) : undefined;
    const feeCents = registration.isMember === 1
      ? registration.member_fee_cents : registration.non_member_fee_cents;
    const email = registrationWaitlistPromotedEmail({
      camp_title: registration.campTitle,
      camp_location: registration.campLocation,
      camp_starts_on: registration.campStartsOn,
      camp_ends_on: registration.campEndsOn,
      child_first_name: registration.childFirstName,
      child_last_name: registration.childLastName,
      guardian_name: registration.childFirstName + " " + registration.childLastName,
      fee_cents: feeCents,
      bank_transfer_enabled: registration.bank_transfer_enabled,
      payment_recipient: registration.payment_recipient,
      payment_iban: registration.payment_iban,
      payment_bic: registration.payment_bic,
      payment_reference: registration.payment_reference,
      payment_link_label: registration.payment_link_label,
      payment_link_url: registration.payment_link_url,
      cash_payment: registration.cash_payment
    }, Boolean(logo), getRegistrationEmailTemplate(db, "waitlistPromoted"));
    db.transaction(() => {
      db.prepare("UPDATE registrations SET status = 'registered', registered_at = ? WHERE id = ?")
        .run(promotedAt, registration.id);
      db.prepare("UPDATE participants SET home_club = ?, team = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(registration.homeClub, registration.team, registration.participantId);
      db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
        VALUES (?, ?, 'waitlist_promoted', ?, ?)`)
        .run(randomUUID(), registration.participantId,
          `Von der Warteliste für Camp „${registration.campTitle}“ auf einen regulären Platz nachgerückt`, promotedAt);
      if (registration.guardianEmail) {
        enqueueEmail(db, {
          kind: "registration-waitlist-promoted",
          recipient: registration.guardianEmail,
          subject: email.subject,
          body: email.text,
          html: email.html,
          inlineLogo: logo?.content,
          inlineLogoContentType: logo?.contentType
        });
      }
    })();
    response.json({ promoted: true, registrationId: registration.id });
  }));

  app.get("/api/camps/:id/groups", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const sessions = db.prepare(`SELECT s.id, s.name, s.mode, s.event_date AS eventDate,
      s.team_count AS teamCount, s.created_at AS createdAt, s.updated_at AS updatedAt,
      COUNT(DISTINCT t.id) AS actualTeamCount, COUNT(DISTINCT m.id) AS memberCount
      FROM group_sessions s LEFT JOIN group_teams t ON t.session_id = s.id
      LEFT JOIN group_members m ON m.team_id = t.id
      WHERE s.camp_id = ? GROUP BY s.id ORDER BY s.updated_at DESC, s.name COLLATE NOCASE`).all(campId);
    const camp = db.prepare("SELECT starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(campId) as { startsOn: string; endsOn: string };
    const dateValue = typeof request.query.date === "string" ? request.query.date
      : todayWithinCamp(camp.startsOn, camp.endsOn) ?? camp.startsOn;
    if (!datePattern.test(dateValue) || !isRealDate(dateValue) ||
        dateValue < camp.startsOn || dateValue > camp.endsOn) {
      response.status(400).json({ error: "Das Gruppierungsdatum muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const includeAbsent = request.query.includeAbsent === "true";
    const includeCoaches = request.query.includeCoaches === "true";
    const participants = listActiveGroupCandidates(db, campId, dateValue, includeAbsent);
    const coaches = includeCoaches
      ? db.prepare(`SELECT p.id AS participantId, p.first_name AS firstName, p.last_name AS lastName,
          p.birth_date AS birthDate, p.phone, 5 AS skill, NULL AS temporarySkill, 0 AS isPresent,
          NULL AS registrationId
        FROM participants p WHERE p.is_coach = 1 OR p.is_caregiver = 1
        ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`).all()
      : [];
    response.json({ date: dateValue, sessions, participants, coaches });
  });

  app.post("/api/camps/:id/groups/preview", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const parsed = groupPreviewInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Gruppierungsdaten." });
      return;
    }
    const camp = getScheduleCamp(db, campId);
    const rangeError = camp ? validateGroupEventDate(camp, parsed.data.eventDate) : "Camp nicht gefunden.";
    if (rangeError) {
      response.status(camp ? 400 : 404).json({ error: rangeError });
      return;
    }
    const requestedSkills = new Map(parsed.data.temporarySkills.map((entry) =>
      [entry.registrationId ?? entry.participantId, entry.skill]));
    const activeCandidates = getActiveGroupCandidates(
      db, campId, parsed.data.registrationIds, parsed.data.eventDate, parsed.data.includeAbsent
    );
    const coaches = parsed.data.participantIds.length
      ? db.prepare(`SELECT p.id AS participantId, p.first_name AS firstName, p.last_name AS lastName,
          p.birth_date AS birthDate, 5 AS skill, NULL AS temporarySkill,
          NULL AS registrationId
        FROM participants p WHERE (p.is_coach = 1 OR p.is_caregiver = 1) AND p.id IN (${parsed.data.participantIds.map(() => "?").join(", ")})
        ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`).all(...parsed.data.participantIds)
      : [];
    if (activeCandidates.length !== parsed.data.registrationIds.length || coaches.length !== parsed.data.participantIds.length) {
      response.status(400).json({
        error: parsed.data.includeAbsent
          ? "Alle ausgewählten Personen und Trainer müssen gültig zugeordnet sein."
          : "Alle ausgewählten Personen müssen eingecheckt sein und alle Trainer gültig sein."
      });
      return;
    }
    const candidates = [...activeCandidates, ...(coaches as GroupCandidateRow[])];
    const assignments = snakeDraft(
      candidates.map((candidate) => ({
        ...candidate,
        temporarySkill: requestedSkills.get(candidate.registrationId ?? candidate.participantId) ?? null
      })),
      parsed.data.teamCount,
      parsed.data.mode,
      parsed.data.eventDate,
      Math.random
    );
    response.json({
      name: parsed.data.name,
      mode: parsed.data.mode,
      eventDate: parsed.data.eventDate,
      teamCount: parsed.data.teamCount,
      includeAbsent: parsed.data.includeAbsent,
      teams: buildGroupTeamDtos(assignments, parsed.data.teamCount)
    });
  });

  app.post("/api/camps/:id/groups", requireAuth, requireCsrf, (request, response) => {
    saveGroupSession(db, routeId(request, "id"), null, request.body, response);
  });

  app.get("/api/camps/:id/groups/:sessionId", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    const sessionId = routeId(request, "sessionId");
    const groupSession = db.prepare(`SELECT id, name, mode, event_date AS eventDate, team_count AS teamCount,
      include_absent AS includeAbsent
      FROM group_sessions WHERE id = ? AND camp_id = ?`).get(sessionId, campId) as {
        id: string; name: string; mode: string; eventDate: string; teamCount: number; includeAbsent: number;
      } | undefined;
    if (!groupSession) {
      response.status(404).json({ error: "Gruppierungssitzung nicht gefunden." });
      return;
    }
    response.json({
      session: { ...groupSession, includeAbsent: Boolean(groupSession.includeAbsent) },
      teams: loadGroupTeams(db, sessionId)
    });
  });

  app.put("/api/camps/:id/groups/:sessionId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const sessionId = routeId(request, "sessionId");
    saveGroupSession(db, campId, sessionId, request.body, response);
  });

  app.delete("/api/camps/:id/groups/:sessionId", requireAuth, requireCsrf, (request, response) => {
    const result = db.prepare("DELETE FROM group_sessions WHERE id = ? AND camp_id = ?")
      .run(routeId(request, "sessionId"), routeId(request, "id"));
    if (result.changes === 0) {
      response.status(404).json({ error: "Gruppierungssitzung nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.get("/api/camps/:id/tournaments", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const tournaments = db.prepare(`SELECT t.id, t.name, t.system, t.team_count AS teamCount,
      t.team_size AS teamSize, t.venue_count AS venueCount, t.created_at AS createdAt,
      (SELECT COUNT(*) FROM tournament_teams tt WHERE tt.tournament_id = t.id) AS actualTeamCount,
      (SELECT COUNT(*) FROM tournament_matches tm WHERE tm.tournament_id = t.id) AS matchCount
      FROM tournaments t WHERE t.camp_id = ? ORDER BY t.created_at DESC`).all(campId);
    const groupSessions = db.prepare(`SELECT gs.id, gs.name, gs.event_date AS eventDate,
      (SELECT COUNT(*) FROM group_teams gt WHERE gt.session_id = gs.id) AS teamCount,
      (SELECT COUNT(*) FROM group_members gm WHERE gm.session_id = gs.id) AS memberCount
      FROM group_sessions gs WHERE gs.camp_id = ? ORDER BY gs.updated_at DESC`).all(campId);
    response.json({ tournaments, groupSessions });
  });

  app.post("/api/camps/:id/tournaments", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const parsed = tournamentInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Turnierdaten." });
      return;
    }
    const camp = db.prepare("SELECT id, starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(campId) as { id: string; startsOn: string; endsOn: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (parsed.data.system === "worldCup" &&
        (parsed.data.qualifiersPerGroup >= parsed.data.groupSize ||
          parsed.data.qualifiersPerGroup * Math.ceil(parsed.data.teamCount / parsed.data.groupSize) < 2)) {
      response.status(400).json({ error: "Bitte eine gültige Gruppengröße und eine kleinere Anzahl Qualifizierte pro Gruppe wählen." });
      return;
    }
    const startDate = parsed.data.startDate ?? camp.startsOn;
    if (!isRealDate(startDate) || startDate < camp.startsOn || startDate > camp.endsOn) {
      response.status(400).json({ error: "Der Turnierstart muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const tournamentId = randomUUID();
    db.prepare(`INSERT INTO tournaments (id, camp_id, name, system, team_count, team_size, venue_count,
      group_size, qualifiers_per_group, third_place_match, match_duration_minutes, break_minutes, start_date, start_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(tournamentId, campId, parsed.data.name, parsed.data.system, parsed.data.teamCount,
        parsed.data.teamSize, parsed.data.venueCount, parsed.data.groupSize, parsed.data.qualifiersPerGroup,
        parsed.data.thirdPlaceMatch ? 1 : 0, parsed.data.matchDurationMinutes, parsed.data.breakMinutes,
        startDate, parsed.data.startTime);
    response.status(201).json({ tournament: loadTournament(db, tournamentId) });
  });

  app.get("/api/camps/:campId/tournaments/:id", requireAuth, (request, response) => {
    response.set("Cache-Control", "no-store");
    const tournament = loadTournament(db, routeId(request, "id"));
    if (!tournament || tournament.campId !== routeId(request, "campId")) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const candidates = db.prepare(`SELECT r.id AS registrationId, p.first_name AS firstName, p.last_name AS lastName
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      WHERE r.camp_id = ? AND r.status = 'registered'
        AND NOT EXISTS (SELECT 1 FROM tournament_team_members tm JOIN tournament_teams tt ON tt.id = tm.team_id
          WHERE tt.tournament_id = ? AND tm.registration_id = r.id)
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
      .all(tournament.campId, tournament.id);
    response.json({ ...tournament, candidates });
  });

  app.get("/api/camps/:campId/tournaments/:id/beamer", requireAuth, (request, response) => {
    const tournament = loadTournament(db, routeId(request, "id"));
    if (!tournament || tournament.campId !== routeId(request, "campId")) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    response.set("Cache-Control", "no-store").json({ tournament: publicTournamentDto(tournament) });
  });

  app.put("/api/camps/:campId/tournaments/:id/display-settings", requireAuth, requireCsrf, (request, response) => {
    const parsed = tournamentDisplaySettingsInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Anzeigeeinstellungen." });
      return;
    }
    const tournamentId = routeId(request, "id");
    const campId = routeId(request, "campId");
    const tournament = db.prepare(`SELECT public_token AS publicToken, beamer_layout_mode AS beamerLayoutMode,
      beamer_ad_enabled AS beamerAdEnabled, beamer_ad_duration_seconds AS beamerAdDurationSeconds
      FROM tournaments WHERE id = ? AND camp_id = ?`).get(tournamentId, campId) as {
        publicToken: string | null; beamerLayoutMode: "compact" | "enlarged" | "grid";
        beamerAdEnabled: number; beamerAdDurationSeconds: number;
      } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const publicToken = parsed.data.isPublic
      ? tournament.publicToken ?? randomBytes(32).toString("base64url")
      : null;
    const beamerLayoutMode = parsed.data.beamerLayoutMode ?? tournament.beamerLayoutMode;
    const beamerAdEnabled = parsed.data.beamerAdEnabled ?? Boolean(tournament.beamerAdEnabled);
    const beamerAdDurationSeconds = parsed.data.beamerAdDurationSeconds ?? tournament.beamerAdDurationSeconds;
    db.prepare(`UPDATE tournaments SET organizer_name = ?, show_player_names = ?, is_public = ?, public_token = ?,
      beamer_layout_mode = ?, beamer_ad_enabled = ?, beamer_ad_duration_seconds = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND camp_id = ?`)
      .run(parsed.data.organizerName, Number(parsed.data.showPlayerNames), Number(parsed.data.isPublic),
        publicToken, beamerLayoutMode, Number(beamerAdEnabled), beamerAdDurationSeconds, tournamentId, campId);
    response.set("Cache-Control", "no-store").json({
      isPublic: parsed.data.isPublic, beamerLayoutMode, beamerAdEnabled, beamerAdDurationSeconds
    });
  });

  app.post("/api/camps/:campId/tournaments/:id/logo", requireAuth, requireCsrf, (request, response, next) => {
    logoUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const tournamentId = routeId(request, "id");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, routeId(request, "campId"))) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte eine Bilddatei auswählen." });
      return;
    }
    await saveTournamentLogo(db, fileStore, tournamentId, request.file.buffer, request.file.mimetype);
    response.json({ uploaded: true });
  }));

  app.get("/api/camps/:campId/tournaments/:id/logo", requireAuth, asyncRoute(async (request, response) => {
    const row = db.prepare(`SELECT t.logo_file_id AS logoFileId, c.logo_file_id AS campLogoFileId
      FROM tournaments t JOIN camps c ON c.id = t.camp_id
      WHERE t.id = ? AND t.camp_id = ?`).get(routeId(request, "id"), routeId(request, "campId")) as
      { logoFileId: string | null; campLogoFileId: string | null } | undefined;
    const logoFileId = row?.logoFileId ?? row?.campLogoFileId;
    if (!logoFileId) {
      response.status(404).json({ error: "Für dieses Turnier oder Camp ist kein Logo hinterlegt." });
      return;
    }
    await sendLogo(logoFileId, fileStore, response);
  }));

  app.post("/api/camps/:campId/tournaments/:id/beamer-ad", requireAuth, requireCsrf, (request, response, next) => {
    beamerAdUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const tournamentId = routeId(request, "id");
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id = ?").get(tournamentId, campId)) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte ein Werbemedium auswählen." });
      return;
    }
    try {
      await saveTournamentBeamerAd(db, fileStore, tournamentId, request.file.buffer, request.file.mimetype);
    } catch (error) {
      if (error instanceof InvalidStoredFileError) {
        response.status(400).json({ error: error.message });
        return;
      }
      throw error;
    }
    response.json({ uploaded: true });
  }));

  app.delete("/api/camps/:campId/tournaments/:id/beamer-ad", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const deleted = await deleteTournamentBeamerAd(db, fileStore, routeId(request, "id"), routeId(request, "campId"));
    if (!deleted) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    response.status(204).end();
  }));

  app.get("/api/camps/:campId/tournaments/:id/beamer-ad", requireAuth, asyncRoute(async (request, response) => {
    const row = db.prepare(`SELECT beamer_ad_file_id AS fileId, beamer_ad_mime_type AS mimeType
      FROM tournaments WHERE id = ? AND camp_id = ?`).get(routeId(request, "id"), routeId(request, "campId")) as
      { fileId: string | null; mimeType: string } | undefined;
    if (!row?.fileId) {
      response.status(404).json({ error: "Für dieses Turnier ist kein Werbemedium hinterlegt." });
      return;
    }
    await sendBeamerAd(row.fileId, row.mimeType, fileStore, response);
  }));

  app.put("/api/camps/:campId/tournaments/:id/schedule", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = tournamentScheduleInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Zeitplanung." });
      return;
    }
    const tournament = db.prepare("SELECT id FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, routeId(request, "campId"));
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const camp = db.prepare("SELECT starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(routeId(request, "campId")) as { startsOn: string; endsOn: string };
    if (parsed.data.startDate < camp.startsOn || parsed.data.startDate > camp.endsOn) {
      response.status(400).json({ error: "Der Turnierstart muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const usedCourt = db.prepare(`SELECT MAX(court_number) AS maximum FROM tournament_matches
      WHERE tournament_id = ? AND (home_score IS NOT NULL OR away_score IS NOT NULL)`)
      .get(tournamentId) as { maximum: number | null };
    if (usedCourt.maximum !== null && usedCourt.maximum > parsed.data.venueCount) {
      response.status(400).json({ error: "Die Spielfeldanzahl kann nicht unter die bereits für Ergebnisse verwendeten Plätze reduziert werden." });
      return;
    }
    db.prepare(`UPDATE tournaments SET venue_count = ?, match_duration_minutes = ?, break_minutes = ?,
      start_date = ?, start_time = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(parsed.data.venueCount, parsed.data.matchDurationMinutes, parsed.data.breakMinutes,
        parsed.data.startDate, parsed.data.startTime, tournamentId);
    const unscoredMatches = db.prepare(`SELECT id FROM tournament_matches WHERE tournament_id = ?
      AND home_score IS NULL AND away_score IS NULL ORDER BY match_number`).all(tournamentId) as { id: string }[];
    const updateCourt = db.prepare("UPDATE tournament_matches SET court_number = ? WHERE id = ?");
    unscoredMatches.forEach((match, index) => updateCourt.run(index % parsed.data.venueCount + 1, match.id));
    assignTournamentSchedule(db, tournamentId);
    response.json(loadTournament(db, tournamentId));
  });

  app.put("/api/tournaments/:id/schedule", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = tournamentScheduleInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Zeitplanung." });
      return;
    }
    const tournament = db.prepare("SELECT id FROM tournaments WHERE id = ? AND camp_id IS NULL")
      .get(tournamentId);
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const usedCourt = db.prepare(`SELECT MAX(court_number) AS maximum FROM tournament_matches
      WHERE tournament_id = ? AND (home_score IS NOT NULL OR away_score IS NOT NULL)`)
      .get(tournamentId) as { maximum: number | null };
    if (usedCourt.maximum !== null && usedCourt.maximum > parsed.data.venueCount) {
      response.status(400).json({ error: "Die Spielfeldanzahl kann nicht unter die bereits für Ergebnisse verwendeten Plätze reduziert werden." });
      return;
    }
    db.prepare(`UPDATE tournaments SET venue_count = ?, match_duration_minutes = ?, break_minutes = ?,
      start_date = ?, start_time = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(parsed.data.venueCount, parsed.data.matchDurationMinutes, parsed.data.breakMinutes,
        parsed.data.startDate, parsed.data.startTime, tournamentId);
    const unscoredMatches = db.prepare(`SELECT id FROM tournament_matches WHERE tournament_id = ?
      AND home_score IS NULL AND away_score IS NULL ORDER BY match_number`).all(tournamentId) as { id: string }[];
    const updateCourt = db.prepare("UPDATE tournament_matches SET court_number = ? WHERE id = ?");
    unscoredMatches.forEach((match, index) => updateCourt.run(index % parsed.data.venueCount + 1, match.id));
    assignTournamentSchedule(db, tournamentId);
    response.json(loadTournament(db, tournamentId));
  });

  app.delete("/api/camps/:campId/tournaments/:id", requireAuth, requireCsrf, (request, response) => {
    const result = db.prepare("DELETE FROM tournaments WHERE id = ? AND camp_id = ?")
      .run(routeId(request, "id"), routeId(request, "campId"));
    if (result.changes === 0) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.post("/api/camps/:campId/tournaments/:id/teams", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const tournamentId = routeId(request, "id");
    const parsed = tournamentTeamInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültiger Teamname." });
      return;
    }
    const tournament = db.prepare("SELECT id, team_count AS teamCount FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, campId) as { id: string; teamCount: number } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ?").get(tournamentId)) {
      response.status(409).json({ error: "Teams können nach der Spielgenerierung nicht mehr geändert werden." });
      return;
    }
    const count = (db.prepare("SELECT COUNT(*) AS count FROM tournament_teams WHERE tournament_id = ?")
      .get(tournamentId) as { count: number }).count;
    if (count >= tournament.teamCount) {
      response.status(409).json({ error: "Die konfigurierte Teamanzahl ist bereits erreicht." });
      return;
    }
    try {
      const id = randomUUID();
      const nextOrder = (db.prepare("SELECT COALESCE(MAX(team_order), -1) + 1 AS nextOrder FROM tournament_teams WHERE tournament_id = ?")
        .get(tournamentId) as { nextOrder: number }).nextOrder;
      db.prepare("INSERT INTO tournament_teams (id, tournament_id, name, team_order) VALUES (?, ?, ?, ?)")
        .run(id, tournamentId, parsed.data.name, nextOrder);
      response.status(201).json({ id });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: tournament_teams.tournament_id, tournament_teams.name")) {
        response.status(409).json({ error: "Dieser Teamname wird in diesem Turnier bereits verwendet." });
        return;
      }
      throw error;
    }
  });

  app.put("/api/camps/:campId/tournaments/:id/teams/:teamId", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const teamId = routeId(request, "teamId");
    const parsed = tournamentTeamInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültiger Teamname." });
      return;
    }
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, routeId(request, "campId"))) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ?").get(tournamentId)) {
      response.status(409).json({ error: "Teams können nach der Spielgenerierung nicht mehr geändert werden." });
      return;
    }
    try {
      const result = db.prepare("UPDATE tournament_teams SET name = ? WHERE id = ? AND tournament_id = ?")
        .run(parsed.data.name, teamId, tournamentId);
      if (result.changes === 0) {
        response.status(404).json({ error: "Turnierteam nicht gefunden." });
        return;
      }
      response.status(204).end();
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: tournament_teams.tournament_id, tournament_teams.name")) {
        response.status(409).json({ error: "Dieser Teamname wird in diesem Turnier bereits verwendet." });
        return;
      }
      throw error;
    }
  });

  app.delete("/api/camps/:campId/tournaments/:id/teams/:teamId", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, routeId(request, "campId"))) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ?").get(tournamentId)) {
      response.status(409).json({ error: "Teams können nach der Spielgenerierung nicht mehr geändert werden." });
      return;
    }
    const result = db.prepare("DELETE FROM tournament_teams WHERE id = ? AND tournament_id = ?")
      .run(routeId(request, "teamId"), tournamentId);
    if (!result.changes) {
      response.status(404).json({ error: "Turnierteam nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.post("/api/camps/:campId/tournaments/:id/teams/:teamId/members", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const tournamentId = routeId(request, "id");
    const teamId = routeId(request, "teamId");
    const parsed = tournamentMemberInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gültige Camp-Anmeldung auswählen." });
      return;
    }
    const tournament = db.prepare("SELECT team_size AS teamSize FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, campId) as { teamSize: number } | undefined;
    const team = db.prepare("SELECT id FROM tournament_teams WHERE id = ? AND tournament_id = ?")
      .get(teamId, tournamentId);
    if (!tournament || !team) {
      response.status(404).json({ error: "Turnier oder Team nicht gefunden." });
      return;
    }
    const registration = db.prepare("SELECT id FROM registrations WHERE id = ? AND camp_id = ? AND status = 'registered'")
      .get(parsed.data.registrationId, campId);
    if (!registration) {
      response.status(400).json({ error: "Die Person benötigt eine aktive Anmeldung zu diesem Camp." });
      return;
    }
    const memberCount = (db.prepare("SELECT COUNT(*) AS count FROM tournament_team_members WHERE team_id = ?")
      .get(teamId) as { count: number }).count;
    if (memberCount >= tournament.teamSize) {
      response.status(409).json({ error: "Die konfigurierte Mannschaftsgröße ist erreicht." });
      return;
    }
    if (db.prepare(`SELECT 1 FROM tournament_team_members m JOIN tournament_teams t ON t.id = m.team_id
      WHERE t.tournament_id = ? AND m.registration_id = ?`).get(tournamentId, parsed.data.registrationId)) {
      response.status(409).json({ error: "Diese Person ist bereits Mitglied eines Teams in diesem Turnier." });
      return;
    }
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (hasResults) {
      response.status(409).json({ error: "Spielerzuweisungen können nach dem ersten Spielergebnis nicht mehr geändert werden." });
      return;
    }
    const memberOrder = (db.prepare("SELECT COALESCE(MAX(member_order), -1) + 1 AS nextOrder FROM tournament_team_members WHERE team_id = ?")
      .get(teamId) as { nextOrder: number }).nextOrder;
    db.prepare("INSERT INTO tournament_team_members (team_id, registration_id, member_order) VALUES (?, ?, ?)")
      .run(teamId, parsed.data.registrationId, memberOrder);
    response.status(201).json({ added: true });
  });

  app.delete("/api/camps/:campId/tournaments/:id/teams/:teamId/members/:registrationId", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    if (!db.prepare("SELECT 1 FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, routeId(request, "campId"))) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (hasResults) {
      response.status(409).json({ error: "Spielerzuweisungen können nach dem ersten Spielergebnis nicht mehr geändert werden." });
      return;
    }
    db.prepare("DELETE FROM tournament_team_members WHERE team_id = ? AND registration_id = ?")
      .run(routeId(request, "teamId"), routeId(request, "registrationId"));
    response.status(204).end();
  });

  app.post("/api/camps/:campId/tournaments/:id/import-groups", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const tournamentId = routeId(request, "id");
    const parsed = z.object({ sessionId: z.string().uuid() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gespeicherte Gruppierung auswählen." });
      return;
    }
    const tournament = db.prepare("SELECT id FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, campId);
    const group = db.prepare("SELECT id FROM group_sessions WHERE id = ? AND camp_id = ?")
      .get(parsed.data.sessionId, campId);
    if (!tournament || !group) {
      response.status(404).json({ error: !tournament ? "Turnier nicht gefunden." : "Gruppierung nicht gefunden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ?").get(tournamentId)) {
      response.status(409).json({ error: "Gruppen können nach der Spielgenerierung nicht erneut importiert werden." });
      return;
    }
    const groups = db.prepare("SELECT id, name, team_order AS teamOrder FROM group_teams WHERE session_id = ? ORDER BY team_order")
      .all(parsed.data.sessionId) as { id: string; name: string; teamOrder: number }[];
    if (groups.length < 2 || groups.length > 32) {
      response.status(400).json({ error: "Die Gruppierung muss zwischen 2 und 32 Teams enthalten." });
      return;
    }
    const oversizedTeam = groups.find((groupTeam) => {
      const memberCount = (db.prepare("SELECT COUNT(*) AS count FROM group_members WHERE team_id = ?")
        .get(groupTeam.id) as { count: number }).count;
      const teamSize = (db.prepare("SELECT team_size AS teamSize FROM tournaments WHERE id = ?")
        .get(tournamentId) as { teamSize: number }).teamSize;
      return memberCount > teamSize;
    });
    if (oversizedTeam) {
      response.status(400).json({ error: `Team „${oversizedTeam.name}“ überschreitet die konfigurierte Mannschaftsgröße.` });
      return;
    }
    const transaction = db.transaction(() => {
      db.prepare("DELETE FROM tournament_teams WHERE tournament_id = ?").run(tournamentId);
      const insertTeam = db.prepare(`INSERT INTO tournament_teams
        (id, tournament_id, name, source_session_id, source_team_id, team_order) VALUES (?, ?, ?, ?, ?, ?)`);
      const insertMember = db.prepare("INSERT INTO tournament_team_members (team_id, registration_id, member_order) VALUES (?, ?, ?)");
      for (const groupTeam of groups) {
        const teamId = randomUUID();
        insertTeam.run(teamId, tournamentId, groupTeam.name, parsed.data.sessionId, groupTeam.id, groupTeam.teamOrder);
        const members = db.prepare("SELECT registration_id AS registrationId, member_order AS memberOrder FROM group_members WHERE team_id = ? ORDER BY member_order")
          .all(groupTeam.id) as { registrationId: string; memberOrder: number }[];
        members.forEach((member, index) => insertMember.run(teamId, member.registrationId, index));
      }
      db.prepare("UPDATE tournaments SET team_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(groups.length, tournamentId);
    });
    transaction();
    response.json({ importedTeams: groups.length });
  });

  // Erlaubt nachträgliche Änderung der Gruppenzugehörigkeit für Camp-Turniere (WM-Modus)
  app.put("/api/camps/:campId/tournaments/:id/groups", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const campId = routeId(request, "campId");
    const parsed = z.object({
      groups: z.array(z.array(z.string().uuid()).min(2).max(16)).min(1).max(16)
    }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte die Gruppen mit mindestens zwei Mannschaften vollständig angeben." });
      return;
    }
    const tournament = db.prepare(`SELECT system, team_count AS teamCount, group_size AS groupSize,
      venue_count AS venueCount, knockout_started AS knockoutStarted
      FROM tournaments WHERE id = ? AND camp_id = ?`).get(tournamentId, campId) as {
        system: string; teamCount: number; groupSize: number; venueCount: number; knockoutStarted: number;
      } | undefined;
    if (!tournament || tournament.system !== "worldCup") {
      response.status(404).json({ error: "Camp-WM-Turnier nicht gefunden." });
      return;
    }
    if (tournament.knockoutStarted) {
      response.status(409).json({ error: "Die Gruppenzugehörigkeit kann nach dem Start der K.-o.-Phase nicht mehr geändert werden." });
      return;
    }
    const hasResults = Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ?
      AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`).get(tournamentId));
    if (hasResults) {
      response.status(409).json({ error: "Gruppenzugehörigkeit kann nach dem ersten Spielergebnis nicht mehr geändert werden." });
      return;
    }
    const teams = db.prepare("SELECT id FROM tournament_teams WHERE tournament_id = ? ORDER BY team_order")
      .all(tournamentId) as { id: string }[];
    const submittedIds = parsed.data.groups.flat();
    const expectedGroupCount = Math.ceil(tournament.teamCount / tournament.groupSize);
    const expectedSizes = Array.from({ length: expectedGroupCount }, (_, index) =>
      Math.floor(tournament.teamCount / expectedGroupCount) + (index < tournament.teamCount % expectedGroupCount ? 1 : 0));
    if (parsed.data.groups.length !== expectedGroupCount ||
        submittedIds.length !== teams.length ||
        new Set(submittedIds).size !== teams.length ||
        teams.some((team) => !submittedIds.includes(team.id)) ||
        parsed.data.groups.some((group, index) => group.length !== expectedSizes[index])) {
      response.status(400).json({ error: "Jede Mannschaft muss genau einmal in einer Gruppe liegen; die Gruppengrößen müssen ausgeglichen bleiben." });
      return;
    }
    const save = db.transaction(() => {
      db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'groups'").run(tournamentId);
      db.prepare("DELETE FROM tournament_groups WHERE tournament_id = ?").run(tournamentId);
      createWorldCupGroupStage(db, tournamentId, [], tournament.groupSize, tournament.venueCount, parsed.data.groups);
      assignTournamentSchedule(db, tournamentId);
    });
    save();
    response.status(204).end();
  });

  app.post("/api/camps/:campId/tournaments/:id/generate-matches", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = db.prepare(`SELECT team_count AS teamCount, venue_count AS venueCount,
      group_size AS groupSize, system FROM tournaments WHERE id = ? AND camp_id = ?`)
      .get(tournamentId, routeId(request, "campId")) as {
        teamCount: number; venueCount: number; groupSize: number;
        system: "roundRobin" | "singleElimination" | "doubleElimination" | "worldCup";
      } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    if (db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ?").get(tournamentId)) {
      response.status(409).json({ error: "Für dieses Turnier wurden bereits Spiele erzeugt; die vorhandenen Spiele bleiben unverändert." });
      return;
    }
    const teams = db.prepare("SELECT id FROM tournament_teams WHERE tournament_id = ? ORDER BY team_order")
      .all(tournamentId) as { id: string }[];
    if (teams.length !== tournament.teamCount || teams.length < 2) {
      response.status(400).json({ error: `Füge zunächst genau ${tournament.teamCount} Teams hinzu oder importiere eine Gruppierung.` });
      return;
    }
    if (tournament.system === "worldCup") {
      const result = createWorldCupGroupStage(db, tournamentId, teams.map((team) => team.id),
        tournament.groupSize, tournament.venueCount);
      assignTournamentSchedule(db, tournamentId);
      response.status(201).json(result);
      return;
    }
    if (tournament.system === "singleElimination" || tournament.system === "doubleElimination") {
      const result = createKnockoutFirstRound(db, tournamentId, teams.map((team) => team.id), tournament.venueCount);
      if (tournament.system === "doubleElimination") {
        progressDoubleElimination(db, tournamentId, tournament.teamCount, tournament.venueCount);
      }
      assignTournamentSchedule(db, tournamentId);
      response.status(201).json(result);
      return;
    }
    const fixtures = roundRobinFixtures(teams.map((team) => team.id), tournament.venueCount);
    const insertMatch = db.prepare(`INSERT INTO tournament_matches
      (id, tournament_id, round_number, match_number, home_team_id, away_team_id, court_number)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const createFixtures = db.transaction(() => {
      fixtures.forEach((fixture) => insertMatch.run(randomUUID(), tournamentId, fixture.round,
        fixture.number, fixture.homeTeamId, fixture.awayTeamId, fixture.court));
    });
    createFixtures();
    assignTournamentSchedule(db, tournamentId);
    response.status(201).json({ matchCount: fixtures.length, roundCount: Math.ceil(teams.length / 2) * 2 - 1 });
  });

  app.post("/api/camps/:campId/tournaments/:id/start-knockout", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const parsed = startWorldCupKnockoutInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige K.-o.-Konfiguration." });
      return;
    }
    const tournament = db.prepare(`SELECT system, team_count AS teamCount, venue_count AS venueCount,
      match_duration_minutes AS matchDurationMinutes, break_minutes AS breakMinutes,
      start_date AS startDate, start_time AS startTime, knockout_started AS knockoutStarted
      FROM tournaments WHERE id = ? AND camp_id = ?`)
      .get(tournamentId, routeId(request, "campId")) as {
        system: string; teamCount: number; venueCount: number; matchDurationMinutes: number; breakMinutes: number;
        startDate: string; startTime: string; knockoutStarted: number;
      } | undefined;
    if (!tournament || tournament.system !== "worldCup") {
      response.status(404).json({ error: "WM-Turnier nicht gefunden." });
      return;
    }
    if (tournament.knockoutStarted) {
      response.status(409).json({ error: "Die K.-o.-Phase wurde bereits gestartet." });
      return;
    }
    const groupMatches = db.prepare("SELECT home_score AS homeScore, away_score AS awayScore FROM tournament_matches WHERE tournament_id = ? AND bracket = 'groups'")
      .all(tournamentId) as { homeScore: number | null; awayScore: number | null }[];
    if (!groupMatches.length || groupMatches.some((match) => match.homeScore === null || match.awayScore === null)) {
      response.status(409).json({ error: "Bitte erst alle Gruppenspiele abschließen, bevor die K.-o.-Phase beginnt." });
      return;
    }
    const groupStandings = loadWorldCupGroups(db, tournamentId);
    const eligible = new Map(groupStandings.flatMap((group) => group.standings.map((row) => [row.teamId, group.groupNumber])));
    if (parsed.data.qualifyingTeamIds.some((id) => !eligible.has(id))) {
      response.status(400).json({ error: "Die Auswahl enthält ein Team, das nicht zu dieser Gruppenphase gehört." });
      return;
    }
    if (parsed.data.thirdPlaceMatch && parsed.data.qualifyingTeamIds.length < 4) {
      response.status(400).json({ error: "Ein Spiel um Platz 3 benötigt mindestens vier Teams in der K.-o.-Phase." });
      return;
    }
    const camp = db.prepare("SELECT starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(routeId(request, "campId")) as { startsOn: string; endsOn: string };
    if (parsed.data.schedule.startDate < camp.startsOn || parsed.data.schedule.startDate > camp.endsOn) {
      response.status(400).json({ error: "Der Turnierstart muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const qualifyingTeamIds = [...parsed.data.qualifyingTeamIds].sort((left, right) => {
      const leftGroup = eligible.get(left)!;
      const rightGroup = eligible.get(right)!;
      if (leftGroup !== rightGroup) return leftGroup - rightGroup;
      const leftIndex = groupStandings.find((group) => group.groupNumber === leftGroup)!.standings.findIndex((team) => team.teamId === left);
      const rightIndex = groupStandings.find((group) => group.groupNumber === rightGroup)!.standings.findIndex((team) => team.teamId === right);
      return leftIndex - rightIndex;
    });
    const bracketSize = 2 ** Math.ceil(Math.log2(qualifyingTeamIds.length));
    const byeCount = bracketSize - qualifyingTeamIds.length;
    const byeTeamIds = groupStandings.flatMap((group) => group.standings
      .filter((team) => qualifyingTeamIds.includes(team.teamId))
      .map((team, index) => ({
        teamId: team.teamId,
        groupPlace: group.standings.findIndex((row) => row.teamId === team.teamId) + 1,
        points: team.points,
        goalDifference: team.goalDifference,
        goalsFor: team.goalsFor,
        groupNumber: group.groupNumber
      })))
      .sort((left, right) => left.groupPlace - right.groupPlace || right.points - left.points ||
        right.goalDifference - left.goalDifference || right.goalsFor - left.goalsFor ||
        left.groupNumber - right.groupNumber)
      .slice(0, byeCount)
      .map((team) => team.teamId);
    const byeTeamIdSet = new Set(byeTeamIds);
    const remainingTeams = qualifyingTeamIds.filter((teamId) => !byeTeamIdSet.has(teamId));
    const openingRoundTeamIds: string[] = [];
    while (remainingTeams.length) {
      const homeTeamId = remainingTeams.shift()!;
      let opponentIndex = -1;
      for (let index = remainingTeams.length - 1; index >= 0; index -= 1) {
        if (eligible.get(remainingTeams[index]) !== eligible.get(homeTeamId)) {
          opponentIndex = index;
          break;
        }
      }
      const [awayTeamId] = remainingTeams.splice(opponentIndex < 0 ? 0 : opponentIndex, 1);
      openingRoundTeamIds.push(homeTeamId, awayTeamId);
    }
    const knockoutTeamOrder = [...byeTeamIds, ...openingRoundTeamIds];
    const save = db.transaction(() => {
      db.prepare(`UPDATE tournaments SET venue_count = ?, match_duration_minutes = ?, break_minutes = ?,
        start_date = ?, start_time = ?, third_place_match = ?, knockout_started = 1,
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(parsed.data.schedule.venueCount, parsed.data.schedule.matchDurationMinutes,
          parsed.data.schedule.breakMinutes, parsed.data.schedule.startDate, parsed.data.schedule.startTime,
          parsed.data.thirdPlaceMatch ? 1 : 0, tournamentId);
      const generated = createKnockoutFirstRound(db, tournamentId, knockoutTeamOrder,
        parsed.data.schedule.venueCount, byeTeamIds);
      if (parsed.data.thirdPlaceMatch) maybeCreateWorldCupThirdPlaceMatch(db, tournamentId, qualifyingTeamIds.length);
      assignTournamentSchedule(db, tournamentId);
      return generated;
    });
    const result = save();
    response.status(201).json(result);
  });

  app.put("/api/camps/:campId/tournaments/:id/matches/:matchId", requireAuth, requireCsrf, (request, response) => {
    const tournamentId = routeId(request, "id");
    const matchId = routeId(request, "matchId");
    const parsed = z.object({
      homeScore: z.number().int().min(0).max(99).nullable(),
      awayScore: z.number().int().min(0).max(99).nullable(),
      court: z.number().int().min(1).max(32)
    }).refine((input) => (input.homeScore === null) === (input.awayScore === null), {
      message: "Bitte beide Tore eintragen oder beide Felder leeren."
    }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültiges Spielergebnis." });
      return;
    }
    const tournament = db.prepare("SELECT system, team_count AS teamCount, venue_count AS venueCount FROM tournaments WHERE id = ? AND camp_id = ?")
      .get(tournamentId, routeId(request, "campId")) as { system: string; teamCount: number; venueCount: number } | undefined;
    if (!tournament) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const match = db.prepare(`SELECT bracket, round_number AS round, home_team_id AS homeTeamId,
      away_team_id AS awayTeamId, home_score AS homeScore, away_score AS awayScore
      FROM tournament_matches WHERE id = ? AND tournament_id = ?`)
      .get(matchId, tournamentId) as {
        bracket: "groups" | "winners" | "losers" | "final" | "thirdPlace";
        round: number; homeTeamId: string; awayTeamId: string;
        homeScore: number | null; awayScore: number | null;
      } | undefined;
    if (!match) {
      response.status(404).json({ error: "Turnierspiel nicht gefunden." });
      return;
    }
    if (tournament.system === "worldCup" && match.bracket === "groups" &&
        (db.prepare("SELECT knockout_started AS started FROM tournaments WHERE id = ?")
          .get(tournamentId) as { started: number }).started) {
      response.status(409).json({ error: "Die Gruppenphase ist nach dem Start der K.-o.-Phase gesperrt." });
      return;
    }
    const elimination = tournament.system !== "roundRobin" && match.bracket !== "groups";
    if (parsed.data.court > tournament.venueCount) {
      response.status(400).json({ error: "Der gewählte Platz liegt außerhalb der konfigurierten Spielfeldanzahl." });
      return;
    }
    if (elimination &&
        parsed.data.homeScore !== null && parsed.data.homeScore === parsed.data.awayScore) {
      response.status(400).json({ error: "Ein K.-o.-Spiel braucht einen Sieger. Trage das Endergebnis nach Verlängerung oder Elfmeterschießen ein." });
      return;
    }
    const previousWinner = match.homeScore === null || match.awayScore === null ? null
      : match.homeScore > match.awayScore ? match.homeTeamId : match.awayTeamId;
    const worldCupFinalRound = tournament.system === "worldCup"
      ? (db.prepare(`SELECT MAX(round_number) AS maximum FROM tournament_matches
        WHERE tournament_id = ? AND bracket = 'winners'`).get(tournamentId) as { maximum: number | null }).maximum ?? match.round
      : 0;
    const nextWinner = parsed.data.homeScore === null || parsed.data.awayScore === null ? null
      : parsed.data.homeScore > parsed.data.awayScore ? match.homeTeamId : match.awayTeamId;
    const winnerChanged = elimination && match.bracket !== "thirdPlace" && previousWinner !== nextWinner;
    const doubleBracket: EliminationBracket = match.bracket === "winners" || match.bracket === "losers"
      ? match.bracket : "final";
    const resetDependent = z.object({ resetDependent: z.boolean().default(false) }).safeParse(request.body);
    if (!resetDependent.success) {
      response.status(400).json({ error: "Ungültige Rücksetzoption." });
      return;
    }
    const hasDependentResults = tournament.system === "doubleElimination"
      ? hasScoredDoubleEliminationDependents(db, tournamentId, doubleBracket, match.round)
      : tournament.system === "worldCup"
        ? Boolean(db.prepare(`SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND (
          (bracket = 'winners' AND round_number > ?) OR
          (bracket = 'thirdPlace' AND ? < ?)
        ) AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`)
          .get(tournamentId, match.round, match.round, worldCupFinalRound))
        : db.prepare(`SELECT 1 FROM tournament_matches
          WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?
            AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`)
          .get(tournamentId, match.round);
    if (winnerChanged && hasDependentResults && !resetDependent.data.resetDependent) {
      response.status(409).json({ error: "Spätere K.-o.-Runden enthalten bereits Ergebnisse. Bestätige das Zurücksetzen dieser abhängigen Resultate." });
      return;
    }
    const saveResult = db.transaction(() => {
      if (winnerChanged && tournament.system === "doubleElimination") {
        resetDoubleEliminationDependents(db, tournamentId, doubleBracket, match.round);
      }
      if (winnerChanged && tournament.system === "worldCup") {
        db.prepare(`DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?`)
          .run(tournamentId, match.round);
        db.prepare(`DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?`)
          .run(tournamentId, match.round);
        if (match.round < worldCupFinalRound) {
          db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'thirdPlace'").run(tournamentId);
        }
      }
      db.prepare(`UPDATE tournament_matches SET home_score = ?, away_score = ?, court_number = ?
        WHERE id = ? AND tournament_id = ?`)
        .run(parsed.data.homeScore, parsed.data.awayScore, parsed.data.court, matchId, tournamentId);
      if (tournament.system === "singleElimination" && winnerChanged) {
        db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?")
          .run(tournamentId, match.round);
        db.prepare("DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?")
          .run(tournamentId, match.round);
        createNextKnockoutRound(db, tournamentId, match.round, parsed.data.court, tournament.venueCount);
      }
      if (tournament.system === "worldCup" && match.bracket === "winners") {
        if (winnerChanged) createNextKnockoutRound(db, tournamentId, match.round, parsed.data.court, tournament.venueCount);
        const knockoutTeamCount = (db.prepare(`SELECT COUNT(DISTINCT team_id) AS count FROM (
          SELECT home_team_id AS team_id FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners'
          UNION SELECT away_team_id AS team_id FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners'
          UNION SELECT team_id FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners'
        )`).get(tournamentId, tournamentId, tournamentId) as { count: number }).count;
        maybeCreateWorldCupThirdPlaceMatch(db, tournamentId, knockoutTeamCount);
      }
      if (tournament.system === "doubleElimination") {
        progressDoubleElimination(db, tournamentId, tournament.teamCount, tournament.venueCount);
      }
      assignTournamentSchedule(db, tournamentId);
    });
    saveResult();
    response.status(204).end();
  });

  app.get("/api/camps/:campId/tournaments/:id/export.csv", requireAuth, (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = loadTournament(db, tournamentId);
    if (!tournament || tournament.campId !== routeId(request, "campId")) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    response.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="turnier-${tournamentId}.csv"`,
      "Cache-Control": "no-store"
    }).send(buildTournamentCsv(tournament));
  });

  app.get("/api/camps/:campId/tournaments/:id/export.pdf", requireAuth, async (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = loadTournament(db, tournamentId);
    if (!tournament || tournament.campId !== routeId(request, "campId")) {
      response.status(404).json({ error: "Turnier nicht gefunden." });
      return;
    }
    const camp = db.prepare("SELECT title, location, logo_file_id AS logoFileId FROM camps WHERE id = ?")
      .get(tournament.campId) as { title: string; location: string; logoFileId: string | null } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    let logo: Buffer | undefined;
    if (camp.logoFileId) {
      if (!/\.(png|jpg)$/.test(camp.logoFileId)) {
        response.status(422).json({ error: "Für den PDF-Export muss das Camp-Logo als PNG oder JPG vorliegen." });
        return;
      }
      logo = await fileStore.read(camp.logoFileId);
    }
    const pdf = await buildTournamentPdf(tournament, camp, logo);
    response.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="turnier-${tournamentId}.pdf"`,
      "Cache-Control": "no-store"
    }).send(pdf);
  });

  app.get("/api/tournaments/:id/export.csv", requireAuth, (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = loadTournament(db, tournamentId);
    if (!tournament || tournament.campId !== null) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    response.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="turnier-${tournamentId}.csv"`,
      "Cache-Control": "no-store"
    }).send(buildTournamentCsv(tournament));
  });

  app.get("/api/tournaments/:id/export.pdf", requireAuth, asyncRoute(async (request, response) => {
    const tournamentId = routeId(request, "id");
    const tournament = loadTournament(db, tournamentId);
    if (!tournament || tournament.campId !== null) {
      response.status(404).json({ error: "Eigenständiges Turnier nicht gefunden." });
      return;
    }
    const pdf = await buildTournamentPdf(tournament, {
      title: "Eigenständiges Turnier",
      location: tournament.location || "Spielort nicht angegeben"
    });
    response.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="turnier-${tournamentId}.pdf"`,
      "Cache-Control": "no-store"
    }).send(pdf);
  }));

  app.get("/api/camps/:campId/training-resources", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const resources = db.prepare(`SELECT id, original_name AS originalName,
      title, description, category, size_bytes AS sizeBytes, uploaded_at AS uploadedAt,
      updated_at AS updatedAt FROM training_resources WHERE camp_id = ?
      ORDER BY category COLLATE NOCASE, title COLLATE NOCASE`)
      .all(campId) as {
        id: string; fileId: string; originalName: string; title: string; description: string;
        category: string; sizeBytes: number; uploadedAt: string; updatedAt: string;
      }[];
    const coachQuery = db.prepare(`SELECT p.id, p.first_name AS firstName, p.last_name AS lastName
      FROM training_resource_coaches rc JOIN participants p ON p.id = rc.coach_id
      WHERE rc.resource_id = ? ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`);
    response.json({
      resources: resources.map((resource) => ({
        ...resource,
        coaches: coachQuery.all(resource.id),
        previewUrl: `/api/camps/${campId}/training-resources/${resource.id}/content`,
        downloadUrl: `/api/camps/${campId}/training-resources/${resource.id}/content?download=1`
      })),
      coaches: db.prepare(`SELECT id, first_name AS firstName, last_name AS lastName
        FROM participants WHERE is_coach = 1 OR is_caregiver = 1
        ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE`).all()
    });
  });

  app.post("/api/camps/:campId/training-resources", requireAuth, requireCsrf, (request, response, next) => {
    trainingDocumentUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const campId = routeId(request, "campId");
    const parsed = trainingResourceInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Trainingsdaten." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte eine PDF-Datei auswählen." });
      return;
    }
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const coachError = validateCoachIds(db, parsed.data.coachIds);
    if (coachError) {
      response.status(400).json({ error: coachError });
      return;
    }
    const fileId = await fileStore.savePdfDocument(request.file.buffer);
    const id = randomUUID();
    const originalName = request.file.originalname.replace(/\\/g, "/").split("/").pop()!
      .replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180) || "Trainingsunterlage.pdf";
    try {
      const save = db.transaction(() => {
        db.prepare(`INSERT INTO training_resources
          (id, camp_id, file_id, original_name, title, description, category, size_bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, campId, fileId, originalName, parsed.data.title, parsed.data.description,
            parsed.data.category, request.file!.size);
        const insertCoach = db.prepare("INSERT INTO training_resource_coaches (resource_id, coach_id) VALUES (?, ?)");
        for (const coachId of parsed.data.coachIds) insertCoach.run(id, coachId);
      });
      save();
    } catch (error) {
      await fileStore.remove(fileId);
      throw error;
    }
    response.status(201).json({ id });
  }));

  app.put("/api/camps/:campId/training-resources/:id", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const resourceId = routeId(request, "id");
    const parsed = trainingResourceInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Trainingsdaten." });
      return;
    }
    if (!db.prepare("SELECT id FROM training_resources WHERE id = ? AND camp_id = ?").get(resourceId, campId)) {
      response.status(404).json({ error: "Trainingsunterlage nicht gefunden." });
      return;
    }
    const coachError = validateCoachIds(db, parsed.data.coachIds);
    if (coachError) {
      response.status(400).json({ error: coachError });
      return;
    }
    const save = db.transaction(() => {
      db.prepare(`UPDATE training_resources SET title = ?, description = ?, category = ?,
        updated_at = CURRENT_TIMESTAMP WHERE id = ? AND camp_id = ?`)
        .run(parsed.data.title, parsed.data.description, parsed.data.category, resourceId, campId);
      db.prepare("DELETE FROM training_resource_coaches WHERE resource_id = ?").run(resourceId);
      const insertCoach = db.prepare("INSERT INTO training_resource_coaches (resource_id, coach_id) VALUES (?, ?)");
      for (const coachId of parsed.data.coachIds) insertCoach.run(resourceId, coachId);
    });
    save();
    response.status(204).end();
  });

  app.get("/api/camps/:campId/training-resources/:id/content", requireAuth, asyncRoute(async (request, response) => {
    const resource = db.prepare(`SELECT file_id AS fileId, original_name AS originalName
      FROM training_resources WHERE id = ? AND camp_id = ?`)
      .get(routeId(request, "id"), routeId(request, "campId")) as
      { fileId: string; originalName: string } | undefined;
    if (!resource) {
      response.status(404).json({ error: "Trainingsunterlage nicht gefunden." });
      return;
    }
    try {
      const buffer = await fileStore.read(resource.fileId);
      const download = request.query.download === "1";
      response.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(resource.originalName)}`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store"
      }).send(buffer);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        response.status(404).json({ error: "Die gespeicherte Trainingsdatei wurde nicht gefunden." });
        return;
      }
      throw error;
    }
  }));

  app.delete("/api/camps/:campId/training-resources/:id", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const resource = db.prepare(`SELECT file_id AS fileId FROM training_resources
      WHERE id = ? AND camp_id = ?`).get(routeId(request, "id"), routeId(request, "campId")) as
      { fileId: string } | undefined;
    if (!resource) {
      response.status(404).json({ error: "Trainingsunterlage nicht gefunden." });
      return;
    }
    db.prepare("DELETE FROM training_resources WHERE id = ? AND camp_id = ?")
      .run(routeId(request, "id"), routeId(request, "campId"));
    await fileStore.remove(resource.fileId);
    response.status(204).end();
  }));

  app.get("/api/camps/:campId/gallery", requireAuth, (request, response) => {
    const campId = routeId(request, "campId");
    const camp = db.prepare("SELECT id, title, is_public AS isPublic FROM camps WHERE id = ?")
      .get(campId) as { id: string; title: string; isPublic: number } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const uploadToken = ensureGalleryUploadToken(db, campId);
    const settings = db.prepare(`SELECT is_public AS isPublic, show_on_homepage AS showOnHomepage,
      upload_enabled AS uploadEnabled, access_enabled AS accessEnabled, access_code AS accessCode
      FROM camp_gallery_settings WHERE camp_id = ?`).get(campId) as {
        isPublic: number; showOnHomepage: number; uploadEnabled: number;
        accessEnabled: number; accessCode: string;
      } | undefined;
    if (!settings) throw new Error("Die Galerie-Einstellungen konnten nicht geladen werden.");
    const images = db.prepare(`SELECT id, original_name AS originalName, title,
      mime_type AS mimeType, size_bytes AS sizeBytes, is_public AS isPublic,
      uploaded_at AS uploadedAt,
      '/api/camps/' || camp_id || '/gallery/' || id AS imageUrl
      FROM camp_gallery_images WHERE camp_id = ? ORDER BY uploaded_at DESC, id DESC`).all(campId);
    response.set("Cache-Control", "no-store").json({
      camp,
      images,
      settings: {
        isPublic: Boolean(settings.isPublic),
        showOnHomepage: Boolean(settings.showOnHomepage),
        uploadEnabled: Boolean(settings.uploadEnabled),
        accessEnabled: Boolean(settings.accessEnabled)
      },
      uploadUrl: settings.uploadEnabled ? `/?gallery-upload=${encodeURIComponent(campId)}#${uploadToken}` : null,
      publicGalleryUrl: settings.isPublic && camp.isPublic ? `/?gallery=${encodeURIComponent(campId)}` : null
    });
  });

  app.put("/api/camps/:campId/gallery/settings", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const parsed = gallerySettingsInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Galerie-Einstellungen." });
      return;
    }
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const oldToken = ensureGalleryUploadToken(db, campId);
    const current = db.prepare("SELECT upload_enabled AS uploadEnabled FROM camp_gallery_settings WHERE camp_id = ?")
      .get(campId) as { uploadEnabled: number } | undefined;
    if (!current) throw new Error("Die Galerie-Einstellungen konnten nicht geladen werden.");
    const uploadToken = current.uploadEnabled === Number(parsed.data.uploadEnabled)
      ? oldToken
      : randomBytes(32).toString("hex");
    db.prepare(`UPDATE camp_gallery_settings SET is_public = ?, show_on_homepage = ?,
      upload_enabled = ?, upload_token = ?, access_enabled = ?, access_code = ? WHERE camp_id = ?`)
      .run(Number(parsed.data.isPublic), Number(parsed.data.showOnHomepage), Number(parsed.data.uploadEnabled),
        uploadToken, Number(parsed.data.accessEnabled), parsed.data.accessCode, campId);
    response.json({ settings: parsed.data });
  });

  app.get("/api/camps/:campId/gallery/upload-qr.svg", requireAuth, asyncRoute(async (request, response) => {
    const campId = routeId(request, "campId");
    const setting = db.prepare(`SELECT upload_token AS uploadToken FROM camp_gallery_settings
      WHERE camp_id = ? AND upload_enabled = 1`)
      .get(campId) as { uploadToken: string } | undefined;
    if (!setting) {
      if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
        response.status(404).json({ error: "Camp nicht gefunden." });
        return;
      }
      response.status(409).json({ error: "Der Gast-Upload-Link und QR-Code sind nicht aktiviert." });
      return;
    }
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const uploadUrl = new URL("/", getPublicBaseUrl(options.publicUrl));
    uploadUrl.searchParams.set("gallery-upload", campId);
    uploadUrl.hash = setting.uploadToken;
    const svg = await QRCode.toString(uploadUrl.toString(), {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 2,
      width: 320
    });
    response.set({
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff"
    }).send(svg);
  }));

  app.post("/api/camps/:campId/gallery/upload-link/rotate", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "campId");
    const setting = db.prepare("SELECT upload_enabled AS uploadEnabled FROM camp_gallery_settings WHERE camp_id = ?")
      .get(campId) as { uploadEnabled: number } | undefined;
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (!setting?.uploadEnabled) {
      response.status(409).json({ error: "Aktiviere zuerst den Gast-Upload-Link und QR-Code." });
      return;
    }
    const uploadToken = randomBytes(32).toString("hex");
    db.prepare(`INSERT INTO camp_gallery_settings (camp_id, upload_token) VALUES (?, ?)
      ON CONFLICT(camp_id) DO UPDATE SET upload_token = excluded.upload_token`)
      .run(campId, uploadToken);
    response.json({ uploadUrl: `/?gallery-upload=${encodeURIComponent(campId)}#${uploadToken}` });
  });

  app.post("/api/camps/:campId/gallery", requireAuth, requireCsrf, (request, response, next) => {
    galleryImageUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const campId = routeId(request, "campId");
    if (!request.file) {
      response.status(400).json({ error: "Bitte ein JPEG-, PNG- oder GIF-Bild auswählen." });
      return;
    }
    if (!db.prepare("SELECT id FROM camps WHERE id = ?").get(campId)) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const title = typeof request.body.title === "string" ? request.body.title.trim() : "";
    if (!title || title.length > 120) {
      response.status(400).json({ error: "Bitte einen Bildtitel mit maximal 120 Zeichen angeben." });
      return;
    }
    const fileId = await fileStore.saveImage(request.file.buffer, request.file.mimetype);
    const imageId = randomUUID();
    const originalName = sanitizeUploadName(request.file.originalname, "Camp-Bild");
    try {
      db.prepare(`INSERT INTO camp_gallery_images
        (id, camp_id, file_id, original_name, title, mime_type, size_bytes, is_public)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
        .run(imageId, campId, fileId, originalName, title, request.file.mimetype, request.file.size);
    } catch (error) {
      await fileStore.remove(fileId);
      throw error;
    }
    response.status(201).json({ id: imageId });
  }));

  app.put("/api/camps/:campId/gallery/:imageId", requireAuth, requireCsrf, (request, response) => {
    const parsed = galleryImageInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Galerieangaben." });
      return;
    }
    const result = db.prepare(`UPDATE camp_gallery_images SET title = ?, is_public = ?
      WHERE id = ? AND camp_id = ?`)
      .run(parsed.data.title, Number(parsed.data.isPublic), routeId(request, "imageId"), routeId(request, "campId"));
    if (!result.changes) {
      response.status(404).json({ error: "Galeriebild nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.get("/api/camps/:campId/gallery/:imageId", requireAuth, asyncRoute(async (request, response) => {
    const image = db.prepare(`SELECT file_id AS fileId, original_name AS originalName,
      mime_type AS mimeType FROM camp_gallery_images WHERE id = ? AND camp_id = ?`)
      .get(routeId(request, "imageId"), routeId(request, "campId")) as
      { fileId: string; originalName: string; mimeType: string } | undefined;
    if (!image) {
      response.status(404).json({ error: "Galeriebild nicht gefunden." });
      return;
    }
    const buffer = await fileStore.read(image.fileId);
    response.set({
      "Content-Type": image.mimeType,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(image.originalName)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store"
    }).send(buffer);
  }));

  app.delete("/api/camps/:campId/gallery/:imageId", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const campId = routeId(request, "campId");
    const imageId = routeId(request, "imageId");
    const image = db.prepare(`SELECT file_id AS fileId FROM camp_gallery_images
      WHERE id = ? AND camp_id = ?`).get(imageId, campId) as { fileId: string } | undefined;
    if (!image) {
      response.status(404).json({ error: "Galeriebild nicht gefunden." });
      return;
    }
    db.prepare("DELETE FROM camp_gallery_images WHERE id = ? AND camp_id = ?").run(imageId, campId);
    await fileStore.remove(image.fileId);
    response.status(204).end();
  }));

  app.get("/api/camps/:id/coaches", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    const camp = db.prepare("SELECT id, title, starts_on AS startsOn, ends_on AS endsOn FROM camps WHERE id = ?")
      .get(campId) as { id: string; title: string; startsOn: string; endsOn: string } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }

    const coaches = db.prepare(`
      SELECT p.id, p.first_name AS firstName, p.last_name AS lastName,
        p.phone, p.notes, p.is_coach AS isCoach, p.is_caregiver AS isCaregiver
      FROM participants p
      WHERE p.is_coach = 1 OR p.is_caregiver = 1
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE
    `).all() as {
      id: string; firstName: string; lastName: string; phone: string; notes: string;
      isCoach: number; isCaregiver: number;
    }[];

    const dayRows = db.prepare(`
      SELECT coach_id AS coachId, activity_date AS date
      FROM camp_day_coaches WHERE camp_id = ?
      ORDER BY activity_date, coach_id
    `).all(campId) as { coachId: string; date: string }[];
    const activityRows = db.prepare(`
      SELECT ac.coach_id AS coachId, a.activity_date AS date, a.starts_at AS startsAt,
        a.ends_at AS endsAt, a.title
      FROM schedule_activity_coaches ac
      JOIN schedule_activities a ON a.id = ac.activity_id
      WHERE a.camp_id = ?
      ORDER BY a.activity_date, a.starts_at, a.title
    `).all(campId) as {
      coachId: string; date: string; startsAt: string; endsAt: string; title: string;
    }[];

    response.json({
      camp: { id: camp.id, title: camp.title, startsOn: camp.startsOn, endsOn: camp.endsOn },
      coaches: coaches.map((coach) => {
        const dates = new Map<string, { date: string; activities: typeof activityRows }>();
        for (const row of dayRows) {
          if (row.coachId === coach.id) {
            dates.set(row.date, { date: row.date, activities: [] });
          }
        }
        for (const row of activityRows) {
          if (row.coachId === coach.id) {
            const entry = dates.get(row.date) ?? { date: row.date, activities: [] };
            entry.activities = [...entry.activities, row];
            dates.set(row.date, entry);
          }
        }
        return {
          id: coach.id,
          firstName: coach.firstName,
          lastName: coach.lastName,
          phone: coach.phone,
          description: coach.notes,
          isCoach: coach.isCoach === 1,
          isCaregiver: coach.isCaregiver === 1,
          attendance: [...dates.values()].sort((left, right) => left.date.localeCompare(right.date))
        };
      })
    });
  });

  app.get("/api/camps/:id/schedule", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    const camp = getScheduleCamp(db, campId);
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const from = typeof request.query.from === "string" ? request.query.from : camp.starts_on;
    if (!datePattern.test(from) || !isRealDate(from)) {
      response.status(400).json({ error: "Bitte ein gültiges Startdatum angeben." });
      return;
    }
    const proposedEnd = addDays(from, 6);
    const to = typeof request.query.to === "string" ? request.query.to
      : proposedEnd > camp.ends_on ? camp.ends_on : proposedEnd;
    const rangeError = validateScheduleRange(camp, from, to);
    if (rangeError) {
      response.status(400).json({ error: rangeError });
      return;
    }
    const coaches = db.prepare(`SELECT id, first_name AS firstName, last_name AS lastName
      FROM participants WHERE is_coach = 1 OR is_caregiver = 1
      ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE`).all();
    const activities = db.prepare(`SELECT id, activity_date AS date, title, description, starts_at AS startsAt,
      ends_at AS endsAt, location, category
      FROM schedule_activities WHERE camp_id = ? AND activity_date BETWEEN ? AND ?
      ORDER BY activity_date, starts_at, title`).all(campId, from, to);
    const coachAssignments = db.prepare(`SELECT ac.activity_id AS activityId, p.id AS coachId,
      p.first_name AS firstName, p.last_name AS lastName
      FROM schedule_activity_coaches ac JOIN schedule_activities a ON a.id = ac.activity_id
      JOIN participants p ON p.id = ac.coach_id
      WHERE a.camp_id = ? AND a.activity_date BETWEEN ? AND ?
      ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`).all(campId, from, to) as
      { activityId: string; coachId: string; firstName: string; lastName: string }[];
    const byActivity = new Map<string, { id: string; firstName: string; lastName: string }[]>();
    for (const assignment of coachAssignments) {
      const rows = byActivity.get(assignment.activityId) ?? [];
      rows.push({ id: assignment.coachId, firstName: assignment.firstName, lastName: assignment.lastName });
      byActivity.set(assignment.activityId, rows);
    }
    const attendance = db.prepare(`SELECT activity_date AS date, coach_id AS coachId
      FROM camp_day_coaches WHERE camp_id = ? AND activity_date BETWEEN ? AND ?
      ORDER BY activity_date, coach_id`).all(campId, from, to);
    response.json({
      camp: {
        id: camp.id,
        title: camp.title,
        startsOn: camp.starts_on,
        endsOn: camp.ends_on,
        dailyStart: camp.daily_start,
        dailyEnd: camp.daily_end
      },
      from,
      to,
      coaches,
      activities: (activities as { id: string }[]).map((activity) => ({
        ...activity,
        coaches: byActivity.get(activity.id) ?? []
      })),
      attendance
    });
  });

  app.post("/api/camps/:id/activities", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const parsed = scheduleActivityInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Aktivitätsdaten." });
      return;
    }
    const camp = getScheduleCamp(db, campId);
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const validationError = validateActivityForCamp(camp, parsed.data);
    if (validationError) {
      response.status(400).json({ error: validationError });
      return;
    }
    const coachError = validateCoachIds(db, parsed.data.coachIds);
    if (coachError) {
      response.status(400).json({ error: coachError });
      return;
    }
    const id = randomUUID();
    const save = db.transaction(() => {
      db.prepare(`INSERT INTO schedule_activities
        (id, camp_id, activity_date, title, description, starts_at, ends_at, location, category)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, campId, parsed.data.date, parsed.data.title, parsed.data.description,
          parsed.data.startsAt, parsed.data.endsAt, parsed.data.location, parsed.data.category);
      const insertCoach = db.prepare("INSERT INTO schedule_activity_coaches (activity_id, coach_id) VALUES (?, ?)");
      for (const coachId of parsed.data.coachIds) insertCoach.run(id, coachId);
    });
    save();
    response.status(201).json({ id });
  });

  app.put("/api/camps/:id/activities/:activityId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const activityId = routeId(request, "activityId");
    const parsed = scheduleActivityInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Aktivitätsdaten." });
      return;
    }
    const camp = getScheduleCamp(db, campId);
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const validationError = validateActivityForCamp(camp, parsed.data);
    if (validationError) {
      response.status(400).json({ error: validationError });
      return;
    }
    const coachError = validateCoachIds(db, parsed.data.coachIds);
    if (coachError) {
      response.status(400).json({ error: coachError });
      return;
    }
    const exists = db.prepare("SELECT id FROM schedule_activities WHERE id = ? AND camp_id = ?")
      .get(activityId, campId);
    if (!exists) {
      response.status(404).json({ error: "Aktivität nicht gefunden." });
      return;
    }
    const save = db.transaction(() => {
      db.prepare(`UPDATE schedule_activities SET activity_date = ?, title = ?, description = ?,
        starts_at = ?, ends_at = ?, location = ?, category = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND camp_id = ?`)
        .run(parsed.data.date, parsed.data.title, parsed.data.description, parsed.data.startsAt,
          parsed.data.endsAt, parsed.data.location, parsed.data.category, activityId, campId);
      db.prepare("DELETE FROM schedule_activity_coaches WHERE activity_id = ?").run(activityId);
      const insertCoach = db.prepare("INSERT INTO schedule_activity_coaches (activity_id, coach_id) VALUES (?, ?)");
      for (const coachId of parsed.data.coachIds) insertCoach.run(activityId, coachId);
    });
    save();
    response.status(204).end();
  });

  app.delete("/api/camps/:id/activities/:activityId", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const activityId = routeId(request, "activityId");
    const result = db.prepare("DELETE FROM schedule_activities WHERE id = ? AND camp_id = ?")
      .run(activityId, campId);
    if (result.changes === 0) {
      response.status(404).json({ error: "Aktivität nicht gefunden." });
      return;
    }
    response.status(204).end();
  });

  app.put("/api/camps/:id/attendance/:date", requireAuth, requireCsrf, (request, response) => {
    const campId = routeId(request, "id");
    const activityDate = routeId(request, "date");
    const camp = getScheduleCamp(db, campId);
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (!isRealDate(activityDate) || activityDate < camp.starts_on || activityDate > camp.ends_on) {
      response.status(400).json({ error: "Das Anwesenheitsdatum muss innerhalb des Camp-Zeitraums liegen." });
      return;
    }
    const parsed = z.object({ coachIds: z.array(z.string().uuid()).max(50) })
      .refine((value) => new Set(value.coachIds).size === value.coachIds.length,
        "Trainer dürfen nicht doppelt ausgewählt werden.")
      .safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Trainerauswahl." });
      return;
    }
    const coachError = validateCoachIds(db, parsed.data.coachIds);
    if (coachError) {
      response.status(400).json({ error: coachError });
      return;
    }
    const save = db.transaction(() => {
      db.prepare("DELETE FROM camp_day_coaches WHERE camp_id = ? AND activity_date = ?").run(campId, activityDate);
      const insertCoach = db.prepare("INSERT INTO camp_day_coaches (id, camp_id, activity_date, coach_id) VALUES (?, ?, ?, ?)");
      for (const coachId of parsed.data.coachIds) insertCoach.run(randomUUID(), campId, activityDate, coachId);
    });
    save();
    response.status(204).end();
  });

  app.get("/api/camps/:id/schedule.csv", requireAuth, (request, response) => {
    const campId = routeId(request, "id");
    const camp = getScheduleCamp(db, campId);
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const from = typeof request.query.from === "string" ? request.query.from : camp.starts_on;
    const to = typeof request.query.to === "string" ? request.query.to : camp.ends_on;
    const rangeError = validateScheduleRange(camp, from, to, 366);
    if (rangeError) {
      response.status(400).json({ error: rangeError });
      return;
    }
    const rows = db.prepare(`SELECT a.id AS activity_id, a.activity_date, a.starts_at, a.ends_at, a.title, a.category, a.location,
      a.description, p.first_name, p.last_name
      FROM schedule_activities a
      LEFT JOIN schedule_activity_coaches ac ON ac.activity_id = a.id
      LEFT JOIN participants p ON p.id = ac.coach_id
      WHERE a.camp_id = ? AND a.activity_date BETWEEN ? AND ?
      ORDER BY a.activity_date, a.starts_at, a.title, p.last_name`).all(campId, from, to) as
      { activity_id: string; activity_date: string; starts_at: string; ends_at: string; title: string; category: string;
        location: string; description: string; first_name: string | null; last_name: string | null }[];
    const grouped = new Map<string, {
      activity_date: string; starts_at: string; ends_at: string; title: string; category: string;
      location: string; description: string; coaches: string[];
    }>();
    for (const row of rows) {
      const key = row.activity_id;
      const activity = grouped.get(key) ?? {
        activity_date: row.activity_date,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        title: row.title,
        category: row.category,
        location: row.location,
        description: row.description,
        coaches: []
      };
      if (row.first_name && row.last_name) activity.coaches.push(`${row.first_name} ${row.last_name}`);
      grouped.set(key, activity);
    }
    const csvRows = [
      ["Datum", "Beginn", "Ende", "Titel", "Kategorie", "Ort", "Trainer", "Beschreibung"],
      ...[...grouped.values()].map((row) => [
        row.activity_date, row.starts_at, row.ends_at, row.title, row.category,
        row.location, row.coaches.join(", "), row.description
      ])
    ];
    const csv = `\uFEFF${csvRows.map((row) => row.map(csvCell).join(";")).join("\r\n")}\r\n`;
    response.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="camp-planung-${from}-${to}.csv"`,
      "Cache-Control": "no-store"
    });
    response.send(csv);
  });

  app.put("/api/registrations/:id", requireAuth, requireCsrf, (request, response) => {
    const registrationId = routeId(request, "id");
    const parsed = registrationDetailsInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Anmeldedaten." });
      return;
    }
    const registration = db.prepare(`SELECT id, status, payment_status AS paymentStatus,
      participant_id AS participantId FROM registrations WHERE id = ?`).get(registrationId) as {
        id: string; status: string; paymentStatus: string; participantId: string;
      } | undefined;
    if (!registration) {
      response.status(404).json({ error: "Anmeldung nicht gefunden." });
      return;
    }
    const input = parsed.data;
    const paidAt = input.paidOn ? `${input.paidOn}T12:00:00.000Z` : null;
    db.prepare(`UPDATE registrations SET skill = ?, shirt_size = ?, position = ?, allergies = ?, notes = ?,
      payment_status = ?, paid_at = ? WHERE id = ?`)
      .run(input.skill, input.shirtSize, input.position, input.allergies, input.notes,
        input.paymentStatus, paidAt, registrationId);
    const paymentMailSent = sendPaymentConfirmationMail(db, registrationMailer, registration.participantId, registrationId);
    response.json({ id: registrationId, paymentStatus: input.paymentStatus, paidAt, confirmationSent: paymentMailSent });
  });

  app.patch("/api/registrations/:id/payment", requireAuth, requireCsrf, (request, response) => {
    const registrationId = routeId(request, "id");
    const parsed = z.object({ paid: z.boolean() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte einen gültigen Zahlungsstatus übermitteln." });
      return;
    }
    const registration = db.prepare("SELECT status, payment_status AS paymentStatus, participant_id AS participantId FROM registrations WHERE id = ?")
      .get(registrationId) as { status: string; paymentStatus: string; participantId: string } | undefined;
    if (!registration) {
      response.status(404).json({ error: "Anmeldung nicht gefunden." });
      return;
    }
    if (registration.status !== "registered") {
      response.status(409).json({ error: "Für eine abgemeldete Person kann der Zahlungsstatus nicht geändert werden." });
      return;
    }
    const wasPaid = registration.paymentStatus === "paid";
    const paidAt = parsed.data.paid ? new Date().toISOString() : null;
    db.prepare("UPDATE registrations SET payment_status = ?, paid_at = ? WHERE id = ?")
      .run(parsed.data.paid ? "paid" : "open", paidAt, registrationId);
    const paymentMailSent = parsed.data.paid && !wasPaid
      ? sendPaymentConfirmationMail(db, registrationMailer, registration.participantId, registrationId)
      : false;
    response.json({ id: registrationId, paymentStatus: parsed.data.paid ? "paid" : "open", paidAt, confirmationSent: paymentMailSent });
  });

  app.post("/api/registrations/:id/payment-reminder", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const registrationId = routeId(request, "id");
    const parsed = z.object({ note: z.string().trim().max(500).optional() }).safeParse(request.body ?? {});
    if (!parsed.success) {
      response.status(400).json({ error: "Bitte eine gültige Nachricht übermitteln." });
      return;
    }
    const registration = db.prepare(`SELECT r.id, r.camp_id AS campId,
      COALESCE(NULLIF(trim(rr.guardian_name), ''), p.first_name) AS guardianName,
      COALESCE(NULLIF(trim(rr.guardian_email), ''), p.email) AS guardianEmail,
      p.first_name AS childFirstName, p.last_name AS childLastName,
      r.fee_cents AS feeCents, c.title AS campTitle, c.location AS campLocation,
      c.starts_on AS campStartsOn, c.ends_on AS campEndsOn,
      c.bank_transfer_enabled, c.payment_recipient, c.payment_iban, c.payment_bic,
      c.payment_reference, c.payment_link_label, c.payment_link_url, c.cash_payment
      FROM registrations r JOIN participants p ON p.id = r.participant_id
      JOIN camps c ON c.id = r.camp_id
      LEFT JOIN registration_requests rr ON rr.registration_id = r.id AND rr.status = 'approved'
      WHERE r.id = ? AND r.status = 'registered' AND r.payment_status = 'open'`)
      .get(registrationId) as {
        id: string; campId: string; guardianName: string; guardianEmail: string;
        childFirstName: string; childLastName: string; feeCents: number;
        campTitle: string; campLocation: string; campStartsOn: string; campEndsOn: string;
        bank_transfer_enabled: number; payment_recipient: string; payment_iban: string;
        payment_bic: string; payment_reference: string; payment_link_label: string;
        payment_link_url: string; cash_payment: number;
      } | undefined;
    if (!registration) {
      response.status(404).json({ error: "Offene Anmeldung mit Zahlbarkeit nicht gefunden." });
      return;
    }
    if (!registration.guardianEmail) {
      response.status(409).json({ error: "Für diese Anmeldung ist keine E-Mail-Adresse hinterlegt." });
      return;
    }
    if (!registrationMailer) {
      response.status(503).json({ error: "Der E-Mail-Versand ist nicht konfiguriert." });
      return;
    }
    const paymentDetails: string[] = [];
    if (registration.bank_transfer_enabled) {
      const transfer = ["Überweisung an: " + registration.payment_recipient];
      if (registration.payment_iban) transfer.push(`IBAN: ${registration.payment_iban}`);
      if (registration.payment_bic) transfer.push(`BIC: ${registration.payment_bic}`);
      if (registration.payment_reference) transfer.push(`Verwendungszweck: ${registration.payment_reference}`);
      paymentDetails.push(transfer.join("\n"));
      if (registration.payment_link_url) {
        paymentDetails.push(`${registration.payment_link_label || "Online-Zahlung"}: ${registration.payment_link_url}`);
      }
    }
    if (registration.cash_payment) paymentDetails.push("Barzahlung ist vor Ort möglich.");
    if (!paymentDetails.length) paymentDetails.push("Die Zahlungsdetails folgen separately.");
    const body = [
      `Hallo ${registration.guardianName},`,
      "",
      `eine freundliche Erinnerung: der Teilnahmebeitrag für ${registration.childFirstName} ${registration.childLastName} ist für das Camp noch offen.`,
      "",
      `Camp: ${registration.campTitle}`,
      `Ort: ${registration.campLocation}`,
      `Zeitraum: ${formatGermanDate(registration.campStartsOn)} bis ${formatGermanDate(registration.campEndsOn)}`,
      `Offener Teilnahmebeitrag: ${formatFeeCents(registration.feeCents)}`,
      "",
      "Zahlungsmöglichkeiten:",
      paymentDetails.join("\n\n"),
      parsed.data.note ? `\nPersönliche Nachricht des Camp-Teams:\n${parsed.data.note}` : "",
      "",
      "Bitte überweise den Beitrag zeitnah, damit wir die Planung abschließen können. Bei Fragen melde dich gern beim Camp-Team.",
      "",
      "Dein Camp-Team"
    ].filter(Boolean).join("\n");
    const subject = `Erinnerung: offener Teilnahmebeitrag für ${registration.campTitle}`;
    enqueueEmail(db, {
      kind: "registration-payment-reminder",
      recipient: registration.guardianEmail,
      subject,
      body,
      html: newsletterHtml([
        `<p>Hallo ${escapeEmailHtml(registration.guardianName)},</p>`,
        `<p>eine freundliche Erinnerung: der Teilnahmebeitrag für ${escapeEmailHtml(registration.childFirstName)} ${escapeEmailHtml(registration.childLastName)} ist für das Camp noch offen.</p>`,
        `<p>Camp: ${escapeEmailHtml(registration.campTitle)}<br>Ort: ${escapeEmailHtml(registration.campLocation)}<br>Zeitraum: ${escapeEmailHtml(formatGermanDate(registration.campStartsOn))} bis ${escapeEmailHtml(formatGermanDate(registration.campEndsOn))}<br>Offener Teilnahmebeitrag: ${escapeEmailHtml(formatFeeCents(registration.feeCents))}</p>`,
        `<p>Zahlungsmöglichkeiten:<br>${escapeEmailHtml(paymentDetails.join("\n\n")).replace(/\n/g, "<br>")}</p>`,
        parsed.data.note ? `<p>Persönliche Nachricht des Camp-Teams:<br>${escapeEmailHtml(parsed.data.note)}</p>` : ""
      ].join(""), "", new Map(), false),
    });
    db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
      VALUES (?, (SELECT participant_id FROM registrations WHERE id = ?), 'payment_reminder', ?, ?)`)
      .run(randomUUID(), registrationId, "Zahlungserinnerung per E-Mail in Warteschlange", new Date().toISOString());
    response.status(202).json({ id: registrationId, reminderQueued: true });
  }));

  app.post("/api/registrations/:id/cancel", requireAuth, requireCsrf, (request, response) => {
    const registrationId = routeId(request, "id");
    const registration = db.prepare(`SELECT r.participant_id AS participantId, c.title AS campTitle
      FROM registrations r JOIN camps c ON c.id = r.camp_id
      WHERE r.id = ? AND r.status = 'registered'`).get(registrationId) as
      { participantId: string; campTitle: string } | undefined;
    if (!registration) {
      response.status(404).json({ error: "Aktive Anmeldung nicht gefunden." });
      return;
    }
    const occurredAt = new Date().toISOString();
    const cancelRegistration = db.transaction(() => {
      db.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").run(registrationId);
      db.prepare("INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at) VALUES (?, ?, ?, ?, ?)")
        .run(randomUUID(), registration.participantId, "camp_cancellation",
          `Von Camp „${registration.campTitle}“ abgemeldet`, occurredAt);
    });
    cancelRegistration();
    response.status(204).end();
  });

  app.delete("/api/registrations/:id", requireAuth, requireCsrf, (request, response) => {
    const registrationId = routeId(request, "id");
    const registration = db.prepare(`SELECT r.participant_id AS participantId, r.camp_id AS campId,
      r.status, r.payment_status AS paymentStatus, r.paid_at AS paidAt, c.title AS campTitle
      FROM registrations r JOIN camps c ON c.id = r.camp_id WHERE r.id = ?`)
      .get(registrationId) as {
        participantId: string; campId: string; status: "registered" | "cancelled";
        paymentStatus: "open" | "paid"; paidAt: string | null; campTitle: string;
      } | undefined;
    if (!registration) {
      response.status(404).json({ error: "Camp-Anmeldung nicht gefunden." });
      return;
    }
    if (registration.status !== "cancelled") {
      response.status(409).json({ error: "Nur abgemeldete Camp-Anmeldungen können entfernt werden." });
      return;
    }
    if (registration.paymentStatus === "paid" || registration.paidAt) {
      response.status(409).json({ error: "Diese Anmeldung kann nicht entfernt werden, weil eine bezahlte Camp-Gebühr in der Finanzhistorie erhalten bleiben muss." });
      return;
    }
    const linkedHistory = db.prepare(`SELECT
      EXISTS (SELECT 1 FROM camp_attendance_events WHERE registration_id = ?) AS hasAttendance,
      EXISTS (SELECT 1 FROM group_members WHERE registration_id = ?) AS hasGroups,
      EXISTS (SELECT 1 FROM tournament_team_members WHERE registration_id = ?) AS hasTournament`)
      .get(registrationId, registrationId, registrationId) as {
        hasAttendance: number; hasGroups: number; hasTournament: number;
      };
    if (linkedHistory.hasAttendance || linkedHistory.hasGroups || linkedHistory.hasTournament) {
      const reasons = [
        linkedHistory.hasAttendance ? "Anwesenheitsverlauf" : "",
        linkedHistory.hasGroups ? "gespeicherte Gruppenzugehörigkeit" : "",
        linkedHistory.hasTournament ? "Turnierzugehörigkeit" : ""
      ].filter(Boolean).join(", ");
      response.status(409).json({
        error: `Diese Anmeldung kann nicht entfernt werden, weil ${reasons} daran gebunden ist.`
      });
      return;
    }
    const occurredAt = new Date().toISOString();
    db.transaction(() => {
      db.prepare("DELETE FROM registrations WHERE id = ?").run(registrationId);
      db.prepare("INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at) VALUES (?, ?, ?, ?, ?)")
        .run(randomUUID(), registration.participantId, "camp_cancellation_removed",
          `Abmeldung vom Camp „${registration.campTitle}“ entfernt; Teilnehmerprofil bleibt erhalten`, occurredAt);
    })();
    response.status(204).end();
  });

  app.post("/api/camps", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const parsed = campInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Camp-Angaben." });
      return;
    }
    const input = parsed.data;
    const id = randomUUID();
    db.prepare(`
      INSERT INTO camps (id, title, location, starts_on, ends_on, description, promo_markdown, club, member_fee_cents,
        non_member_fee_cents, daily_start, daily_end, max_participants, is_public, registration_open,
        shirt_available, bank_transfer_enabled, payment_recipient, payment_iban, payment_bic, payment_reference,
        payment_link_label, payment_link_url, cash_payment)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.title, input.location, input.startsOn, input.endsOn, input.description, input.promoMarkdown, input.club,
      Math.round(input.memberFee * 100), Math.round(input.nonMemberFee * 100),
      input.dailyStart, input.dailyEnd, input.maxParticipants, Number(input.isPublic), Number(input.registrationOpen),
      Number(input.shirtAvailable), Number(input.bankTransferEnabled), input.paymentRecipient, input.paymentIban, input.paymentBic,
      input.paymentReference, input.paymentLinkLabel, input.paymentLinkUrl, Number(input.cashPayment));
    response.status(201).json({ camp: getCamp(db, id) });
  }));

  app.put("/api/camps/:id", requireAuth, requireCsrf, (request, response) => {
    const parsed = campInput.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Camp-Angaben." });
      return;
    }
    const input = parsed.data;
    const campId = routeId(request, "id");
    const result = db.prepare(`
      UPDATE camps SET title = ?, location = ?, starts_on = ?, ends_on = ?, description = ?, promo_markdown = ?, club = ?,
        member_fee_cents = ?, non_member_fee_cents = ?, daily_start = ?, daily_end = ?,
        max_participants = ?, is_public = ?, registration_open = ?, shirt_available = ?, bank_transfer_enabled = ?, payment_recipient = ?,
        payment_iban = ?, payment_bic = ?, payment_reference = ?, payment_link_label = ?,
        payment_link_url = ?, cash_payment = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(input.title, input.location, input.startsOn, input.endsOn, input.description, input.promoMarkdown, input.club,
      Math.round(input.memberFee * 100), Math.round(input.nonMemberFee * 100),
      input.dailyStart, input.dailyEnd, input.maxParticipants, Number(input.isPublic), Number(input.registrationOpen),
      Number(input.shirtAvailable), Number(input.bankTransferEnabled), input.paymentRecipient, input.paymentIban, input.paymentBic,
      input.paymentReference, input.paymentLinkLabel, input.paymentLinkUrl, Number(input.cashPayment), campId);
    if (result.changes === 0) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    response.json({ camp: getCamp(db, campId) });
  });

  app.post("/api/camps/:id/logo", requireAuth, requireCsrf, (request, response, next) => {
    logoUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const campId = routeId(request, "id");
    const existing = db.prepare("SELECT logo_file_id FROM camps WHERE id = ?")
      .get(campId) as { logo_file_id: string | null } | undefined;
    if (!existing) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte eine Bilddatei auswählen." });
      return;
    }
    const newFileId = await fileStore.saveImage(request.file.buffer, request.file.mimetype);
    try {
      db.prepare("UPDATE camps SET logo_file_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(newFileId, campId);
    } catch (error) {
      await fileStore.remove(newFileId);
      throw error;
    }
    if (existing.logo_file_id) await fileStore.remove(existing.logo_file_id);
    response.json({ logoUrl: `/api/camps/${campId}/logo` });
  }));

  app.get("/api/camps/:id/logo", requireAuth, asyncRoute(async (request, response) => {
    const campId = routeId(request, "id");
    const camp = db.prepare("SELECT logo_file_id FROM camps WHERE id = ?")
      .get(campId) as { logo_file_id: string | null } | undefined;
    if (!camp?.logo_file_id) {
      response.status(404).json({ error: "Kein Camp-Logo gefunden." });
      return;
    }
    await sendLogo(camp.logo_file_id, fileStore, response);
  }));

  app.post("/api/camps/:id/flyer", requireAuth, requireCsrf, (request, response, next) => {
    campFlyerUpload(request, response, (error) => error ? next(error) : next());
  }, asyncRoute(async (request, response) => {
    const campId = routeId(request, "id");
    const existing = db.prepare(`SELECT flyer_file_id AS fileId FROM camps WHERE id = ?`)
      .get(campId) as { fileId: string | null } | undefined;
    if (!existing) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (!request.file) {
      response.status(400).json({ error: "Bitte einen PDF- oder Bild-Flyer auswählen." });
      return;
    }
    const fileId = await fileStore.saveDocument(request.file.buffer, request.file.mimetype);
    const originalName = sanitizeUploadName(request.file.originalname, "Camp-Flyer");
    try {
      db.prepare(`UPDATE camps SET flyer_file_id = ?, flyer_mime_type = ?, flyer_original_name = ?,
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(fileId, request.file.mimetype, originalName, campId);
    } catch (error) {
      await fileStore.remove(fileId);
      throw error;
    }
    if (existing.fileId) await fileStore.remove(existing.fileId);
    response.json({ flyerUrl: `/api/camps/${campId}/flyer`, flyerName: originalName });
  }));

  app.get("/api/camps/:id/flyer", requireAuth, asyncRoute(async (request, response) => {
    const flyer = db.prepare(`SELECT flyer_file_id AS fileId, flyer_mime_type AS mimeType,
        flyer_original_name AS originalName
      FROM camps WHERE id = ?`)
      .get(routeId(request, "id")) as {
        fileId: string | null; mimeType: string; originalName: string;
      } | undefined;
    if (!flyer?.fileId) {
      response.status(404).json({ error: "Für dieses Camp ist kein Flyer hinterlegt." });
      return;
    }
    await sendCampFlyer(flyer.fileId, flyer.mimeType, flyer.originalName, fileStore, response, "private, no-store");
  }));

  app.delete("/api/camps/:id/flyer", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const campId = routeId(request, "id");
    const flyer = db.prepare("SELECT flyer_file_id AS fileId FROM camps WHERE id = ?")
      .get(campId) as { fileId: string | null } | undefined;
    if (!flyer) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    if (flyer.fileId) {
      db.prepare(`UPDATE camps SET flyer_file_id = NULL, flyer_mime_type = '', flyer_original_name = '',
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(campId);
      await fileStore.remove(flyer.fileId);
    }
    response.status(204).end();
  }));

  app.delete("/api/camps/:id", requireAuth, requireCsrf, asyncRoute(async (request, response) => {
    const campId = routeId(request, "id");
    const camp = db.prepare("SELECT logo_file_id, flyer_file_id AS flyerFileId FROM camps WHERE id = ?")
      .get(campId) as { logo_file_id: string | null; flyerFileId: string | null } | undefined;
    if (!camp) {
      response.status(404).json({ error: "Camp nicht gefunden." });
      return;
    }
    const galleryFiles = db.prepare("SELECT file_id AS fileId FROM camp_gallery_images WHERE camp_id = ?")
      .all(campId) as { fileId: string }[];
    try {
      db.prepare("DELETE FROM camps WHERE id = ?").run(campId);
    } catch (error) {
      if (error instanceof Error && error.message.includes("FOREIGN KEY constraint failed")) {
        response.status(409).json({ error: "Dieses Camp hat abhängige Anmeldungen, Finanzbuchungen oder Planungsdaten und kann nicht gelöscht werden." });
        return;
      }
      throw error;
    }
    if (camp.logo_file_id) await fileStore.remove(camp.logo_file_id);
    if (camp.flyerFileId) await fileStore.remove(camp.flyerFileId);
    for (const image of galleryFiles) await fileStore.remove(image.fileId);
    response.status(204).end();
  }));

  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    if (error instanceof multer.MulterError) {
      response.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400)
        .json({ error: error.code === "LIMIT_FILE_SIZE" ? "Die Datei überschreitet die maximale Uploadgröße." : "Der Upload ist ungültig." });
      return;
    }
    if (error instanceof Error && error.message.startsWith("Erlaubt sind")) {
      response.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof PublicUrlConfigurationError) {
      response.status(503).json({ error: error.message });
      return;
    }
    console.error("Unerwarteter Anwendungsfehler:", error instanceof Error ? error.message : "Unbekannter Fehler");
    response.status(500).json({ error: "Ein interner Fehler ist aufgetreten." });
  };
  app.use(errorHandler);

  return app;
}

function createSqliteSessionStore(db: Database.Database): session.Store {
  return new (class extends session.Store {
    get(sid: string, callback: (error: unknown, session?: session.SessionData | null) => void): void {
      try {
        const row = db.prepare("SELECT sess FROM sessions WHERE sid = ? AND expired_at > ?")
          .get(sid, Date.now()) as { sess: string } | undefined;
        callback(null, row ? JSON.parse(row.sess) as session.SessionData : null);
      } catch (error) {
        callback(error);
      }
    }

    set(sid: string, sess: session.SessionData, callback?: (error?: unknown) => void): void {
      try {
        const expiry = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 60 * 60 * 1000;
        db.prepare("INSERT INTO sessions (sid, sess, expired_at) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired_at = excluded.expired_at")
          .run(sid, JSON.stringify(sess), expiry);
        callback?.(null);
      } catch (error) {
        callback?.(error);
      }
    }

    destroy(sid: string, callback?: (error?: unknown) => void): void {
      try {
        db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
        callback?.(null);
      } catch (error) {
        callback?.(error);
      }
    }

    override touch(sid: string, sess: session.SessionData, callback?: (error?: unknown) => void): void {
      this.set(sid, sess, callback);
    }
  })();
}

function listCamps(db: Database.Database) {
  return (db.prepare("SELECT * FROM camps ORDER BY starts_on, title").all() as CampRecord[]).map(toCampDto);
}

function getCamp(db: Database.Database, id: string) {
  const camp = db.prepare("SELECT * FROM camps WHERE id = ?").get(id) as CampRecord | undefined;
  return camp ? toCampDto(camp) : undefined;
}

function campHasCapacity(db: Database.Database, campId: string, maximum: number | null): boolean {
  if (maximum === null) return true;
  const { count } = db.prepare(`SELECT COUNT(*) AS count FROM registrations
    WHERE camp_id = ? AND status = 'registered'`).get(campId) as { count: number };
  return count < maximum;
}

interface ScheduleCamp {
  id: string;
  title: string;
  starts_on: string;
  ends_on: string;
  daily_start: string;
  daily_end: string;
}

function getScheduleCamp(db: Database.Database, id: string): ScheduleCamp | undefined {
  return db.prepare(`SELECT id, title, starts_on, ends_on, daily_start, daily_end
    FROM camps WHERE id = ?`).get(id) as ScheduleCamp | undefined;
}

function validateScheduleRange(camp: ScheduleCamp, from: string, to: string, maximumDays = 7): string | null {
  if (!datePattern.test(from) || !datePattern.test(to) || !isRealDate(from) || !isRealDate(to)) {
    return "Bitte einen gültigen Datumsbereich angeben.";
  }
  if (from < camp.starts_on || to > camp.ends_on || to < from) {
    return "Der Zeitraum muss innerhalb des Camp-Zeitraums liegen.";
  }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > maximumDays) {
    return `Der Zeitraum darf höchstens ${maximumDays} Tage umfassen.`;
  }
  return null;
}

function validateActivityForCamp(camp: ScheduleCamp, activity: z.infer<typeof scheduleActivityInput>): string | null {
  if (activity.date < camp.starts_on || activity.date > camp.ends_on) {
    return "Das Aktivitätsdatum muss innerhalb des Camp-Zeitraums liegen.";
  }
  if (activity.startsAt < camp.daily_start || activity.endsAt > camp.daily_end) {
    return `Aktivitäten müssen innerhalb der Camp-Tageszeiten ${camp.daily_start}–${camp.daily_end} liegen.`;
  }
  return null;
}

function validateCoachIds(db: Database.Database, coachIds: string[]): string | null {
  if (coachIds.length === 0) return null;
  const placeholders = coachIds.map(() => "?").join(", ");
  const count = (db.prepare(`SELECT COUNT(*) AS count FROM participants
    WHERE (is_coach = 1 OR is_caregiver = 1) AND id IN (${placeholders})`).get(...coachIds) as { count: number }).count;
  return count === coachIds.length ? null : "Alle zugewiesenen Personen müssen als Trainer/in oder Betreuer/in markiert sein.";
}

function ensureGalleryUploadToken(db: Database.Database, campId: string): string {
  db.prepare(`INSERT OR IGNORE INTO camp_gallery_settings (camp_id, upload_token) VALUES (?, ?)`)
    .run(campId, randomBytes(32).toString("hex"));
  const setting = db.prepare("SELECT upload_token AS uploadToken FROM camp_gallery_settings WHERE camp_id = ?")
    .get(campId) as { uploadToken: string } | undefined;
  if (!setting) throw new Error("Der Camp-Upload-Link konnte nicht angelegt werden.");
  return setting.uploadToken;
}

function tokensMatch(provided: string, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(provided) || !/^[0-9a-f]{64}$/i.test(expected)) return false;
  return timingSafeEqual(Buffer.from(provided.toLowerCase(), "hex"), Buffer.from(expected.toLowerCase(), "hex"));
}

function sanitizeUploadName(value: string, fallback: string): string {
  const safe = value.replace(/\\/g, "/").split("/").pop()!
    .replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180);
  return safe || fallback;
}

function validateGroupEventDate(camp: ScheduleCamp, eventDate: string): string | null {
  if (!isRealDate(eventDate) || eventDate < camp.starts_on || eventDate > camp.ends_on) {
    return "Das Gruppierungsdatum muss innerhalb des Camp-Zeitraums liegen.";
  }
  return null;
}

function badgeLevel(age: number, score: number): "Gold" | "Silber" | "Bronze" | "Teilgenommen" {
  const thresholds = age <= 13 ? badgeThresholdsByAge.child
    : age <= 16 ? badgeThresholdsByAge.youth : badgeThresholdsByAge.adult;
  if (score >= thresholds[0]) return "Gold";
  if (score >= thresholds[1]) return "Silber";
  if (score >= thresholds[2]) return "Bronze";
  return "Teilgenommen";
}

class RegistrationDecisionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

class PublicUrlConfigurationError extends Error {}

function sameRegistrationIdentity(
  participant: { firstName: string; lastName: string; birthDate: string },
  registrationRequest: { child_first_name: string; child_last_name: string; child_birth_date: string }
): boolean {
  const normalizeName = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase("de-DE");
  return normalizeName(participant.firstName) === normalizeName(registrationRequest.child_first_name) &&
    normalizeName(participant.lastName) === normalizeName(registrationRequest.child_last_name) &&
    participant.birthDate === registrationRequest.child_birth_date;
}

function registrationReceiptEmail(
  input: z.infer<typeof publicRegistrationRequestInput>,
  camp: { title: string; location: string; startsOn: string; endsOn: string },
  hasLogo: boolean,
  template: RegistrationEmailTemplate
): Omit<RegistrationEmail, "to" | "attachments"> {
  const values = {
    guardianName: input.guardianName,
    childName: `${input.childFirstName} ${input.childLastName}`,
    campTitle: camp.title,
    campLocation: camp.location,
    campStartsOn: formatGermanDate(camp.startsOn),
    campEndsOn: formatGermanDate(camp.endsOn)
  };
  return registrationTemplateMessage(template, hasLogo, values);
}

function registrationWaitlistEmail(
  input: z.infer<typeof publicRegistrationRequestInput>,
  camp: { title: string; location: string; startsOn: string; endsOn: string },
  hasLogo: boolean,
  template: RegistrationEmailTemplate
): Omit<RegistrationEmail, "to" | "attachments"> {
  const values = {
    guardianName: input.guardianName,
    childName: `${input.childFirstName} ${input.childLastName}`,
    campTitle: camp.title,
    campLocation: camp.location,
    campStartsOn: formatGermanDate(camp.startsOn),
    campEndsOn: formatGermanDate(camp.endsOn)
  };
  return registrationTemplateMessage(template, hasLogo, values);
}

function registrationPaymentEmail(
  registration: {
    camp_title: string; camp_location: string; camp_starts_on: string; camp_ends_on: string;
    child_first_name: string; child_last_name: string; guardian_name: string;
    fee_cents: number; shirt_size: string; shirt_available: number; position: string;
    preferred_foot: string; favorite_club: string; home_club: string; team: string;
    is_member: number; allergies: string; food_notes: string; notes: string;
  },
  hasLogo: boolean,
  template: RegistrationEmailTemplate
): Omit<RegistrationEmail, "to" | "attachments"> {
  const valueOrDash = (value: string) => value || "Keine Angabe";
  const fee = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" })
    .format(registration.fee_cents / 100);
  const personalDetails: [string, string][] = [
    ["Kind", `${registration.child_first_name} ${registration.child_last_name}`],
    ["Sorgeberechtigte/r", registration.guardian_name],
    ...(registration.shirt_available ? [["Trikotgröße", valueOrDash(registration.shirt_size)] as [string, string]] : []),
    ["Lieblingsposition", valueOrDash(registration.position)],
    ["Lieblingsfuß", valueOrDash(registration.preferred_foot)],
    ["Lieblingsverein", valueOrDash(registration.favorite_club)],
    ["Heimatverein", valueOrDash(registration.home_club)],
    ["Mannschaft", valueOrDash(registration.team)],
    ["Vereinsmitglied", registration.is_member === 1 ? "Ja" : "Nein"],
    ["Allergien", valueOrDash(registration.allergies)],
    ["Essenshinweise", valueOrDash(registration.food_notes)],
    ["Weitere Hinweise", valueOrDash(registration.notes)]
  ];
  const values = {
    guardianName: registration.guardian_name,
    childName: `${registration.child_first_name} ${registration.child_last_name}`,
    campTitle: registration.camp_title,
    campLocation: registration.camp_location,
    campStartsOn: formatGermanDate(registration.camp_starts_on),
    campEndsOn: formatGermanDate(registration.camp_ends_on),
    fee,
    registrationDetails: personalDetails.map(([label, value]) => `${label}: ${value}`).join("\n")
  };
  return registrationTemplateMessage(template, hasLogo, values);
}

function sendPaymentConfirmationMail(
  db: Database.Database,
  mailer: RegistrationMailer | undefined,
  participantId: string,
  registrationId: string
): boolean {
  if (!mailer) return false;
  const registration = db.prepare(`SELECT r.id, r.camp_id AS campId, r.participant_id AS participantId,
    r.fee_cents AS feeCents, r.shirt_size AS shirtSize, r.position,
    r.is_member_at_registration AS isMember, r.allergies, r.notes,
    p.first_name AS childFirstName, p.last_name AS childLastName,
    COALESCE(NULLIF(trim(rr.guardian_name), ''), p.first_name) AS guardianName,
    COALESCE(NULLIF(trim(rr.guardian_email), ''), p.email) AS guardianEmail,
    p.phone AS guardianPhone,
    c.title AS campTitle, c.location AS campLocation, c.starts_on AS campStartsOn, c.ends_on AS campEndsOn,
    c.shirt_available AS shirtAvailable, c.logo_file_id AS campLogoFileId,
    c.bank_transfer_enabled, c.payment_recipient, c.payment_iban, c.payment_bic, c.payment_reference,
    c.payment_link_label, c.payment_link_url, c.cash_payment
    FROM registrations r JOIN participants p ON p.id = r.participant_id
    JOIN camps c ON c.id = r.camp_id
    LEFT JOIN registration_requests rr ON rr.registration_id = r.id AND rr.status = 'approved'
    WHERE r.id = ?`)
    .get(registrationId) as {
      id: string; campId: string; participantId: string; feeCents: number; shirtSize: string;
      position: string; isMember: number; allergies: string; notes: string;
      childFirstName: string; childLastName: string; guardianName: string; guardianEmail: string;
      guardianPhone: string; campTitle: string; campLocation: string; campStartsOn: string; campEndsOn: string;
      shirtAvailable: number; campLogoFileId: string | null;
      bank_transfer_enabled: number; payment_recipient: string; payment_iban: string;
      payment_bic: string; payment_reference: string; payment_link_label: string;
      payment_link_url: string; cash_payment: number;
    } | undefined;
  if (!registration?.guardianEmail) return false;
  const email = registrationPaymentEmail({
    camp_title: registration.campTitle,
    camp_location: registration.campLocation,
    camp_starts_on: registration.campStartsOn,
    camp_ends_on: registration.campEndsOn,
    child_first_name: registration.childFirstName,
    child_last_name: registration.childLastName,
    guardian_name: registration.guardianName,
    fee_cents: registration.feeCents,
    shirt_size: registration.shirtSize,
    shirt_available: registration.shirtAvailable,
    position: registration.position,
    preferred_foot: "",
    favorite_club: "",
    home_club: "",
    team: "",
    is_member: registration.isMember,
    allergies: registration.allergies,
    food_notes: "",
    notes: registration.notes
  }, Boolean(registration.campLogoFileId), getRegistrationEmailTemplate(db, "payment"));
  enqueueEmail(db, {
    kind: "registration-payment",
    recipient: registration.guardianEmail,
    subject: email.subject,
    body: email.text,
    html: email.html
  });
  const occurredAt = new Date().toISOString();
  db.prepare(`INSERT INTO participant_logs (id, participant_id, event, detail, occurred_at)
    VALUES (?, ?, 'payment_received', ?, ?)`)
    .run(randomUUID(), participantId, "Zahlungseingang bestätigt & Bestätigungs-E-Mail in Warteschlange", occurredAt);
  return true;
}

function registrationWaitlistPromotedEmail(
  registration: {
    camp_title: string; camp_location: string; camp_starts_on: string; camp_ends_on: string;
    child_first_name: string; child_last_name: string; guardian_name: string;
    fee_cents: number; bank_transfer_enabled: number; payment_recipient: string;
    payment_iban: string; payment_bic: string; payment_reference: string;
    payment_link_label: string; payment_link_url: string; cash_payment: number;
  },
  hasLogo: boolean,
  template: RegistrationEmailTemplate
): Omit<RegistrationEmail, "to" | "attachments"> {
  const fee = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" })
    .format(registration.fee_cents / 100);
  const paymentMethods: string[] = [];
  if (registration.bank_transfer_enabled) {
    paymentMethods.push(
      `Überweisung:\nEmpfänger: ${registration.payment_recipient}\nIBAN: ${registration.payment_iban}\n` +
      `BIC: ${registration.payment_bic}\nVerwendungszweck: ${registration.payment_reference}`
    );
  }
  if (registration.payment_link_url) {
    paymentMethods.push(`${registration.payment_link_label}: ${registration.payment_link_url}`);
  }
  if (registration.cash_payment) {
    paymentMethods.push("Barzahlung am ersten Camptag möglich.");
  }
  const values = {
    guardianName: registration.guardian_name,
    childName: `${registration.child_first_name} ${registration.child_last_name}`,
    campTitle: registration.camp_title,
    campLocation: registration.camp_location,
    campStartsOn: formatGermanDate(registration.camp_starts_on),
    campEndsOn: formatGermanDate(registration.camp_ends_on),
    fee,
    paymentDetails: paymentMethods.length ? paymentMethods.join("\n\n") : "Keine Zahlungsinformationen hinterlegt."
  };
  return registrationTemplateMessage(template, hasLogo, values);
}

interface RegistrationRequestEmailData {
  camp_title: string;
  camp_location: string;
  camp_starts_on: string;
  camp_ends_on: string;
  child_first_name: string;
  child_last_name: string;
  child_birth_date: string;
  guardian_name: string;
  guardian_email: string;
  guardian_phone: string;
  address: string;
  emergency_phone: string;
  shirt_size: string;
  shirt_available: number;
  position: string;
  preferred_foot: string;
  favorite_club: string;
  is_member: number;
  allergies: string;
  food_notes: string;
  notes: string;
  camp_logo_file_id: string | null;
  bank_transfer_enabled: number;
  payment_recipient: string;
  payment_iban: string;
  payment_bic: string;
  payment_reference: string;
  payment_link_label: string;
  payment_link_url: string;
  cash_payment: number;
}

interface CampMailLogo {
  content: Buffer;
  contentType: string;
  filename: string;
}

async function readMailLogo(fileId: string, store: LocalFileStore): Promise<CampMailLogo> {
  try {
    const content = await store.read(fileId);
    const extension = path.extname(fileId).toLowerCase();
    const contentType = extension === ".jpg" ? "image/jpeg"
      : extension === ".png" ? "image/png"
        : extension === ".gif" ? "image/gif" : "";
    if (!contentType) throw new Error("Das Camp-Logo hat ein nicht unterstütztes Bildformat.");
    return { content, contentType, filename: `camp-logo${extension}` };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("Die gespeicherte Camp-Logo-Datei wurde nicht gefunden.");
    }
    throw error;
  }
}

function registrationApprovalEmail(
  registrationRequest: RegistrationRequestEmailData & { fee_cents: number },
  hasLogo: boolean,
  template: RegistrationEmailTemplate
): Omit<RegistrationEmail, "to" | "attachments"> {
  const valueOrDash = (value: string) => value || "Keine Angabe";
  const fee = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" })
    .format(registrationRequest.fee_cents / 100);
  const personalDetails: [string, string][] = [
    ["Kind", `${registrationRequest.child_first_name} ${registrationRequest.child_last_name}`],
    ["Geburtsdatum", formatGermanDate(registrationRequest.child_birth_date)],
    ["Sorgeberechtigte/r", registrationRequest.guardian_name],
    ["E-Mail", registrationRequest.guardian_email],
    ["Telefon", valueOrDash(registrationRequest.guardian_phone)],
    ["Adresse", valueOrDash(registrationRequest.address)],
    ["Notfalltelefon", valueOrDash(registrationRequest.emergency_phone)],
    ...(registrationRequest.shirt_available
      ? [["Trikotgröße", valueOrDash(registrationRequest.shirt_size)] as [string, string]]
      : []),
    ["Lieblingsposition", valueOrDash(registrationRequest.position)],
    ["Lieblingsfuß", valueOrDash(registrationRequest.preferred_foot)],
    ["Lieblingsverein", valueOrDash(registrationRequest.favorite_club)],
    ["Vereinsmitglied", registrationRequest.is_member === 1 ? "Ja" : "Nein"],
    ["Allergien", valueOrDash(registrationRequest.allergies)],
    ["Essenshinweise", valueOrDash(registrationRequest.food_notes)],
    ["Weitere Hinweise", valueOrDash(registrationRequest.notes)]
  ];
  const paymentMethods: string[] = [];
  if (registrationRequest.bank_transfer_enabled) {
    paymentMethods.push(
      `Überweisung:\nEmpfänger: ${registrationRequest.payment_recipient}\nIBAN: ${registrationRequest.payment_iban}\n` +
      `BIC: ${registrationRequest.payment_bic}\nVerwendungszweck: ${registrationRequest.payment_reference}`
    );
  }
  if (registrationRequest.payment_link_url) {
    paymentMethods.push(`${registrationRequest.payment_link_label}: ${registrationRequest.payment_link_url}`);
  }
  if (registrationRequest.cash_payment) {
    paymentMethods.push("Barzahlung am ersten Camptag möglich.");
  }
  const values = {
    guardianName: registrationRequest.guardian_name,
    childName: `${registrationRequest.child_first_name} ${registrationRequest.child_last_name}`,
    campTitle: registrationRequest.camp_title,
    campLocation: registrationRequest.camp_location,
    campStartsOn: formatGermanDate(registrationRequest.camp_starts_on),
    campEndsOn: formatGermanDate(registrationRequest.camp_ends_on),
    fee,
    paymentDetails: paymentMethods.length ? paymentMethods.join("\n\n") : "Keine Zahlungsinformationen hinterlegt.",
    registrationDetails: personalDetails.map(([label, value]) => `${label}: ${value}`).join("\n")
  };
  return registrationTemplateMessage(template, hasLogo, values);
}

function registrationRejectionEmail(
  registrationRequest: RegistrationRequestEmailData,
  hasLogo: boolean,
  template: RegistrationEmailTemplate
): Omit<RegistrationEmail, "to" | "attachments"> {
  const values = {
    guardianName: registrationRequest.guardian_name,
    childName: `${registrationRequest.child_first_name} ${registrationRequest.child_last_name}`,
    campTitle: registrationRequest.camp_title,
    campLocation: registrationRequest.camp_location,
    campStartsOn: formatGermanDate(registrationRequest.camp_starts_on),
    campEndsOn: formatGermanDate(registrationRequest.camp_ends_on)
  };
  return registrationTemplateMessage(template, hasLogo, values);
}

function registrationTemplateMessage(
  template: RegistrationEmailTemplate,
  hasLogo: boolean,
  values: Record<string, string>
): Omit<RegistrationEmail, "to" | "attachments"> {
  const literalValues = Object.entries(values).map(([key, value]) => ({
    key,
    marker: `TEAMCAMPLITERAL${randomUUID().replace(/-/g, "")}END`,
    value
  }));
  const rendered = renderEmailTemplate(template, Object.fromEntries(
    literalValues.map(({ key, marker }) => [key, marker])
  ));
  const renderedSubject = renderEmailTemplate(template, values).subject;
  const logo = hasLogo
    ? '<img src="cid:camp-logo" alt="Camp-Logo" style="max-width:110px;max-height:80px;object-fit:contain;margin-bottom:16px">'
    : "";
  const paragraphs = renderTemplateLiterals(
    renderNewsletterMarkdown(rendered.body, () => undefined),
    literalValues,
    true
  );
  const text = renderTemplateLiterals(rendered.body, literalValues, false);
  return {
    subject: renderedSubject,
    text,
    html: `<!doctype html><html lang="de"><body style="margin:0;padding:24px;background:#E6F4EA;font-family:Arial,sans-serif;color:#12301F">` +
      `<table role="presentation" style="width:100%;max-width:640px;margin:auto;background:#fff;border:1px solid #d4e4d8;border-radius:12px;border-collapse:separate">` +
      `<tr><td style="padding:28px">${logo}<h1 style="margin:0 0 16px;color:#1F8A4C;font-size:24px">${escapeEmailHtml(renderedSubject)}</h1>` +
      `${paragraphs}<p style="margin-top:24px">Viele Grüße<br><strong>Dein TeamCamp-Team</strong></p>` +
      `<p style="font-size:11px;color:#66736b">TeamCamp</p></td></tr></table></body></html>`
  };
}

function renderTemplateLiterals(
  rendered: string,
  literalValues: { marker: string; value: string }[],
  html: boolean
): string {
  return literalValues.reduce((text, { marker, value }) => {
    const literal = html
      ? escapeEmailHtml(value).replace(/\r\n?|\n/g, "<br>")
      : value;
    return text.split(marker).join(literal);
  }, rendered);
}

function withTeamCampBranding(mailer: RegistrationMailer): RegistrationMailer {
  const logoContent = readFileSync(path.resolve(__dirname, "../public/TeamCamp_logo.png"));
  const logo = `<div style="text-align:center;margin:0 auto 20px"><img src="cid:teamcamp-logo" alt="TeamCamp" ` +
    `width="220" style="display:block;width:220px;max-width:100%;height:auto;margin:0 auto"></div>`;
  return {
    verify: () => mailer.verify(),
    async send(message) {
      const sourceHtml = message.html ??
        `<!doctype html><html lang="de"><body><pre style="font:inherit;white-space:pre-wrap">${escapeEmailHtml(message.text)}</pre></body></html>`;
      const html = /<body\b[^>]*>/i.test(sourceHtml)
        ? sourceHtml.replace(/(<body\b[^>]*>)/i, `$1${logo}`)
        : `<!doctype html><html lang="de"><body>${logo}${sourceHtml}</body></html>`;
      await mailer.send({
        ...message,
        html,
        attachments: [
          ...(message.attachments ?? []),
          { filename: "TeamCamp_logo.png", content: logoContent, contentType: "image/png", cid: "teamcamp-logo" }
        ]
      });
    }
  };
}

function escapeEmailHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]!);
}

function formatFeeCents(cents: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(cents / 100);
}

function registrationEmailType(value: string | string[] | undefined): RegistrationEmailType | undefined {
  return value === "receipt" || value === "approved" || value === "rejected" ||
    value === "payment" || value === "waitlist" || value === "waitlistPromoted" ? value : undefined;
}

function getRegistrationEmailTemplate(db: Database.Database, type: RegistrationEmailType): RegistrationEmailTemplate {
  const saved = db.prepare(`SELECT subject, body FROM registration_email_templates WHERE email_type = ?`)
    .get(type) as RegistrationEmailTemplate | undefined;
  return saved ?? defaultRegistrationEmailTemplates[type];
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function constantTimeStringMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function newsletterUnsubscribeSignature(secret: string, subscriberId: string): string {
  return createHmac("sha256", secret).update(subscriberId).digest("hex");
}

function getCampaignAudience(
  db: Database.Database,
  audience: { audience: "all" | "camp" | "paid" | "unpaid" | "newsletter"; campId?: string }
): { recipients: { id?: string; email: string }[]; missingEmailCount: number } {
  if (audience.audience === "newsletter") {
    const recipients = db.prepare(`SELECT id, email FROM newsletter_subscribers
      WHERE status = 'confirmed' ORDER BY email COLLATE NOCASE`).all() as { id: string; email: string }[];
    return { recipients, missingEmailCount: 0 };
  }
  const filters = ["r.status = 'registered'"];
  const parameters: string[] = [];
  if (audience.campId) {
    filters.push("r.camp_id = ?");
    parameters.push(audience.campId);
  }
  if (audience.audience === "paid") filters.push("r.payment_status = 'paid'");
  if (audience.audience === "unpaid") filters.push("r.payment_status = 'open'");
  const where = filters.join(" AND ");
  const emailExpression = "lower(trim(COALESCE(NULLIF(trim(rr.guardian_email), ''), NULLIF(trim(p.email), ''))))";
  const recipients = db.prepare(`SELECT DISTINCT ${emailExpression} AS email
    FROM registrations r
    JOIN participants p ON p.id = r.participant_id
    LEFT JOIN registration_requests rr ON rr.registration_id = r.id AND rr.status = 'approved'
    WHERE ${where} AND ${emailExpression} IS NOT NULL AND ${emailExpression} <> ''
    ORDER BY email COLLATE NOCASE`).all(...parameters) as { email: string }[];
  const missingEmail = db.prepare(`SELECT COUNT(DISTINCT r.id) AS count
    FROM registrations r
    JOIN participants p ON p.id = r.participant_id
    LEFT JOIN registration_requests rr ON rr.registration_id = r.id AND rr.status = 'approved'
    WHERE ${where} AND ${emailExpression} IS NULL`)
    .get(...parameters) as { count: number };
  return { recipients, missingEmailCount: missingEmail.count };
}

function newsletterUnsubscribeUrl(baseUrl: string, secret: string, subscriberId: string): string {
  const query = new URLSearchParams({
    id: subscriberId,
    token: newsletterUnsubscribeSignature(secret, subscriberId)
  });
  return `${baseUrl}/api/public/newsletter/unsubscribe?${query.toString()}`;
}

export function getPublicBaseUrl(configuredUrl?: string): string {
  const candidate = configuredUrl?.trim();
  if (!candidate) {
    throw new PublicUrlConfigurationError("CAMPS_PUBLIC_URL muss für öffentliche Links konfiguriert werden.");
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new PublicUrlConfigurationError("CAMPS_PUBLIC_URL muss eine gültige öffentliche HTTP(S)-Adresse sein.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin === "null") {
    throw new PublicUrlConfigurationError("CAMPS_PUBLIC_URL muss eine gültige öffentliche HTTP(S)-Adresse sein.");
  }
  return url.origin;
}

function newsletterHtml(body: string, unsubscribeUrl: string, images: Map<string, string>, includeNewsletterFooter: boolean): string {
  const paragraphs = renderNewsletterMarkdown(body, (id) => {
    const cid = images.get(id);
    return cid ? `cid:${cid}` : undefined;
  });
  const footer = includeNewsletterFooter
    ? `<hr style="border:0;border-top:1px solid #d4e4d8;margin:24px 0">` +
      `<p style="font-size:12px;color:#66736b">Du erhältst diese Nachricht, weil du den Newsletter abonniert hast. ` +
      `<a href="${escapeEmailHtml(unsubscribeUrl)}">Newsletter abbestellen</a>.</p>`
    : `<p style="font-size:12px;color:#66736b">Diese Nachricht enthält organisatorische Informationen zu einem Fußball-Camp.</p>`;
  return `<!doctype html><html lang="de"><body style="margin:0;padding:24px;background:#E6F4EA;font-family:Arial,sans-serif;color:#12301F">` +
    `<table role="presentation" style="width:100%;max-width:640px;margin:auto;background:#fff;border:1px solid #d4e4d8;border-radius:12px;border-collapse:separate">` +
    `<tr><td style="padding:28px">${paragraphs}<p style="margin-top:24px">Viele Grüße<br><strong>Dein TeamCamp-Team</strong></p>` +
    `${footer}</td></tr></table></body></html>`;
}

function newsletterPlainText(body: string): string {
  return renderNewsletterPlainText(body);
}

function newsletterActionPage(message: string, action: string, hiddenFields: string): string {
  const form = action ? `<form method="post" action="${escapeEmailHtml(action)}">${hiddenFields}` +
    `<button type="submit">Bestätigen</button></form>` : "";
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>TeamCamp</title></head><body style="font-family:Arial,sans-serif;max-width:640px;margin:3rem auto;padding:1rem;color:#12301F">` +
    `<h1>TeamCamp</h1><p>${escapeEmailHtml(message)}</p>${form}</body></html>`;
}

function enqueueRegistrationEmail(
  db: Database.Database,
  requestId: string,
  emailType: RegistrationEmailType,
  recipient: string,
  email: Omit<RegistrationEmail, "to" | "attachments">,
  createdAt: string,
  logo?: CampMailLogo
): void {
  db.prepare(`INSERT INTO registration_email_outbox
    (id, request_id, email_type, recipient, subject, body, html_body,
     inline_logo, inline_logo_content_type, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), requestId, emailType, recipient, email.subject, email.text, email.html ?? "",
      logo?.content ?? null, logo?.contentType ?? null, createdAt, createdAt);
  enqueueEmail(db, {
    kind: `registration-${emailType}`,
    recipient,
    subject: email.subject,
    body: email.text,
    html: email.html,
    inlineLogo: logo?.content,
    inlineLogoContentType: logo?.contentType
  });
}

async function deliverRegistrationEmail(
  db: Database.Database,
  mailer: RegistrationMailer | undefined,
  requestId: string,
  emailType: RegistrationEmailType
): Promise<boolean> {
  const email = db.prepare(`SELECT id, recipient, subject, body, html_body,
      inline_logo, inline_logo_content_type, status,
      julianday('now') - julianday(updated_at) > (5.0 / 1440.0) AS stale
    FROM registration_email_outbox
    WHERE request_id = ? AND email_type = ? ORDER BY created_at DESC LIMIT 1`)
    .get(requestId, emailType) as {
      id: string; recipient: string; subject: string; body: string;
      html_body: string; inline_logo: Buffer | null; inline_logo_content_type: string | null;
      status: "queued" | "processing" | "sent" | "failed"; stale: number;
    } | undefined;
  if (!email) return false;
  if (email.status === "sent") return true;
  if (email.status === "processing" && !email.stale) return false;
  if (!mailer) {
    db.prepare(`UPDATE registration_email_outbox SET status = 'failed',
      last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run("SMTP ist nicht konfiguriert.", email.id);
    return false;
  }
  const claimed = db.prepare(`UPDATE registration_email_outbox SET status = 'processing',
    attempts = attempts + 1, last_error = '', updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND (status IN ('queued', 'failed') OR
      (status = 'processing' AND julianday('now') - julianday(updated_at) > (5.0 / 1440.0)))`)
    .run(email.id);
  if (!claimed.changes) return false;
  try {
    await mailer.send({
      to: email.recipient,
      subject: email.subject,
      text: email.body,
      ...(email.html_body ? { html: email.html_body } : {}),
      ...(email.inline_logo && email.inline_logo_content_type ? {
        attachments: [{
          filename: "camp-logo",
          content: email.inline_logo,
          contentType: email.inline_logo_content_type,
          cid: "camp-logo"
        }]
      } : {})
    });
    db.prepare(`UPDATE registration_email_outbox SET status = 'sent', sent_at = CURRENT_TIMESTAMP,
      last_error = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(email.id);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 500) : "Unbekannter SMTP-Fehler.";
    db.prepare(`UPDATE registration_email_outbox SET status = 'failed',
      last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(detail, email.id);
    return false;
  }
}

function parseBadgeEventStations(stationsJson: string): BadgeStation[] {
  const parsed = z.array(z.object({
    name: z.string().min(1),
    maxScore: z.number().int().min(1).max(10000)
  })).min(1).max(10).safeParse(JSON.parse(stationsJson));
  if (!parsed.success) throw new Error("Die gespeicherten Prüfungsstationen sind ungültig.");
  return parsed.data;
}

function parseBadgeScores(scoresJson: string, legacyScores: number[]): number[] {
  const parsed = z.array(z.number().int().min(0).max(10000)).max(10).safeParse(JSON.parse(scoresJson));
  if (!parsed.success) throw new Error("Die gespeicherten Stationspunkte sind ungültig.");
  return parsed.data.length ? parsed.data : legacyScores;
}

function validateBadgeScores(scores: number[], stations: BadgeStation[]): string | null {
  if (scores.length !== stations.length) return "Bitte für jede Prüfungsstation genau einen Punktwert angeben.";
  if (scores.some((score, index) => score > stations[index].maxScore)) {
    return "Ein Punktwert überschreitet die für diese Station festgelegte Obergrenze.";
  }
  return null;
}

function dfbScoreColumns(scores: number[]): number[] {
  return [scores[0] ?? 0, scores[1] ?? 0, scores[2] ?? 0, scores[3] ?? 0, scores[4] ?? 0];
}

function listActiveGroupCandidates(db: Database.Database, campId: string, eventDate: string, includeAbsent = false) {
  return db.prepare(`SELECT r.id AS registrationId, p.id AS participantId,
    p.first_name AS firstName, p.last_name AS lastName, p.birth_date AS birthDate,
    r.skill, r.shirt_size AS shirtSize, r.position,
    CASE WHEN (SELECT event_type FROM camp_attendance_events event
      WHERE event.registration_id = r.id AND event.attendance_date = ?
      ORDER BY event.recorded_at DESC, event.id DESC LIMIT 1) = 'check_in' THEN 1 ELSE 0 END AS isPresent
    FROM registrations r JOIN participants p ON p.id = r.participant_id
    WHERE r.camp_id = ? AND r.status = 'registered'
      AND p.is_coach = 0 AND p.is_caregiver = 0
      AND (? = 1 OR (SELECT event_type FROM camp_attendance_events event
        WHERE event.registration_id = r.id AND event.attendance_date = ?
        ORDER BY event.recorded_at DESC, event.id DESC LIMIT 1) = 'check_in')
    ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE`)
    .all(eventDate, campId, Number(includeAbsent), eventDate);
}

interface GroupCandidateRow {
  registrationId: string | null;
  participantId: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  skill: number;
  temporarySkill: number | null;
}

function getActiveGroupCandidates(
  db: Database.Database,
  campId: string,
  registrationIds: string[],
  eventDate: string,
  includeAbsent = false
): GroupCandidateRow[] {
  if (registrationIds.length === 0) return [];
  const placeholders = registrationIds.map(() => "?").join(", ");
  return db.prepare(`SELECT r.id AS registrationId, p.id AS participantId,
    p.first_name AS firstName, p.last_name AS lastName, p.birth_date AS birthDate,
    r.skill, NULL AS temporarySkill
    FROM registrations r JOIN participants p ON p.id = r.participant_id
    WHERE r.camp_id = ? AND r.status = 'registered' AND p.is_coach = 0 AND p.is_caregiver = 0
      AND r.id IN (${placeholders})
      AND (? = 1 OR (SELECT event_type FROM camp_attendance_events event
        WHERE event.registration_id = r.id AND event.attendance_date = ?
        ORDER BY event.recorded_at DESC, event.id DESC LIMIT 1) = 'check_in')`)
    .all(campId, ...registrationIds, Number(includeAbsent), eventDate) as GroupCandidateRow[];
}

function buildGroupTeamDtos(assignments: ReturnType<typeof snakeDraft>, teamCount: number) {
  return Array.from({ length: teamCount }, (_, teamIndex) => {
    const members = assignments.filter((member) => member.teamIndex === teamIndex).map((member) => ({
      registrationId: member.registrationId,
      participantId: member.participantId,
      firstName: member.firstName,
      lastName: member.lastName,
      birthDate: member.birthDate,
      skill: member.skill,
      temporarySkill: member.temporarySkill,
      age: member.age,
      effectiveSkill: member.effectiveSkill
    }));
    return groupTeamDto(teamIndex, `Team ${teamIndex + 1}`, members);
  });
}

function groupTeamDto(
  index: number,
  name: string,
  members: {
    registrationId: string | null;
    participantId: string;
    firstName: string;
    lastName: string;
    birthDate: string;
    skill: number;
    temporarySkill: number | null;
    age: number;
    effectiveSkill: number;
  }[]
) {
  const skillTotal = members.reduce((sum, member) => sum + member.effectiveSkill, 0);
  const ageTotal = members.reduce((sum, member) => sum + member.age, 0);
  return {
    id: `team-${index + 1}`,
    name,
    members,
    memberCount: members.length,
    skillTotal,
    averageSkill: members.length ? Math.round((skillTotal / members.length) * 100) / 100 : 0,
    averageAge: members.length ? Math.round((ageTotal / members.length) * 100) / 100 : 0
  };
}

function loadGroupTeams(db: Database.Database, sessionId: string) {
  const session = db.prepare("SELECT event_date AS eventDate, mode FROM group_sessions WHERE id = ?")
    .get(sessionId) as { eventDate: string; mode: GroupMode } | undefined;
  if (!session) return [];
  const teams = db.prepare("SELECT id, name, team_order AS teamOrder FROM group_teams WHERE session_id = ? ORDER BY team_order")
    .all(sessionId) as { id: string; name: string; teamOrder: number }[];
  return teams.map((team) => {
    const stored = db.prepare(`SELECT r.id AS registrationId, p.id AS participantId,
      p.first_name AS firstName, p.last_name AS lastName, p.birth_date AS birthDate,
      r.skill, gm.temporary_skill AS temporarySkill, gm.member_order AS memberOrder
      FROM group_members gm JOIN registrations r ON r.id = gm.registration_id
      JOIN participants p ON p.id = r.participant_id
      WHERE gm.team_id = ?
      UNION ALL
      SELECT NULL AS registrationId, p.id AS participantId,
      p.first_name AS firstName, p.last_name AS lastName, p.birth_date AS birthDate,
      5 AS skill, gm.temporary_skill AS temporarySkill, gm.member_order AS memberOrder
      FROM group_members gm JOIN participants p ON p.id = gm.participant_id
      WHERE gm.team_id = ?
      ORDER BY memberOrder`).all(team.id, team.id) as (GroupCandidateRow & { memberOrder: number })[];
    const members = stored.map((member) => ({
      ...member,
      age: ageOn(member.birthDate, session.eventDate),
      effectiveSkill: session.mode === "temporarySkill" ? member.temporarySkill ?? member.skill : member.skill
    }));
    return {
      ...groupTeamDto(team.teamOrder, team.name, members),
      id: team.id
    };
  });
}

function roundRobinFixtures(teamIds: string[], venueCount: number): {
  round: number; number: number; homeTeamId: string; awayTeamId: string; court: number;
}[] {
  const slots: (string | null)[] = [...teamIds];
  if (slots.length % 2 === 1) slots.push(null);
  const fixtures: { round: number; number: number; homeTeamId: string; awayTeamId: string; court: number }[] = [];
  const homeCounts = new Map<string, number>();
  const awayCounts = new Map<string, number>();
  const lastHome = new Map<string, boolean>();
  let matchNumber = 0;
  const roundCount = slots.length - 1;
  for (let round = 0; round < roundCount; round += 1) {
    let court = 0;
    for (let index = 0; index < slots.length / 2; index += 1) {
      const first = slots[index];
      const second = slots[slots.length - 1 - index];
      if (first && second) {
        const preferredHome = round % 2 === 0 ? first : second;
        const preferredAway = preferredHome === first ? second : first;
        const cost = (homeTeamId: string, awayTeamId: string): number => {
          const homeImbalance = Math.abs((homeCounts.get(homeTeamId) ?? 0) + 1 - (awayCounts.get(homeTeamId) ?? 0));
          const awayImbalance = Math.abs((homeCounts.get(awayTeamId) ?? 0) - (awayCounts.get(awayTeamId) ?? 0) - 1);
          const homeStreak = lastHome.get(homeTeamId) === true ? 1 : 0;
          const awayStreak = lastHome.get(awayTeamId) === false ? 1 : 0;
          const preferencePenalty = homeTeamId === preferredHome ? 0 : 1;
          return (homeImbalance + awayImbalance) * 10 + (homeStreak + awayStreak) * 3 + preferencePenalty;
        };
        const firstOrientationCost = cost(first, second);
        const reverseOrientationCost = cost(second, first);
        const homeTeamId = firstOrientationCost <= reverseOrientationCost ? first : second;
        const awayTeamId = homeTeamId === first ? second : first;
        fixtures.push({
          round: round + 1,
          number: ++matchNumber,
          homeTeamId,
          awayTeamId,
          court: court % venueCount + 1
        });
        homeCounts.set(homeTeamId, (homeCounts.get(homeTeamId) ?? 0) + 1);
        awayCounts.set(awayTeamId, (awayCounts.get(awayTeamId) ?? 0) + 1);
        lastHome.set(homeTeamId, true);
        lastHome.set(awayTeamId, false);
        court += 1;
      }
    }
    const last = slots.pop()!;
    slots.splice(1, 0, last);
  }
  return fixtures;
}

function worldCupGroupName(groupNumber: number): string {
  return groupNumber >= 1 && groupNumber <= 26
    ? `Gruppe ${String.fromCharCode(64 + groupNumber)}`
    : `Gruppe ${groupNumber}`;
}

function createWorldCupGroupStage(
  db: Database.Database,
  tournamentId: string,
  teamIds: string[],
  groupSize: number,
  venueCount: number,
  teamGroups?: string[][]
): { groupCount: number; matchCount: number; roundCount: number } {
  const groupCount = teamGroups?.length ?? Math.ceil(teamIds.length / groupSize);
  const groupTeams = teamGroups ?? Array.from({ length: groupCount }, () => [] as string[]);
  if (!teamGroups) teamIds.forEach((teamId, index) => groupTeams[index % groupCount].push(teamId));
  const insertGroup = db.prepare(`INSERT INTO tournament_groups
    (id, tournament_id, group_number, group_name) VALUES (?, ?, ?, ?)`);
  const insertTeam = db.prepare("INSERT INTO tournament_group_teams (group_id, team_id, team_order) VALUES (?, ?, ?)");
  const fixturesByRound = new Map<number, { group: number; homeTeamId: string; awayTeamId: string }[]>();
  const create = db.transaction(() => {
    groupTeams.forEach((members, groupIndex) => {
      const groupId = randomUUID();
      const groupName = worldCupGroupName(groupIndex + 1);
      insertGroup.run(groupId, tournamentId, groupIndex + 1, groupName);
      members.forEach((teamId, index) => insertTeam.run(groupId, teamId, index));
      for (const fixture of roundRobinFixtures(members, venueCount)) {
        const roundFixtures = fixturesByRound.get(fixture.round) ?? [];
        roundFixtures.push({ group: groupIndex + 1, homeTeamId: fixture.homeTeamId, awayTeamId: fixture.awayTeamId });
        fixturesByRound.set(fixture.round, roundFixtures);
      }
    });
    const insertMatch = db.prepare(`INSERT INTO tournament_matches
      (id, tournament_id, bracket, round_number, group_number, match_number, home_team_id, away_team_id, court_number)
      VALUES (?, ?, 'groups', ?, ?, ?, ?, ?, ?)`);
    let matchNumber = 0;
    const roundCount = Math.max(0, ...fixturesByRound.keys());
    for (let round = 1; round <= roundCount; round += 1) {
      (fixturesByRound.get(round) ?? []).forEach((fixture, index) => {
        matchNumber += 1;
        insertMatch.run(randomUUID(), tournamentId, round, fixture.group, matchNumber,
          fixture.homeTeamId, fixture.awayTeamId, index % venueCount + 1);
      });
    }
  });
  create();
  return { groupCount, matchCount: [...fixturesByRound.values()].reduce((sum, round) => sum + round.length, 0),
    roundCount: Math.max(0, ...fixturesByRound.keys()) };
}

function loadWorldCupGroups(db: Database.Database, tournamentId: string) {
  const groups = db.prepare(`SELECT id, group_number AS groupNumber, group_name AS name
    FROM tournament_groups WHERE tournament_id = ? ORDER BY group_number`).all(tournamentId) as {
      id: string; groupNumber: number; name: string;
    }[];
  const allGroupMatches = db.prepare(`SELECT m.group_number AS groupNumber, m.home_team_id AS homeTeamId,
    home.name AS homeTeam, m.away_team_id AS awayTeamId, away.name AS awayTeam,
    m.home_score AS homeScore, m.away_score AS awayScore, m.round_number AS round,
    m.match_number AS number, m.court_number AS court, m.scheduled_at AS scheduledAt, m.id,
    m.bracket
    FROM tournament_matches m
    JOIN tournament_teams home ON home.id = m.home_team_id
    JOIN tournament_teams away ON away.id = m.away_team_id
    WHERE m.tournament_id = ? AND m.bracket = 'groups' ORDER BY m.round_number, m.match_number`)
    .all(tournamentId) as TournamentMatch[];
  return groups.map((group) => {
    const groupTeams = db.prepare(`SELECT t.id AS teamId, t.name, gt.team_order AS teamOrder
      FROM tournament_group_teams gt JOIN tournament_teams t ON t.id = gt.team_id
      WHERE gt.group_id = ? ORDER BY gt.team_order`).all(group.id) as {
        teamId: string; name: string; teamOrder: number;
      }[];
    const standings = groupTeams.map((team) => ({
      ...team, played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0,
      goalsAgainst: 0, goalDifference: 0, points: 0
    }));
    const byId = new Map(standings.map((row) => [row.teamId, row]));
    const matches = allGroupMatches.filter((match) => match.groupNumber === group.groupNumber);
    for (const match of matches) {
      if (match.homeScore === null || match.awayScore === null) continue;
      const home = byId.get(match.homeTeamId)!;
      const away = byId.get(match.awayTeamId)!;
      home.played += 1;
      away.played += 1;
      home.goalsFor += match.homeScore;
      home.goalsAgainst += match.awayScore;
      away.goalsFor += match.awayScore;
      away.goalsAgainst += match.homeScore;
      if (match.homeScore > match.awayScore) { home.wins += 1; away.losses += 1; home.points += 3; }
      else if (match.homeScore < match.awayScore) { away.wins += 1; home.losses += 1; away.points += 3; }
      else { home.draws += 1; away.draws += 1; home.points += 1; away.points += 1; }
    }
    standings.forEach((row) => { row.goalDifference = row.goalsFor - row.goalsAgainst; });
    standings.sort((left, right) => right.points - left.points ||
      right.goalDifference - left.goalDifference || right.goalsFor - left.goalsFor ||
      left.name.localeCompare(right.name, "de") || left.teamId.localeCompare(right.teamId));
    return { ...group, name: worldCupGroupName(group.groupNumber), standings, matches };
  });
}

function assignTournamentSchedule(db: Database.Database, tournamentId: string): void {
  const settings = db.prepare(`SELECT system, venue_count AS venueCount,
    match_duration_minutes AS matchDurationMinutes, break_minutes AS breakMinutes,
    start_date AS startDate, start_time AS startTime, team_count AS teamCount,
    knockout_started AS knockoutStarted
    FROM tournaments WHERE id = ?`).get(tournamentId) as {
      system: string; venueCount: number; matchDurationMinutes: number; breakMinutes: number;
      startDate: string; startTime: string; teamCount: number; knockoutStarted: number;
    } | undefined;
  if (!settings) return;
  const matches = db.prepare(`SELECT id, bracket, round_number AS round, match_number AS number,
      home_team_id AS homeTeamId, away_team_id AS awayTeamId
    FROM tournament_matches WHERE tournament_id = ? ORDER BY match_number`).all(tournamentId) as {
      id: string; bracket: string; round: number; number: number; homeTeamId: string; awayTeamId: string;
    }[];
  const knockoutTeamCount = settings.system === "worldCup"
    ? (db.prepare(`SELECT COUNT(DISTINCT team_id) AS count FROM (
      SELECT home_team_id AS team_id FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners'
      UNION SELECT away_team_id AS team_id FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners'
      UNION SELECT team_id FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners'
    )`).get(tournamentId, tournamentId, tournamentId) as { count: number }).count
    : settings.teamCount;
  const winnerRoundCount = Math.ceil(Math.log2(knockoutTeamCount || settings.teamCount));
  const blockFor = (match: { bracket: string; round: number }): number => {
    if (match.bracket === "groups") return match.round - 1;
    if (match.bracket === "winners") return match.round - 1 + 100;
    if (match.bracket === "losers") return match.round + 100;
    if (match.bracket === "thirdPlace") return winnerRoundCount + 99;
    if (match.bracket === "final") return 2 * winnerRoundCount + 98 + match.round;
    return match.round + 100;
  };
  const blocks = new Map<number, string[]>();
  let start = new Date(`${settings.startDate}T${settings.startTime}:00Z`);
  const update = db.prepare("UPDATE tournament_matches SET scheduled_at = ? WHERE id = ?");
  const updateWithCourt = db.prepare("UPDATE tournament_matches SET scheduled_at = ?, court_number = ? WHERE id = ?");
  const waveDuration = (settings.matchDurationMinutes + settings.breakMinutes) * 60_000;
  const continuouslyScheduled = settings.system === "roundRobin"
    ? matches
    : settings.system === "worldCup"
      ? settings.knockoutStarted ? [] : matches.filter((match) => match.bracket === "groups")
      : [];
  if (continuouslyScheduled.length) {
    const finish = scheduleMatchesByTeamAvailability(
      continuouslyScheduled, start.getTime(), settings.venueCount, waveDuration, updateWithCourt
    );
    start = new Date(finish);
  }
  for (const match of matches.filter((item) =>
    !(settings.system === "worldCup" && item.bracket === "groups") &&
    !(settings.system === "roundRobin"))) {
    const block = blockFor(match);
    const ids = blocks.get(block) ?? [];
    ids.push(match.id);
    blocks.set(block, ids);
  }
  for (const block of [...blocks.keys()].sort((left, right) => left - right)) {
    const ids = blocks.get(block)!;
    ids.forEach((id, index) => {
      const scheduled = new Date(start.getTime() + Math.floor(index / settings.venueCount) * waveDuration)
        .toISOString().slice(0, 16);
      update.run(scheduled, id);
    });
    const waves = Math.ceil(ids.length / settings.venueCount);
    start = new Date(start.getTime() + waves * waveDuration);
  }
}

function scheduleMatchesByTeamAvailability(
  matches: { id: string; round: number; number: number; homeTeamId: string; awayTeamId: string }[],
  startAt: number,
  venueCount: number,
  waveDuration: number,
  update?: Database.Statement
): number {
  const courtAvailableAt = Array.from({ length: venueCount }, () => startAt);
  const teamAvailableAt = new Map<string, number>();
  const waveFor = (timestamp: number): number =>
    startAt + Math.ceil((timestamp - startAt) / waveDuration) * waveDuration;

  for (const match of [...matches].sort((left, right) => left.round - right.round || left.number - right.number)) {
    let bestCourt = 0;
    let bestStart = Number.POSITIVE_INFINITY;
    for (let court = 0; court < venueCount; court += 1) {
      const earliestStart = waveFor(Math.max(
        courtAvailableAt[court],
        teamAvailableAt.get(match.homeTeamId) ?? startAt,
        teamAvailableAt.get(match.awayTeamId) ?? startAt
      ));
      if (earliestStart < bestStart) {
        bestCourt = court;
        bestStart = earliestStart;
      }
    }
    update?.run(new Date(bestStart).toISOString().slice(0, 16), bestCourt + 1, match.id);
    const nextAvailableAt = bestStart + waveDuration;
    courtAvailableAt[bestCourt] = nextAvailableAt;
    teamAvailableAt.set(match.homeTeamId, nextAvailableAt);
    teamAvailableAt.set(match.awayTeamId, nextAvailableAt);
  }
  return Math.max(startAt, ...courtAvailableAt);
}

function maybeCreateWorldCupThirdPlaceMatch(db: Database.Database, tournamentId: string, knockoutTeamCount: number): void {
  if (knockoutTeamCount < 4 || db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND bracket = 'thirdPlace'")
    .get(tournamentId)) return;
  const semifinalRound = Math.ceil(Math.log2(knockoutTeamCount)) - 1;
  if (semifinalRound < 1) return;
  const semifinals = db.prepare(`SELECT home_team_id AS homeTeamId, away_team_id AS awayTeamId,
    home_score AS homeScore, away_score AS awayScore FROM tournament_matches
    WHERE tournament_id = ? AND bracket = 'winners' AND round_number = ? ORDER BY match_number`)
    .all(tournamentId, semifinalRound) as {
      homeTeamId: string; awayTeamId: string; homeScore: number | null; awayScore: number | null;
    }[];
  if (semifinals.length !== 2 || semifinals.some((match) => match.homeScore === null || match.awayScore === null)) return;
  const losers = semifinals.map((match) => match.homeScore! < match.awayScore! ? match.homeTeamId : match.awayTeamId);
  const matchNumber = (db.prepare("SELECT COALESCE(MAX(match_number), 0) AS maximum FROM tournament_matches WHERE tournament_id = ?")
    .get(tournamentId) as { maximum: number }).maximum + 1;
  const venueCount = (db.prepare("SELECT venue_count AS venueCount FROM tournaments WHERE id = ?")
    .get(tournamentId) as { venueCount: number }).venueCount;
  db.prepare(`INSERT INTO tournament_matches
    (id, tournament_id, bracket, round_number, match_number, home_team_id, away_team_id, court_number)
    VALUES (?, ?, 'thirdPlace', 1, ?, ?, ?, ?)`)
    .run(randomUUID(), tournamentId, matchNumber, losers[0], losers[1], ((matchNumber - 1) % venueCount) + 1);
}

function createKnockoutFirstRound(
  db: Database.Database,
  tournamentId: string,
  teamIds: string[],
  venueCount: number,
  preferredByeTeamIds: string[] = []
) {
  let bracketSize = 1;
  while (bracketSize < teamIds.length) bracketSize *= 2;
  const byeCount = bracketSize - teamIds.length;
  const byeTeamIds = preferredByeTeamIds.length
    ? preferredByeTeamIds.slice(0, byeCount)
    : teamIds.slice(0, byeCount);
  const byeTeamIdSet = new Set(byeTeamIds);
  const matchTeams = teamIds.filter((teamId) => !byeTeamIdSet.has(teamId));
  const matches = Array.from({ length: matchTeams.length / 2 }, (_, index) => ({
    homeTeamId: matchTeams[index * 2],
    awayTeamId: matchTeams[index * 2 + 1]
  }));
  const create = db.transaction(() => {
    const insertBye = db.prepare(`INSERT INTO tournament_byes (tournament_id, bracket, round_number, slot_order, team_id)
      VALUES (?, 'winners', 1, ?, ?)`);
    byeTeamIds.forEach((teamId, index) => insertBye.run(tournamentId, index, teamId));
    const insertMatch = db.prepare(`INSERT INTO tournament_matches
      (id, tournament_id, bracket, round_number, match_number, home_team_id, away_team_id, court_number)
      VALUES (?, ?, 'winners', 1, ?, ?, ?, ?)`);
    const firstNumber = (db.prepare("SELECT COALESCE(MAX(match_number), 0) AS maximum FROM tournament_matches WHERE tournament_id = ?")
      .get(tournamentId) as { maximum: number }).maximum;
    matches.forEach((match, index) => insertMatch.run(randomUUID(), tournamentId, firstNumber + index + 1,
      match.homeTeamId, match.awayTeamId, index % venueCount + 1));
  });
  create();
  return {
    matchCount: matches.length,
    byeCount,
    roundCount: Math.log2(bracketSize)
  };
}

function createNextKnockoutRound(
  db: Database.Database,
  tournamentId: string,
  completedRound: number,
  courtStart: number,
  venueCount: number
): void {
  const matches = db.prepare(`SELECT match_number AS matchNumber, home_team_id AS homeTeamId,
    away_team_id AS awayTeamId, home_score AS homeScore, away_score AS awayScore
    FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners' AND round_number = ? ORDER BY match_number`)
    .all(tournamentId, completedRound) as {
      matchNumber: number; homeTeamId: string; awayTeamId: string; homeScore: number | null; awayScore: number | null;
    }[];
  if (!matches.length || matches.some((match) => match.homeScore === null || match.awayScore === null ||
      match.homeScore === match.awayScore)) return;
  const advances = db.prepare(`SELECT team_id AS teamId FROM tournament_byes
    WHERE tournament_id = ? AND bracket = 'winners' AND round_number = ? ORDER BY slot_order`)
    .all(tournamentId, completedRound) as { teamId: string }[];
  for (const match of matches) {
    advances.push({ teamId: match.homeScore! > match.awayScore! ? match.homeTeamId : match.awayTeamId });
  }
  if (advances.length <= 1) return;
  const nextRound = completedRound + 1;
  const byeCount = advances.length % 2;
  const roundByes = advances.slice(0, byeCount);
  const roundMatchTeams = advances.slice(byeCount);
  const create = db.transaction(() => {
    const insertBye = db.prepare(`INSERT INTO tournament_byes (tournament_id, bracket, round_number, slot_order, team_id)
      VALUES (?, 'winners', ?, ?, ?)`);
    roundByes.forEach((bye, index) => insertBye.run(tournamentId, nextRound, index, bye.teamId));
    const insertMatch = db.prepare(`INSERT INTO tournament_matches
      (id, tournament_id, bracket, round_number, match_number, home_team_id, away_team_id, court_number)
      VALUES (?, ?, 'winners', ?, ?, ?, ?, ?)`);
    const firstNumber = (db.prepare("SELECT COALESCE(MAX(match_number), 0) AS maxNumber FROM tournament_matches WHERE tournament_id = ?")
      .get(tournamentId) as { maxNumber: number }).maxNumber;
    for (let index = 0; index < roundMatchTeams.length; index += 2) {
      const sequence = index / 2;
      insertMatch.run(randomUUID(), tournamentId, nextRound, firstNumber + sequence + 1,
        roundMatchTeams[index].teamId, roundMatchTeams[index + 1].teamId,
        (courtStart + sequence) % venueCount + 1);
    }
  });
  create();
}

type BracketRoundState = {
  winners: string[];
  losers: string[];
};

function readBracketRound(
  db: Database.Database,
  tournamentId: string,
  bracket: Exclude<EliminationBracket, "final">,
  round: number
): BracketRoundState | null {
  const byes = db.prepare(`SELECT team_id AS teamId FROM tournament_byes
    WHERE tournament_id = ? AND bracket = ? AND round_number = ? ORDER BY slot_order`)
    .all(tournamentId, bracket, round) as { teamId: string }[];
  const matches = db.prepare(`SELECT home_team_id AS homeTeamId, away_team_id AS awayTeamId,
    home_score AS homeScore, away_score AS awayScore FROM tournament_matches
    WHERE tournament_id = ? AND bracket = ? AND round_number = ? ORDER BY match_number`)
    .all(tournamentId, bracket, round) as {
      homeTeamId: string; awayTeamId: string; homeScore: number | null; awayScore: number | null;
    }[];
  if (!byes.length && !matches.length) return null;
  if (matches.some((match) => match.homeScore === null || match.awayScore === null ||
      match.homeScore === match.awayScore)) return null;
  const winners = [...byes.map((bye) => bye.teamId)];
  const losers: string[] = [];
  for (const match of matches) {
    const homeWon = match.homeScore! > match.awayScore!;
    winners.push(homeWon ? match.homeTeamId : match.awayTeamId);
    losers.push(homeWon ? match.awayTeamId : match.homeTeamId);
  }
  return { winners, losers };
}

function bracketRoundExists(
  db: Database.Database,
  tournamentId: string,
  bracket: EliminationBracket,
  round: number
): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND bracket = ? AND round_number = ?")
      .get(tournamentId, bracket, round) ??
    (bracket !== "final" && db.prepare("SELECT 1 FROM tournament_byes WHERE tournament_id = ? AND bracket = ? AND round_number = ?")
      .get(tournamentId, bracket, round))
  );
}

function createEliminationRound(
  db: Database.Database,
  tournamentId: string,
  bracket: Exclude<EliminationBracket, "final">,
  round: number,
  entrants: string[],
  courtStart: number,
  venueCount: number
): void {
  if (!entrants.length) return;
  const byeCount = entrants.length % 2;
  const byes = entrants.slice(0, byeCount);
  const paired = entrants.slice(byeCount);
  const create = db.transaction(() => {
    const insertBye = db.prepare(`INSERT INTO tournament_byes
      (tournament_id, bracket, round_number, slot_order, team_id) VALUES (?, ?, ?, ?, ?)`);
    byes.forEach((teamId, index) => insertBye.run(tournamentId, bracket, round, index, teamId));
    const insertMatch = db.prepare(`INSERT INTO tournament_matches
      (id, tournament_id, bracket, round_number, match_number, home_team_id, away_team_id, court_number)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    let matchNumber = (db.prepare("SELECT COALESCE(MAX(match_number), 0) AS maxNumber FROM tournament_matches WHERE tournament_id = ?")
      .get(tournamentId) as { maxNumber: number }).maxNumber;
    for (let index = 0; index < paired.length; index += 2) {
      matchNumber += 1;
      insertMatch.run(randomUUID(), tournamentId, bracket, round, matchNumber,
        paired[index], paired[index + 1], (courtStart + index / 2) % venueCount + 1);
    }
  });
  create();
}

function createDoubleEliminationFinal(
  db: Database.Database,
  tournamentId: string,
  upperChampionId: string,
  lowerChampionId: string,
  round: number,
  courtStart: number,
  venueCount: number
): void {
  const matchNumber = (db.prepare("SELECT COALESCE(MAX(match_number), 0) AS maxNumber FROM tournament_matches WHERE tournament_id = ?")
    .get(tournamentId) as { maxNumber: number }).maxNumber + 1;
  db.prepare(`INSERT INTO tournament_matches
    (id, tournament_id, bracket, round_number, match_number, home_team_id, away_team_id, court_number)
    VALUES (?, ?, 'final', ?, ?, ?, ?, ?)`)
    .run(randomUUID(), tournamentId, round, matchNumber, upperChampionId, lowerChampionId,
      (courtStart % venueCount) + 1);
}

function progressDoubleElimination(
  db: Database.Database,
  tournamentId: string,
  teamCount: number,
  venueCount: number
): void {
  const winnersRoundCount = Math.ceil(Math.log2(teamCount));
  const upperFinalRound = winnersRoundCount;

  for (let round = 1; round < winnersRoundCount; round += 1) {
    const state = readBracketRound(db, tournamentId, "winners", round);
    if (state && !bracketRoundExists(db, tournamentId, "winners", round + 1)) {
      createEliminationRound(db, tournamentId, "winners", round + 1, state.winners,
        round, venueCount);
    }
  }

  const firstWinnersRound = readBracketRound(db, tournamentId, "winners", 1);
  if (firstWinnersRound && !bracketRoundExists(db, tournamentId, "losers", 1)) {
    createEliminationRound(db, tournamentId, "losers", 1, firstWinnersRound.losers,
      0, venueCount);
  }

  for (let winnersRound = 2; winnersRound <= winnersRoundCount; winnersRound += 1) {
    const mergeRound = 2 * winnersRound - 2;
    const priorLosersRound = winnersRound === 2 ? 1 : mergeRound - 1;
    if (winnersRound >= 3) {
      const priorState = readBracketRound(db, tournamentId, "losers", priorLosersRound - 1);
      const reductionRound = mergeRound - 1;
      if (priorState && !bracketRoundExists(db, tournamentId, "losers", reductionRound)) {
        createEliminationRound(db, tournamentId, "losers", reductionRound, priorState.winners,
          winnersRound, venueCount);
      }
    }
    const winnersState = readBracketRound(db, tournamentId, "winners", winnersRound);
    const losersState = readBracketRound(db, tournamentId, "losers", priorLosersRound);
    if (winnersState && losersState && !bracketRoundExists(db, tournamentId, "losers", mergeRound)) {
      createEliminationRound(db, tournamentId, "losers", mergeRound,
        [...losersState.winners, ...winnersState.losers], winnersRound, venueCount);
    }
  }

  const upperFinal = readBracketRound(db, tournamentId, "winners", upperFinalRound);
  const lowerFinalRound = 2 * winnersRoundCount - 2;
  const lowerFinal = winnersRoundCount === 1
    ? upperFinal
    : readBracketRound(db, tournamentId, "losers", lowerFinalRound);
  if (!upperFinal || !lowerFinal) return;
  const lowerChampionId = winnersRoundCount === 1 ? upperFinal.losers[0] : lowerFinal.winners[0];
  if (upperFinal.winners[0] && lowerChampionId && !bracketRoundExists(db, tournamentId, "final", 1)) {
    createDoubleEliminationFinal(db, tournamentId, upperFinal.winners[0], lowerChampionId,
      1, upperFinalRound, venueCount);
  }

  const firstFinal = db.prepare(`SELECT home_team_id AS upperChampionId, away_team_id AS lowerChampionId,
    home_score AS homeScore, away_score AS awayScore FROM tournament_matches
    WHERE tournament_id = ? AND bracket = 'final' AND round_number = 1`)
    .get(tournamentId) as {
      upperChampionId: string; lowerChampionId: string; homeScore: number | null; awayScore: number | null;
    } | undefined;
  if (firstFinal && firstFinal.homeScore !== null && firstFinal.awayScore !== null &&
      firstFinal.awayScore > firstFinal.homeScore && !bracketRoundExists(db, tournamentId, "final", 2)) {
    createDoubleEliminationFinal(db, tournamentId, firstFinal.upperChampionId, firstFinal.lowerChampionId,
      2, upperFinalRound + 1, venueCount);
  }
}

function hasScoredDoubleEliminationDependents(
  db: Database.Database,
  tournamentId: string,
  bracket: EliminationBracket,
  round: number
): boolean {
  let query: string;
  let parameters: (string | number)[];
  if (bracket === "winners") {
    const firstAffectedLosersRound = round === 1 ? 1 : 2 * round - 2;
    query = `SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND (
      (bracket = 'winners' AND round_number > ?) OR
      (bracket = 'losers' AND round_number >= ?) OR bracket = 'final'
    ) AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`;
    parameters = [tournamentId, round, firstAffectedLosersRound];
  } else if (bracket === "losers") {
    query = `SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND (
      (bracket = 'losers' AND round_number > ?) OR bracket = 'final'
    ) AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`;
    parameters = [tournamentId, round];
  } else {
    query = `SELECT 1 FROM tournament_matches WHERE tournament_id = ? AND bracket = 'final'
      AND round_number > ? AND (home_score IS NOT NULL OR away_score IS NOT NULL) LIMIT 1`;
    parameters = [tournamentId, round];
  }
  return Boolean(db.prepare(query).get(...parameters));
}

function resetDoubleEliminationDependents(
  db: Database.Database,
  tournamentId: string,
  bracket: EliminationBracket,
  round: number
): void {
  if (bracket === "winners") {
    const firstAffectedLosersRound = round === 1 ? 1 : 2 * round - 2;
    db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?")
      .run(tournamentId, round);
    db.prepare("DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'winners' AND round_number > ?")
      .run(tournamentId, round);
    db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'losers' AND round_number >= ?")
      .run(tournamentId, firstAffectedLosersRound);
    db.prepare("DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'losers' AND round_number >= ?")
      .run(tournamentId, firstAffectedLosersRound);
    db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'final'").run(tournamentId);
  } else if (bracket === "losers") {
    db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'losers' AND round_number > ?")
      .run(tournamentId, round);
    db.prepare("DELETE FROM tournament_byes WHERE tournament_id = ? AND bracket = 'losers' AND round_number > ?")
      .run(tournamentId, round);
    db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'final'").run(tournamentId);
  } else {
    db.prepare("DELETE FROM tournament_matches WHERE tournament_id = ? AND bracket = 'final' AND round_number > ?")
      .run(tournamentId, round);
  }
}

function loadTournament(db: Database.Database, tournamentId: string) {
  const tournament = db.prepare(`SELECT id, camp_id AS campId, name, system, public_token AS publicToken,
    team_count AS teamCount, team_size AS teamSize, venue_count AS venueCount,
    event_location AS location, is_public AS isPublic,
    group_size AS groupSize, qualifiers_per_group AS qualifiersPerGroup,
    third_place_match AS thirdPlaceMatch, knockout_started AS knockoutStarted, plan_confirmed AS planConfirmed,
    show_player_names AS showPlayerNames, organizer_name AS organizerName, logo_file_id AS logoFileId,
    beamer_layout_mode AS beamerLayoutMode, beamer_ad_enabled AS beamerAdEnabled,
    beamer_ad_duration_seconds AS beamerAdDurationSeconds, beamer_ad_file_id AS beamerAdFileId,
    beamer_ad_mime_type AS beamerAdMimeType,
    match_duration_minutes AS matchDurationMinutes, break_minutes AS breakMinutes,
    start_date AS startDate, start_time AS startTime
    FROM tournaments WHERE id = ?`).get(tournamentId) as {
      id: string; campId: string | null; name: string; system: string; publicToken: string | null;
      teamCount: number; teamSize: number; venueCount: number; location: string; isPublic: number; groupSize: number;
      qualifiersPerGroup: number; thirdPlaceMatch: number; knockoutStarted: number; planConfirmed: number;
      showPlayerNames: number; organizerName: string; logoFileId: string | null;
      beamerLayoutMode: "compact" | "enlarged" | "grid"; beamerAdEnabled: number;
      beamerAdDurationSeconds: number; beamerAdFileId: string | null; beamerAdMimeType: string;
      matchDurationMinutes: number; breakMinutes: number; startDate: string; startTime: string;
    } | undefined;
  if (!tournament) return null;
  const camp = tournament.campId ? db.prepare(`SELECT title, logo_file_id AS logoFileId
    FROM camps WHERE id = ?`).get(tournament.campId) as { title: string; logoFileId: string | null } | undefined : undefined;

  const teams = db.prepare(`SELECT id, name, team_order AS teamOrder,
    source_session_id AS sourceSessionId, source_team_id AS sourceTeamId
    FROM tournament_teams WHERE tournament_id = ? ORDER BY team_order, name`)
    .all(tournamentId) as { id: string; name: string; teamOrder: number; sourceSessionId: string | null; sourceTeamId: string | null }[];
  const members = db.prepare(`SELECT tm.team_id AS teamId, tm.registration_id AS registrationId,
    p.first_name AS firstName, p.last_name AS lastName, tm.member_order AS memberOrder
    FROM tournament_team_members tm
    JOIN registrations r ON r.id = tm.registration_id
    JOIN participants p ON p.id = r.participant_id
    JOIN tournament_teams t ON t.id = tm.team_id
    WHERE t.tournament_id = ?
    ORDER BY tm.team_id, tm.member_order`).all(tournamentId) as {
      teamId: string; registrationId: string; firstName: string; lastName: string; memberOrder: number;
    }[];
  const membersByTeam = new Map<string, typeof members>();
  members.forEach((member) => {
    const list = membersByTeam.get(member.teamId) ?? [];
    list.push(member);
    membersByTeam.set(member.teamId, list);
  });
  const teamsWithMembers = teams.map((team) => ({
    ...team,
    members: (membersByTeam.get(team.id) ?? []).map(({ registrationId, firstName, lastName }) => ({
      registrationId, firstName, lastName
    })),
    players: [] as { id: string; firstName: string; lastName: string; skill: number }[]
  }));
  const standalonePlayers = db.prepare(`SELECT id, first_name AS firstName, last_name AS lastName,
    skill, team_id AS teamId FROM tournament_players WHERE tournament_id = ? ORDER BY player_order, id`)
    .all(tournamentId) as { id: string; firstName: string; lastName: string; skill: number; teamId: string | null }[];
  const playerByTeam = new Map<string, typeof standalonePlayers>();
  for (const player of standalonePlayers) {
    if (!player.teamId) continue;
    const list = playerByTeam.get(player.teamId) ?? [];
    list.push(player);
    playerByTeam.set(player.teamId, list);
  }
  teamsWithMembers.forEach((team) => {
    team.players = (playerByTeam.get(team.id) ?? []).map(({ id, firstName, lastName, skill }) =>
      ({ id, firstName, lastName, skill }));
  });
  const matches = db.prepare(`SELECT m.id, m.bracket, m.round_number AS round, m.group_number AS groupNumber,
    m.match_number AS number,
    m.home_team_id AS homeTeamId, home.name AS homeTeam, m.away_team_id AS awayTeamId,
    away.name AS awayTeam, m.home_score AS homeScore, m.away_score AS awayScore,
    m.court_number AS court, m.scheduled_at AS scheduledAt
    FROM tournament_matches m
    JOIN tournament_teams home ON home.id = m.home_team_id
    JOIN tournament_teams away ON away.id = m.away_team_id
    WHERE m.tournament_id = ?
    ORDER BY CASE m.bracket WHEN 'groups' THEN 0 WHEN 'winners' THEN 1 WHEN 'losers' THEN 2 ELSE 3 END,
      m.round_number, m.match_number`).all(tournamentId) as {
      id: string; bracket: TournamentMatch["bracket"]; round: number; number: number; groupNumber: number | null;
      homeTeamId: string; homeTeam: string; awayTeamId: string; awayTeam: string;
      homeScore: number | null; awayScore: number | null; court: number; scheduledAt: string | null;
    }[];
  const byes = db.prepare(`SELECT b.bracket, b.round_number AS round, b.slot_order AS slotOrder, t.id AS teamId, t.name
    FROM tournament_byes b JOIN tournament_teams t ON t.id = b.team_id
    WHERE b.tournament_id = ? ORDER BY CASE b.bracket WHEN 'winners' THEN 0 ELSE 1 END,
      b.round_number, b.slot_order`)
    .all(tournamentId) as {
      bracket: Exclude<EliminationBracket, "final">; round: number; slotOrder: number; teamId: string; name: string;
    }[];
  const groups = tournament.system === "worldCup" ? loadWorldCupGroups(db, tournamentId) : [];
  const standings = teams.map((team) => ({
    teamId: team.id, name: team.name, played: 0, wins: 0, draws: 0, losses: 0,
    goalsFor: 0, goalsAgainst: 0, goalDifference: 0, points: 0
  }));
  const standingById = new Map(standings.map((row) => [row.teamId, row]));
  for (const match of matches) {
    if (match.homeScore === null || match.awayScore === null) continue;
    const home = standingById.get(match.homeTeamId)!;
    const away = standingById.get(match.awayTeamId)!;
    home.played += 1;
    away.played += 1;
    home.goalsFor += match.homeScore;
    home.goalsAgainst += match.awayScore;
    away.goalsFor += match.awayScore;
    away.goalsAgainst += match.homeScore;
    if (match.homeScore > match.awayScore) {
      home.wins += 1;
      away.losses += 1;
      home.points += 3;
    } else if (match.homeScore < match.awayScore) {
      away.wins += 1;
      home.losses += 1;
      away.points += 3;
    } else {
      home.draws += 1;
      away.draws += 1;
      home.points += 1;
      away.points += 1;
    }
  }
  standings.forEach((row) => { row.goalDifference = row.goalsFor - row.goalsAgainst; });
  standings.sort((left, right) => right.points - left.points ||
    right.goalDifference - left.goalDifference || right.goalsFor - left.goalsFor ||
    left.name.localeCompare(right.name, "de") || left.teamId.localeCompare(right.teamId));
  const winnerBracketMatches = matches.filter((match) => match.bracket === "winners");
  const finalRound = Math.max(0, ...winnerBracketMatches.map((match) => match.round));
  const finalMatch = winnerBracketMatches.find((match) => match.round === finalRound);
  const singleEliminationWinner = tournament.system === "singleElimination" &&
    finalMatch?.homeScore !== null && finalMatch?.homeScore !== undefined &&
    finalMatch?.awayScore !== null && finalMatch?.awayScore !== undefined
    ? (finalMatch.homeScore > finalMatch.awayScore ? finalMatch.homeTeam : finalMatch.awayTeam)
    : null;
  const doubleFinals = matches.filter((match) => match.bracket === "final");
  const firstDoubleFinal = doubleFinals.find((match) => match.round === 1);
  const resetDoubleFinal = doubleFinals.find((match) => match.round === 2);
  const doubleEliminationWinner = tournament.system === "doubleElimination"
    ? resetDoubleFinal?.homeScore !== null && resetDoubleFinal?.homeScore !== undefined &&
        resetDoubleFinal.awayScore !== null && resetDoubleFinal.awayScore !== undefined
      ? (resetDoubleFinal.homeScore > resetDoubleFinal.awayScore ? resetDoubleFinal.homeTeam : resetDoubleFinal.awayTeam)
      : firstDoubleFinal?.homeScore !== null && firstDoubleFinal?.homeScore !== undefined &&
          firstDoubleFinal.awayScore !== null && firstDoubleFinal.awayScore !== undefined &&
          firstDoubleFinal.homeScore > firstDoubleFinal.awayScore
        ? firstDoubleFinal.homeTeam
        : null
    : null;
  const worldCupWinner = tournament.system === "worldCup" && finalMatch?.homeScore !== null &&
    finalMatch?.homeScore !== undefined && finalMatch?.awayScore !== null && finalMatch?.awayScore !== undefined
    ? (finalMatch.homeScore > finalMatch.awayScore ? finalMatch.homeTeam : finalMatch.awayTeam)
    : null;
  const lossesByTeam = new Map<string, number>();
  for (const match of matches) {
    if (match.homeScore === null || match.awayScore === null || match.homeScore === match.awayScore) continue;
    const loserId = match.homeScore < match.awayScore ? match.homeTeamId : match.awayTeamId;
    lossesByTeam.set(loserId, (lossesByTeam.get(loserId) ?? 0) + 1);
  }
  const teamsWithRecords = teamsWithMembers.map((team) => ({
    ...team, losses: lossesByTeam.get(team.id) ?? 0,
    eliminated: tournament.system === "doubleElimination" && (lossesByTeam.get(team.id) ?? 0) >= 2
  }));
  const knockoutTeamIds = [...new Set(matches.filter((match) => match.bracket === "winners")
    .flatMap((match) => [match.homeTeamId, match.awayTeamId])
    .concat(byes.filter((bye) => bye.bracket === "winners").map((bye) => bye.teamId)))];
  const groupMatches = matches.filter((match) => match.bracket === "groups");
  const bronzeMatch = matches.find((match) => match.bracket === "thirdPlace");
  const complete = tournament.system === "roundRobin"
    ? matches.length > 0 && matches.every((match) => match.homeScore !== null && match.awayScore !== null)
    : tournament.system === "singleElimination"
      ? Boolean(singleEliminationWinner)
      : tournament.system === "doubleElimination"
        ? Boolean(doubleEliminationWinner)
        : Boolean(worldCupWinner) && groupMatches.length > 0 &&
          groupMatches.every((match) => match.homeScore !== null && match.awayScore !== null) &&
          (!tournament.thirdPlaceMatch || Boolean(bronzeMatch &&
            bronzeMatch.homeScore !== null && bronzeMatch.awayScore !== null));
  const winner = singleEliminationWinner ?? doubleEliminationWinner ?? worldCupWinner;
  const finalStandings = complete
    ? createFinalTournamentStandings(tournament.system, teamsWithRecords, matches, standings, groups, knockoutTeamIds, winner)
    : [];
  const estimatedDurationMinutes = estimateTournamentDuration(matches, byes, tournament.system, tournament.venueCount,
    tournament.matchDurationMinutes, tournament.breakMinutes, tournament.teamCount);
  return {
    ...tournament, campTitle: camp?.title ?? null, campLogoFileId: camp?.logoFileId ?? null,
    logoUrl: tournament.logoFileId
      ? tournament.isPublic
        ? `/api/public/tournaments/${encodeURIComponent(tournament.publicToken ?? "")}/logo`
        : tournament.campId
          ? `/api/camps/${tournament.campId}/tournaments/${tournament.id}/logo`
          : `/api/tournaments/${tournament.id}/logo`
      : camp?.logoFileId
        ? tournament.isPublic
          ? `/api/public/tournaments/${encodeURIComponent(tournament.publicToken ?? "")}/logo`
          : `/api/camps/${tournament.campId}/logo`
        : null,
    thirdPlaceMatch: Boolean(tournament.thirdPlaceMatch),
    isPublic: Boolean(tournament.isPublic),
    showPlayerNames: Boolean(tournament.showPlayerNames),
    beamerLayoutMode: tournament.beamerLayoutMode,
    beamerAdEnabled: Boolean(tournament.beamerAdEnabled),
    beamerAdDurationSeconds: tournament.beamerAdDurationSeconds,
    beamerAdMimeType: tournament.beamerAdMimeType,
    beamerAdUrl: tournament.beamerAdFileId
      ? tournament.campId
        ? `/api/camps/${encodeURIComponent(tournament.campId)}/tournaments/${encodeURIComponent(tournament.id)}/beamer-ad`
        : `/api/tournaments/${encodeURIComponent(tournament.id)}/beamer-ad`
      : null,
    knockoutStarted: Boolean(tournament.knockoutStarted),
    planConfirmed: Boolean(tournament.planConfirmed),
    teams: teamsWithRecords, matches, byes, standings, groups, knockoutTeamIds, winner,
    complete, finalStandings, estimatedDurationMinutes
  };
}

type TournamentData = NonNullable<ReturnType<typeof loadTournament>>;

function publicTournamentDto(tournament: TournamentData) {
  return {
    name: tournament.name,
    organizerName: tournament.organizerName || tournament.campTitle || "",
    logoUrl: tournament.logoUrl,
    showPlayerNames: tournament.showPlayerNames,
    isPublic: tournament.isPublic,
    beamerLayoutMode: tournament.beamerLayoutMode,
    beamerAdEnabled: tournament.beamerAdEnabled,
    beamerAdDurationSeconds: tournament.beamerAdDurationSeconds,
    beamerAdMimeType: tournament.beamerAdMimeType,
    beamerAdUrl: tournament.beamerAdEnabled && tournament.beamerAdFileId
      ? tournament.isPublic
        ? `/api/public/tournaments/${encodeURIComponent(tournament.publicToken ?? "")}/beamer-ad`
        : tournament.campId
          ? `/api/camps/${encodeURIComponent(tournament.campId)}/tournaments/${encodeURIComponent(tournament.id)}/beamer-ad`
          : `/api/tournaments/${encodeURIComponent(tournament.id)}/beamer-ad`
      : null,
    qualifiersPerGroup: tournament.qualifiersPerGroup,
    teamCount: tournament.teamCount,
    knockoutTeamCount: tournament.system === "worldCup" ? tournament.knockoutTeamIds.length : tournament.teamCount,
    thirdPlaceMatch: tournament.thirdPlaceMatch,
    publicToken: tournament.isPublic ? tournament.publicToken : null,
    system: tournament.system,
    startDate: tournament.startDate,
    startTime: tournament.startTime,
    location: tournament.location,
    complete: tournament.complete,
    winner: tournament.winner,
    venueCount: tournament.venueCount,
    teams: tournament.teams.map((team) => ({
      name: team.name,
      players: tournament.showPlayerNames
        ? [...team.players.map((player) => `${player.firstName} ${player.lastName}`),
          ...team.members.map((member) => `${member.firstName} ${member.lastName}`)]
        : []
    })),
    matches: tournament.matches.map((match) => ({
      bracket: tournament.system === "roundRobin" ? "league" : match.bracket,
      round: match.round,
      groupNumber: match.groupNumber,
      number: match.number,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      homeScore: match.homeScore,
      awayScore: match.awayScore,
      court: match.court,
      scheduledAt: match.scheduledAt
    })),
    byes: tournament.byes.map((bye) => ({
      bracket: bye.bracket,
      round: bye.round,
      slotOrder: bye.slotOrder,
      name: bye.name
    })),
    groups: tournament.groups.map((group) => ({
      groupNumber: group.groupNumber,
      name: group.name,
      standings: group.standings.map(({ name, played, wins, draws, losses, goalsFor, goalsAgainst, goalDifference, points }) =>
        ({ name, played, wins, draws, losses, goalsFor, goalsAgainst, goalDifference, points }))
    })),
    standings: tournament.standings.map(({ name, played, wins, draws, losses, goalsFor, goalsAgainst, goalDifference, points }) =>
      ({ name, played, wins, draws, losses, goalsFor, goalsAgainst, goalDifference, points })),
    finalStandings: tournament.finalStandings.map(({ rankLabel, name, played, wins, draws, losses,
      goalsFor, goalsAgainst, goalDifference, points }) =>
      ({ rankLabel, name, played, wins, draws, losses, goalsFor, goalsAgainst, goalDifference, points }))
  };
}

function tournamentSystemLabel(system: string): string {
  if (system === "roundRobin") return "Liga / Round-Robin";
  if (system === "doubleElimination") return "Double-K.-o.";
  if (system === "worldCup") return "WM-Modus";
  return "Einfaches K.-o.";
}

function tournamentMatchPhaseName(bracket: string, system?: string, round?: number): string {
  if (system === "roundRobin") return `Spieltag ${round ?? ""}`.trim();
  if (bracket === "groups") return "Gruppenphase";
  if (bracket === "winners") return "Siegerbaum";
  if (bracket === "losers") return "Verliererbaum";
  if (bracket === "thirdPlace") return "Spiel um Platz 3";
  if (bracket === "final") return "Finale";
  return "Liga";
}

function buildTournamentCsv(tournament: TournamentData): string {
  const statsHeader = ["Platz", "Team", "Spiele", "Siege", "Unentschieden", "Niederlagen",
    "Tore für", "Tore gegen", "Tordifferenz", "Punkte"];
  const statsRow = (rank: string | number, row: {
    name: string; played: number; wins: number; draws: number; losses: number;
    goalsFor: number; goalsAgainst: number; goalDifference: number; points: number;
  }) => [rank, row.name, row.played, row.wins, row.draws, row.losses,
    row.goalsFor, row.goalsAgainst, row.goalDifference, row.points];
  const rows: (string | number)[][] = [
    ["Turnier", tournament.name, "System", tournamentSystemLabel(tournament.system)],
    ["Turniertag", tournament.startDate, "Startzeit", tournament.startTime],
    ["Spielort", tournament.location, "Teams", tournament.teams.length],
    ["Plätze", tournament.venueCount, "Spielzeit", `${tournament.matchDurationMinutes} Minuten`],
    ["Puffer", `${tournament.breakMinutes} Minuten`, "Turnier abgeschlossen", tournament.complete ? "Ja" : "Nein"],
    ...(tournament.system === "worldCup" ? tournament.groups.flatMap((group) => [
      [],
      [`Gruppenphase – ${group.name}`],
      [...statsHeader, "K.-o.-Phase"],
      ...group.standings.map((row, index) => [
        ...statsRow(index + 1, row),
        tournament.knockoutStarted ? (tournament.knockoutTeamIds.includes(row.teamId) ? "Ja" : "Nein") : ""
      ])
    ]) : []),
    ...(tournament.system === "roundRobin" ? [
      [],
      ["Ligatabelle"],
      statsHeader,
      ...tournament.standings.map((row, index) => statsRow(index + 1, row))
    ] : []),
    ...(tournament.byes.length ? [
      [],
      ["Freilos / automatische Fortschreibung"],
      ...tournament.byes.map((bye) => [bye.bracket, bye.round, bye.name, "Freilos"])
    ] : []),
    [],
    ["Spielplan"],
    ["Phase/Pfad", "Gruppe", "Runde", "Spiel", "Heim", "Gast", "Ergebnis", "Status", "Platz", "Geplant"],
    ...tournament.matches.map((match) => [
      tournament.system === "doubleElimination" || tournament.system === "worldCup"
        ? match.bracket
        : tournamentMatchPhaseName(match.bracket, tournament.system, match.round),
      match.groupNumber === null ? "" : `Gruppe ${String.fromCharCode(64 + match.groupNumber)}`,
      match.round,
      match.number,
      match.homeTeam,
      match.awayTeam,
      match.homeScore === null ? "" : `${match.homeScore}:${match.awayScore}`,
      match.homeScore === null ? "Ausstehend" : "Beendet",
      match.court,
      match.scheduledAt ?? ""
    ]),
    ...(tournament.complete ? [
      [],
      ["Abschlusstabelle"],
      statsHeader,
      ...tournament.finalStandings.map((row) => statsRow(row.rankLabel, row))
    ] : [])
  ];
  return `\uFEFF${rows.map((row) => row.map((value) => csvCell(String(value))).join(";")).join("\r\n")}\r\n`;
}

function estimateTournamentDuration(
  matches: TournamentMatch[],
  byes: { bracket: string; teamId: string }[],
  system: string,
  venueCount: number,
  matchDurationMinutes: number,
  breakMinutes: number,
  teamCount: number
): number {
  const waveDuration = (matchDurationMinutes + breakMinutes) * 60_000;
  if (system === "roundRobin") {
    const finish = scheduleMatchesByTeamAvailability(matches, 0, venueCount, waveDuration);
    return Math.ceil(finish / 60_000);
  }
  const knockoutTeamCount = system === "worldCup"
    ? new Set([
      ...matches.filter((match) => match.bracket === "winners")
        .flatMap((match) => [match.homeTeamId, match.awayTeamId]),
      ...byes.filter((bye) => bye.bracket === "winners").map((bye) => bye.teamId)
    ]).size
    : teamCount;
  const winnerRoundCount = Math.ceil(Math.log2(knockoutTeamCount || teamCount));
  const blockFor = (match: TournamentMatch): number => {
    if (match.bracket === "groups") return match.round - 1;
    if (match.bracket === "winners") return match.round - 1 + 100;
    if (match.bracket === "losers") return match.round + 100;
    if (match.bracket === "thirdPlace") return winnerRoundCount + 99;
    if (match.bracket === "final") return 2 * winnerRoundCount + 98 + match.round;
    return match.round + 100;
  };
  const blocks = new Map<number, number>();
  const groupStageDuration = system === "worldCup"
    ? scheduleMatchesByTeamAvailability(matches.filter((match) => match.bracket === "groups"), 0,
      venueCount, waveDuration)
    : 0;
  for (const match of matches.filter((item) => system !== "worldCup" || item.bracket !== "groups")) {
    const block = blocks.get(blockFor(match)) ?? 0;
    blocks.set(blockFor(match), block + 1);
  }
  const knockoutDuration = [...blocks.values()].reduce((total, blockMatches) => {
    const waves = Math.ceil(blockMatches / venueCount);
    return total + waves * waveDuration;
  }, 0);
  return Math.ceil((groupStageDuration + knockoutDuration) / 60_000);
}

type FinalPlacement = {
  rank: number;
  rankLabel: string;
  teamId: string;
  name: string;
  played: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
};

function createFinalTournamentStandings(
  system: string,
  teams: { id: string; name: string }[],
  matches: TournamentMatch[],
  roundRobinStandings: { teamId: string; played: number; wins: number; draws: number; losses: number;
    goalsFor: number; goalsAgainst: number; goalDifference: number; points: number }[],
  groups: { groupNumber: number; standings: { teamId: string; points: number; goalDifference: number; goalsFor: number }[] }[],
  knockoutTeamIds: string[],
  winner: string | null
): FinalPlacement[] {
  const statistics = new Map(teams.map((team) => [team.id, {
    played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0, points: 0
  }]));
  for (const match of matches) {
    if (match.homeScore === null || match.awayScore === null) continue;
    const home = statistics.get(match.homeTeamId);
    const away = statistics.get(match.awayTeamId);
    if (!home || !away) continue;
    home.played += 1;
    away.played += 1;
    home.goalsFor += match.homeScore;
    home.goalsAgainst += match.awayScore;
    away.goalsFor += match.awayScore;
    away.goalsAgainst += match.homeScore;
    if (match.homeScore > match.awayScore) {
      home.wins += 1; away.losses += 1; home.points += 3;
    } else if (match.homeScore < match.awayScore) {
      away.wins += 1; home.losses += 1; away.points += 3;
    } else {
      home.draws += 1; away.draws += 1; home.points += 1; away.points += 1;
    }
  }
  const byTeam = new Map(teams.map((team) => {
    const stats = statistics.get(team.id)!;
    return [team.id, {
      teamId: team.id, name: team.name, ...stats,
      goalDifference: stats.goalsFor - stats.goalsAgainst
    }];
  }));
  if (system === "roundRobin") {
    return roundRobinStandings.map((row, index) => ({
      rank: index + 1, rankLabel: String(index + 1), ...byTeam.get(row.teamId)!
    }));
  }

  const tiers: string[][] = [];
  const addTier = (teamIds: string[]) => {
    const unique = [...new Set(teamIds)].filter((id) => byTeam.has(id));
    if (unique.length) tiers.push(unique);
  };
  const winnerMatch = matches.filter((match) => match.bracket === "winners")
    .sort((left, right) => right.round - left.round || right.number - left.number)[0];
  const grandFinals = matches.filter((match) => match.bracket === "final").sort((left, right) => left.round - right.round);

  if (system === "doubleElimination") {
    const decisiveFinal = [...grandFinals].reverse()
      .find((match) => match.homeScore !== null && match.awayScore !== null) ?? winnerMatch;
    if (decisiveFinal) {
      const finalWinner = decisiveFinal.homeScore! > decisiveFinal.awayScore! ? decisiveFinal.homeTeamId : decisiveFinal.awayTeamId;
      const runnerUp = finalWinner === decisiveFinal.homeTeamId ? decisiveFinal.awayTeamId : decisiveFinal.homeTeamId;
      addTier([finalWinner]);
      addTier([runnerUp]);
    }
    const lossesByTeam = new Map<string, TournamentMatch[]>();
    for (const match of matches) {
      if (match.homeScore === null || match.awayScore === null || match.homeScore === match.awayScore) continue;
      const loserId = match.homeScore < match.awayScore ? match.homeTeamId : match.awayTeamId;
      const losses = lossesByTeam.get(loserId) ?? [];
      losses.push(match);
      lossesByTeam.set(loserId, losses);
    }
    const finalIds = new Set(tiers.flat());
    const eliminatedByRound = new Map<number, string[]>();
    for (const [teamId, losses] of lossesByTeam) {
      if (losses.length < 2 || finalIds.has(teamId)) continue;
      const lastLoss = losses[losses.length - 1];
      const round = lastLoss.bracket === "losers" ? lastLoss.round : lastLoss.round;
      const group = eliminatedByRound.get(round) ?? [];
      group.push(teamId);
      eliminatedByRound.set(round, group);
    }
    for (const round of [...eliminatedByRound.keys()].sort((left, right) => right - left)) {
      addTier(eliminatedByRound.get(round)!);
    }
  } else {
    const championId = winner && teams.find((team) => team.name === winner)?.id;
    const finalMatch = matches.filter((match) => match.bracket === "winners")
      .sort((left, right) => right.round - left.round || right.number - left.number)[0];
    if (championId && finalMatch) {
      const runnerUp = championId === finalMatch.homeTeamId ? finalMatch.awayTeamId : finalMatch.homeTeamId;
      addTier([championId]);
      addTier([runnerUp]);
    }
    const bronze = matches.find((match) => match.bracket === "thirdPlace");
    const bronzeTeams = new Set<string>();
    if (bronze && bronze.homeScore !== null && bronze.awayScore !== null) {
      const bronzeWinner = bronze.homeScore > bronze.awayScore ? bronze.homeTeamId : bronze.awayTeamId;
      const bronzeLoser = bronzeWinner === bronze.homeTeamId ? bronze.awayTeamId : bronze.homeTeamId;
      addTier([bronzeWinner]);
      addTier([bronzeLoser]);
      bronzeTeams.add(bronze.homeTeamId);
      bronzeTeams.add(bronze.awayTeamId);
    }
    const eliminatedByRound = new Map<number, string[]>();
    for (const match of matches.filter((item) => item.bracket === "winners" &&
      item.homeScore !== null && item.awayScore !== null)) {
      const loserId = match.homeScore! < match.awayScore! ? match.homeTeamId : match.awayTeamId;
      if (tiers.some((tier) => tier.includes(loserId)) || bronzeTeams.has(loserId)) continue;
      const group = eliminatedByRound.get(match.round) ?? [];
      group.push(loserId);
      eliminatedByRound.set(match.round, group);
    }
    for (const round of [...eliminatedByRound.keys()].sort((left, right) => right - left)) {
      addTier(eliminatedByRound.get(round)!);
    }
    if (system === "worldCup") {
      const qualified = new Set(knockoutTeamIds);
      const groupRanked = groups.flatMap((group) => group.standings.map((team, index) => ({
        ...team, groupNumber: group.groupNumber, groupPlace: index + 1
      }))).filter((team) => !qualified.has(team.teamId)).sort((left, right) =>
        left.groupPlace - right.groupPlace || right.points - left.points ||
        right.goalDifference - left.goalDifference || right.goalsFor - left.goalsFor ||
        left.groupNumber - right.groupNumber);
      for (const row of groupRanked) addTier([row.teamId]);
    }
  }

  const ranked: FinalPlacement[] = [];
  let rank = 1;
  for (const tier of tiers) {
    const end = rank + tier.length - 1;
    const rankLabel = rank === end ? String(rank) : `${rank}-${end}`;
    for (const teamId of tier) ranked.push({ rank, rankLabel, ...byTeam.get(teamId)! });
    rank = end + 1;
  }
  return ranked;
}

function saveGroupSession(
  db: Database.Database,
  campId: string,
  sessionId: string | null,
  body: unknown,
  response: Response
): void {
  const parsed = groupSaveInput.safeParse(body);
  if (!parsed.success) {
    response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Ungültige Gruppierungsdaten." });
    return;
  }
  const camp = getScheduleCamp(db, campId);
  if (!camp) {
    response.status(404).json({ error: "Camp nicht gefunden." });
    return;
  }
  const dateError = validateGroupEventDate(camp, parsed.data.eventDate);
  if (dateError) {
    response.status(400).json({ error: dateError });
    return;
  }
  if (new Set(parsed.data.teams.map((team) => team.name.toLocaleLowerCase("de"))).size !== parsed.data.teams.length) {
    response.status(400).json({ error: "Teamnamen müssen eindeutig sein." });
    return;
  }
  const registrationIds = parsed.data.teams.flatMap((team) => team.members
    .map((member) => member.registrationId).filter((id): id is string => Boolean(id)));
  const participantIds = parsed.data.teams.flatMap((team) => team.members
    .map((member) => member.participantId).filter((id): id is string => Boolean(id)));
  if (registrationIds.length > 0) {
    const active = getActiveGroupCandidates(
      db, campId, [...new Set(registrationIds)], parsed.data.eventDate, parsed.data.includeAbsent
    );
    if (active.length !== registrationIds.length) {
      response.status(400).json({
        error: parsed.data.includeAbsent
          ? "Jede Person muss für dieses Camp aktiv angemeldet sein."
          : "Jede Person muss am Gruppierungstag aktiv angemeldet und eingecheckt sein."
      });
      return;
    }
  }
  if (participantIds.length > 0) {
    const placeholders = [...new Set(participantIds)].map(() => "?").join(", ");
    const coaches = db.prepare(`SELECT COUNT(*) AS count FROM participants
      WHERE (is_coach = 1 OR is_caregiver = 1) AND id IN (${placeholders})`).get(...[...new Set(participantIds)]) as { count: number };
    if (coaches.count !== new Set(participantIds).size) {
      response.status(400).json({ error: "Alle ausgewählten Trainer müssen gültige Trainerprofile sein." });
      return;
    }
  }
  if ((parsed.data.mode === "temporarySkill" || parsed.data.mode === "temporarySkillDescending") &&
      parsed.data.teams.some((team) => team.members.some((member) => member.temporarySkill === null))) {
    response.status(400).json({ error: "Für alle Teilnehmenden wird im temporären Skill-Modus eine Einschätzung benötigt." });
    return;
  }
  if (sessionId && !db.prepare("SELECT id FROM group_sessions WHERE id = ? AND camp_id = ?").get(sessionId, campId)) {
    response.status(404).json({ error: "Gruppierungssitzung nicht gefunden." });
    return;
  }

  const id = sessionId ?? randomUUID();
  const save = db.transaction(() => {
    if (sessionId) {
      db.prepare(`UPDATE group_sessions SET name = ?, mode = ?, event_date = ?, team_count = ?, include_absent = ?,
        updated_at = CURRENT_TIMESTAMP WHERE id = ? AND camp_id = ?`)
        .run(parsed.data.name, parsed.data.mode, parsed.data.eventDate, parsed.data.teamCount,
          Number(parsed.data.includeAbsent), id, campId);
      db.prepare("DELETE FROM group_teams WHERE session_id = ?").run(id);
    } else {
      db.prepare(`INSERT INTO group_sessions
        (id, camp_id, name, mode, event_date, team_count, include_absent) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, campId, parsed.data.name, parsed.data.mode, parsed.data.eventDate, parsed.data.teamCount,
          Number(parsed.data.includeAbsent));
    }
    const insertTeam = db.prepare("INSERT INTO group_teams (id, session_id, name, team_order) VALUES (?, ?, ?, ?)");
    const insertMember = db.prepare(`INSERT INTO group_members
      (id, session_id, team_id, registration_id, participant_id, temporary_skill, member_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    parsed.data.teams.forEach((team, teamIndex) => {
      const teamId = randomUUID();
      insertTeam.run(teamId, id, team.name, teamIndex);
      team.members.forEach((member, memberIndex) => {
        insertMember.run(randomUUID(), id, teamId,
          member.registrationId ?? null, member.participantId ?? null,
          member.temporarySkill, memberIndex);
      });
    });
  });
  save();
  const savedSession = db.prepare(`SELECT id, name, mode, event_date AS eventDate, team_count AS teamCount,
    include_absent AS includeAbsent FROM group_sessions WHERE id = ?`).get(id) as {
      id: string; name: string; mode: string; eventDate: string; teamCount: number; includeAbsent: number;
    };
  response.status(sessionId ? 200 : 201).json({
    session: { ...savedSession, includeAbsent: Boolean(savedSession.includeAbsent) },
    teams: loadGroupTeams(db, id)
  });
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function csvCell(value: string): string {
  const safe = /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function getParticipant(db: Database.Database, id: string): ParticipantRecord | undefined {
  return db.prepare("SELECT * FROM participants WHERE id = ?").get(id) as ParticipantRecord | undefined;
}

function toParticipantDto(person: ParticipantRecord) {
  return {
    id: person.id,
    firstName: person.first_name,
    lastName: person.last_name,
    birthDate: person.birth_date,
    address: person.address,
    email: person.email,
    phone: person.phone,
    emergencyPhone: person.emergency_phone,
    isMember: person.is_member === 1,
    isCoach: person.is_coach === 1,
    isCaregiver: person.is_caregiver === 1,
    preferredFoot: person.preferred_foot,
    favoriteClub: person.favorite_club,
    homeClub: person.home_club,
    team: person.team,
    allergies: person.allergies,
    foodNotes: person.food_notes,
    notes: person.notes,
    createdAt: person.created_at,
    updatedAt: person.updated_at
  };
}

function todayWithinCamp(startsOn: string, endsOn: string): string | null {
  const today = germanCalendarDate();
  return today >= startsOn && today <= endsOn ? today : null;
}

function toCampDto(camp: CampRecord) {
  return {
    id: camp.id,
    title: camp.title,
    location: camp.location,
    startsOn: camp.starts_on,
    endsOn: camp.ends_on,
    description: camp.description,
    promoMarkdown: camp.promo_markdown,
    memberFee: camp.member_fee_cents / 100,
    nonMemberFee: camp.non_member_fee_cents / 100,
    dailyStart: camp.daily_start,
    dailyEnd: camp.daily_end,
    maxParticipants: camp.max_participants,
    isPublic: camp.is_public === 1,
    shirtAvailable: camp.shirt_available === 1,
    registrationOpen: camp.registration_open === 1,
    bankTransferEnabled: camp.bank_transfer_enabled === 1,
    paymentRecipient: camp.payment_recipient,
    paymentIban: camp.payment_iban,
    paymentBic: camp.payment_bic,
    paymentReference: camp.payment_reference,
    paymentLinkLabel: camp.payment_link_label,
    paymentLinkUrl: camp.payment_link_url,
    cashPayment: camp.cash_payment === 1,
    logoUrl: camp.logo_file_id ? `/api/camps/${camp.id}/logo` : null,
    flyerUrl: camp.flyer_file_id ? `/api/camps/${camp.id}/flyer` : null,
    flyerMimeType: camp.flyer_mime_type,
    flyerOriginalName: camp.flyer_original_name,
    createdAt: camp.created_at,
    updatedAt: camp.updated_at
  };
}

async function sendCampFlyer(
  fileId: string,
  mimeType: string,
  originalName: string,
  store: LocalFileStore,
  response: Response,
  cacheControl: string
): Promise<void> {
  try {
    const buffer = await store.read(fileId);
    response.set({
      "Content-Type": mimeType,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(originalName)}`,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff"
    }).send(buffer);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      response.status(404).json({ error: "Die gespeicherte Camp-Flyerdatei wurde nicht gefunden." });
      return;
    }
    throw error;
  }
}

async function sendLogo(fileId: string, store: LocalFileStore, response: Response): Promise<void> {
  try {
    const buffer = await store.read(fileId);
    const extension = path.extname(fileId);
    const mime = extension === ".jpg" ? "image/jpeg" : `image/${extension.slice(1)}`;
    response.set({ "Content-Type": mime, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
    response.send(buffer);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      response.status(404).json({ error: "Die Logo-Datei wurde nicht gefunden." });
      return;
    }
    throw error;
  }
}

async function sendBeamerAd(fileId: string, mimeType: string, store: LocalFileStore, response: Response): Promise<void> {
  try {
    const buffer = await store.read(fileId);
    response.set({
      "Content-Type": mimeType,
      "Content-Disposition": "inline",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }).send(buffer);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      response.status(404).json({ error: "Das Werbemedium wurde nicht gefunden." });
      return;
    }
    throw error;
  }
}

async function saveTournamentLogo(
  db: Database.Database, store: LocalFileStore, tournamentId: string, buffer: Buffer, mimeType: string
): Promise<void> {
  const fileId = await store.saveImage(buffer, mimeType);
  const existing = db.prepare("SELECT logo_file_id AS logoFileId FROM tournaments WHERE id = ?")
    .get(tournamentId) as { logoFileId: string | null } | undefined;
  if (!existing) throw new Error("Turnier nicht gefunden.");
  db.prepare("UPDATE tournaments SET logo_file_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(fileId, tournamentId);
  if (existing.logoFileId && existing.logoFileId !== fileId) {
    await store.remove(existing.logoFileId);
  }
}

async function saveTournamentBeamerAd(
  db: Database.Database, store: LocalFileStore, tournamentId: string, buffer: Buffer, mimeType: string
): Promise<void> {
  const existing = db.prepare("SELECT beamer_ad_file_id AS fileId FROM tournaments WHERE id = ?")
    .get(tournamentId) as { fileId: string | null } | undefined;
  if (!existing) throw new Error("Turnier nicht gefunden.");
  const fileId = await store.saveBeamerAd(buffer, mimeType);
  try {
    const updated = db.prepare(`UPDATE tournaments SET beamer_ad_file_id = ?, beamer_ad_mime_type = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(fileId, mimeType, tournamentId);
    if (!updated.changes) throw new Error("Turnier nicht gefunden.");
  } catch (error) {
    await store.remove(fileId);
    throw error;
  }
  if (existing.fileId && existing.fileId !== fileId) await store.remove(existing.fileId);
}

async function deleteTournamentBeamerAd(
  db: Database.Database, store: LocalFileStore, tournamentId: string, campId: string | null
): Promise<boolean> {
  const tournament = campId === null
    ? db.prepare(`SELECT beamer_ad_file_id AS fileId FROM tournaments WHERE id = ? AND camp_id IS NULL`)
      .get(tournamentId) as { fileId: string | null } | undefined
    : db.prepare(`SELECT beamer_ad_file_id AS fileId FROM tournaments WHERE id = ? AND camp_id = ?`)
      .get(tournamentId, campId) as { fileId: string | null } | undefined;
  if (!tournament) return false;
  if (campId === null) {
    db.prepare(`UPDATE tournaments SET beamer_ad_file_id = NULL, beamer_ad_mime_type = '',
      beamer_ad_enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND camp_id IS NULL`).run(tournamentId);
  } else {
    db.prepare(`UPDATE tournaments SET beamer_ad_file_id = NULL, beamer_ad_mime_type = '',
      beamer_ad_enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND camp_id = ?`).run(tournamentId, campId);
  }
  if (tournament.fileId) await store.remove(tournament.fileId);
  return true;
}

export async function prepareLocalStorage(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
}
