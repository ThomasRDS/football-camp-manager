# TeamCamp – Umsetzungsplan (Feinschliff nach Feedback)

## Punkt 1 – Auto-Aufklappen der Camp-Karte (rückgängig machbar)
**Annahme:** „Rückgängig machen" heißt: Der Nutzer kann die Karte wieder einklappen und die Entscheidung
überlebt einen Reload (kein dauerhafter Zustand, der allesfuture überschreibt).

- `public/app.js` → `renderPublicHome()`: `<details class="card public-camp-card" ...>` erhält das
  `open`-Attribut **nur**, wenn `result.camps.length === 1`.
- Zusätzlich: Klick auf `<summary>` toggelt `open` (Native-Browser-Verhalten) → Nutzer kann jederzeit
  wieder einklappen.
- Optional (Vorschlag): `sessionStorage`-Schlüssel `teamcamp-camp-expanded` merkt sich, ob der Nutzer
  die Karte manuell geöffnet/geschlossen hat; beim erneuten Rendern wird dieser Zustand wiederhergestellt.
  Nur bei `camps.length === 1` aktiv.
- Keine Änderungen an DB oder API nötig.

## Punkt 2 – Warteliste mit Admin-Kontrolle
**Annahme:** Wartelisten-Einträge bleiben eigenständig (`status = 'waitlist'` in `registrations`).
Der Admin entscheidet manuell, wer nachrückt – **keine** automatische Promotion.

- **DB (`src/db.ts`):** CHECK-Constraint `registrations.status` um `'waitlist'` erweitern.
  Migration analog `migrateTournamentBracketColumns`: Tabellen-Rebuild in Transaktion.
  Index bleibt gültig (`registrations_active_unique_idx` filtert weiter auf `'registered'`).
- **API (`src/application.ts`):**
  - `POST /api/public/registration-requests`: Wenn `campHasCapacity` false → **kein 409**, sondern
    Registration mit `status = 'waitlist'` anlegen (Eingangsbestätigung als `receipt`).
    `registration_requests`-Bestätigung bleibt unverändert (Anfrage-Workflow bleibt erhalten).
  - Neu: `POST /api/camps/:campId/waitlist/promote` (requireAuth, requireCsrf):
    `{ registrationId }` → prüft Kapazität, setzt `status = 'registered'`, schreibt `participant_logs`,
    queue-basierte Promotions-Mail. **Admin wählt explizit aus.**
  - `GET /api/camps/:campId/registrations`: gibt Wartelisten-Status mit zurück (Filter-Feld `status`).
