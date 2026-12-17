# TeamCamp – Umsetzungsplan v2 (inkl. neuer Forderungen)

Stand: Analyse von [`src/application.ts`](../src/application.ts), [`public/app.js`](../public/app.js), [`public/styles.css`](../public/styles.css), [`public/index.html`](../public/index.html) und [`README.md`](../README.md).

## Ausgangslage (Kurzbewertung)

TeamCamp ist funktional sehr weit entwickelt. Die drei Baustellen:

| Bereich | Befund |
|---|---|
| Code-Struktur | [`src/application.ts`](../src/application.ts) hat **7.222 Zeilen**; [`public/app.js`](../public/app.js) ist ein Monolith mit mind. 14 großen Render-Funktionen |
| Konsistenz | Camp-Turniere und eigenständige Turniere haben unterschiedlichen Reifegrad (Turnierbaum vs. Tabelle, Schedule-Editor fehlt bei Standalone) |
| UX-Mängel (vom Nutzer konkret benannt) | Teilnehmerliste zu breit, Zahlung im falschen Kontext, Beamer-Layout starr, Formular-oben-Mobile-Problem, Login-Falle, Geschwister-Anmeldung, Stundenplan-Offset-Bug, veraltete Camp-Daten nach Save |

## Roadmap-Übersicht

```mermaid
graph TD
    A[Phase 1: Schnelle UX-Fixes und Bugs] --> B[Phase 2: Struktur refactoring]
    B --> C[Phase 3: Feature-Erweiterungen]
    C --> D[Phase 4: Betrieb und Monitoring]

    A --- A1[Login-Navigation und Dashboard-URLs]
    A --- A2[Camp-Daten Refresh nach Save]
    A --- A3[Stundenplan-Raster-Offset]
    A --- A4[Galerie-Reload-Hinweis]
    A --- A5[Beamer Pause und Live-Badge]
    A --- A6[Neue-Person-Button im Camp]

    B --- B1[Bugfixes und Struktur parallel]
    B --- B2[Modul-Splitting Backend]
    B --- B3[Frontend-Module]

    C --- C1[Teilnehmerliste kompakt und Modal-Pattern]
    C --- C2[Zahlung in Modal und Finanzen]
    C --- C3[Mobile Reihenfolge Formular hinter Neu]
    C --- C4[Standalone-Turniere an Camp-Turniere angleichen]
    C --- C5[Beamer dynamisches Spieldesign]
    C --- C6[Geschwister-Anmeldung]

    D --- D1[Tests ausbauen]
    D --- D2[Health und Backups]
```

---

## Phase 1 – Schnelle UX-Fixes & Bugs (hoher Impact, geringer Aufwand)

### 1.1 Login-Navigation reparieren (`renderLogin` / `hashchange`)

**Problem:** Klick auf „Anmelden" setzt via `preventDefault()` nicht einmal den Hash auf `#login`. Der `hashchange`-Listener fängt nur `window.location.hash === "#login"` ab – beim Browser-Zurück von `#login` nach `""` passiert nichts, man bleibt in der Login-Seite hängen.

**Fix:**
- In `renderLogin()` einen „Zurück zur Startseite"-Button einfügen.
- Im `hashchange`-Listener den leeren Hash explizit behandeln und auf die Startseite rendern.
- Sicherstellen dass `a[href="#login"]` den Hash korrekt setzt oder direkt `navigateAppRoute("login")` aufruft.

### 1.2 „Zum Dashboard"-Button in Benutzerverwaltung (URL-Update)

**Problem:** `#users-dashboard` und `#nav-password` rufen `renderDashboard` / `renderPasswordForm` direkt auf, ohne `navigateAppRoute()` → bei Reload landet man wieder auf `#users`.

**Fix:** Nach jedem dieser Handler `navigateAppRoute("dashboard")` bzw. den passenden Route-Namen aufrufen, damit die URL synchron bleibt.

### 1.3 Camp-Daten nach Bearbeiten/Logo-Upload neu laden (`renderCampForm` / `uploadLogo`)

