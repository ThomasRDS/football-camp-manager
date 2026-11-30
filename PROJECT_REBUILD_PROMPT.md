# Prompt: CampsApp / Tournament Planner von Grund auf neu erstellen

## Auftrag

Du bist ein erfahrenes Produkt-, UX-, Architektur- und Entwicklungsteam. Entwickle von Grund auf eine vollständige, produktionsreife Webanwendung zur Verwaltung von Fußball-Feriencamps und den dazugehörigen Teilnehmern, Trainings, Spielplänen, Turnieren, Gruppen, Finanzen und Medien.

Diese Spezifikation ist die alleinige fachliche Grundlage. Erstelle ein lauffähiges Gesamtsystem mit Oberfläche, dauerhafter Speicherung, serverseitiger Geschäftslogik, Zugriffskontrolle, Dateiablage, Tests und Dokumentation. Liefere keine bloße Konzeptstudie, kein klickbares Mock-up und keine Demo mit nur lokal vorgetäuschten Daten. Alle dargestellten Funktionen müssen mit dauerhaft gespeicherten Daten arbeiten.

## Technologieoffenheit

- Wähle selbst geeignete Technologien für Web-Frontend, Server/API, Datenhaltung, Authentifizierung und Dateiablage. Die Wahl muss den vollständigen Funktionsumfang zuverlässig unterstützen.
- Verwende keine bestimmte Programmiersprache, kein Framework, keinen Cloud-Anbieter und kein bestimmtes Datenbanksystem als Vorgabe dieser Spezifikation.
- Begründe die gewählte Architektur kurz und dokumentiere Installation, Konfiguration, Start, Tests, Backup und Wiederherstellung.
- Halte die Fachlogik unabhängig von konkreten UI-Komponenten und Infrastruktur, wo dies sinnvoll ist. Vermeide unnötige Anbieterbindung.
- Benötigte Dienste oder Bibliotheken müssen nachvollziehbar begründet und in der Projektdokumentation aufgeführt werden. Ein externer kostenpflichtiger Dienst darf keine zwingende Voraussetzung sein, sofern er nicht ausdrücklich als optionale Integration ausgewiesen ist.

## Produkt und Sprache

Die Anwendung organisiert mehrere Fußball-Ferienfreizeiten eines Vereins. Sie wird von Vereinsmitarbeitenden und Trainerinnen/Trainern zur Planung und Durchführung genutzt. Eltern, Teilnehmende und Zuschauer können bestimmte veröffentlichte Informationen ohne Administrationskonto ansehen.

- Primäre Sprache der Oberfläche: Deutsch.
- Datums-, Zeit- und Zahlenformat: deutschsprachig; Beträge in Euro.
- Zeitzone und Datumsbehandlung müssen konsistent und konfigurierbar sein. Ein Datum ohne Uhrzeit darf sich durch Zeitzonenumrechnung nicht ungewollt verschieben.
- Die Oberfläche muss auf Desktop, Tablet und Mobilgerät sinnvoll bedienbar sein. Tabellen und Planungen dürfen auf schmalen Bildschirmen nicht unbenutzbar werden.
- Verwende verständliche Lade-, Leer-, Erfolgs- und Fehlerzustände. Fehler dürfen nicht stillschweigend als Erfolg dargestellt werden.

## Benutzer und Zugriff

1. **Öffentliche Besuchende** können die öffentliche Startseite, veröffentlichte Camp-Informationen, freigegebene Galerieinhalte, öffentliche Turnierstände und Präsentationsansichten sehen. Sie erhalten keinen Zugriff auf private Teilnehmerdaten, Anmeldedokumente, Finanzen, interne Trainingsdokumente oder Verwaltungsfunktionen.
2. **Angemeldete Mitarbeitende** können Camps und die dazugehörigen Arbeitsbereiche verwalten.
3. **Administratoren** können zusätzlich Benutzerkonten und Rollen verwalten.

Anforderungen:

- Anmeldung mit Benutzername und Passwort; Passwörter ausschließlich mit einem geeigneten Passwort-Hashverfahren speichern.
- Es gibt mindestens die Rollen „Benutzer“ und „Administrator“. Die Berechtigung muss serverseitig geprüft werden; das Verbergen von Menüpunkten allein ist kein Zugriffsschutz.
- Keine offene Selbstregistrierung. Neue Konten werden durch einen Administrator angelegt oder über einen ausdrücklich eingerichteten, sicheren Einladungsprozess.
- Administratoren können Benutzer auflisten, anlegen, Rollen vergeben und Konten löschen. Ein Benutzer kann sein eigenes Passwort sicher ändern; Administratoren können bei Bedarf einen Passwort-Reset auslösen.
- Keine eingebauten allgemein bekannten Standardpasswörter und keine Geheimnisse im Quelltext. Ersteinrichtung eines Administrators muss über sichere Konfiguration oder einen einmaligen Bootstrap-Prozess erfolgen.
- Geschützte Aktionen, besonders Datei-Uploads, Löschvorgänge und Änderungen an Ergebnissen, müssen authentifiziert und autorisiert werden. Öffentliche Freigaben sind bewusst auf die in dieser Spezifikation genannten Ansichten und gegebenenfalls einen begrenzten Galerie-Upload beschränkt.
- Sitzungen bzw. Tokens müssen Ablauf, Logout und ungültige oder abgelaufene Anmeldedaten sicher behandeln.

