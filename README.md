# TeamCamp · football-camp-manager

TeamCamp ist eine lokale Webanwendung zur Planung von Fußball-Feriencamps. Sie enthält sichere Anmeldung, zwei Benutzerrollen, rollenfähige Konten, Camp-Stammdaten, Teilnehmerprofile, getrennte Trainer-/Betreuerprofile, Camp-Anmeldungen mit historischen Gebührenwerten, tägliche Anwesenheit, Zahlungsstatus, Dashboard-Kennzahlen, öffentliche Camp-Karten und lokale Camp-Logo-Dateien.

## Technologie und Architektur

- TypeScript und Express 5 für HTTP/API und serverseitige Berechtigungsprüfungen.
- SQLite mit `better-sqlite3`; Datenbank, Sitzungen und hochgeladene Dateien liegen lokal.
- `bcryptjs` für Passwort-Hashes, `express-session` für serverseitige Sitzungen.
- Geschäftsregeln werden im API-Layer validiert; das Frontend greift ausschließlich über JSON-Endpunkte zu.
- Uploads liegen unter `CAMPS_DATA_DIR/uploads`, erhalten zufällige IDs und werden nicht über einen frei wählbaren Dateipfad ausgeliefert.
- Camp-Tage werden als reine ISO-Kalenderdaten gespeichert; Uhrzeiten als lokale HH:mm-Werte. Die Oberfläche, automatische E-Mails und PDF-Daten verwenden deutsche Datumsformate (TT.MM.JJJJ); Camp-Tagesgrenzen richten sich nach Europe/Berlin.

## TeamCamp-Auftritt und rechtliche Seiten

Das feste TeamCamp-Logo und Icon liegen unter `public/`; das Logo wird auch in ausgehenden E-Mails als kleines eingebettetes Bild verwendet. Die Website enthält Impressum und Datenschutzhinweise, die im Footer verlinkt sind. Die Rechtstexte müssen vor dem Live-Betrieb auf den konkreten Betreiber, Hosting- und E-Mail-Anbieter sowie die tatsächlichen Abläufe geprüft werden. Das Impressum enthält entsprechend der Betreiberangabe keine Anschrift; für ein rechtssicheres Impressum kann eine ladungsfähige Anschrift erforderlich sein.

Die ausgelieferten Browserdateien (`public/`), also HTML, CSS und JavaScript, können Besucher technisch immer einsehen. Das lässt sich bei einer Webanwendung nicht zuverlässig verhindern und ist keine Sicherheitsgrenze. Serverseitiger TypeScript-Code, Konfiguration und Datenbank liegen außerhalb des statischen Verzeichnisses und werden nicht als Website-Dateien ausgeliefert. Geheimnisse gehören ausschließlich in geschützte Umgebungsvariablen oder Deployment-Secrets.

## Voraussetzungen und Start

Benötigt wird Node.js 20.11 oder neuer.

```powershell
npm install
npm run bootstrap-admin
npm run dev
```

Vor `npm run bootstrap-admin` in derselben PowerShell-Sitzung ein einmaliges Administratorkonto setzen:

```powershell
$env:CAMPS_BOOTSTRAP_ADMIN_USERNAME = "camp-admin"
$env:CAMPS_BOOTSTRAP_ADMIN_PASSWORD = Read-Host "Einmaliges starkes Bootstrap-Passwort"
npm run bootstrap-admin
Remove-Item Env:CAMPS_BOOTSTRAP_ADMIN_PASSWORD
```

Das Bootstrap-Kommando legt keinen Standardnutzer an und verweigert die Anlage, sobald bereits ein Administrator existiert. Das Bootstrap-Passwort sollte nicht als Kommandozeilenargument oder in Dateien hinterlegt werden.

Danach unter <http://localhost:3000> öffnen. Falls die Anwendung neu gestartet wird, denselben `CAMPS_SESSION_SECRET` wieder setzen.

## Podman und Cockpit

Die Anwendung läuft als einzelner Podman-Container; SQLite-Datenbank, Sitzungsschlüssel und Uploads liegen dauerhaft im benannten Volume `football-camp-manager-data`. Für den Betrieb sind Podman und ein Compose-Provider (`podman-compose` oder `docker-compose`) erforderlich. Der App-Container tritt dem bestehenden externen Podman-Netz `podman` bei, damit ein Cloudflare-Tunnel-Container im selben Netz ihn per Container-Alias erreichen kann. Das Netzwerk muss bereits existieren.

1. Das Projekt liegt auf deinem Podman-Host unter `/home/thomas/fussballcamp`. Im Terminal oder Cockpit-Terminal dorthin wechseln und den aktuellen Stand laden:

   ```sh
   cd /home/thomas/fussballcamp
   git pull --ff-only origin main
   ```

2. Falls noch keine lokale Konfiguration existiert, die Vorlage kopieren. Eine vorhandene `.env` dabei **nicht überschreiben**, denn sie enthält die SMTP-Zugangsdaten:

   ```sh
   test -f .env || cp .env.example .env
   ```

3. `.env` mit einem Editor bearbeiten und `CAMPS_PUBLIC_URL=https://fussballcamp.wittenborg.qzz.io` setzen. Deine vorhandenen SMTP-Werte können dort bleiben. `.env` ist lokal und wird nicht in Git übernommen.
4. Container bauen und starten:

   ```sh
   podman compose up -d --build
   ```