**Problem:** Nach `PUT /api/camps/:id` oder Logo-Upload wird `renderCampHome()` / `navigateCampModule()` aufgerufen, aber das globale `camps`-Array bleibt veraltet → alter Titel, alte Zeiten, altes Logo sichtbar bis F5.

**Fix:** Nach erfolgreichem Speichern/Upload in beiden Flows:
```javascript
camps = (await api("/api/camps")).camps;
```
ausführen, bevor das UI neu gerendert wird.

### 1.4 Stundenplan-Raster-Offset (`renderSchoolSchedule` / `styles.css`)

**Problem:** Bei Camp-Start 08:30 zeichnet das `repeating-linear-gradient`-Hintergrundraster Linien im 60-Minuten-Takt ab 08:30, während `hourLabels` bei 09:00, 10:00 beschriftet → Linien und Labels laufen auseinander.

**Fix:**
- `background-position-y` dynamisch setzen: `-(start % 60) / 60 * stundenhöhe`.
- Termine **vor** dem Camp-Start müssen weiterhin dargestellt werden (als Sonderfall behandeln – möglicherweise eigener Abschnitt „Außerhalb der Kernzeit" oben im Raster).

### 1.5 Galerie-Upload nach Page-Reload (`?gallery-upload=...#<token>`)

**Problem:** `history.replaceState(null, "", "/")` räumt den Token sofort aus der URL. versehentliches Neuladen → Upload-Formular weg, QR-Code muss erneut gescannt werden.

**Fix (zwei Optionen, beide umsetzbar):**
1. **Hinweis-Text** unter dem Upload-Formular: „Für weitere Fotos QR-Code erneut scannen oder Seite nicht neu laden."
2. **sessionStorage-Fallback:** Token vor dem `replaceState` in `sessionStorage.setItem("gallery-token", ...)` sichern; beim erneuten Laden der Seite prüfen und Formular wiederherstellen. sessionStorage ist tab-spezifisch und wird beim Schließen des Tabs verworfen – sichert den Datenschutz.

### 1.6 Beamer: Pause/Weiter und Live-Badge

**Problem:** Kein Pause-Button für Siegerehrung/Durchsage. `draw()` ersetzt alle 12 Sekunden `appRoot.innerHTML` → Tastaturfokus springt verloren, bei WLAN-Wackler Toast-Fehler every 12s.

**Fix:**
- **Pause/Weiter-Button** + **Leertaste** als Toggle. Im Pause-Modus wird `draw()` nicht aufgerufen, die aktuelle Anzeige bleibt stehen.
- **Fehler-Badge statt Toast:** Klein „Live / Aktualisiert um HH:MM"-Badge im Beamer-Footer. Bei Fehler: Badge wird rot „Verbindung unterbrochen – neuer Versuch in 12s", kein Toast-Spam. Fokus-Verlust durch `innerHTML`-Ersetzung vermeiden durch gezieltes Update nur des Datenbereichs (Selector-basiert statt komplett neu rendern) oder Fokus nach `draw()` auf den Beamer-Container zurücksetzen.

### 1.7 „Neue Person anlegen" im Camp (fehlender Button)

**Problem:** In `renderCampRegistrations` liegt `#new-from-camp` innerhalb des `available.length ? ... : ...`-Blocks. Bei leerem Pool oder wenn alle Pool-Personen bereits angemeldet sind, gibt es den Button nicht.

**Fix:**
- `#new-from-camp` aus dem Bedingungsblock herausziehen und immer anzeigen (als eigenständige Aktion unter/über der Liste).
- In `renderParticipantForm(null, returnToCamp)`: `#cancel` soll bei `returnToCamp` dorthin zurücknavigieren statt immer `renderParticipants()` aufzurufen.
- Nach dem Anlegen aus dem Camp-Kontext: neu angelegte Person automatisch im Dropdown auswählen und den Anmelde-Dropdown-Refresh triggern (optional: direkt den Anmeldedialog für diese Person öffnen).

---

## Phase 2 – Struktur-Refactoring (technische Schulden)

### 2.1 Backend: `src/application.ts` in Module aufteilen

Zielstruktur:

```mermaid
graph LR
    app[src/application.ts als Composition Root] --> auth[modules/auth.ts]
    app --> camps[modules/camps.ts]
    app --> participants[modules/participants.ts]
    app --> attendance[modules/attendance.ts]
    app --> tournaments[modules/tournaments.ts]
    app --> finances[modules/finances.ts]
    app --> media[modules/media.ts]
    app --> newsletter[modules/newsletter.ts]
    app --> pdf[modules/reports-pdf.ts]
    app --> dbmod[modules/db-schema.ts]
```

Schritte: Zod-Schemas pro Domain extrahieren, Router als `express.Router()`, PDF nach `reports-pdf.ts`, `application.ts` bleibt Composition Root. Nach jedem Teil-Schritt `npm test`.

### 2.2 Frontend: `public/app.js` in ES-Module aufteilen

Aufteilen in `api.js`, `state.js`, `views/*.js` (camps, tournaments, attendance, participants, finances, media, users). Nativer Browser-ES-Import (`<script type="module">`) – kein Build-System nötig.

### 2.3 Tests ausbauen

- API-Integrationstests mit `supertest` (bereits vorhanden) für Kernrouten.
- E2E-Grundablauf mit Playwright.

### 1.8 Öffentliche Galerie: Download, Startbild und Diashow-Steuerung

**Problem:** Die öffentliche Galerie zeigt Bilder nur zur Ansicht, ohne Download-Möglichkeit. Die Diashow startet aktuell manuell über den Button „Diashow starten", aber es gibt keinen bewusst gewählten Startbild – beim Laden wird immer `images[0]` angezeigt. Wer die Seite für eine Vorführung vorbereitet, kann nicht gezielt ein bestimmtes Bild als Startbild setzen.

**Fix (drei Teilpunkte):**
1. **Download-Button in öffentlicher Ansicht:** Unter jedem angezeigten Bild (oder im Lightbox/Feature-Bereich) einen Button „Bild herunterladen" einfügen, der das Originalbild über `<a download>` oder `fetch()` + `URL.createObjectURL()` bereitstellt. Bei kleinen Bildern (unter ~2 MB) direkt als Link; bei großen über Fetch mit Blob-Download, damit der Browser nicht navigiert.
2. **Zufallsbild als Startbild statt immer `images[0]`:** Beim Laden der öffentlichen Galerie wird ein zufälliges Bild ausgewählt (oder das erste, falls nur eines existiert) und sofort als Startbild angezeigt – aber die Diashow startet **nicht automatisch**. Nur der Startbild-Anzeigemodus ändert sich.
3. **Diashow bewusst wählbar:**
   - Der Button „Diashow starten" bleibt, aber es wird zusätzlich eine **Auswahlmöglichkeit** für den Startpunkt der Diashow eingebaut: Ein Klick auf ein Thumbnail (oder ein „Hier starten"-Button im Feature-Bereich) setzt den Startindex und startet die Diashow ab diesem Bild.
   - Alternativ: Dropdown „Diashow starten ab: [Bild 1] [Bild 2] …" oder direkter Klick auf ein beliebiges Thumbnail, das dann als Startbild dient und die Diashow startet.
   - Die bestehende Zufallsmodus-Checkbox bleibt erhalten.