## Navigations- und Nutzungskonzept

### Öffentlicher Bereich

- **Startseite:** Vereins-/Camp-Einstieg mit Login-Link und Übersicht aktueller bzw. geplanter Camps. Camp-Karten zeigen Titel, Zeitraum, Ort und optional Logo.
- **Öffentliche Camp-Seite:** Camp-Titel, Zeitraum, Ort und Logo; verfügbare öffentliche Turniere mit Link zur Live-Anzeige; freigegebene Galerie-Vorschau; Zugang zu einer Diashow und zu einem bewusst freigegebenen Foto-Upload.
- **Öffentliche Turnieranzeige:** Turniername, System, Mannschaften, Fortschritt, Ergebnisse, Tabelle bzw. Turnierbaum und bei Bedarf Mannschaftsmitglieder. Die Ansicht aktualisiert sich regelmäßig, ohne dass ein Neuladen erforderlich ist.
- **Präsentations-/Beameransicht:** gut lesbare Vollbilddarstellung von Spielen, Turnierbaum und/oder Tabellen. Automatische Aktualisierung ist standardmäßig aktiv und abschaltbar; bei aktiviertem automatischen Wechsel werden passende Ansichten in regelmäßigen Abständen rotiert. Aktualisierungszeitpunkt und Fortschritt sind sichtbar.
- **Galerie-Diashow:** Bilder im Vollbild, Start/Pause, nächstes Bild, zufällige Reihenfolge und ein einstellbares Intervall von 1 bis 30 Sekunden.
- **Öffentlicher Foto-Upload:** Camp-spezifischer, ausdrücklich freizugebender Upload-Zugang mit verständlicher Bestätigung oder Fehlermeldung. Diese Freigabe darf keine Verwaltungsrechte erteilen.

### Angemeldeter Bereich

Ein geschützter Verwaltungsbereich enthält eine Navigation mit Dashboard, Camp-Übersicht, globalem Teilnehmer-Pool und – bei gewähltem Camp – Camp-Übersicht, Camp-Teilnehmern, Gruppen, Abzeichen, Wochenplanung, Turnieren, Trainings, Galerie und Finanzen. Administratoren sehen zusätzlich die Benutzerverwaltung.

- Aktives Camp kann ausgewählt und verlassen werden. Die Auswahl darf bei Navigation und Neuladen erhalten bleiben; nach Logout wird sie aus der aktiven Sitzung entfernt.
- Camp-spezifische Module zeigen eine klare Meldung und bieten eine Camp-Auswahl an, wenn noch kein Camp aktiv ist.
- Logout beendet die Sitzung und führt in den öffentlichen bzw. Anmeldebereich.

### Dashboard

- Zeigt die Gesamtzahl der Camps und Personen im Teilnehmer-Pool.
- Für ein gewähltes Camp zusätzlich Anzahl der angemeldeten Teilnehmenden, vereinnahmte Teilnahmegebühren, Turniere und gespeicherte Gruppen.
- Enthält Schnellzugriffe auf häufige Aktionen und eine Liste der letzten/neuesten Camps.
- Kennzahlen müssen aus persistenten Daten berechnet werden und nach relevanten Änderungen aktualisierbar sein.

## Fachbereiche und Funktionen

### 1. Camp-Verwaltung

Ein Camp/eine Freizeit besitzt mindestens:

- Titel, Veranstaltungsort, Beginn, Ende und Beschreibung.
- Optionales Logo bzw. eine Logo-URL oder hochgeladene Bilddatei.
- Teilnahmegebühr für Vereinsmitglieder und Nichtmitglieder.
- Tägliche Anfangs- und Endzeit, standardmäßig 08:00 und 17:00.

Mitarbeitende können Camps erstellen und bearbeiten; abhängige Daten dürfen beim Ändern oder Löschen nicht verwaisen. Löschungen, die Anmeldungen, Buchungen, Spielpläne oder Medien betreffen, müssen entweder verhindert, mit allen Folgen bestätigt oder als Archivierung umgesetzt werden. Ein Camp kann in der öffentlichen Ansicht aufgeführt werden, ohne interne Informationen freizugeben.

### 2. Teilnehmer-Pool und Teilnehmerakte