5. Den ersten Administrator einmalig über ein Terminal auf dem Podman-Host (oder das Cockpit-Terminal) anlegen. Die Zugangsdaten werden ohne Klartext in der Shell-Historie abgefragt:

   ```sh
   read -r -p "Administrator-Benutzername: " CAMPS_BOOTSTRAP_ADMIN_USERNAME
   read -r -s -p "Administrator-Passwort (mindestens 12 Zeichen): " CAMPS_BOOTSTRAP_ADMIN_PASSWORD
   printf '\n'
   export CAMPS_BOOTSTRAP_ADMIN_USERNAME CAMPS_BOOTSTRAP_ADMIN_PASSWORD
   podman exec --env CAMPS_BOOTSTRAP_ADMIN_USERNAME --env CAMPS_BOOTSTRAP_ADMIN_PASSWORD football-camp-manager node /app/dist/bootstrap-admin.js
   unset CAMPS_BOOTSTRAP_ADMIN_USERNAME CAMPS_BOOTSTRAP_ADMIN_PASSWORD
   ```

   Auf einem Windows-Podman-Host kann stattdessen PowerShell verwendet werden:

   ```powershell
   $env:CAMPS_BOOTSTRAP_ADMIN_USERNAME = Read-Host "Administrator-Benutzername"
   $securePassword = Read-Host "Administrator-Passwort (mindestens 12 Zeichen)" -AsSecureString
   $passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
   try {
       $env:CAMPS_BOOTSTRAP_ADMIN_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
       podman exec --env CAMPS_BOOTSTRAP_ADMIN_USERNAME --env CAMPS_BOOTSTRAP_ADMIN_PASSWORD football-camp-manager node /app/dist/bootstrap-admin.js
   }
   finally {
       [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
       $securePassword.Dispose()
       Remove-Item Env:CAMPS_BOOTSTRAP_ADMIN_USERNAME -ErrorAction SilentlyContinue
       Remove-Item Env:CAMPS_BOOTSTRAP_ADMIN_PASSWORD -ErrorAction SilentlyContinue
   }
   ```

Die Anwendung ist nach dem Start unter `http://<Podman-Host>:3000` erreichbar. Der Port ist damit auch im LAN erreichbar; wenn das nicht gewünscht ist, den Zugriff auf Port 3000 per Host-Firewall begrenzen. In Cockpit unter `https://<Podman-Host>:9090/podman` lassen sich Container, Logs und Status verwalten; Build und Start erfolgen über `podman compose` im Projektverzeichnis. Beim Aktualisieren des Quellstands `podman compose up -d --build` erneut ausführen. Das Datenvolume bleibt dabei erhalten. Für Backups die Anwendung stoppen und das gesamte Volume sichern; Datenbankdatei und Uploads gehören zusammen.

### Öffentlich erreichbar über den vorhandenen Cloudflare Tunnel

Da WordPress bereits über Cloudflare unter `cms.wittenborg.qzz.io` erreichbar ist, kann der vorhandene Tunnel und dieselbe DNS-Zone verwendet werden.

1. Der Host-Port 3000 wird vom App-Container auf dem Podman-Host veröffentlicht. Dadurch muss der Cloudflare-Connector nicht im selben Podman-Netzwerk laufen.
2. In `/home/thomas/fussballcamp/.env` muss `CAMPS_PUBLIC_URL=https://fussballcamp.wittenborg.qzz.io` gesetzt sein. Deine SMTP-Werte dürfen in dieser lokalen Datei verbleiben. Sie enthält Secrets und darf nicht in GitHub hochgeladen werden.
3. Im **bestehenden** Tunnel unter **Zero Trust → Networks → Tunnels** eine weitere **Public Hostname / veröffentlichte Anwendung** hinzufügen:
   - Subdomain: `fussballcamp`
   - Domain: `wittenborg.qzz.io`
   - Typ: `HTTP`
   - Ziel / Service: `http://192.168.100.116:3000` (Host-IP des Podman-Servers; bei geänderter IP anpassen)
4. Die passende DNS-Route für `fussballcamp.wittenborg.qzz.io` im Cloudflare-Tunnel/DNS-Bereich anlegen lassen bzw. prüfen. Bei einer **Public Hostname**-Route erstellt Cloudflare den DNS-Eintrag üblicherweise mit; dieselbe DNS-Verwaltung wie beim WordPress-Host verwenden.
5. Änderungen am Container übernehmen: `cd /home/thomas/fussballcamp && podman compose up -d --build`. Die Webseite ist danach über `https://fussballcamp.wittenborg.qzz.io` erreichbar. Cockpit bleibt außerhalb des Tunnels und sollte zusätzlich per Firewall/VPN geschützt werden.

Der Cloudflare-Tunnel stellt HTTPS für Besucher bereit; der Connector erreicht die App über die LAN-Adresse des Podman-Hosts und den veröffentlichten Port 3000. `CAMPS_PUBLIC_URL` muss exakt der öffentlichen HTTPS-Adresse entsprechen; sie wird für Newsletter- und Bestätigungslinks sowie QR-Codes benötigt. Ohne diese Einstellung werden die betreffenden Funktionen absichtlich nicht auf einen ungeprüften Request-Host zurückfallen. **Cockpit auf Port 9090 niemals als Tunnelziel eintragen.**

Für öffentliche Anmelde- und Newsletter-Anfragen begrenzt die Anwendung die Rate auf fünf Anfragen pro IP und Stunde; ein CAPTCHA oder eine Cloudflare-/Hoster-Bot-Challenge ist nicht integriert. Zusätzlichen Bot-Schutz kann der Hoster bzw. Cloudflare über WAF-Regeln, Rate Limits oder eine Challenge bereitstellen. Das wirkt nur, wenn der Traffic tatsächlich durch diese Schutzschicht läuft: Der veröffentlichte Port 3000 muss per Host-Firewall gegen direkte Zugriffe aus dem Internet abgesichert werden, sonst kann ein direkter Aufruf den Tunnel umgehen. Bei einer Challenge für API-POSTs vorher prüfen, dass das Anmeldeformular weiterhin funktioniert.

Container und Volume lassen sich gezielt mit `podman compose down` stoppen. Das benannte Datenvolume wird dadurch nicht gelöscht. `podman compose down -v` würde dagegen auch die Datenbank und Uploads löschen und sollte nur bei ausdrücklich gewünschtem Datenverlust verwendet werden.

## Betrieb, Monitoring und Backups

Die Anwendung stellt zwei öffentliche Monitoring-Endpunkte bereit, die für Uptime-Prüfungen (z. B. Cloudflare Tunnel, Uptime-Kuma oder externe Healthchecks) ohne Anmeldung erreichbar sind:

