# TeamCamp Beamer-Ansicht – Darstellung der umgesetzten Slides (1920×1080, F11-Vollbild)

> Temporäre Referenzdatei. Zeigt die Slide-Layouts so, wie sie in `public/app.js`
> (`buildBeamerSlides()`) und `public/styles.css` umgesetzt wurden.
> Testing per URL: `/turnier/<TOKEN>/beamer?layout=compact|enlarged|grid`

---

## Globaler Aufbau (alle Slides)

```text
┌──────────────────────────────────────────────────────────────────────────────────┐
│ HEADER (126px fix)                                                               │
│ ┌────────┐  Turniername (h1, fett, 32px)   [WM-Modus]  22.12.2026 · 09:00 ·   │
│ │ LOGO   │  Veranstalter                                Halle 1     14:32:07  │
│ │ weißes │                                                                    │
│ │ Box    │                              3/8  [● Live]  [⏸][‹][›][Vollbild]   │
│ │ 104px  │                                          ┌──────────┐              │
│ └────────┘                                          │ QR 104px │              │
│                                                     │ Plan     │              │
│                                                     │ scannen  │              │
│                                                     └──────────┘              │
├──────────────────────────────────────────────────────────────────────────────────┤
│ SLIDE-HEADING:  Gruppentabelle Gruppe A          (ggf. Sieger-Badge gold)       │
│ ─────────────────────────────────────────────────────────────────────────────── │
│                                                                                   │
│ SLIDE-INHALT (flex: 1, overflow: hidden – KEINE Scrollbalken)                     │
│                                                                                   │
└──────────────────────────────────────────────────────────────────────────────────┘

Farben:  BG #07162B · Karten #0F243E · Rahmen #244061
Text:    Weiß #F5F8FC · Labels Hellgrau #A9BDD4
Akzente: Grün #1F8A4C (Qualifikation, Live) · Gold #F0C45A (Ergebnisse, Spielnr.)
Alle Zahlen: tabular-nums
```

---

## Layout 1: WM-Modus Kompakt (`compact`) — 42% / 58%

Bis zu 4 Gruppen pro Slide; links Tabellen (bei 4 Gruppen gedacht als Stapel),
rechts die Spiel-Grids, fortlaufend nach Spieltagen gruppiert.

```text
┌─────────────────────────────┬──────────────────────────────────────────────────────┐
│ Grp A                       │ ┌─ Spieltag 1 ─────────────────────────────────────┐ │
│ Pl.│Team      │Sp.│Tore│Pkt │ │Nr│Zeit │Feld│Grp│Heim │Erg.│Gast                  │ │
│  1 │FC Alpha  │ 3 │ 9:2│ 9  │ │ 1 │09:00│ 1 │ A │A-1 │3:1 │A-2                    │ │
│ 1* │FC Beta   │ 3 │ 7:4│ 6  │ │ 2 │09:00│ 2 │ A │A-3 │2:2 │A-4                    │ │
│    │          │   │    │    │ │ 7 │10:00│ 1 │ B │B-1 │0:4 │B-2                    │ │
├─────────────────────────────┤ │ 8 │10:00│ 2 │ B │B-3 │1:3 │B-4                    │ │
│ Grp B                       │ └───────────────────────────────────────────────────┘ │
│ Pl.│Team      │Sp.│Tore│Pkt │ ┌─ Spieltag 2 ─────────────────────────────────────┐ │
│  1 │FC Gamma  │ 3 │ 8:3│ 9  │ │Nr│Zeit │Feld│Grp│Heim │Erg.│Gast                  │ │
│ 1* │FC Delta  │ 3 │ 5:5│ 4  │ │ 3 │11:00│ 1 │ A │A-2 │ – │A-1                    │ │
│ …                           │ │ 4 │11:00│ 2 │ B │B-2 │ – │B-4                    │ │
└─────────────────────────────┘ └───────────────────────────────────────────────────┘ │
   42% (Tabellen)                 58% (Spiel-Grids, ALLE Gruppen eines Spieltags      │
                                   zusammen in einem Block – gruppiert nach Gruppe)

* = Qualifikationsplatz: linker grüner Rand 3px #1F8A4C
Spieltag-Blöcke: ungerade #112845 / gerade #163254, Rahmen 1px #2C4C70, radius 6px
Ergebnis-Spalte: Gold #F0C45A, fett, zentriert (z. B. 2:1 oder -:-)
Passen nicht alle Spiele auf eine Slide → automatisch weitere Slide.
```