Der globale Teilnehmer-Pool ist campübergreifend und mindestens für Kinder/Jugendliche, aber auch als Trainerprofil nutzbar. Teilnehmerdaten umfassen:

- Vor- und Nachname, Geburtsdatum und Adresse.
- Kontakt-E-Mail und Kontakttelefon.
- Notfalltelefonnummer.
- Vereinsmitgliedschaft und Trainerkennzeichnung (falls der Teilnehmer ein Trainer ist).
- Allergien, Essenshinweise und sonstige Anmerkungen.
- Für jedes Camp wird für den Teilnehmer eine: Trikotgröße und bevorzugte Spielposition abgefragt.
- Festhalten/Speichern von Anmelde-PDF's, Fotos und Historie zu DFB-Camp-Ergebnissen

Funktionen:

- Teilnehmer anlegen, ansehen, bearbeiten, suchen und – unter Beachtung abhängiger Datensätze – löschen bzw. archivieren.
- Trainer sind Teilnehmerprofile mit zusätzlicher Trainerkennzeichnung und können in Trainerauswahllisten verwendet werden.
- Die Teilnehmerakte zeigt Camp-Anmeldungen/Historie, relevante Abzeichen-Ergebnisse, Dokumente und chronologische Log-Einträge, beispielsweise die Anmeldung zu einem Camp.
- Teilnehmerdokumente können einer Person und optional einer Anmeldung zugeordnet, hochgeladen, aufgelistet, im Browser angezeigt und heruntergeladen werden. Unterstütze mindestens PDF sowie gängige Bildformate wie JPEG, PNG und GIF. Dokumenttyp ist speicherbar.
- Personenbezogene Daten und Dokumente sind vertraulich und nur für berechtigte angemeldete Mitarbeitende zugänglich. Öffentliche Ansichten dürfen diese Daten nicht indirekt offenlegen.

### 3. Camp-Anmeldungen und Zahlungen

Eine Anmeldung verknüpft genau eine Person mit genau einem Camp. Sie enthält mindestens Anmeldedatum, Anmeldestatus, Zahlungsstatus, Zahlungsdatum, Skill-Level (Vorgabewert 3), campbezogene Trikotgröße und Position sowie campbezogene Hinweise und Allergien. Die Mitgliedschaft zum Zeitpunkt der Anmeldung wird als historischer Wert festgehalten und darf sich nicht unbemerkt ändern, wenn später das globale Teilnehmerprofil geändert wird.

Funktionen:

- Eine bestehende Person aus dem Pool zu einem Camp anmelden oder eine neue Person anlegen und unmittelbar anmelden.
- Doppelanmeldungen derselben Person zum selben Camp verhindern bzw. verständlich behandeln.
- Teilnehmer eines Camps anzeigen, durchsuchen und nach Name, Alter, Anmeldedatum, Mitgliedschaft, Zahlung, Skill, Abzeichen-Ergebnis, Trikotgröße und Position sortieren.
- Anmeldedetails, Status, Skill und campbezogene Angaben bearbeiten.
- Zahlung als bezahlt/offen erfassen. Beim Setzen auf „bezahlt“ Datum/Zeit speichern; beim Zurücksetzen den Zahlungszeitpunkt entfernen.
- Person aus einem Camp abmelden, ohne dadurch automatisch das globale Teilnehmerprofil zu löschen.
- Camp-Beitrag anhand der Mitgliedschaft zum Anmeldezeitpunkt und der für das Camp geltenden Mitglieds-/Nichtmitgliedsgebühr bestimmen. Historische Anmeldungen und Zahlungen dürfen bei späterer Änderung der Camp-Gebühr nicht unbemerkt rückwirkend umbewertet werden.
- Teilnehmerliste als CSV exportieren, inklusive Name, Alter, Anmeldedatum, Mitgliedschaft, Zahlung, Skill, bestem Abzeichen-Ergebnis, Trikot, Position, Kontakt-/Notfallkontakt, Allergien, Essenshinweise und Anmerkungen. CSV muss korrekt maskiert und mit deutschsprachigen Tabellenprogrammen nutzbar sein.
- Camp-Übersicht zeigt Gesamtteilnehmer, bezahlte und offene Zahlungen sowie die wichtigsten Camp-Kennzahlen.

### 4. Wochen- und Tagesplanung

Ein Camp-Zeitplan umfasst jeden Kalendertag von Camp-Beginn bis Camp-Ende. Er enthält Aktivitäten mit Titel, Beschreibung, Start- und Endzeit, Ort, Kategorie und null oder mehreren Trainern/Betreuern.