- **Frontend (`public/app.js`):**
  - Camp-Anmeldung: Wenn alle Plätze belegt → Formular wechselt sichtbar in Warteliste
    (Hinweis-Banner + Button „Auf die Warteliste setzen").
  - Admin „Teilnehmende": Tab/Filter „Warteliste" (Zähler), Spalte „Nachrücken" mit Bestätigungsdialog.
  - Teilnehmer-Übersicht (`renderParticipants`) zeigt Status-Badge „Warteliste".

## Punkt 3 – Heimatverein & Mannschaft (optional)
- **DB:** `participants.home_club TEXT NOT NULL DEFAULT ''`, `participants.team TEXT NOT NULL DEFAULT ''`;
  `registration_requests` analog (für Anfrage-Durchreichung an Admin-Entscheidung).
- **API:** `participantInput` + `publicRegistrationRequestInput` um optionale Felder erweitern
  (Zod `.default("")`, max. 120 Zeichen, Trim). CSV-Export-Spalten ergänzen.
  `registrationApprovalEmail`-Werte um beide Felder erweitern.
- **Frontend:** Felder im öffentlichen Formular unter „Fußball, Gesundheit und Verpflegung" **als optional**
  gekennzeichnet (`(optional)`-Suffix im Label), `placeholder` und `title`-Tooltip:
  - Heimatverein: `placeholder="z. B. SG Westum/Löhndorf"`
  - Mannschaft: `placeholder="z. B. C2, E3 oder D1"`, `title="Beispiel: C2, E3 oder D1"`
  In Teilnehmer-Formular (Admin), Detailansicht, Camp-Teilnehmerliste und CSV-Export aufnehmen.
- **Nicht** in die Auswertungstabelle (Punkt 4) aufnehmen.

## Punkt 4 – Auswertungs-/Summen-Tabelle
- `public/app.js`: Wiederverwendbare Funktion `renderSummaryTable(rows, fields)`:
  - Zählt kategoriale Spalten: `preferredFoot` (links/rechts/beidseitig), `shirtSize`, `position`,
    `isMemberAtRegistration`, `paymentStatus`, `bestBadgeLevel`, `skill` (Histogramm optional).
  - **Nicht** `homeClub`/`team` (wie gewünscht).
  - Reagiert auf `visibleRegistrations()` (Suche/Filter/Sortierung) → passt sich dynamisch an.
  - Wird unter der Teilnehmenden-Tabelle in `renderCampRegistrations` und der globalen
    Teilnehmer-Übersicht (`renderParticipants`) gerendert.
- `public/styles.css`: `.summary-table`-Stil (kleine Zellen, horizontales Scroll auf Mobile).

## Punkt 5 – Zahlungsbestätigungsmail + Teilnehmer-Historie
**Annahme:** Wie alle anderen Vorlagen auch im Admin-Bereich (E-Mail-Verwaltung) bearbeitbar.

- **`src/email-templates.ts`:** `RegistrationEmailType` um `'payment'` erweitern; Default-Vorlage
  `payment` (Betreff „Zahlungseingang bestätigt: {{campTitle}}", Platzhalter wie `approved`);
  `registrationEmailPlaceholders.payment`.
- **DB:** CHECK-Constraint `registration_email_templates.email_type` um `'payment'` erweitern
  (Tabellen-Rebuild-Migration); `registration_email_outbox.email_type` CHECK um `'payment'` erweitern.
- **API:** `PATCH /api/registrations/:id/payment` (`paid: true`):
  - Zahlung status setzen, `participant_logs`-Eintrag („Zahlungseingang bestätigt & E-Mail versendet",
    Detail enthält Admin-ID), Mail via Queue (Punkt 6) einreihen.
  - `PUT /api/registrations/:id` (Payment-Status-Wechsel im Editor) similarly.
  - Response enthält `confirmationSent`-Flag für UI-Feedback.
- **Frontend:** Nach Klick auf „Bezahlt" → Toast/Notice „Zahlung verbucht, Bestätigungsmail in Versand".
  Admin-Seite „E-Mail-Verwaltung": neue Vorlage „Zahlungsbestätigung" (Markdown editierbar wie
  `approved`/`rejected`).

## Punkt 6 – E-Mail-Queue + sv-westum.de
- **DB (`src/db.ts`):** Neue Tabelle `email_queue`:
  ```sql
  CREATE TABLE IF NOT EXISTS email_queue (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,           -- 'registration_receipt' | 'registration_decision' | 'payment' | 'waitlist_promoted' | 'newsletter' | ...
    recipient TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    html_body TEXT NOT NULL DEFAULT '',
    inline_logo BLOB,
    inline_logo_content_type TEXT,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    sent_at TEXT
  );
  ```
- **Neues Modul `src/email-queue.ts`:**
  - `enqueueEmail(db, {...})` – schreibt in `email_queue`.
  - `processEmailQueue(db, mailer, options)` – Worker-Schleife: holt `pending` mit
    `next_retry_at <= now`, markiert `processing` (per `updated_at`-Timeout wie im Existing-Code),
    sendet via `mailer`, setzt `sent` oder `failed` + Backoff.
  - **Backoff:** Versuche 1–5: 5 min, 15 min, 60 min, 4 h, 24 h; danach `failed` (manuell retrybar).
  - Start im `src/server.ts` nach `app.listen` (setInterval ~30 s + sofortiger Lauf).
- **Integration:** `enqueueRegistrationEmail` schreibt zusätzlich in `email_queue` (bestehende
  `registration_email_outbox` bleibt für Retry-UI-Kompatibilität). Newsletter-Opt-in ebenfalls queue-basiert.
- **SMTP-Adresse:** `.env.example` um `CAMPS_SMTP_FROM=ferienfreizeit@sv-westum.de`-Hinweis ergänzen;
  Host `smtp.sv-westum.de` (oder wie vom Hoster vorgegeben). Konfiguration bleibt über Env-Variablen.
- **Basis-URL:** `getPublicBaseUrl(options.publicUrl)` liest `CAMPS_PUBLIC_URL` **pro Request** aus
  `process.env` → funktioniert bei Hoster-Wechsel, solange die Variable aktualisiert wird.
  Kein hartes Einbacken. Bestehende `CAMPS_PUBLIC_URL`-Mechanik beibehalten.

## Punkt 7 – Galerie-Passwortschutz / PIN
- **DB:** `camp_gallery_settings` um `access_code TEXT NOT NULL DEFAULT ''` und
  `access_enabled INTEGER NOT NULL DEFAULT 0 CHECK (access_enabled IN (0, 1))` erweitern.
  **Keine Komplexitätsregeln** – auch `2026` (4-stellig) oder kürzer erlaubt.
- **Session:** `SessionData` um `galleryAccess?: Record<string, true>` erweitern
  (freigeschaltete Camp-IDs, Session/Cookie-basiert, `maxAge` wie bestehende Session 8 h).
- **API (`src/application.ts`):**
  - `PUT /api/camps/:campId/gallery/settings`: Felder `accessEnabled`, `accessCode`
    (Zod: `z.string().max(20).default("")`, bei `accessEnabled === true` non-empty required).
  - `GET /api/camps/:campId/gallery` (öffentlich): Wenn `access_enabled = 1` und Session ohne
    Freischaltung → `{ camp, images: [], locked: true }` (keine Bild-URLs Preisgabe).
  - Neu: `POST /api/public/camps/:campId/gallery/unlock`: `{ code }` → timing-safe-Vergleich
    (analog `tokensMatch`), bei Erfolg `session.galleryAccess[campId] = true`.
  - `GET /api/public/camps/:campId/gallery/:imageId`: Bei aktivem Schutz + ohne Freischaltung → 403.
  - Bestehender Gast-Upload-Link bleibt von diesem Schutz unabhängig (anderer Mechanismus).
- **Admin-Frontend:** In `renderCampGallery` „Galerie-Freigaben"-Formular: Checkbox
  „Passwortschutz für öffentliche Galerie aktivieren" + Eingabefeld „Zugangscode/PIN"
  (kein Komplexitäts-Hinweis).
- **Öffentliches Frontend:** `renderPublicGallery` zeigt bei `locked: true` schlichtes
  Code-Eingabe-Formular; nach Erfolg Gallery neu laden.

## Deine Ideen – eingearbeitet
- **Warteliste-Mails:** Neue Vorlage `waitlist_promoted` in `email-templates.ts` + Template-CHECK
  erweitert. Admin kann sie in der E-Mail-Verwaltung bearbeiten. Promotions-Mail wird nur versendet,
  wenn der Admin einen Nachrücker **manuell** auswählt.
- **Auswertung überall:** Summen-Tabelle in `renderParticipants` (globale Teilnehmer-Übersicht) und
  `renderCampRegistrations` (Camp-Teilnehmende). Keine Zählung von Heimatverein/Mannschaft.

## Confirmierte Entscheidungen (Stand Feedback)
- a) Wartelisten-Anmeldung aus dem öffentlichen Formular wird **direkt als `waitlist`-Registration
  gespeichert** (ohne Admin-Freigabe), mit Eingangsbestätigung per E-Mail.
- b) Zahlungsmail wird bei **beiden Wegen** gesendet (expliziter „Zahlung eingegangen"-Button und
  Statuswechsel im Bearbeiten-Editor), aber **nur bei echtem open→paid-Wechsel**.