- `GET /healthz` – Prozess läuft (liefert Status und Versionsinformation).
- `GET /readyz` – Datenbank ist erreichbar und migrationsbereit.

Der Admin-Bereich „Benutzer“ enthält einen Button „Jetzt sichern“, der per `VACUUM INTO` einen konsistenten Datenbank-Snapshot samt Upload-Ordner als ZIP-Download erzeugt. Automatisch werden bis zu 28 Tage alte Sicherungen im Datenverzeichnis aufgeräumt, wenn die manuelle Sicherung genutzt wird. Zusätzlich empfiehlt sich ein geplanter External-Backup (siehe „Backup und Wiederherstellung“).

## Konfiguration

| Variable | Standard | Zweck |
|---|---|---|
| `CAMPS_DATA_DIR` | `.data` | Lokales Verzeichnis für SQLite und Uploads |
| `CAMPS_SESSION_SECRET` | automatisch lokal erzeugt | Optionales Geheimnis mit mindestens 32 Zeichen zur Signierung der Sitzungen |
| `CAMPS_TRUST_PROXY` | nicht gesetzt | Auf `1` setzen, wenn genau ein vertrauenswürdiger Reverse Proxy (z. B. Cloudflare Tunnel) vor der App steht; nötig für sichere HTTPS-Sitzungscookies |
| `PORT` | `3000` | HTTP-Port |
| `NODE_ENV` | nicht gesetzt | Bei `production` werden Session-Cookies als `Secure` gesetzt |
| `CAMPS_SMTP_HOST` | nicht gesetzt | SMTP-Server für Anmeldebestätigungen |
| `CAMPS_SMTP_PORT` | nicht gesetzt | SMTP-Port, z. B. `587` (STARTTLS) oder `465` (TLS) |
| `CAMPS_SMTP_USER` | nicht gesetzt | SMTP-Benutzername |
| `CAMPS_SMTP_PASSWORD` | nicht gesetzt | SMTP-Passwort |
| `CAMPS_SMTP_FROM` | nicht gesetzt | Gültige Absenderadresse, z. B. `anmeldung@example.org` |
| `CAMPS_PUBLIC_URL` | nicht gesetzt | Kanonische öffentliche HTTP(S)-Adresse für Newsletter- und Bestätigungslinks sowie QR-Codes; für diese Funktionen erforderlich |

Beim ersten Start ohne `CAMPS_SESSION_SECRET` wird ein zufälliger Sitzungsschlüssel unter `CAMPS_DATA_DIR/session-secret` mit eingeschränkten Dateirechten angelegt und dauerhaft wiederverwendet. Das gesamte Datenverzeichnis einschließlich dieses Schlüssels muss privat und vor Zugriff durch andere Benutzer geschützt sein. Alternativ kann `CAMPS_SESSION_SECRET` explizit auf mindestens 32 Zeichen gesetzt werden. Bei einer Neuinstallation sollte der Schlüssel vor dem Start über die Prozessumgebung konfiguriert werden, wenn Zugangsdaten über verwaltete Deployment-Secrets vorgegeben sind. Wenn ein Reverse Proxy HTTPS am öffentlichen Eingang beendet und intern per HTTP zur App weiterleitet, muss `CAMPS_TRUST_PROXY=1` gesetzt sein, damit Express das weitergeleitete HTTPS erkennt und das sichere Sitzungscookie korrekt setzt. Compose aktiviert diese Einstellung für den beschriebenen einzelnen Cloudflare-Tunnel-Hop.

Es gibt keine S3-Integration. Die lokale Ablage wird von der Anwendung direkt verwendet. In Produktion muss der Datenordner auf einem dauerhaft verfügbaren, zugriffsbeschränkten Datenträger liegen; der Webserver sollte zusätzlich hinter HTTPS betrieben werden.

## Öffentliches Anmeldeportal

Für den Mailversand müssen alle fünf `CAMPS_SMTP_*`-Variablen gesetzt sein. Ohne SMTP bleibt das öffentliche Portal deaktiviert; eine teilweise SMTP-Konfiguration führt beim Start zu einer verständlichen Fehlermeldung. SMTP-Zugangsdaten ausschließlich über geschützte Prozessumgebungsvariablen oder verwaltete Secrets bereitstellen und nicht in Versionskontrolle einchecken.

In den Camp-Stammdaten lässt sich optional ein Teilnehmerkontingent von 1 bis 10.000 setzen; ohne Wert bleibt die Teilnehmerzahl unbegrenzt. Es zählen aktive, freigegebene Anmeldungen – offene Anfragen reservieren keinen Platz. Sobald das Kontingent erreicht ist, wird das Camp nicht mehr für neue Online-Anfragen angeboten; bereits offene Anfragen sowie neue manuelle Anmeldungen können nicht über das Kontingent hinaus freigegeben bzw. hinzugefügt werden. Ein verringertes Kontingent entfernt keine bereits bestehenden Anmeldungen.

Die Camp-Auswahl im öffentlichen Formular zeigt auch die Gebühren für Mitglieder und Nichtmitglieder sowie – bei begrenzten Camps – die noch verfügbaren Plätze. Die Angaben sind nach Kind, Sorgeberechtigten/Notfallkontakt sowie Fußball/Gesundheit/Verpflegung gruppiert.

### SMTP unter Windows (PowerShell) einrichten

Die SMTP-Zugangsdaten erhältst du von deinem E-Mail-Anbieter bzw. dessen Administrationsoberfläche. Verwende den dort genannten SMTP-Host, Port, Benutzernamen und das dafür vorgesehene SMTP-Passwort. Bei aktivierter Mehr-Faktor-Anmeldung ist häufig ein separates App-Passwort erforderlich. `CAMPS_SMTP_FROM` muss eine gültige Absenderadresse sein, die dein SMTP-Konto versenden darf.

Öffne PowerShell im Projektordner. Setze die vier nicht geheimen Werte und gib das Passwort verdeckt ein:

```powershell
$env:CAMPS_SMTP_HOST = "smtp.example.org"
$env:CAMPS_SMTP_PORT = "587"
$env:CAMPS_SMTP_USER = "anmeldung@example.org"
$env:CAMPS_SMTP_FROM = "anmeldung@example.org"

$securePassword = Read-Host "SMTP-Passwort" -AsSecureString
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
try {
    $env:CAMPS_SMTP_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
    $securePassword.Dispose()
}

npm start
```

Ersetze die Beispielwerte durch die Angaben deines Providers. Port `587` wird mit STARTTLS verwendet; Port `465` mit implizitem TLS. Der SMTP-Port und alle anderen vier Angaben müssen vollständig gesetzt sein. Die Umgebungsvariablen gelten nur für diesen PowerShell-Prozess und Programme, die daraus gestartet werden. Starte die Anwendung deshalb in derselben PowerShell-Sitzung. Wenn der Server bereits läuft, beende ihn mit `Ctrl+C`, setze die Variablen und starte ihn erneut. Für einen Windows-Dienst oder einen dauerhaft betriebenen Server müssen die Werte stattdessen in der geschützten Umgebung des Dienstes bzw. über den dortigen Secret-Manager eingerichtet werden; ein Neustart des Dienstes ist danach erforderlich.

Rufe danach die Startseite auf. Wenn das Portal verfügbar ist und ein Camp für die Online-Anmeldung freigeschaltet wurde, wird das Anmeldeformular angezeigt. Administratoren können zusätzlich unter „Benutzer“ den SMTP-Konfigurationsstatus sehen und eine Testmail an eine frei angegebene Empfängeradresse senden. Die Funktion prüft die SMTP-Verbindung und versendet anschließend eine Testnachricht. Zugangsdaten werden dabei nicht angezeigt oder zurückgegeben. Ein fehlgeschlagener tatsächlicher Versand wird in der Outbox gespeichert und kann im Bereich „Anfragen“ erneut ausgelöst werden. Zugangsdaten nicht in die README, andere Projektdateien oder Versionskontrolle schreiben.

Administratoren können ein Camp als öffentlich freigeben und zusätzlich „Online-Anmeldung möglich“ aktivieren. Für jedes Camp müssen mindestens eine Zahlungsart eingerichtet und bei Überweisung Empfänger, IBAN, BIC und Verwendungszweck eingetragen werden. Optional sind ein Zahlungslink (z. B. PayPal oder WERO) und Barzahlung am ersten Camptag. Nur freigegebene Camps mit Zahlungsart, deren Enddatum noch nicht vorbei ist, werden im Formular angeboten. Bei der Freigabe erhalten Eltern den für die Mitgliedschaft gespeicherten Teilnahmebeitrag und alle angebotenen Zahlungsinformationen. Das Formular ist zunächst eingeklappt; Eltern können es über den Anmeldebutton beim jeweiligen Camp öffnen und das Camp vorauswählen lassen. Pflichtangaben sind Camp, Kinderdaten, Sorgeberechtigten-Kontakt, Adresse, Trikotgröße (140, 152, 164, S, M oder L), eine feste Lieblingsposition (Torwart, Abwehr, Mittelfeld oder Sturm), die Vereinsmitgliedschaft (Ja/Nein) und die E-Mail-Einwilligung. Lieblingsfuß (links, rechts oder beidseitig), Lieblingsverein, Allergien, Essenshinweise und zusätzliche Hinweise sind optional. Vor dem Versand können die Angaben noch einmal in einem Bestätigungsdialog geprüft werden. Das Notfalltelefon kann als identisch mit der Telefonnummer des/der Sorgeberechtigten markiert werden oder als abweichende Nummer eingegeben werden. Eingehende Anfragen werden zunächst separat gespeichert und sind noch keine Camp-Anmeldungen. Die Anzahl offener Anfragen wird im Dashboard angezeigt; der Zähler führt direkt zur Prüfung. Angemeldete Camp-Benutzer können vor der Freigabe die Angaben zu Lieblingsfuß, Lieblingsverein und Mitgliedschaft korrigieren. Sie können ein passendes globales Teilnehmerprofil anhand von Name, Vorname und Geburtsdatum zuordnen oder bei Freigabe ein neues Profil anlegen. Die Angaben werden in das Teilnehmerprofil übernommen und können später im Teilnehmerprofil geändert werden. Erst die Freigabe erstellt die Camp-Anmeldung; die angefragten Camp-Angaben bleiben als Anmeldungs-Snapshot erhalten. Alle ausgehenden E-Mails erhalten das TeamCamp-Logo; Camp-Logos bleiben zusätzlich eingebettet. Anfragen sind auf fünf Einreichungen pro IP-Adresse und Stunde begrenzt.

Bei erfolgreicher Einreichung wird eine Eingangsbestätigung versendet. Nach der Entscheidung erhalten die Sorgeberechtigten eine weitere E-Mail. Die Freigabe-E-Mail enthält die eingereichten Kontakt-, Notfall-, Allergie- und Essensangaben. Das Formular verlangt deshalb eine ausdrückliche Einwilligung zum Versand dieser Angaben per E-Mail. SMTP-Fehler verwerfen weder Anfrage noch Entscheidung: Versandversuche und Fehler werden in der lokalen SQLite-Outbox festgehalten und können durch angemeldete Benutzer erneut ausgelöst werden. Die Anfragen und Outbox enthalten personenbezogene und teilweise sensible Angaben; Datenbank, Backups, Serverzugriff und SMTP-Anbieter entsprechend schützen.

## Newsletter und E-Mail-Vorlagen

