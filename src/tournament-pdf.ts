import PDFDocument from "pdfkit";
import { formatGermanDate } from "./date-format";
import type { TournamentData, TournamentMatch } from "./tournament-types";

function tournamentSystemLabel(system: string): string {
  return ({ roundRobin: "Liga / Round-Robin", singleElimination: "Einfaches K.-o.",
    doubleElimination: "Double-K.-o.", worldCup: "WM-Modus" })[system] ?? system;
}

function tournamentMatchPhaseName(bracket: string, system = "", round = 0): string {
  if (bracket === "thirdPlace") return "Spiel um Platz 3";
  if (bracket === "groups") return "Gruppenphase";
  if (bracket === "winners") return `Siegerbaum · Runde ${round}`;
  if (bracket === "losers") return `Verliererbaum · Runde ${round}`;
  if (bracket === "final") return system === "doubleElimination" ? "Finale" : "Finale";
  return bracket;
}

function formatTournamentDate(date: string): string {
  return formatGermanDate(date);
}

export function buildTournamentPdf(
  tournament: TournamentData,
  camp: { title: string; location: string },
  logo?: Buffer
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 36 });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.once("end", () => resolve(Buffer.concat(chunks)));
    doc.once("error", reject);

    const margin = 36;
    const contentWidth = doc.page.width - margin * 2;
    const footerY = doc.page.height - margin - 12;
    const contentBottom = footerY - 18;
    const drawPageHeader = () => {
      doc.save();
      doc.fillColor("#f1f7f2").rect(0, 0, doc.page.width, 91).fill();
      let titleX = margin;
      if (logo) {
        doc.image(logo, margin, 16, { fit: [54, 54], align: "center", valign: "center" });
        titleX += 68;
      }
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#47705a")
        .text(camp.title, titleX, 15, { width: contentWidth - (titleX - margin), lineBreak: false });
      doc.font("Helvetica-Bold").fontSize(20).fillColor("#153f2b")
        .text(tournament.name, titleX, 31, { width: contentWidth - (titleX - margin), lineBreak: false });
      doc.font("Helvetica").fontSize(9).fillColor("#44534a")
        .text(`${camp.location}  ·  ${tournamentSystemLabel(tournament.system)}  ·  ${formatTournamentDate(tournament.startDate)}`,
          titleX, 61, { width: contentWidth - (titleX - margin), lineBreak: false });
      doc.restore();
      doc.y = 108;
    };
    const drawPageFooter = () => {
      const previousY = doc.y;
      doc.save();
      doc.strokeColor("#dce6de").moveTo(margin, footerY - 9).lineTo(doc.page.width - margin, footerY - 9).stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#647368")
        .text(`${camp.title}  ·  ${tournament.name}`, margin, footerY, { width: contentWidth, lineBreak: false });
      doc.restore();
      doc.y = previousY;
    };
    doc.on("pageAdded", () => {
      drawPageHeader();
      drawPageFooter();
    });
    drawPageHeader();
    drawPageFooter();

    const ensureSpace = (height: number) => {
      if (doc.y + height > contentBottom) doc.addPage();
    };
    const sectionHeading = (title: string) => {
      ensureSpace(38);
      doc.moveDown(0.35);
      doc.font("Helvetica-Bold").fontSize(13).fillColor("#153f2b").text(title);
      doc.moveDown(0.35);
    };
    const shorten = (value: string, width: number, fontSize: number) => {
      doc.fontSize(fontSize);
      if (doc.widthOfString(value) <= width - 10) return value;
      let shortened = value;
      while (shortened.length && doc.widthOfString(`${shortened}...`) > width - 10) {
        shortened = shortened.slice(0, -1);
      }
      return `${shortened}...`;
    };
    const drawTable = (
      title: string,
      columns: { label: string; width: number }[],
      rows: string[][]
    ) => {
      sectionHeading(title);
      const rowHeight = 22;
      const drawColumnHeader = () => {
        let x = margin;
        const y = doc.y;
        doc.save();
        doc.fillColor("#1c5838").rect(margin, y, contentWidth, rowHeight).fill();
        doc.font("Helvetica-Bold").fontSize(8).fillColor("#ffffff");
        columns.forEach((column) => {
          const width = contentWidth * column.width;
          doc.text(shorten(column.label, width, 8), x + 5, y + 7, { width: width - 10, lineBreak: false });
          x += width;
        });
        doc.restore();
        doc.y = y + rowHeight;
      };
      ensureSpace(rowHeight * 2);
      drawColumnHeader();
      rows.forEach((row, rowIndex) => {
        if (doc.y + rowHeight > contentBottom) {
          doc.addPage();
          drawColumnHeader();
        }
        let x = margin;
        const y = doc.y;
        doc.save();
        doc.fillColor(rowIndex % 2 === 0 ? "#f5f8f5" : "#ffffff")
          .rect(margin, y, contentWidth, rowHeight).fill();
        doc.font("Helvetica").fontSize(8).fillColor("#24352b");
        columns.forEach((column, columnIndex) => {
          const width = contentWidth * column.width;
          const value = row[columnIndex] ?? "";
          doc.text(shorten(value, width, 8), x + 5, y + 7, { width: width - 10, lineBreak: false });
          x += width;
        });
        doc.restore();
        doc.y = y + rowHeight;
      });
      doc.y += 8;
    };
    const standingsColumns = [
      { label: "Platz", width: 0.08 }, { label: "Team", width: 0.27 },
      { label: "Sp.", width: 0.08 }, { label: "S", width: 0.08 },
      { label: "U", width: 0.08 }, { label: "N", width: 0.08 },
      { label: "Tore", width: 0.13 }, { label: "Diff.", width: 0.11 },
      { label: "Pkt.", width: 0.09 }
    ];
    const groupStandingsColumns = [
      { label: "Platz", width: 0.07 }, { label: "Team", width: 0.22 },
      { label: "Sp.", width: 0.07 }, { label: "S", width: 0.07 },
      { label: "U", width: 0.07 }, { label: "N", width: 0.07 },
      { label: "Tore", width: 0.12 }, { label: "Diff.", width: 0.1 },
      { label: "Pkt.", width: 0.08 }, { label: "Weiter", width: 0.13 }
    ];
    const standingsRows = (rows: {
      rankLabel?: string; name: string; played: number; wins: number; draws: number; losses: number;
      goalsFor: number; goalsAgainst: number; goalDifference: number; points: number;
    }[]) => rows.map((row, index) => [
      row.rankLabel ?? String(index + 1), row.name, String(row.played), String(row.wins),
      String(row.draws), String(row.losses), `${row.goalsFor}:${row.goalsAgainst}`,
      String(row.goalDifference), String(row.points)
    ]);

    doc.font("Helvetica").fontSize(10).fillColor("#26372d")
      .text(`Turniertag ${formatTournamentDate(tournament.startDate)} ab ${tournament.startTime} Uhr  ·  ` +
        `${tournament.teams.length} Teams  ·  ${tournament.venueCount} Plätze  ·  ` +
        `${tournament.matchDurationMinutes} Minuten Spielzeit + ${tournament.breakMinutes} Minuten Puffer`, margin, doc.y, {
          width: contentWidth
        });
    doc.moveDown(0.8);

    if (tournament.system === "worldCup") {
      const selectedTeams = new Set(tournament.knockoutTeamIds);
      for (const group of tournament.groups) {
        const groupRows = group.standings.map((row, index) => [
          String(index + 1), row.name, String(row.played), String(row.wins), String(row.draws),
          String(row.losses), `${row.goalsFor}:${row.goalsAgainst}`, String(row.goalDifference),
          String(row.points), tournament.knockoutStarted && selectedTeams.has(row.teamId) ? "Ja"
            : tournament.knockoutStarted ? "Nein" : "—"
        ]);
        drawTable(`Gruppenphase · ${group.name}`, groupStandingsColumns, groupRows);
      }
    } else if (tournament.system === "roundRobin") {
      drawTable("Ligatabelle", standingsColumns, standingsRows(tournament.standings));
    }

    if (tournament.byes.length) {
      drawTable("Freilose / automatische Fortschreibung", [
        { label: "Pfad", width: 0.24 }, { label: "Runde", width: 0.18 },
        { label: "Team", width: 0.42 }, { label: "Status", width: 0.16 }
      ], tournament.byes.map((bye) => [
        tournamentMatchPhaseName(bye.bracket), String(bye.round), bye.name, "Direkt weiter"
      ]));
    }

    if (tournament.matches.length) {
      drawTable("Spielplan und Ergebnisse", [
        { label: "Phase", width: 0.12 }, { label: "Gruppe", width: 0.08 },
        { label: "Runde", width: 0.06 }, { label: "Nr.", width: 0.06 },
        { label: "Heim", width: 0.17 }, { label: "Ergebnis", width: 0.09 },
        { label: "Gast", width: 0.17 }, { label: "Status", width: 0.09 },
        { label: "Platz", width: 0.06 }, { label: "Geplant", width: 0.10 }
      ], tournament.matches.map((match) => [
        tournamentMatchPhaseName(match.bracket, tournament.system, match.round),
        match.groupNumber === null ? "" : String.fromCharCode(64 + match.groupNumber),
        String(match.round),
        String(match.number),
        match.homeTeam,
        match.homeScore === null ? "–" : `${match.homeScore}:${match.awayScore}`,
        match.awayTeam,
        match.homeScore === null ? "Offen" : "Beendet",
        String(match.court),
        match.scheduledAt?.replace("T", " ") ?? ""
      ]));
    } else {
      sectionHeading("Spielplan");
      doc.font("Helvetica").fontSize(9).fillColor("#526057").text("Der Spielplan wurde noch nicht erzeugt.");
    }

    if (tournament.complete) {
      const finalRows = tournament.finalStandings.map((row) => [
        row.rankLabel, row.name, String(row.played), String(row.wins), String(row.draws),
        String(row.losses), `${row.goalsFor}:${row.goalsAgainst}`, String(row.goalDifference),
        String(row.points), ""
      ]);
      drawTable(`Abschlusstabelle${tournament.winner ? ` · Sieger: ${tournament.winner}` : ""}`,
        standingsColumns, finalRows);
    }
    doc.end();
  });
}