- Darstellung als Wochen-/Mehrtagansicht und Tagesansicht. Die konkrete Anzahl gleichzeitig dargestellter Tage kann sich responsiv anpassen.
- Zeiteinteilung in 15-Minuten-Schritten innerhalb der Camp-Tageszeiten. Mitarbeitende können Start und Ende durch Auswahl von Zeitfenstern setzen.
- Aktivitäten erstellen, bearbeiten und löschen.
- Pro Aktivität mehrere als Trainer markierte Teilnehmer zuweisen; Trainerzuweisungen müssen beim Bearbeiten vollständig korrekt aktualisiert und angezeigt werden.
- Zusätzlich für jeden Camp-Tag die anwesenden Trainer verwalten: anwesende Trainer hinzufügen und entfernen, Duplikate verhindern und Auswahl nach Camp und Datum getrennt halten.
- Kategorien mit unterscheidbarer Darstellung: Anreise, Begrüßung, Aufwärmen, Training, Technik, Taktik, Turnier, Spiel, Pause, Essen, Freizeit, Abschluss und Abreise.
- Aufeinanderfolgende Zeitplan-Einträge dürfen in der Darstellung zu einem zusammenhängenden Block zusammengefasst werden, wenn Kategorie und Trainerzuweisung übereinstimmen; die zugrunde liegenden Aktivitäten bleiben einzeln bearbeitbar.
- Zeitplan als CSV exportieren; Tage, Zeitraster, Titel, Kategorie und Trainer müssen in der Ausgabe verständlich sein.
- Zeiten müssen innerhalb des Camp-Zeitraums liegen; ungültige oder widersprüchliche Zeiträume klar zurückweisen.

### 5. Gruppen-Einteilung

Erstelle für die Teilnehmenden eines Camps Trainings- oder Spielgruppen. Mitarbeitende können Teilnehmende vor der Generierung einzeln oder gesammelt ein-/abwählen und temporäre Ereignis-Skills vergeben, ohne den dauerhaften Teilnehmer-/Anmeldungs-Skill unbeabsichtigt zu überschreiben.

- Einstellbare Anzahl Teams (mindestens 2; sinnvolle Obergrenze an die Anwendung anpassen und Eingabe validieren).
- Verteilungsmodi: dauerhafter Skill, temporärer Skill, Alter und Zufall.
- Skill-/Altersverteilungen mit Snake-Draft: sortierte Personen werden reihenweise über Teams verteilt; jede zweite Runde läuft in umgekehrter Richtung, um ausgeglichene Teams zu bilden.
- Zufallsauswahl muss tatsächlich gemischt sein.
- Vor dem Speichern Vorschau der Teams mit Mitgliederzahl und nachvollziehbaren Kennzahlen, beispielsweise Gesamt-Skill und Durchschnittsalter.
- Teilnehmende per Drag-and-drop zwischen Teams verschieben; Teamkennzahlen anschließend neu berechnen.
- Eine Gruppierung mit Sitzungsnamen speichern. Sitzungen und Gruppen samt Mitgliedern bleiben campbezogen dauerhaft erhalten.
- Gespeicherte Gruppierungen auflisten, wieder öffnen, anpassen/überschreiben und vollständig löschen. Löschen oder Ersetzen muss die Sitzung und ihre Mitglieder konsistent behandeln.
- Eine gespeicherte Gruppierung kann beim Erstellen eines Turniers als Mannschaften importiert werden; Mannschaftsname und Zugehörigkeit der importierten Teilnehmer bleiben nachvollziehbar.
- Alter zum relevanten Camp-/Event-Datum berechnen, nicht durch eine fehleranfällige Differenz zweier Jahreszahlen.

### 6. Turniere

Turniere sind einem Camp zugeordnet und besitzen Name, System, konfigurierte Mannschaftsanzahl, Mannschaftsgröße und Anzahl verfügbarer Plätze/Spielstätten. Teams besitzen Namen und optionale Mitglieder aus dem Teilnehmer-Pool. Spiele enthalten Turnier, Runde/Spieltag, Nummer, Team 1/2, Ergebnis, Gruppe, Spielstätte und Spielzeit bzw. Status.

Unterstützte Systeme:

1. **Einfaches K.-o.:** Zufällige oder kontrolliert gesetzte Startreihenfolge, nächstgrößere Zweierpotenz, Freilose bei nicht passenden Teamzahlen und automatische Fortschreibung des Siegers in die nächste Runde.
2. **Double-K.-o.:** Winner- und Loser-Bracket; eine Mannschaft scheidet erst nach zwei Niederlagen aus. Verlierer des Winner-Brackets wechseln an die korrekte Position im Loser-Bracket. Das Finale zwischen Winner- und Loser-Bracket muss die Double-Elimination-Regel vollständig abbilden; ein erforderliches Rückspiel/Reset-Finale nach einem ersten Finalsieg des Loser-Bracket-Teams darf nicht fehlen.
3. **Liga/Round-Robin:** Jede Mannschaft spielt einmal gegen jede andere. Runde/Spieltag-Aufteilung funktioniert auch bei ungerader Teamzahl (Freilos). Spiele sind sinnvoll über Spieltage und verfügbare Plätze verteilbar; ein Team soll nach Möglichkeit nicht ohne Pause direkt erneut spielen.
4. **Gruppenphase + K.-o.:** Teams werden auf konfigurierbare Gruppen verteilt; innerhalb jeder Gruppe spielt jede Mannschaft gegen jede andere. Tabellen existieren bereits vor Abschluss aller Gruppenspiele und berücksichtigen nur beendete Spiele. Nach Abschluss bzw. ausdrücklichem Start der K.-o.-Phase kommen die konfigurierten besten Mannschaften jeder Gruppe weiter. Bei genau zwei Gruppen und je zwei weiterkommenden Teams ist die Setzung Gruppe-A-Erster gegen Gruppe-B-Zweiter und Gruppe-B-Erster gegen Gruppe-A-Zweiter. Andere Gruppenkonfigurationen benötigen eine nachvollziehbare, stabile Setzung.

Gemeinsame Turnierfunktionen:

- Turnier erstellen, auflisten, bearbeiten und löschen; Teams manuell hinzufügen, umbenennen und löschen; Teammitglieder ansehen und pflegen.
- Generierung darf nicht versehentlich bereits vorhandene Spiele überschreiben. Vor destruktiven Neuaufbauten klare Bestätigung und konsistentes Verhalten.
- Gruppierungssitzung auswählen und Teams samt Mitgliedern importieren.
- Spiele manuell anlegen, Resultate bearbeiten und Ergebnisse speichern. Unvollständige oder unentschiedene Resultate in K.-o.-Spielen dürfen keinen falschen Sieger fortschreiben; entscheide und kommuniziere, wie Gleichstand aufgelöst wird (z. B. Verlängerung/Elfmeterschießen als zusätzliche Eingabe).
- K.-o.-Sieger automatisch zur richtigen Folgerunde weiterleiten. Nach Ergebnisänderungen abhängige Folgespiele neu berechnen oder mit einer sicheren Konfliktbehandlung aktualisieren; keine veralteten Teams/Resultate stehen lassen.
- Spielnummern und Platz-/Spielfeldzuweisung anzeigen. Mitarbeitende können Spiele per Drag-and-drop neu sortieren/verschieben; Änderungen müssen dauerhaft gespeichert und kollisionsfrei sein.
- Tabellen aus abgeschlossenen Gruppenspielen berechnen: Spiele, Siege, Unentschieden, Niederlagen, Tore für/gegen, Tordifferenz und Punkte. Wertung: Sieg 3 Punkte, Unentschieden 1 Punkt je Team. Sortierung: Punkte absteigend, dann Tordifferenz absteigend, dann erzielte Tore absteigend. Verbleibende Gleichstände müssen stabil und transparent aufgelöst werden.
- Turnierbaum, Gruppenstände und Spiele-Übersicht passend zum System darstellen.
- Alle Turnierdaten einschließlich Teams, Mitglieder, Spiele, Ergebnisse und Tabellen als CSV exportieren; Sonderzeichen, Anführungszeichen und Trennzeichen korrekt maskieren.
- Öffentliche Turnieransicht und Beameransicht verwenden dieselben aktuellen, gespeicherten Daten wie die Verwaltung, aber geben nur freigegebene Turnierdaten aus.

### 7. DFB-Abzeichen / Fußballprüfung

Pro Camp können Abzeichen-/Prüfungs-Events mit Name und Datum angelegt werden. Pro teilnehmender Person werden fünf Disziplinwerte erfasst:

- Dribbeln
- Kurzpass
- Kopfball
- Flanke
- Elfmeter

Die Gesamtpunktzahl ist die Summe der fünf Disziplinwerte. Ergebnis, Event, Teilnehmer und Stufe werden dauerhaft gespeichert. Ergebnisse können aufgelistet, bearbeitet und gelöscht werden; Teilnehmerakten zeigen zugehörige Resultate. Beste Ergebnisse dürfen in Teilnehmer- und Camp-Teilnehmerübersichten erscheinen. DFB-Ergebnisse sind als CSV exportierbar.

Für die derzeit im Projekt verwendete altersabhängige Einstufung gilt folgende Vorgabe, bis sie fachlich konfiguriert wird:

| Alter am Prüfungstag | Gold ab | Silber ab | Bronze ab | darunter |
|---|---:|---:|---:|---|
| bis einschließlich 13 | 230 | 180 | 130 | teilgenommen |
| 14 bis einschließlich 16 | 240 | 190 | 140 | teilgenommen |
| ab 17 | 250 | 200 | 150 | teilgenommen |