Auf der öffentlichen Startseite können sich Interessierte mit eigener Einwilligung für den Newsletter anmelden. Das Abo wird erst nach Bestätigung über den Link in einer E-Mail aktiviert. Jede werbliche Newsletter-Nachricht enthält einen persönlichen Abmeldelink und geht ausschließlich an bestätigte Abos. Im Bereich „E-Mail & Newsletter“ muss für jede Nachricht eine Empfängergruppe ausgewählt werden: alle aktiven Camp-Anmeldungen über alle Camps, alle aktiven Anmeldungen eines ausgewählten Camps, die bezahlten oder unbezahlten aktiven Anmeldungen eines Camps oder bestätigte Newsletter-Abos. Die Camp-Gruppen sind für organisatorische Camp-Mitteilungen gedacht und benötigen kein Newsletter-Abo; sie enthalten keinen Newsletter-Abmeldelink. Doppelte E-Mail-Adressen werden innerhalb einer Camp-Mitteilung nur einmal angeschrieben. Fehlende E-Mail-Adressen werden vor dem Versand in der Empfängerübersicht ausgewiesen.

Administratoren können Adressen aus einem anderen Dienst im Newsletter-Bereich durch Semikolon oder Zeilenumbruch getrennt einfügen. Neue sowie zuvor abgemeldete Adressen erhalten eine Bestätigungsmail und werden erst nach dem Bestätigungslink für Werbung freigeschaltet. Bereits bestätigte Adressen werden übersprungen; ungültige Adressen werden vor dem Import angezeigt und nicht übernommen.

Betreff und Nachricht werden mit Markdown verfasst; unterstützt werden Überschriften, Fett-/Kursivschrift, Listen, Zitate, Links und Inline-Code. Die Vorschau wird mit demselben Markdown-Renderer wie die HTML-E-Mail erzeugt. Roher HTML-Code wird als Text dargestellt.

Bilder fügst du im E-Mail-Formular über „Bild einfügen“ hinzu: JPEG, PNG oder GIF auswählen, optional einen Alternativtext eingeben und „Bild hochladen und an Cursorposition einfügen“ wählen. Das Bild erscheint im Text und in der Vorschau und wird beim Versand direkt an die E-Mail angehängt/eingebettet. Pro E-Mail sind höchstens fünf Bilder mit jeweils maximal 4 MB erlaubt.

Administratoren können dort außerdem Betreff und Nachricht der Eingangs-, Aufnahme- und Ablehnungsmails bearbeiten. Platzhalter in `{{doppelten geschweiften Klammern}}` fügen aktuelle Anmelde- und Camp-Daten ein; diese Werte werden im HTML als Klartext eingefügt und nicht als Markdown gerendert. Die Aufnahmebestätigung enthält standardmäßig weiterhin Beitrag, Zahlungsinformationen und die ausdrücklich für den Mailversand freigegebenen Anmeldedaten. Die Vorlagen werden in SQLite gespeichert. Für E-Mail-Links und QR-Codes muss `CAMPS_PUBLIC_URL` auf die kanonische öffentliche Adresse gesetzt werden.

Wenn ein Mailanbieter Links wegen eines Domain-Reputations- oder Spamhaus-DBL-Treffers zurückweist, muss `CAMPS_PUBLIC_URL` auf eine eigene, erreichbare HTTPS-Domain mit sauberer Reputation umgestellt werden. Bestätigungs- und Abmeldelinks werden in E-Mails benötigt; sie nur aus der Nachricht zu entfernen ist daher keine geeignete Lösung. Prüfe zusätzlich SPF, DKIM und DMARC für die Absenderdomain beim SMTP-Anbieter. Diese Mail-Authentifizierung hilft bei der Absenderbewertung, behebt aber keinen Spamhaus-Treffer der verlinkten Domain. Eine kostenlose Subdomain wie `qzz.io` lässt sich meist nicht selbst bereinigen oder kontrollieren.

## Benutzer und Rechte

Der erste Administrator entsteht über den einmaligen Bootstrap. Administratoren können in der Benutzerverwaltung Mitarbeiterkonten mit der Rolle „Benutzer“ oder „Administrator“ anlegen, Rollen vergeben, Passwörter anderer Konten zurücksetzen und Konten löschen. Eigene Rollenänderung, Selbstlöschung sowie das Löschen oder Herabstufen des letzten Administrators werden verhindert. Ein temporäres Reset-Passwort wird nur einmal in der Antwort angezeigt; der Benutzer sollte es direkt ändern. Alle Sitzungen des betroffenen Kontos werden bei Rollenänderung, Passwort-Reset und Passwortänderung beendet. Jeder Benutzer kann das eigene Passwort mit dem bisherigen Passwort ändern; es muss mindestens 12 Zeichen lang sein. Passwörter werden gehasht und nicht protokolliert. Geschützte API-Aufrufe benötigen eine gültige Sitzung. Schreiboperationen prüfen zusätzlich ein sitzungsgebundenes CSRF-Token. Sitzungen laufen nach acht Stunden ab und werden beim Logout serverseitig gelöscht.

### Rechteübersicht

| Bereich / Aktion | Benutzer | Administrator |
|---|:---:|:---:|
| Anmeldung, Abmeldung und eigenes Passwort ändern | Ja | Ja |
| Dashboard und Kennzahlen anzeigen | Ja | Ja |
| Camps anlegen, bearbeiten, öffentlich schalten und löschen | Ja | Ja |
| Teilnehmerprofile ansehen, anlegen und bearbeiten | Ja | Ja |
| Teilnehmende für ein Camp manuell anmelden oder abmelden | Ja | Ja |
| Camp-Anfragen ansehen und als Teilnahme freigeben oder ablehnen | Ja | Ja |
| Kinderanwesenheit, Abzeichen, Gruppen und Finanzen verwalten | Ja | Ja |
| Wochenplanung und Aktivitäten verwalten | Ja | Ja |
| Trainer und Betreuer anlegen und Rollenflags setzen | Ja | Ja |
| Tägliche Anwesenheit von Trainern und Betreuern setzen | Ja | Ja |
| Trainingsbibliothek, Galerie und Turniere verwalten | Ja | Ja |
| Eigenständige Turniere verwalten und veröffentlichen | Ja | Ja |
| Benutzerkonten anzeigen oder verwalten | Nein | Ja |
| Benutzerrollen ändern oder Konten löschen | Nein | Ja |
| Passwörter anderer Benutzer zurücksetzen | Nein | Ja |
| Datenbank-Backup erstellen und herunterladen | Nein | Ja |
| SMTP-Konfiguration prüfen und Testmail versenden | Nein | Ja |
| Newsletter-Empfänger, Bilder und Kampagnen verwalten | Nein | Ja |
| E-Mail-Vorlagen für Anfragen und Entscheidungen verwalten | Nein | Ja |