- Punkt 1 bleibt als Nutzer-Toggle umgesetzt (einklappbar + Reload merkt Zustand), keine separate
  Admin-Einstellung.

## Offene Design-Fragen / eigene Ansichten
1. **Punkt 1 „rückgängig machen":** Habe ich als „Nutzer kann Karte wieder einklappen + Reload merkt
   sich Zustand" interpretiert. Falls du stattdessen eine Admin-Einstellung („Auto-Aufklappen aus/an")
   meintest, sag Bescheid.
2. **Warteliste + Anfrage-Workflow:** Öffentliche Registrierungen laufen aktuell über
   `registration_requests` (Admin muss freigeben). Wartelisten-Anfragen sollen denselben Weg gehen
   (d.h. auch Warteliste-Anfragen müssen vom Admin freigegeben werden) oder direkt als
   `waitlist`-Registration angelegt werden (ohne Admin-Freigabe, aber mit `participant_logs`)?
   Mein Vorschlag: **Direkt als `waitlist`** (Anfrage-Workflow bleibt für reguläre Plätze),
   da die Warteliste ohnehin keine Kapazität beansprucht.
3. **Zahlungsmail-Trigger:** Nur bei `PATCH /payment` (expliziter „Zahlung eingegangen"-Button) oder
   auch bei `PUT /registrations/:id` wenn der Status im Editor auf „Bezahlt" wechselt?
   Vorschlag: **Beide**, aber die Mail nur wenn der Status tatsächlich `open → paid` wechselt.
4. **Base-URL-Frage:** Ja, die Funktionen kommen damit klar. `CAMPS_PUBLIC_URL` wird bei jedem
   Newsletter/QR-Code-Aufruf neu aus der Umgebung gelesen. Beim Hoster-Wechsel einfach die
   Umgebungsvariable anpassen, kein Code-Eingriff. QR-Codes, Unsubscribe-Links und öffentliche
   Galerie-Links funktionieren dann automatisch mit der neuen Basis-URL.
5. **`email_queue` vs. `registration_email_outbox`:** Beide Systeme coexistieren. Die Outbox bleibt
   für die bestehende Retry-UI (Anfrage-Entscheidungen), die neue Queue übernimmt alle anderen Mails
   (Payment, Promotions, Newsletter). Langfristig könnte man konsolidieren, aber das wäre ein
   separater Refactor.