### Tabellen-Spalten (WM & Liga identisch, 5 Spalten, `table-layout: fixed`)

| Spalte | Breite | Inhalt |
|--------|--------|--------|
| Pl.    | 10 %   | Platz (grün + fett bei Qualifikation) |
| Team   | 42 %   | Name, einzeilig, `text-overflow: ellipsis` |
| Sp.    | 12 %   | Gespielte Spiele |
| Tore   | 20 %   | `Tore:Gegentore` |
| Pkt.   | 16 %   | Punkte |

### Spiel-Grid-Spalten

| Modus | Spalten |
|-------|---------|
| WM-Modus | `Nr` \| `Zeit` \| `Feld` \| `Grp` \| `Heim` \| `Erg.` \| `Gast` |
| RoundRobin | `Nr` \| `Zeit` \| `Feld` \| `Heim` \| `Erg.` \| `Gast` |

---

## Layout 2: WM-Modus Vergrößert (`enlarged`) — 40% / 60%

Maximal **2 Gruppen pro Slide** (Slide 1: A & B, Slide 2: C & D) mit größerer
Schrift (Tabellenzeilen 16px, Padding 10px).

```text
┌──────────────────────────────┬────────────────────────────────────────────────────┐
│ Grp A  (große Tabellen)      │ ┌─ Spieltag 1 · Gruppe A ───────────────────────┐ │
│ Pl.│ Team         │Sp.│Tore│Pkt│ │ Nr │ Zeit │Feld│Heim      │ Erg. │ Gast     │ │
│  1 │ FC Alpha     │ 3 │ 9:2│ 9 │ │  1 │09:00 │ 1 │ FC Alpha  │ 3:1  │ FC Beta  │ │
│ 1* │ FC Beta      │ 3 │ 7:4│ 6 │ │  2 │09:00 │ 2 │ FC Gamma  │ 2:2  │ FC Delta │ │
│ …                          │ └─────────────────────────────────────────────────┘ │
├──────────────────────────────┤ ┌─ Spieltag 2 · Gruppe B ───────────────────────┐ │
│ Grp B  (große Tabellen)      │ │ Nr │ Zeit │Feld│Heim      │ Erg. │ Gast     │ │
│  1 │ FC Gamma     │ 3 │ 8:3│ 9 │ │  7 │10:00 │ 1 │ FC Alpha │  –   │ FC Gamma │ │
│ 1* │ FC Delta     │ 3 │ 5:5│ 4 │ └─────────────────────────────────────────────┘ │
└──────────────────────────────┴────────────────────────────────────────────────────┘
   40%                                60% (nur Spiele dieser 2 Gruppen,
                                          nach Spieltagen gruppiert)
```

---

## Layout 3a: WM-Modus Matrix – Tabellen-Slide (Vollfläche)

Gleichmäßige Matrix aller Gruppentabellen: 2 Gruppen → 2×1, 4 Gruppen → 2×2,
5–6 Gruppen → 3×2.

```text
┌───────────────────────────┬───────────────────────────┐
│ Grp A                     │ Grp B                     │
│ Pl.│Team  │Sp.│Tore│Pkt.  │ Pl.│Team  │Sp.│Tore│Pkt.  │
│  1 │Alpha │ 3 │ 9:2│ 9    │  1 │Gamma │ 3 │ 8:3│ 9    │
│ 1* │Beta  │ 3 │ 7:4│ 6    │ 1* │Delta │ 3 │ 5:5│ 4    │
├───────────────────────────┼───────────────────────────┤
│ Grp C                     │ Grp D                     │
│ Pl.│Team  │Sp.│Tore│Pkt.  │ Pl.│Team  │Sp.│Tore│Pkt.  │
│  1 │Eps…  │ 3 │ 6:1│ 7    │  1 │Fcu…  │ 3 │ 4:0│ 7    │
│ 1* │Giron…│ 3 │ 3:3│ 2    │ 1* │Hoch… │ 3 │ 2:1│ 4    │
└───────────────────────────┴───────────────────────────┘
   2 Gruppen: 2×1  ·  4 Gruppen: 2×2  ·  5–6 Gruppen: 3×2
```