Punktwerte und Altersgrenzen sollen zentral konfigurierbar sein. Weise diese Regel als Projektvorgabe und nicht als ungeprüfte Behauptung über eine externe offizielle DFB-Regel aus. Eingaben müssen numerisch und im zulässigen Bereich liegen.

### 8. Trainingsbibliothek

Campbezogene Trainingsressourcen enthalten Titel, Beschreibung, Kategorie, Uploadzeitpunkt, Dokumentdatei und null oder mehrere zugewiesene Trainer.

- PDF-Dokumente hochladen, listen, nach Camp anzeigen, ansehen/vorschauen, herunterladen, Metadaten und Trainerzuweisungen bearbeiten und löschen.
- Kategorien mindestens: Allgemein, Aufwärmen, Technik, Taktik, Kondition und Spielformen.
- Uploads prüfen (Dateityp/Dateiinhalt, Größenlimit, Dateiname und Speicherort); Dateien nicht durch übermittelte Pfade adressierbar machen.
- Vorschau und Download erfordern die zur Sichtbarkeit passende Berechtigung. Dokumentdateien dürfen keine Ausführung auf dem Server ermöglichen.

### 9. Camp-Galerie

- Bilder campbezogen hochladen, auflisten, in einer Vorschau/Vergrößerung ansehen und löschen; Uploadtitel kann initial der Dateiname sein.
- Galerie-Bilder erscheinen in der öffentlichen Camp-Seite, sofern freigegeben.
- Öffentlicher Upload-Link ist auf ein Camp beschränkt und kann für Eltern/Teilnehmende verteilt werden. Er bietet keinerlei Zugriff auf die Verwaltung. Missbrauchsschutz, zulässige Dateiformate, Dateigröße und gegebenenfalls Moderation müssen berücksichtigt und dokumentiert sein.
- Diashow bietet Start/Pause, nächstes Bild, Zufallsmodus, Bildzähler und einstellbares Intervall von 1–30 Sekunden.
- Das Löschen eines Galerieeintrags muss auch die zugehörige Datei gemäß Aufbewahrungsregeln behandeln.

### 10. Finanzen

Campbezogene manuelle Buchungen enthalten Typ (Einnahme oder Ausgabe), Betrag in Euro, Beschreibung, Datum und Kategorie. Buchungen können erstellt, bearbeitet, aufgelistet und gelöscht werden.

- Übersicht „Einnahmen (Ist)“ = bezahlte Teilnahmegebühren plus manuelle Einnahmen.
- „Ausstehend“ = Beiträge angemeldeter Personen mit offenem Zahlungsstatus.
- „Ausgaben“ = Summe manueller Ausgaben.
- „Saldo“ = Ist-Einnahmen minus Ausgaben. Ausstehende Beiträge sind nicht Teil des Ist-Saldos.
- Gebührenberechnung verwendet die beim jeweiligen Teilnehmenden maßgebliche Mitgliedschaft und die für die Anmeldung festgehaltene Gebühr.
- Beträge sind nicht negativ; Währung und Rundung müssen konsistent sein. Anzeige und Bearbeitung müssen manuelle Buchungen und automatisch berechnete Teilnahmebeiträge unterscheidbar machen.

## Datenmodell und fachliche Abhängigkeiten

Wähle ein passendes persistentes Datenmodell. Es muss mindestens folgende Konzepte mit stabilen IDs, Zeitstempeln und referenzieller Integrität abbilden:

- **Benutzer** → Rolle, Zugangsdaten-Hash, Erstellungszeit.
- **Camp** → Stammdaten, Laufzeit, Logo, Gebühren und Tageszeiten.
- **Teilnehmer/Trainer** → persönliche und Kontakt-/Gesundheits-/Ausrüstungsangaben, Mitgliedschaft, Trainerstatus.
- **Anmeldung** → Verknüpfung Teilnehmer ↔ Camp, status- und zahlungsbezogene Angaben sowie historische campbezogene Werte.
- **Dokument** → Datei-Metadaten und optionale Verknüpfung mit Teilnehmer und Anmeldung.
- **Teilnehmer-Logeintrag** → Teilnehmer, Beschreibung/Ereignis und Zeitpunkt.
- **Zeitplanaktivität** → Camp, Zeitspanne, Inhalt, Kategorie und Ort; separate Mehrfachzuweisung von Trainern.
- **Tägliche Traineranwesenheit** → Camp, Trainer und Datum, pro Kombination höchstens ein Eintrag.
- **Finanzbuchung** → Camp, Typ, Betrag, Beschreibung, Datum und Kategorie.
- **Trainingsdokument** → Camp, PDF-Metadaten und Mehrfachzuweisung von Trainern.
- **Turnier** → Camp, System und Turnierkonfiguration.
- **Turnierteam** → Turnier, Name und optionale Teilnehmer-Mitgliedschaften.
- **Turnierspiel** → Turnier, zwei Teams, Runde/Spieltag, Nummer, Gruppe, Resultat, Spielstätte und Status/Zeitpunkt.
- **Gruppe/Gruppierungssitzung** → Camp, Sitzungsname, Teams und Teilnehmermitgliedschaften samt Skill-Einschätzung.
- **Abzeichen-Event und -Ergebnis** → Camp, Teilnehmer, fünf Einzelwerte, Gesamtpunktzahl und Stufe.
- **Galeriebild** → Camp, Dateireferenz, Titel und Uploadzeitpunkt.