Die Rollen sind aktuell keine Camp-berechtigungsspezifische Rechtebegrenzung: Jeder eingeloggte Benutzer mit der Rolle „Benutzer“ hat Zugriff auf alle Camps und die in der Tabelle aufgeführten allgemeinen Verwaltungsfunktionen. Nur die ausdrücklich administrativen Benutzer-, Backup-, SMTP- und Newsletter-Funktionen sind auf die Rolle „Administrator“ beschränkt. Öffentliche Lese- und Anmeldebereiche sind davon getrennt und erfordern keine Anmeldung.

Der letzte Administrator darf nicht gelöscht oder auf die Rolle „Benutzer“ herabgestuft werden. Eigene Rollenänderungen und die Löschung des eigenen Kontos sind ebenfalls gesperrt.

## Betrieb auf einem Webhoster (Node-Hosting ohne Container)

TeamCamp benötigt einen dauerlaufenden Node-Prozess und eine beschreibbare Datenablage – reines Webspace-Hosting mit nur statischen Dateien reicht dafür **nicht**. Geeignet sind V-Server, Node-fähiges PaaS (z. B. Coolify, Dokploy, Railway, Render) oder ein Managed Node-Hosting beim Webhoster.

1. Repository auf den Server bzw. ins Deployment übernehmen und Abhängigkeiten installieren:

   ```sh
   npm ci
   ```

2. Umgebungsvariablen im Prozess bzw. über das Hosters Secret-Management setzen (siehe Konfigurationstabelle): mindestens `NODE_ENV=production`, `CAMPS_DATA_DIR` (auf ein dauerhaft beschreibbares Verzeichnis zeigen lassen) und `CAMPS_SESSION_SECRET` (mindestens 32 zufällige Zeichen). Steht das TeamCamp hinter einem HTTPS-reverse-Proxy des Hosters (häufiger Fall), zusätzlich `CAMPS_TRUST_PROXY=1` setzen.

3. Einmalig das Administrator-Konto anlegen (gleiche Prozedur wie lokal, mit `npm run bootstrap-admin`).

4. Prozess als Dienst starten: `npm start` (baut automatisch und startet `dist/server.js`). Für Overwrite-Sicherheit beim Neustart den Prozess per systemd, PM2 oder der Hosters Prozessverwaltung überwachen lassen:

   ```sh
   pm2 start dist/server.js --name teamcamp
   ```

5. HTTPS immer über den Webserver/Proxy des Hosters terminieren lassen; die App selbst spricht nur HTTP. Prüfe anschließend `https://<deine-domain>/healthz` und `/readyz` als Uptime-Hooks.

Datenvolume, SQLite-Datei und `session-secret` müssen auf dem Hoster dauerhaft und zugriffsbeschränkt gespeichert sein (kein ephemeres Container-/Build-Filesystem), sonst gehen Daten und Sitzungen bei jedem Redeploy verloren.

## Tests und Build

```powershell
npm test
npm run build
npm start
```

`npm start` führt vor dem Start automatisch den TypeScript-Build aus, sodass es auch nach einem frischen Checkout ohne manuelles Vorab-Build funktioniert.
Nach Aktualisierungen am Backend muss ein bereits laufender Server beendet und mit `npm start` neu gestartet werden; ein erneuter Build aktualisiert keinen laufenden Node-Prozess.

## Backup und Wiederherstellung

Zwei Wege stehen bereit:

1. **Manuell über die App:** Angemeldete Administratoren können unter „Benutzer“ den Button „Jetzt sichern“ verwenden. Die App erzeugt per `VACUUM INTO` einen konsistenten Snapshot der SQLite-Datenbank und packt diesen zusammen mit dem Upload-Ordner als ZIP-Download zusammen. Ältere automatische Sicherungen im Datenverzeichnis werden dabei mit einer Aufbewahrungsfrist von 28 Tagen aufgeräumt.
2. **Offline über das Dateisystem:** Für ein vollständiges Backup die Anwendung stoppen und den gesamten in `CAMPS_DATA_DIR` konfigurierten Ordner sichern. Dieser enthält die SQLite-Datei sowie zugehörige lokale Uploads. Zur Wiederherstellung den Dienst stoppen, den vollständigen gesicherten Ordner zurückkopieren und mit derselben Konfiguration erneut starten. Für laufende Backups sollte SQLite über `VACUUM INTO` oder ein SQLite-Backup-Werkzeug gesichert werden, statt die Datenbankdatei isoliert während aktiver Schreibvorgänge zu kopieren.

## Aktueller Umfang