**Code-Verortung:** [`public/app.js`](../public/app.js) `renderPublicGallery` ab Zeile 854; Thumbnails ab Zeile 878, Diashow-Logik ab Zeile 888.

---

## Phase 3 – Feature-Erweiterungen & UX-Patterns

### 3.1 Teilnehmerliste kompakt machen (`renderParticipants`)

**Forderungen:**
- Kleinere Darstellung in der Breite
- Abfrage/Umschalter für **Anzeige-Spalten** (Nutzer wählt welche Spalten sichtbar sind)

**Umsetzung (entschlossen: nur Presets):**
- **Drei feste Presets** als Umschalter über der Tabelle: „Kompakt" / „Standard" / „Ausführlich".
  - *Kompakt:* Name, Geburtsdatum, Mitgliedschaft, Zahlung, Trikotgröße, Position
  - *Standard:* Kompakt + Telefon, E-Mail, Adresse, Skill, Abzeichen
  - *Ausführlich:* Standard + Notfallkontakt, Allergien, Essenshinweise, Hinweise
- Auswahl in `localStorage` speichern (`teamcamp-participant-preset`), Standard = Standard.
- Kritische Spalten (Name, Geburtsdatum, Camp-Zugehörigkeit, Zahlung) sind in jedem Preset immer sichtbar.
- Kompaktere Tabellenzellen: weniger Padding, kürzere Spaltenbreiten pro Preset.