## Layout 3b: WM-Modus Matrix – Spielplan-Slide (3 Grids nebeneinander)

```text
┌────────────────────────┬────────────────────────┬────────────────────────┐
│ ┌─ Spieltag 1 ───────┐ │ ┌─ Spieltag 1 ───────┐ │ ┌─ Spieltag 2 ───────┐ │
│ │Nr│Zeit│F│Gr│Heim│Erg│ │ │Nr│Zeit│F│Gr│Heim│Erg│ │ │Nr│Zeit│F│Gr│Heim│Erg│ │
│ │1 │09:00│1│A│Al │3:1│ │ │5 │09:30│2│C│Ep │1:0│ │ │9 │10:00│1│A│Be │ –  │ │
│ │2 │09:00│2│B│Ga │2:2│ │ │6 │09:30│1│D│Fc │4:0│ │ │10│10:00│2│B│De │ –  │ │
│ └─────────────────────┘ │ └─────────────────────┘ │ └─────────────────────┘ │
│ ┌─ Spieltag 2 ───────┐ │ ┌─ Spieltag 2 ───────┐ │ ┌─ Spieltag 3 ───────┐ │
│ │…                   │ │ │…                   │ │ │…                   │ │
│ └─────────────────────┘ │ └─────────────────────┘ │ └─────────────────────┘ │
└────────────────────────┴────────────────────────┴────────────────────────┘
   repeat(3, minmax(0, 1fr)) – Spiele laufen fortlaufend Spalte 1→2→3,
   gruppiert nach Spieltagen. Bei Bedarf: weitere Spielplan-Slides.
```

---

## Layout 4: RoundRobin / Liga — 35% / 65%

Links durchgehende Ligatabelle (5 Spalten), rechts 2 einzeilige Spiel-Grids.
Keine großen Match-Karten mehr. (Struktur generisch, später 1:1 für `swiss` nutzbar.)

```text
┌─────────────────────────┬──────────────────────────────┬──────────────────────────┐
│ Ligatabelle             │ ┌─ Spieltag 1 ─────────────┐ │ ┌─ Spieltag 2 ─────────┐ │
│ Pl.│Team   │Sp.│Tore│Pkt│ │Nr│Zeit│Feld│Heim │Erg.│Gast│ │Nr│Zeit│Feld│Heim│Erg.│Gast│
│  1 │Alpha  │ 5 │12:3│15 │ │ 1│09:00│ 1 │Al  │ 2:1│Be  │ │ 6│09:00│ 1 │Al │ – │Ga  │ │
│  2 │Beta   │ 5 │ 9:6│10 │ │ 2│09:00│ 2 │Ga  │ 1:1│De  │ │ 7│09:00│ 2 │Be │ – │De  │ │
│  3 │Gamma  │ 5 │ 8:8│ 7 │ │ 3│09:15│ 1 │Al  │ 3:0│Ga  │ │ 8│09:15│ 1 │Ga │ – │De  │ │
│  4 │Delta  │ 5 │ 4:16│ 1 │ │ 4│09:15│ 2 │Be  │ 2:0│De  │ │ 9│09:15│ 2 │Al │ – │De  │ │
│ …                 │   │   │   │    │   │     │    │     │ │ …              │   │   │ │
└─────────────────────────┴──────────────────────────────┴──────────────────────────┘
     35%                            65% – zwei einzeilige Spiel-Grids nebeneinander,
                                    fortlaufend, optisch nach Spieltagen gruppiert
```

---

## Layout 5: K.-o.-Phase – Bracket-View

Horizontaler Baum links→rechts, feste Kartentiefe `max-width: 280px`
(kein Strecken bei wenigen Runden), SVG-Verbindungen (rechtwinklig).
Platzhalter: gestrichelt. Spiel um Platz 3: eigene Karte unter der Final-Spalte.