Beziehungen und Regeln:

- Ein Camp hat viele Anmeldungen, Zeitplanaktivitäten, Buchungen, Trainingsdokumente, Turniere, Gruppen, Abzeichen-Events und Galeriebilder.
- Eine Person kann campübergreifend mehrfach angemeldet werden, aber pro Camp höchstens eine aktive Anmeldung haben.
- Anmeldedokumente und Teilnehmerdokumente dürfen nicht mit öffentlichen Datensätzen verwechselt werden.
- Trainerreferenzen müssen auf tatsächlich als Trainer markierte Teilnehmer zeigen.
- Alle Team-, Spiel-, Gruppen- und Dokumentverknüpfungen müssen auf existierende Datensätze zeigen.
- Lösch- und Änderungsoperationen über mehrere verknüpfte Datensätze werden atomar oder mit einer sicheren, wiederherstellbaren Fehlerbehandlung umgesetzt.
- Geschäftliche Summen und Turniertabellen müssen aus persistierten Quelldaten reproduzierbar sein; kritische abgeleitete Werte dürfen nicht auseinanderlaufen.

## Qualitäts-, Sicherheits- und Betriebsanforderungen

- Serverseitige Validierung aller Nutzereingaben, Berechtigungsprüfungen auf jeder geschützten Lese- und Schreiboperation, sichere parametrisierte Datenzugriffe und nachvollziehbare Fehlerantworten.
- Sichere Verwaltung sensibler personenbezogener Daten, Dokumente und Zugangsdaten; keine Passwörter oder vertraulichen Dokumentinhalte in Logs.
- Datei-Uploads: erlaubte Inhaltstypen serverseitig prüfen, Größenlimits erzwingen, Dateinamen normalisieren, sichere zufällige Speicherbezeichner verwenden und Pfadmanipulation verhindern. Upload- und Downloadberechtigungen getrennt prüfen.
- Öffentliche Datenzugriffe folgen dem Prinzip der minimalen Offenlegung. Öffentliche Endpunkte geben niemals vollständige Teilnehmerprofile oder interne Metadaten zurück.
- Keine geheimen Schlüssel, Passwörter oder produktiven personenbezogenen Testdaten im Quelltext bzw. in Beispieldaten. Entwicklungsdaten müssen eindeutig künstlich sein.
- Validierung von Pflichtfeldern, E-Mail soweit angegeben, Zeiträumen, Datumswerten, Geldbeträgen, Punktzahlen, Teamzugehörigkeit und zulässigen Statuswerten. Fehler werden klar im UI angezeigt.
- Kritische Änderungen wie Löschen, Neu-Generieren von Spielplänen und Abmelden benötigen Bestätigung und konsistentes Verhalten.
- Oberfläche mit Tastatur bedienbar; Fokuszustände, verständliche Beschriftungen, ausreichender Kontrast und barrierearme Formulare berücksichtigen.
- Relevante Aktionen haben automatisierte Tests. Mindestens Geschäftslogiktests für Gebühren/Zahlungsstatus, Gruppeneinteilung, Turniergenerierung, Ergebnisfortschreibung, Tabellenberechnung und Rechteprüfung sowie integrierte Tests wichtiger End-to-End-Flows.
- Keine Funktion gilt als fertig, wenn sie lediglich ein Formular oder eine Schaltfläche ohne dauerhafte Wirkung darstellt.

## Verbindliche Abnahmekriterien

Die Umsetzung ist erst vollständig, wenn mindestens folgende Szenarien erfolgreich demonstriert und getestet wurden:

1. Eine Administratorin meldet sich sicher an, legt eine Mitarbeiterin mit begrenzter Rolle an und ein nicht angemeldeter Besucher kann keine Verwaltungsdaten abrufen.
2. Ein Mitarbeitender erstellt ein Camp mit Zeitraum, Ort, zwei unterschiedlichen Mitgliedsgebühren und Tageszeiten. Es erscheint auf der öffentlichen Startseite mit korrekt dargestellten Informationen.
3. Eine Person kann global angelegt und zu einem Camp angemeldet werden. Ihre Mitgliedschaft zum Anmeldezeitpunkt, Skill-Level und Gebühr bleiben nachvollziehbar; eine zweite Anmeldung derselben Person zum selben Camp wird abgefangen.
4. Zahlung kann auf bezahlt und wieder auf offen gesetzt werden. Zahlungszeitpunkt und Camp-Finanzübersicht ändern sich korrekt; offene Beiträge werden nicht als Ist-Einnahmen gezählt.
5. Eine Person kann bearbeitet werden; Teilnehmerakte zeigt Camp-Historie und erlaubte Dokumente. Vertrauliche Dokumente sind ohne Berechtigung nicht abrufbar.
6. Für alle Camptage lassen sich Aktivitäten im 15-Minuten-Raster und Trainer planen. Tagesanwesenheit ist camp- und datumsbezogen; der Zeitplan lässt sich korrekt als CSV exportieren.
7. Skill-, temporärer Skill-, Alters- und Zufallsmodus erzeugen die konfigurierte Anzahl Teams. Snake-Draft verteilt sortierte Teilnehmer alternierend, Drag-and-drop ändert die Mitgliedschaft und Kennzahlen, und gespeicherte Sitzungen können erneut geladen und in ein Turnier importiert werden.
8. Für jedes der vier Turniersysteme lassen sich mit passenden Teamzahlen gültige Spiele erzeugen. Ungerade Teamzahlen und Freilose funktionieren. Siege, Unentschieden und Niederlagen ergeben korrekte Tabellen; K.-o.-Ergebnisse schreiben Teams nur bei gültigem Ergebnis weiter.
9. Gruppen-K.-o. zeigt Tabellen mit noch nicht gespielten Teams, wertet nur abgeschlossene Spiele, verwendet die festgelegte Punkte-/Tordifferenz-/Tore-Reihenfolge und startet nach der konfigurierten Anzahl weiterkommender Teams eine korrekt gesetzte K.-o.-Runde.
10. Double-K.-o. bildet Winner- und Loser-Bracket samt korrekter Verliererfortschreibung und notwendigem Final-Reset ab. Ergebnisänderungen erzeugen keine veralteten Folgepaarungen.
11. Turnierverwaltung erlaubt Team-/Mitgliedspflege, Spielbearbeitung, Spielreihenfolge-/Platzänderungen und CSV-Export. Öffentliche Live- und Präsentationsansichten zeigen dieselben aktuellen Ergebnisse ohne private Verwaltungsdaten.
12. Abzeichenwerte ergeben eine korrekte Summe und altersabhängige Stufe; Ergebnisse können geändert, gelöscht und als CSV ausgegeben werden.
13. Trainings-PDFs können mit Kategorie und Trainern hochgeladen, angezeigt, bearbeitet, heruntergeladen und gelöscht werden. Nicht erlaubte Dateien werden sicher abgewiesen.
14. Camp-Bilder können verwaltet und öffentlich freigegeben werden. Upload-Link und Diashow funktionieren ohne Zugang zu internen Campdaten oder Verwaltungsaktionen.
15. Manuelle Einnahmen/Ausgaben aktualisieren Einnahmen, Ausgaben und Saldo korrekt. Ändert sich eine Camp-Gebühr später, bleiben frühere Anmeldungen und Zahlungen historisch konsistent.
16. Die wesentlichen Abläufe funktionieren auf schmalen Bildschirmen, bei leeren Listen, langsamer Verbindung und serverseitigen Validierungsfehlern verständlich.

## Erwartete Lieferung der implementierenden KI

1. Beginne mit einer knappen Architektur- und Umsetzungsübersicht sowie einer Liste noch tatsächlich notwendiger fachlicher Rückfragen. Stelle keine Fragen, die sich aus dieser Spezifikation beantworten lassen.
2. Wenn eine unvermeidbare Fachentscheidung offen bleibt, kennzeichne die Annahme, wähle eine sichere und nachvollziehbare Voreinstellung und dokumentiere sie, statt die Implementierung unvollständig zu lassen.
3. Erstelle die vollständige Anwendung, Persistenz, Dateiablage und Konfiguration. Baue alle genannten UI- und Backend-Funktionen durchgängig.
4. Liefere automatisierte Tests für die Abnahmekriterien und führe die verfügbaren relevanten Tests sowie Build-/Qualitätsprüfungen aus. Behebe dabei neu eingeführte Fehler.
5. Dokumentiere gewählte Technologien und alle notwendigen Abhängigkeiten, Architektur, Rollen/Rechte, Datenmodell, Installation, Konfiguration, Betrieb, Backups, Wiederherstellung, Tests und bekannte Grenzen.
6. Fasse zum Abschluss umgesetzte Funktionen, Architekturentscheidungen, Test-/Build-Ergebnisse und etwaige offene Punkte zusammen. Behaupte keine bestandenen Prüfungen, die nicht tatsächlich ausgeführt wurden.