Umgesetzt: Benutzer-Bootstrap und -Verwaltung mit Rollen, Login/Logout, Passwortänderung und administrativem Reset, SQLite-Sessionstore, CSRF-Schutz, Login-Ratenbegrenzung, öffentliche und geschützte Camp-Ansichten, Camp-Anlage/Bearbeitung/Löschung, Gebühren in Cent, Teilnehmer-Pool mit vertraulichen Profilen und Chronik, separate Tabellen für Teilnehmende, Trainer und Betreuer, Freitext-Beschreibungen sowie Telefonangaben für Trainer und Betreuer, kombinierbare Flags „Trainer/in“ und „Betreuer/in“, serverseitige Trennung zwischen aktiven Camp-Anmeldungen und Personalrollen, automatische Bereinigung bestehender widersprüchlicher Personal-/Teilnehmeranmeldungen, tägliche Anwesenheitsmatrix für Trainer und Betreuer mit direkter Übernahme in die Wochenplanung, Trainer-/Betreuerübersicht je Camp mit Camp-Tagen als anklickbaren Anwesenheitsfeldern, bearbeitbare Camp-Anmeldedaten (fester Skill, Lieblingsposition, Shirtgröße, campbezogene Hinweise und Zahlungsdatum), durchsuchbare und nach Name, Alter, Anmeldedatum, Mitgliedschaft, Zahlung, Skill, Abzeichen, Trikotgröße und Position sortierbare Camp-Anmeldeliste mit vollständigem, CSV-injection-sicherem Export inklusive Kontakt-, Notfall-, Allergie-, Essens- und Hinweisfeldern, tagesbezogene Kinderanwesenheit mit Check-in, Abwesenheit, Abmeldung, Wiederkehr und Ereignisverlauf, Tageskennzahlen sowie Anzeige der aktuell eingecheckten Kinder auf der Camp-Übersicht, serverseitige Beschränkung neuer Gruppierungen und Abzeichenergebnisse auf am jeweiligen Tag eingecheckte Kinder, Camp-Historie und Gruppenzugehörigkeiten in der Teilnehmerakte, DFB-Prüfungsergebnisse mit fünf Disziplinen zu je 0–60 Punkten und altersabhängiger Einstufung, flexible neutrale Camp-Prüfungsevents mit 1–10 benannten Stationen und konfigurierbarer Obergrenze bis 10.000 Punkte je Station, bearbeitbaren Stationswerten, CSV-Export und Migration bestehender DFB-Ergebnisse, vertrauliche Teilnehmerdokumente (PDF, JPEG, PNG, GIF) mit optionaler Camp-Anmeldung, Trainingsbibliothek für campbezogene PDF-Unterlagen mit Kategorien, Trainer- und Betreuerzuweisungen, Metadatenpflege und geschützter Vorschau/Download, Camp-Galerie mit lokal validierten Bilddateien, öffentlichem QR-Upload-Link, Freigabe vor öffentlicher Anzeige, öffentlicher Diashow, Erneuerung des Upload-Tokens und Löschung durch angemeldete Camp-Benutzer, manuelle Camp-Finanzen mit bearbeitbaren Einnahmen und Ausgaben, Kategorien, Euro-Beträgen in Cent-Präzision, bezahlten Teilnahmebeiträgen, offenen Beiträgen, Ist-Einnahmen, Ausgaben und Saldo, lokalem Uploadspeicher, historisch festgehaltene Mitgliedschaft und Gebühr, Abmeldung ohne Löschen des Profils, Camp-Einstieg über einen einzelnen „Camp öffnen“-Button, persistierte Camp-Auswahl und campbezogene Navigation (Desktop-Menü, Mobil-Burgermenü), Wochenplanung mit nebeneinanderstehenden Tageskarten und horizontal scrollbar auf schmalen Bildschirmen, Aktivitäten im 15-Minuten-Raster, Trainer-/Betreuerzuweisungen, täglicher Personal-Anwesenheit und CSV-Export, Gruppeneinteilung über Skill/temporären Skill/Alter/Zufall, Snake-Draft, Vorschaukennzahlen, Drag-and-drop und zugängliche Team-Auswahl, gezielte Auswahl einzelner Trainer und Betreuer für Gruppierungen ohne automatische Standardzugehörigkeit, dauerhaft speicherbare und bearbeitbare Gruppierungssitzungen, Round-Robin-Turniere mit manueller Team-/Mitgliedspflege, Import gespeicherter Gruppierungen, Freilosen, Ergebnissen, Tabelle und CSV-Export, einfache K.-o.-Turniere mit grafischem Turnierbaum, Freilosen, automatischer Siegerfortschreibung und sicherem Zurücksetzen abhängiger Ergebnisse, Double-K.-o.-Turniere mit getrennten Sieger- und Verliererbäumen, automatischer Fortschreibung, zwei Niederlagen bis zum Ausscheiden, Rückspiel-Finale und Platzierungsbereichen nach Ausscheidungsrunde sowie WM-Turniere mit konfigurierbarer Gruppenphase, frei wählbaren Qualifikanten, bestätigtem und anschließend gesperrtem Phasenwechsel, optionalem Spiel um Platz 3, Zeitplanung mit parallelen Spielfeldern und Abschlusstabellen/CSV-Export, Datum-/Zeitvalidierung und sicheren lokalen Logo-Uploads.

Turnier-Exporte stehen in Camp- und eigenständigen Turnieransichten als CSV und PDF bereit. Der CSV-Export enthält Turnierkonfiguration, Spielplan, Ergebnisse und jederzeit den aktuellen Gruppen- oder Tabellenstand; nach Turnierende kommt die Abschlusstabelle hinzu. Der PDF-Bericht fasst Turnier, Gruppenstände, Spiele und Ergebnisse sowie – sobald verfügbar – die Abschlusstabelle in einem druckfertigen Layout zusammen. Camp-Turniere ergänzen Camp-Logo und Camp-Angaben; für eingebettete Camp-Logos muss das Bild als PNG oder JPG vorliegen. In WM-Turnieren bleiben die Gruppenspiele nach dem Start der K.-o.-Phase sichtbar und lesbar; die Gruppenergebnisse sind dann gesperrt. Freilose in der ersten K.-o.-Runde werden bei WM-Qualifikationen nach Gruppenplatz priorisiert, damit Gruppensieger bei passender Turniergröße bevorzugt direkt in die nächste Runde einziehen.

Eigenständige Fußballturniere lassen sich über „Turniere“ in der Navigation unabhängig von einem Camp anlegen. Die Mannschaften erhalten schon beim Anlegen des Turniers ihre Namen. Ein Kader ist optional; bei Bedarf lässt sich die Spielerverwaltung einblenden und Spieler können nach Spielstärke oder zufällig vorgemischt und anschließend manuell zugeordnet werden. Im WM-Modus wird der Gruppen- und Spielplan zunächst als Entwurf erzeugt. Vor der Bestätigung lassen sich Teams per Drag-and-drop zwischen Gruppen tauschen und der optionale Kader noch ändern. Ergebnisse sind erst nach der Bestätigung möglich; danach sind Gruppen und Kader gesperrt. Turniere können geschlossen bleiben oder öffentlich geschaltet werden. Öffentliche Turniere erscheinen auf der Startseite; ihr QR-Code und persönlicher Link bieten einen reinen Lesezugang zu Teams, Spielplan, Ergebnissen und Tabellen. Das Abschalten der Öffentlichkeit widerruft den bisherigen Link.