### 3.2 Teilnehmer-Modal für „Ändern" und „Bezahlen"

**Forderungen:**
- Kleine Buttons pro Teilnehmer: „Ändern" und „Bezahlen"
- Öffnendes Modal statt Inline-Formular oder Seiten-Scroll
- **Zahlung raus aus der Teilnehmer-Übersicht** → Buttons entfernen
- Zahlungsfunktion stattdessen in der **Finanz-Übersicht** des Camps verorten

**Umsetzung:**
- In `renderParticipants`: pro Teilnehmer-Zeile zwei Icon-Buttons einfügen (Stift für Ändern, Geld-Symbol für Bezahlen – aber nur in der Finanzansicht).
- `<dialog>`-Overlay für Bearbeitungs-Modal (statt Scroll zum Formular): behält Scroll-Position auf langen Listen.
- Bearbeitung: `renderParticipantForm(person)`-Inhalt in Modal laden statt seitlich.
- Bezahlen: Button nur in der Camp-Finanzansicht (`renderCampFinances`) bei jedem offenen Beitrag einfügen, der dann das Zahlungs-Modal öffnet. In der Teilnehmer-Übersicht entfallen die Zahlungs-Buttons komplett.

### 3.3 Einheitliches `<dialog>`-Edit-Pattern

**Problem:** Finanzen & Training scrollen zum Formular oben; Abzeichen & Anmeldungen öffnen Editor unter der Tabelle. Inkonsistent und auf langen Listen verloren.

**Fix:** Globales `<dialog>`-Modal-Pattern einführen:
- `openEditDialog(contentHtml, onSubmit)` als Utility-Funktion.
- Alle Bearbeitungs-Flows (Teilnehmer, Buchungen, Trainungsressourcen, Abzeichen, Anmeldungen) nutzen dieses Modal.
- Scroll-Position bleibt erhalten, kein „Wo bin ich jetzt?"-Verlust.

### 3.4 Mobile-Reihenfolge: Arbeitsliste zuerst, Formular versteckt

**Betroffene Bereiche:** `renderCampFinances`, `renderCampBadges`, `renderTrainingResources`, `renderStandaloneTournaments`

**Fix:**
- Erstellungsformular hinter Button „+ Neu" oder eingeklapptes `<details>` verstecken – exakt wie bei `#public-registration-toggle` auf der Startseite.
- Mobil: Liste ist sofort sichtbar; Formular klappt bei Bedarf auf.
- Desktop: kann weiterhin beides zeigen (Responsive-Decision).

### 3.5 Standalone-Turniere an Camp-Turniere angleichen

**Problem:** Camp-Turniere haben SVG-Turnierbaum (`renderKnockoutBracket` / `renderDoubleEliminationBracket`) und `renderTournamentScheduleEditor`. Eigenständige Turniere zeigen K.-o.-Spiele nur als Tabelle (`renderStandaloneMatches`) und haben keinen nachträglichen Zeitplan-Editor.

**Fix (entschlossen: Umschalter Tabelle/Baum):**
- Bestehende `renderStandaloneMatches` beibehalten, zusätzlich Bracket-Ansicht via `renderKnockoutBracket` / `renderDoubleEliminationBracket` einbinden.
- **Umschalter „Tabelle / Turnierbaum"** über der Ansicht (wie bei anderen Listenansichten), Präferenz in `localStorage`.
- `renderTournamentScheduleEditor` auch für eigenständige Turniere verfügbar machen (die Funktion ist camp-unabhängig nutzbar, wenn Tournament-Datenstruktur identisch ist).
- Ziel: identische User-Experience für beide Turnier-Typen.

### 3.6 Beamer dynamisches Spieldesign