```text
┌─ Viertelfinale ──────┐  ┌─ Halbfinale ──────┐  ┌─ Finale ──────────┐
│ ┌──────────────────┐ │  │ ┌──────────────┐  │  │ ┌────────────────┐ │
│ │Sp. 1 · Platz 1 · 09:00│──┤│Sp. 5 · Platz 1 · 11:00│───┤│Sp. 7 · Platz 1 · 14:00│ │
│ │Alpha        3 ▸│ │  │ │Alpha      2 ▸│  │  │ │Alpha      ?   │ │
│ │Beta         1  │ │  │ │Beta         0 │  │  │ │Gamma      ?   │ │
│ └──────────────────┘ │  │ └──────────────┘  │  │ └────────────────┘ │
│ ┌─ ─ ─ ─ ─ ─ ─ ─ ─┐ │  │ ┌─ ─ ─ ─ ─ ─ ─ ┐  │  │ ┌─ ─ ─ ─ ─ ─ ─ ─┐ │
│ │Sieger Sp. 2     │ │  │ │Sieger Sp. 6  │  │  │ │ (Platzhalter)  │ │
│ └─ ─ ─ ─ ─ ─ ─ ─ ─┘ │  │ └─ ─ ─ ─ ─ ─ ─ ┘  │  │ └─ ─ ─ ─ ─ ─ ─ ─┘ │
│ … weitere matches   │  └───────────────────┘  │                       │
└──────────────────────┘                          │ ┌─ ─ ─ ─ ─ ─ ─ ─┐    │
                                                  │ │Spiel um Platz 3│   │
Karte: Kopfzeile „Sp. 47 · Platz 2 · 09:20"      │ │Verlierer HF1 vs│    │
Teamzeile 1: Heim + Tore (gold, rechtsbündig)     │ │Verlierer HF2   │    │
Teamzeile 2: Gast + Tore (gold, rechtsbündig)     │ └─ ─ ─ ─ ─ ─ ─ ─┘    │
Platzhalter: border-style: dashed                 └───────────────────────┘
```

### Double-K.-o.

```text
Slide „Siegerbaum":        Slide „Verliererbaum & Finale":
┌─ Achtelfinale ─┬─ Halbfinale ─┬─ Finale ─┐   ┌─ VR 1 ──┬─ VR 2 ──┬─ Verlierer-Finale ─┬─ Finale ─┐
│   (winners-Block)             │          │   │   (losers-Blöcke, gleiches kompaktes Bracket-Design)   │
└───────────────────────────────┘          │   └──────────────────────────────────────────────────────┘
```

---

## Abschlusstabelle / Werbung / Leerzustand

```text
Abschlusstabelle: vollflächig zentriert (max 1500px), gleiche 5-Spalten-Tabelle.
Werbung:          schwarze Vollfläche, Bild/Video object-fit: contain,
                  Dauer pro Slide konfigurierbar (beamerAdDurationSeconds).
Leer:             zentriert „Der Spielplan wurde noch nicht veröffentlicht."
```

---

## Steuer-Elemente im Header

| Element | Klasse | Verhalten |
|---------|--------|-----------|
| Slide-Zähler | `.beamer-slide-count` | `aktuell/gesamt`, tabular-nums |
| Live-Badge | `.beamer-live-badge` | grün `#1F8A4C` = Live · gelb = Pausiert · rot = Verbindungsfehler |
| Pause | `#beamer-pause` | ⏸/▶ – pausiert Auto-Advance, Refresh & Werbevideos |
| Zurück/Weiter | `#beamer-prev` / `#beamer-next` | auch Pfeiltasten ←/→ |
| Vollbild | `#beamer-fullscreen` | `requestFullscreen()` (alternativ F11) |
| QR-Code | `.beamer-qr` | 104×104px (Oberes Ende des 96–104px-Bereichs für bessere Scanbarkeit aus Distanz), weißer Hintergrund, „Plan scannen" |
| Uhr | `#beamer-clock` | live, Europe/Berlin, sekündlich aktualisiert |