Die öffentliche Turnierseite ist eine eigenständige, fortlaufende Ergebnis- und Ablaufübersicht – keine Beamerpräsentation. Sie zeigt Spielplan, Ergebnisse und aktuelle Tabellen in Turnierphasen gegliedert und kann nach Mannschaft und Phase gefiltert werden. Der Beamer wird separat aus der angemeldeten Turnierverwaltung geöffnet und ist für die Darstellung auf einem Bildschirm ausgelegt.

Die Zeitplanung für Round-Robin-Ligen und WM-Gruppen belegt freie Plätze phasenübergreifend, sobald beide beteiligten Teams verfügbar sind. Spieltage und Gruppenrunden bleiben logisch getrennt, dürfen zeitlich aber überlappen; ein Team wird nie gleichzeitig für zwei Spiele eingeplant. Die Dauerprognose berücksichtigt dieselbe teambezogene Belegung.

Für eigenständige und Camp-Turniere gibt es eine Beameransicht unter „Beameransicht öffnen“. Sie ist für 16:9-Bildschirme ausgelegt, aktualisiert Ergebnisse im Hintergrund und bietet die Layoutmodi „Kompakt“, „Vergrößert“ und „Raster“ für Gruppen- und Ligaphasen. Tabellen zeigen Platz, Mannschaft, Spiele, Tore und Punkte; Qualifikationsplätze werden hervorgehoben. K.-o.-Ansichten zeigen den vollständigen Turnierbaum mit Platzhalterpartien für noch nicht erzeugte Runden. Der Wechsel zwischen normalen Ansichten erfolgt alle 20 Sekunden; optionale Werbe-Slides mit JPEG-, PNG-, WebP-, MP4- oder WebM-Medien bis 30 MB können je Turnier aktiviert und auf 5 bis 120 Sekunden eingestellt werden. Pfeiltasten und Schaltflächen ermöglichen den manuellen Wechsel, Vollbild ist direkt aufrufbar. Öffentliche Beameranzeigen enthalten einen QR-Code zum Lesezugang. Veranstaltername und optionales Turnierlogo können je Turnier gesetzt werden; bei Camp-Turnieren wird ohne eigenes Turnierlogo das Camp-Logo verwendet. Spielernamen bleiben in öffentlicher und Beameransicht standardmäßig verborgen und können je Turnier ausdrücklich freigegeben werden. Geschlossene Turniere verwenden eine geschützte Beamer-Datenroute.

Noch auszubauen: CSV-Export des globalen Teilnehmer-Pools, zentrale Konfiguration der DFB-Einstufungsgrenzen, weitere Turnierformate, konfigurierbare Zeitzone und E2E-Testabdeckung. Camp-Anmeldungen, Profilchronik und Zahlungen sind als Grundablauf vorhanden, aber noch nicht in allen in der Spezifikation verlangten Detailansichten/Exporten abgedeckt.

Öffentliche Galerie-Uploads sind standardmäßig nicht veröffentlicht. Die Camp-Verwaltung prüft und gibt Bilder frei; nur angemeldete Camp-Benutzer können Einträge löschen. Der öffentliche QR-Link ist campgebunden, kann bei Bedarf erneuert werden und gilt danach nicht weiter. Das öffentliche Upload-API ist zusätzlich ratenbegrenzt.

Die Kinderanwesenheit wird je Camp-Anmeldung und Camp-Tag als append-only Ereignisfolge gespeichert. Der letzte Eintrag bestimmt den aktuellen Status; frühere Check-ins, Abmeldungen, Abwesenheiten und Rückkehr bleiben im Verlauf erhalten. Neue Gruppierungen und Abzeichenergebnisse akzeptieren serverseitig nur für den jeweiligen Tag eingecheckte Kinder. Bestehende Ergebnisse und gespeicherte Gruppierungen bleiben als Historie erhalten. DFB-Events haben fünf feste Stationen mit je 0–60 Punkten. Neutrale Events können eine bis zehn eigene Stationen mit jeweils konfigurierbarer Obergrenze von 1 bis 10.000 Punkten verwenden; ihre Gesamtsumme wird gespeichert und exportiert, aber keiner DFB-Abzeichenstufe zugeordnet.

Finanzbuchungen werden pro Camp in ganzzahligen Cent gespeichert und auf höchstens zwei Nachkommastellen validiert. Bezahlte Teilnahmegebühren werden aus den historischen Anmeldedaten berechnet; auch eine später abgemeldete Anmeldung bleibt als tatsächlich bezahlter Beitrag berücksichtigt. Deshalb lassen sich nur unbezahlte Abmeldungen ohne Anwesenheits-, Gruppen- oder Turnierhistorie endgültig entfernen. Das globale Teilnehmerprofil bleibt bestehen; die Entfernung wird in seiner Chronik vermerkt. Offene Beiträge zählen nur für weiterhin angemeldete Personen. Rückerstattungen werden bis zu einem eigenen Erstattungsablauf als manuelle Ausgabe erfasst.

Die Wochenplanung behält ihre bisherige Tagesansicht als Standard. Aktivitäten lassen sich direkt kopieren und die Kategorien sind leicht farblich unterschieden. Eine zusätzliche Stundenplan-Ansicht stellt vorhandene Aktivitäten mit Tagen als Spalten und Zeiten als Zeitleiste dar; beim Überfahren einer Aktivität werden Zeit, Kategorie, Beschreibung, Ort und Trainer angezeigt. Uhrzeiten in Eingabefeldern werden unabhängig von den Browser-Ländereinstellungen im deutschen 24-Stunden-Format `HH:MM` eingegeben. Die Ansicht kann über den Browser gedruckt oder als PDF gespeichert werden; der bisherige CSV-Export bleibt verfügbar.