**Problem:** Beamer zeigt immer nur einen Spieltag; bei wenigen Spielen bleibt viel Bildschirmplatz ungenutzt.

**Fix (entschlossen: rein automatisch):**
- Dynamische Spaltenanzahl berechnen: `Math.max(1, Math.floor(screenWidth / minMatchCardWidth))`.
- So viele Spieltage nebeneinander anzeigen wie reinpassen, erst dann automatisch zur nächsten Seite blättern (keine manuelle Bedienung nötig).
- Reagiert auf Fenstergröße (`ResizeObserver` oder `resize`-Listener) und Spieleanzahl.
- Bestehende Auto-Rotation (alle 20 Sekunden) bleibt, aber jetzt pro „Seite" (Spieltag-Gruppe) statt pro einzelnem Spieltag.
- **Kein manueller Paginierungs-Button** – das Layout passt sich automatisch an; nur die Pause/Weiter-Funktion aus Phase 1.6 unterbricht die Rotation.

### 3.7 Geschwister-Anmeldung erleichtern

**Problem:** Eltern mit mehreren Kindern müssen im öffentlichen Formular jedes Mal alle Kontaktdaten neu eingeben.

**Fix (entschlossen: nur Browsersitzung):**
- Nach dem Absenden der ersten Anmeldung: Success-Message mit Button **„Weiteres Kind mit denselben Kontaktdaten anmelden"**.
- Klick füllt Sorgeberechtigten-, Notfall-, Adress- und Einwilligungs-Felder mit den letzten Werten vor, nur Kind-spezifische Felder (Name, Geburtsdatum, Trikotgröße, Position, etc.) bleiben leer.
- Kontaktdaten werden für die Dauer der Browsersitzung in `sessionStorage` Vormerkt (Tab-spezifisch, beim Schließen des Tabs verworfen – DSGVO-konform, keine dauerhafte Persistenz).
- Beim nächsten Tab-Wechsel oder Neuladen in derselben Sitzung werden die Kontaktdaten aus `sessionStorage` wiederhergestellt.

---

## Phase 4 – Betrieb, Qualität & Monitoring

### 4.1 Health- und Readiness-Endpoint

- `GET /healthz` (Prozess), `GET /readyz` (DB erreichbar) für Cloudflare-Tunnel-/Uptime-Monitoring.

### 4.2 Automatische Backups

- Geplanter Job: `VACUUM INTO` für SQLite + Upload-Ordner-Kopie, tägliche Sicherung mit Aufbewahrungsregel (7 Tage / 4 Wochen).
- Optional: Admin-UI-Button „Jetzt sichern" mit Download.

### 4.3 Outbox-Monitoring & strukturierte Logs

- Badge im Dashboard mit Anzahl fehlgeschlagener Versandversuche.
- Request-ID pro Anfrage für Fehlersuche im Container.

---

## Empfohlene Umsetzung

```mermaid
graph LR
    P1[Phase 1: 7 Fixes] --> P2[Phase 2: Refactoring]
    P2 --> P3[Phase 3: 7 Features]
    P3 --> P4[Phase 4: Betrieb]
```

**Begründung:** Phase 1 sind allesamt isolierte, kleinere Fixes mit hohem Nutzer-Nutzen und geringem Risiko – sie können sofort umgesetzt werden und verbessern die App direkt. Phase 2 bereitet die Codebasis vor, damit Phase 3-Features nicht auf einem instabilen Fundament bauen.

## Getroffene Entscheidungen

| # | Frage | Entscheidung | Auswirkung |
|---|---|---|---|
| 1 | Spaltenauswahl Teilnehmer | **Nur Presets** (Kompakt/Standard/Ausführlich) | 3.1 – einfacher, weniger UI-Komplexität |
| 2 | Beamer-Paginierung | **Automatisch** nach Resize | 3.6 – kein manueller Paginierungs-Button |
| 3 | Geschwister-Daten | **Nur Browsersitzung** (sessionStorage) | 3.7 – DSGVO-konform, keine dauerhafte Persistenz |
| 4 | Standalone-Turnier-Baum | **Umschalter Tabelle/Baum** | 3.5 – bestehende Tabelle bleibt, Baum als Alternative |
