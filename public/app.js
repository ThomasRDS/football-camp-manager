import { appRoot, nav, notice, state } from "./js/state.js";
import { api, showNotice } from "./js/api.js";
import { escapeHtml, money, date, dateTime, dateTimeLocal, localDateValue, timeInput } from "./js/utils.js";
import { showAppDialog, confirmDialog, promptDialog, openEditDialog } from "./js/dialogs.js";

let csrfToken = state.csrfToken;
let currentUser = state.currentUser;
let camps = state.camps;
let activeCampId = state.activeCampId;
let gallerySlideshowTimer = state.gallerySlideshowTimer;

function addFormFieldDescriptions(root) {
  const selector = 'input:not([type="hidden"]), select, textarea';
  const fields = [];
  if (root instanceof Element && root.matches(selector)) fields.push(root);
  fields.push(...root.querySelectorAll(selector));
  for (const field of fields) {
    if (field.type === "date") field.lang = "de-DE";
    const label = field.labels?.[0]?.textContent.replace(/\s+/g, " ").trim();
    const description = field.getAttribute("aria-label") || label || field.getAttribute("placeholder");
    if (!description) continue;
    if (field.type === "date") {
      field.title = `${description} – Datum im Format TT.MM.JJJJ`;
    } else if (!field.title) {
      field.title = description;
    }
  }
}

addFormFieldDescriptions(document.body);
new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node instanceof Element) addFormFieldDescriptions(node);
    }
  }
}).observe(document.body, { childList: true, subtree: true });

function navigateAppRoute(route, replace = false) {
  const hash = `#${route}`;
  if (window.location.hash === hash) {
    restoreAppRoute().catch((error) => showNotice(error.message, true));
    return;
  }
  if (replace) {
    window.history.replaceState(null, "", hash);
    restoreAppRoute().catch((error) => showNotice(error.message, true));
  } else {
    window.location.hash = route;
  }
}

async function restoreAppRoute() {
  if (!currentUser) {
    if (window.location.hash === "#login") renderLogin();
    else await renderPublicHome();
    return;
  }

  const route = window.location.hash.slice(1);
  const campMatch = route.match(/^camp\/([^/]+)\/([a-z-]+)(?:\/([^/]+))?$/);
  if (campMatch) {
    const [, encodedCampId, page, detailId] = campMatch;
    const campId = decodeURIComponent(encodedCampId);
    const campPages = ["overview", "participants", "attendance", "schedule", "groups", "badges", "training", "gallery", "tournaments", "finances"];
    if (camps.some((camp) => camp.id === campId) && campPages.includes(page)) {
      activeCampId = campId;
      sessionStorage.setItem("activeCampId", campId);
      setNav();
      await renderCampModule(campId, page, detailId ? decodeURIComponent(detailId) : null);
      return;
    }
  }

  activeCampId = null;
  sessionStorage.removeItem("activeCampId");
  setNav();
  const standaloneMatch = route.match(/^tournaments(?:\/([^/]+))?$/);
  if (standaloneMatch) {
    await renderStandaloneTournaments(standaloneMatch[1] ? decodeURIComponent(standaloneMatch[1]) : null);
  } else if (route === "participants") {
    await renderParticipants();
  } else if (route === "requests") {
    await renderRegistrationRequests();
  } else if (route === "users" && currentUser.role === "admin") {
    await renderUsers();
  } else if (route === "email" && currentUser.role === "admin") {
    await renderEmailManagement();
  } else if (route === "password") {
    renderPasswordForm();
  } else {
    if (route !== "dashboard") window.history.replaceState(null, "", "#dashboard");
    await renderDashboard();
  }
}


function campDayOrStart(camp) {
  const today = localDateValue();
  return today >= camp.startsOn && today <= camp.endsOn ? today : camp.startsOn;
}

function drawKnockoutBracketConnections() {
  for (const bracket of document.querySelectorAll(".knockout-bracket")) {
    const svg = bracket.querySelector(".knockout-connectors");
    if (!svg) continue;
    const bounds = bracket.getBoundingClientRect();
    const width = bracket.scrollWidth;
    const height = bracket.scrollHeight;
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    const paths = [];
    const maxRound = Number(bracket.dataset.roundCount);
    for (let round = 1; round < maxRound; round += 1) {
      const sources = [...bracket.querySelectorAll(`.knockout-stage-node[data-round="${round}"]`)];
      for (const source of sources) {
        const sourceIndex = Number(source.dataset.slot);
        const target = bracket.querySelector(`.knockout-stage-node[data-round="${round + 1}"][data-slot="${Math.floor(sourceIndex / 2)}"]`);
        if (!target) continue;
        const sourceBox = source.getBoundingClientRect();
        const targetBox = target.getBoundingClientRect();
        const x1 = sourceBox.right - bounds.left;
        const y1 = sourceBox.top + sourceBox.height / 2 - bounds.top;
        const x2 = targetBox.left - bounds.left;
        const y2 = targetBox.top + targetBox.height / 2 - bounds.top;
        const middle = x1 + (x2 - x1) / 2;
        paths.push(`<path d="M ${x1} ${y1} H ${middle} V ${y2} H ${x2}"/>`);
      }
    }
    svg.innerHTML = paths.join("");
  }
}

window.addEventListener("resize", drawKnockoutBracketConnections);

function knockoutRoundName(round, roundCount, firstRoundHasByes, bracket = "winners") {
  if (bracket === "losers") return `Verliererrunde ${round}`;
  if (bracket === "final") return round === 1 ? "Großes Finale" : "Rückspiel-Finale";
  if (round === 1 && firstRoundHasByes) return "Auftaktrunde";
  const matchesInRound = 2 ** (roundCount - round);
  if (matchesInRound === 1) return "Finale";
  if (matchesInRound === 2) return "Halbfinale";
  if (matchesInRound === 4) return "Viertelfinale";
  if (matchesInRound === 8) return "Achtelfinale";
  if (matchesInRound === 16) return "Sechzehntelfinale";
  return `Runde ${round}`;
}

function knockoutMatchCard(match, round, slot, venueCount, bracket) {
  if (!match) {
    return `<article class="knockout-placeholder knockout-stage-node" data-round="${round}" data-slot="${slot}">
      <span class="muted">Spiel folgt</span></article>`;
  }
  return `<article class="knockout-match-card knockout-stage-node" data-match-id="${match.id}"
      data-round="${round}" data-slot="${slot}" data-bracket="${bracket}">
    <div class="knockout-match-heading"><strong>Spiel ${match.number}</strong><span>${match.scheduledAt ? `${dateTimeLocal(match.scheduledAt)} · ` : ""}Platz ${match.court}</span></div>
    <div class="knockout-match-team"><span>${escapeHtml(match.homeTeam)}</span>
      <input name="homeScore" type="number" min="0" max="99" value="${match.homeScore ?? ""}" aria-label="Tore ${escapeHtml(match.homeTeam)}"></div>
    <div class="knockout-match-team"><span>${escapeHtml(match.awayTeam)}</span>
      <input name="awayScore" type="number" min="0" max="99" value="${match.awayScore ?? ""}" aria-label="Tore ${escapeHtml(match.awayTeam)}"></div>
    <div class="knockout-match-actions"><label>Platz <input name="court" type="number" min="1" max="${venueCount}" value="${match.court}" aria-label="Platz für Spiel ${match.number}"></label>
      <button class="button save-tournament-match" type="button" data-id="${match.id}">Speichern</button></div>
  </article>`;
}

function renderKnockoutBracket(tournament, bracket = "winners", roundCount = Math.ceil(Math.log2(tournament.teamCount))) {
  const bracketSize = bracket === "winners" ? 2 ** roundCount : Math.max(2, 2 ** Math.ceil(Math.log2(tournament.teamCount)));
  const matchesByRound = new Map();
  for (const match of tournament.matches.filter((item) => item.bracket === bracket)) {
    const roundMatches = matchesByRound.get(match.round) ?? [];
    roundMatches.push(match);
    matchesByRound.set(match.round, roundMatches);
  }
  const byesByRound = new Map();
  for (const bye of tournament.byes.filter((item) => item.bracket === bracket)) {
    const roundByes = byesByRound.get(bye.round) ?? [];
    roundByes.push(bye);
    byesByRound.set(bye.round, roundByes);
  }
  const openingByes = byesByRound.get(1) ?? [];
  const stages = [];
  for (let round = 1; round <= roundCount; round += 1) {
    const roundByes = byesByRound.get(round) ?? [];
    const roundMatches = matchesByRound.get(round) ?? [];
    const items = [
      ...roundByes.map((bye, slot) => `<article class="knockout-bye knockout-stage-node" data-round="${round}" data-slot="${slot}" data-bracket="${bracket}">
          <span class="knockout-bye-label">Freilos · automatisch weiter</span><strong>${escapeHtml(bye.name)}</strong></article>`),
      ...roundMatches.map((match, slot) => knockoutMatchCard(match, round, roundByes.length + slot, tournament.venueCount, bracket))
    ];
    const slotCount = bracket === "winners" ? bracketSize / (2 ** round) : Math.max(items.length, 1);
    if (bracket !== "winners" && !items.length) {
      items.push(`<article class="knockout-placeholder knockout-stage-node" data-round="${round}" data-slot="0" data-bracket="${bracket}">
        <span class="muted">${bracket === "final" ? "Wird nach den beiden Bäumen erzeugt" : "Wird nach den vorherigen Spielen erzeugt"}</span></article>`);
    }
    if (bracket === "winners") {
      while (items.length < slotCount) {
        items.push(`<article class="knockout-placeholder knockout-stage-node" data-round="${round}" data-slot="${items.length}" data-bracket="${bracket}">
          <span class="muted">Spiel folgt</span></article>`);
      }
    }
    const nodes = items.map((content, slot) => {
      const groupSize = bracket === "winners" ? 2 ** round : Math.max(1, Math.floor(bracketSize / slotCount));
      const rowStart = bracket === "winners" ? slot * groupSize + 1 : Math.floor(slot * bracketSize / slotCount) + 1;
      return `<div class="knockout-slot" style="grid-row:${rowStart} / span ${groupSize}">${content}</div>`;
    }).join("");
    const roundTitle = knockoutRoundName(round, roundCount, openingByes.length > 0, bracket);
    stages.push(`<section class="knockout-stage" aria-label="${roundTitle}">
      <h4>${roundTitle}</h4><div class="knockout-stage-grid">${nodes}</div></section>`);
  }
  return `<div class="knockout-bracket-scroll" aria-label="${bracket === "winners" ? "Siegerbaum" : bracket === "losers" ? "Verliererbaum" : "Finale"} mit horizontaler Navigation">
    <div class="knockout-bracket" data-bracket="${bracket}" data-round-count="${roundCount}" style="--bracket-size:${bracketSize}">
      <svg class="knockout-connectors" aria-hidden="true"></svg>${stages.join("")}
    </div></div>`;
}

function renderDoubleEliminationBracket(tournament) {
  const winnerRounds = Math.ceil(Math.log2(tournament.teamCount));
  const loserRounds = Math.max(1, 2 * winnerRounds - 2);
  const finalRounds = 2;
  return `<div class="double-bracket-section"><h4>Siegerbaum</h4>
      <p class="muted">Siege führen zur nächsten Runde; die Verlierer wechseln in den Verliererbaum.</p>
      ${renderKnockoutBracket(tournament, "winners", winnerRounds)}</div>
    <div class="double-bracket-section"><h4>Verliererbaum</h4>
      <p class="muted">Nach der zweiten Niederlage scheidet ein Team aus. Freilose im Verliererbaum werden automatisch weitergeführt.</p>
      ${renderKnockoutBracket(tournament, "losers", loserRounds)}</div>
    <div class="double-bracket-section"><h4>Finale</h4>
      <p class="muted">Gewinnt das Team aus dem Verliererbaum das erste Finale, wird ein Rückspiel-Finale angesetzt.</p>
      ${renderKnockoutBracket(tournament, "final", finalRounds)}</div>`;
}

function tournamentSystemName(system) {
  return ({ roundRobin: "Liga / Round-Robin", singleElimination: "Einfaches K.-o.",
    doubleElimination: "Double-K.-o.", worldCup: "WM-Modus" })[system] ?? system;
}

function tournamentMatchPhaseName(bracket) {
  return ({ groups: "Gruppenphase", winners: "Siegerbaum", losers: "Verliererbaum",
    thirdPlace: "Spiel um Platz 3", final: "Finale" })[bracket] ?? "Liga";
}

function standaloneTeamNameMarkup(count, names = []) {
  return Array.from({ length: count }, (_, index) => `<div class="field">
    <label for="standalone-team-name-${index}">Mannschaft ${index + 1}</label>
    <input id="standalone-team-name-${index}" name="teamNames" maxlength="80" required
      value="${escapeHtml(names[index] || `Team ${index + 1}`)}"></div>`).join("");
}

function durationLabel(minutes) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return hours ? `${hours} Std. ${remainder} Min.` : `${remainder} Min.`;
}

function scheduleFields(tournament, prefix = "schedule") {
  return `<div class="tournament-schedule-fields">
    <div class="field"><label for="${prefix}-start-date">Turniertag</label><input id="${prefix}-start-date" name="startDate" type="date" required value="${escapeHtml(tournament.startDate)}"></div>
    <div class="field"><label for="${prefix}-start-time">Startzeit (24 Std.)</label>${timeInput(`${prefix}-start-time`, "startTime", tournament.startTime)}</div>
    <div class="field"><label for="${prefix}-duration">Minuten je Partie</label><input id="${prefix}-duration" name="matchDurationMinutes" type="number" min="1" max="300" required value="${tournament.matchDurationMinutes}"></div>
    <div class="field"><label for="${prefix}-break">Wechsel-/Pufferzeit je Feld</label><input id="${prefix}-break" name="breakMinutes" type="number" min="0" max="240" required value="${tournament.breakMinutes}"></div>
    <div class="field"><label for="${prefix}-courts">Spielfelder gleichzeitig</label><input id="${prefix}-courts" name="venueCount" type="number" min="1" max="32" required value="${tournament.venueCount}"></div>
  </div>`;
}

function renderTournamentScheduleEditor(tournament) {
  return `<form class="panel tournament-schedule-form" id="tournament-schedule-form">
    <div class="tournament-section-heading"><div><h3>Zeitplanung</h3>
      <p class="muted">Geschätzt: <strong>${durationLabel(tournament.estimatedDurationMinutes)}</strong> bei optimaler Feldbelegung; mehrere Felder starten parallel.</p></div></div>
    ${scheduleFields(tournament)}
    <button class="button" type="submit">Zeitplanung speichern</button>
  </form>`;
}

function renderMatchTable(matches, venueCount, includeGroup = false, readOnly = false, system = "") {
  if (!matches.length) return `<p class="muted">Für diese Phase gibt es noch keine Spiele.</p>`;
  const phaseHeading = system === "roundRobin" ? "Spieltag" : includeGroup ? "Gruppe" : "Runde";
  return `<div class="table-wrap"><table><thead><tr><th>${phaseHeading}</th>
    <th>Spiel / Start</th><th>Heim</th><th>Ergebnis</th><th>Gast</th><th>Feld</th><th></th></tr></thead><tbody>
    ${matches.map((match) => `<tr data-match-id="${match.id}">
      <td>${includeGroup ? `Gruppe ${String.fromCharCode(64 + match.groupNumber)}` : system === "roundRobin" ? `Spieltag ${match.round}` : match.round}</td>
      <td>${match.number}${match.scheduledAt ? `<small class="schedule-time">${dateTimeLocal(match.scheduledAt)}</small>` : ""}</td>
      <td>${escapeHtml(match.homeTeam)}</td>
      <td>${readOnly ? `${match.homeScore ?? "–"} : ${match.awayScore ?? "–"}` : `<div class="actions"><input name="homeScore" type="number" min="0" max="99" value="${match.homeScore ?? ""}" aria-label="Tore ${escapeHtml(match.homeTeam)}">
        <span>:</span><input name="awayScore" type="number" min="0" max="99" value="${match.awayScore ?? ""}" aria-label="Tore ${escapeHtml(match.awayTeam)}"></div>`}</td>
      <td>${escapeHtml(match.awayTeam)}</td>
      <td>${readOnly ? match.court : `<input name="court" type="number" min="1" max="${venueCount}" value="${match.court}" aria-label="Platz">`}</td>
      <td>${readOnly ? "" : `<button class="button save-tournament-match" type="button" data-id="${match.id}">Speichern</button>`}</td>
    </tr>`).join("")}</tbody></table></div>`;
}

function tournamentMatchPhase(system, match) {
  if (system === "roundRobin") return `Spieltag ${match.round}`;
  if (system === "worldCup" && match.bracket === "groups") {
    return `Gruppe ${String.fromCharCode(64 + match.groupNumber)}`;
  }
  return tournamentMatchPhaseName(match.bracket);
}

function renderWorldCupGroups(tournament) {
  const groupsComplete = tournament.matches.filter((match) => match.bracket === "groups").length > 0 &&
    tournament.matches.filter((match) => match.bracket === "groups")
      .every((match) => match.homeScore !== null && match.awayScore !== null);
  const groupPanels = tournament.groups.map((group) => {
    const qualified = new Set(tournament.knockoutTeamIds);
    return `<section class="panel world-cup-group"><div class="tournament-section-heading"><div>
      <h3>${escapeHtml(group.name)} · aktueller Tabellenstand</h3><p class="muted">Gruppenplatzierung nach Punkten, Tordifferenz und erzielten Toren.</p></div></div>
      <div class="table-wrap"><table><thead><tr><th>Pl.</th><th>Team</th><th>Sp</th><th>S</th><th>U</th><th>N</th><th>Tore</th><th>Diff.</th><th>Pkt.</th>
        ${!tournament.knockoutStarted && groupsComplete ? "<th>Weiter</th>" : ""}</tr></thead><tbody>
        ${group.standings.map((team, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(team.name)}</td><td>${team.played}</td>
          <td>${team.wins}</td><td>${team.draws}</td><td>${team.losses}</td><td>${team.goalsFor}:${team.goalsAgainst}</td>
          <td>${team.goalDifference}</td><td>${team.points}</td>
          ${!tournament.knockoutStarted && groupsComplete ? `<td><label class="check-field"><input class="world-cup-qualifier" type="checkbox" value="${team.teamId}" ${index < tournament.qualifiersPerGroup ? "checked" : ""} aria-label="${escapeHtml(team.name)} für K.-o.-Phase auswählen"></label></td>` : ""}</tr>`).join("")}
      </tbody></table></div>
      </section>`;
  region.querySelectorAll("input[data-min], input[data-max]").forEach((input) => {
      const validate = () => {
        const outsideRange = (input.dataset.min && input.value < input.dataset.min) ||
          (input.dataset.max && input.value > input.dataset.max);
        input.setCustomValidity(input.value && outsideRange
          ? `Bitte eine Uhrzeit zwischen ${input.dataset.min} und ${input.dataset.max} eingeben.`
          : "");
      };
      input.addEventListener("input", validate);
      validate();
  });
  }).join("");
  const transition = !tournament.knockoutStarted && groupsComplete ? `<form class="panel world-cup-transition" id="start-worldcup-knockout">
    <h3>Zur K.-o.-Phase wechseln</h3>
    <p>Wähle die qualifizierten Teams über „Weiter“ in den Gruppentabellen. Die Auswahl darf je Gruppe variieren.
      Nach dem Start sind Gruppenergebnisse und Gruppenaufstellungen gesperrt. Hier kannst du Spielzeit, Felder und Puffer
      für den weiteren Ablauf anpassen.</p>
    ${scheduleFields(tournament, "knockout-schedule")}
    <label class="check-field"><input type="checkbox" name="thirdPlaceMatch" ${tournament.thirdPlaceMatch ? "checked" : ""}>
      Spiel um Platz 3 austragen (mindestens vier qualifizierte Teams)</label>
    <button class="button primary" type="submit">K.-o.-Phase vorbereiten</button>
  </form>` : "";
  return `<div class="world-cup-groups"><h3>Gruppenphase · ${tournament.groups.length} Gruppen</h3>
    ${groupPanels || `<p class="muted">Die Gruppen werden mit dem Spielplan erzeugt.</p>`}
    ${transition}
    ${tournament.knockoutStarted ? `<section class="panel"><h3>K.-o.-Phase</h3>
      ${renderKnockoutBracket(tournament, "winners", Math.ceil(Math.log2(tournament.knockoutTeamIds.length || 2)))}
      ${tournament.matches.filter((match) => match.bracket === "thirdPlace").length
        ? `<h4>Spiel um Platz 3</h4>${renderMatchTable(tournament.matches.filter((match) => match.bracket === "thirdPlace"), tournament.venueCount)}`
        : ""}</section>` : ""}
  </div>
  ${tournament.matches.some((match) => match.bracket === "groups")
    ? `<section class="panel"><h3>Gruppenspiele${tournament.knockoutStarted ? " · Ergebnisse gesperrt" : ""}</h3>
      ${renderMatchTable(tournament.matches.filter((match) => match.bracket === "groups"), tournament.venueCount, true, tournament.knockoutStarted)}</section>`
    : ""}`;
}

function renderFinalStandings(tournament) {
  if (!tournament.complete) return "";
  return `<section class="panel final-standings">
    <div class="tournament-section-heading"><div><h3>Abschlusstabelle</h3>
      <p class="muted">${tournament.winner ? `Turniersieger: ${escapeHtml(tournament.winner)}` : "Endplatzierungen"}</p></div>
      <span class="pill">${tournament.finalStandings.length} Teams</span></div>
    <div class="table-wrap"><table><thead><tr><th>Platz</th><th>Team</th><th>Sp</th><th>S</th><th>U</th><th>N</th><th>Tore</th><th>Diff.</th><th>Pkt.</th></tr></thead><tbody>
      ${tournament.finalStandings.map((row, index) => `<tr class="${index < 3 ? `final-place-${index + 1}` : ""}">
        <td><strong>${row.rankLabel}</strong></td><td><strong>${escapeHtml(row.name)}</strong></td><td>${row.played}</td>
        <td>${row.wins}</td><td>${row.draws}</td><td>${row.losses}</td><td>${row.goalsFor}:${row.goalsAgainst}</td>
        <td>${row.goalDifference > 0 ? "+" : ""}${row.goalDifference}</td><td>${row.points}</td>
      </tr>`).join("")}</tbody></table></div></section>`;
}

function renderCurrentLeagueStandings(tournament) {
  if (tournament.system !== "roundRobin" || !tournament.matches.length) return "";
  const rows = tournament.standings.map((row, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(row.name)}</td>
    <td>${row.played}</td><td>${row.wins}</td><td>${row.draws}</td><td>${row.losses}</td>
    <td>${row.goalsFor}:${row.goalsAgainst}</td><td>${row.goalDifference}</td><td>${row.points}</td></tr>`).join("");
  return `<section class="panel current-standings">
    <div class="tournament-section-heading"><div><h2>Aktuelle Ligatabelle</h2>
      <p class="muted">Jedes Team spielt an jedem Spieltag höchstens einmal. Es gibt keine K.-o.-Runde.</p></div>
      <span class="pill">${tournament.matches.filter((match) => match.homeScore !== null && match.awayScore !== null).length}/${tournament.matches.length} Spiele</span></div>
    <div class="table-wrap"><table><thead><tr><th>Platz</th><th>Mannschaft</th><th>Sp</th><th>S</th><th>U</th><th>N</th>
      <th>Tore</th><th>Diff.</th><th>Punkte</th></tr></thead><tbody>${rows}</tbody></table></div>
  </section>`;
}


function setNav() {
  const brand = document.querySelector(".brand");
  document.querySelector(".topbar")?.classList.toggle("camp-active", Boolean(activeCampId));
  if (brand) brand.href = currentUser ? (activeCampId ? `#camp/${encodeURIComponent(activeCampId)}/overview` : "#dashboard") : "/";
  nav.innerHTML = currentUser
    ? `${activeCampId ? '<button type="button" id="nav-dashboard">Camp verlassen</button>' : '<button type="button" id="nav-dashboard">Dashboard</button><button type="button" id="nav-participants">Teilnehmer</button><button type="button" id="nav-registration-requests">Anfragen</button><button type="button" id="nav-standalone-tournaments">Turniere</button>'}${!activeCampId && currentUser.role === "admin" ? '<button type="button" id="nav-users">Benutzer</button><button type="button" id="nav-email">E-Mail & Newsletter</button>' : ""}<button type="button" id="nav-password">Passwort ändern</button><span class="nav-user">${escapeHtml(currentUser.username)}</span><button type="button" id="logout">Abmelden</button>`
    : `<a href="#login" class="button" title="Mit deinem Benutzerkonto anmelden" aria-label="Login – Mit deinem Benutzerkonto anmelden">Login</a>`;
  document.querySelector("#nav-dashboard")?.addEventListener("click", () => navigateAppRoute("dashboard"));
  document.querySelector("#nav-participants")?.addEventListener("click", () => navigateAppRoute("participants"));
  document.querySelector("#nav-registration-requests")?.addEventListener("click", () => navigateAppRoute("requests"));
  document.querySelector("#nav-standalone-tournaments")?.addEventListener("click", () => navigateAppRoute("tournaments"));
  document.querySelector("#nav-users")?.addEventListener("click", () => navigateAppRoute("users"));
  document.querySelector("#nav-email")?.addEventListener("click", () => navigateAppRoute("email"));
  document.querySelector("#nav-password")?.addEventListener("click", () => navigateAppRoute("password"));
  document.querySelector("#logout")?.addEventListener("click", logout);
}

async function loadSession() {
  const csrf = await api("/api/csrf");
  csrfToken = csrf.token;
  state.csrfToken = csrfToken;
  try {
    const result = await api("/api/auth/me");
    currentUser = result.user;
  } catch (error) {
    if (!String(error.message).includes("Anmeldung erforderlich")) throw error;
  }
  if (currentUser) {
    const result = await api("/api/camps");
    camps = result.camps;
    const savedCampId = sessionStorage.getItem("activeCampId");
    if (!window.location.hash) {
      const initialRoute = savedCampId && camps.some((camp) => camp.id === savedCampId)
        ? `camp/${encodeURIComponent(savedCampId)}/overview`
        : "dashboard";
      window.history.replaceState(null, "", `#${initialRoute}`);
    }
    await restoreAppRoute();
  } else {
    setNav();
    if (window.location.hash === "#login") renderLogin();
    else await renderPublicHome();
  }
}

function showSiblingContinuePrompt() {
  const raw = sessionStorage.getItem("teamcamp-registration-contact");
  if (!raw) return;
  let contact;
  try { contact = JSON.parse(raw); } catch { return; }
  const dialog = document.createElement("dialog");
  dialog.className = "app-dialog";
  dialog.innerHTML = `<h2>Anmeldung abgeschickt</h2>
    <p>Möchtest du ein weiteres Kind mit denselben Kontaktdaten anmelden?</p>
    <p class="muted">Die Kontaktdaten (Sorgeberechtigte/r, E-Mail, Telefon, Adresse, Notfalltelefon) werden automatisch übernommen.</p>
    <div class="form-actions">
      <button class="button" type="button" id="sibling-cancel">Nein, fertig</button>
      <button class="button primary" type="button" id="sibling-continue">Weiteres Kind anmelden</button>
    </div>`;
  document.body.appendChild(dialog);
  dialog.showModal();
  dialog.querySelector("#sibling-cancel").addEventListener("click", () => {
    dialog.close();
    dialog.remove();
    sessionStorage.removeItem("teamcamp-registration-contact");
    renderPublicHome().catch((error) => showNotice(error.message, true));
  });
  dialog.querySelector("#sibling-continue").addEventListener("click", async () => {
    dialog.close();
    dialog.remove();
    await renderPublicHome();
    const link = document.querySelector(".public-registration-link");
    if (link) {
      link.click();
      setTimeout(() => {
        const form = document.querySelector("#public-registration-form");
        if (!form) return;
        const set = (name, value) => { const field = form.querySelector(`[name="${name}"]`); if (field && value) field.value = value; };
        set("guardianName", contact.guardianName);
        set("guardianEmail", contact.guardianEmail);
        set("guardianPhone", contact.guardianPhone);
        set("address", contact.address);
        if (contact.emergencyPhone) set("emergencyPhone", contact.emergencyPhone);
        if (contact.isMember) {
          const memberYes = form.querySelector('input[name="isMember"][value="yes"]');
          if (memberYes) memberYes.checked = true;
        }
        form.scrollIntoView({ behavior: "smooth" });
      }, 200);
    }
  });
}

async function renderPublicHome() {
  const [result, publicTournamentResult, registrationInfo] = await Promise.all([
    api("/api/public/camps"),
    api("/api/public/tournaments"),
    api("/api/public/registration-camps")
  ]);
  const publicTournaments = publicTournamentResult.tournaments;
  const singleCamp = result.camps.length === 1;
  const savedExpanded = sessionStorage.getItem("teamcamp-camp-expanded");
  const campOpen = singleCamp
    ? (savedExpanded === null ? "open" : savedExpanded === "true" ? "open" : "")
    : "";
  const tournamentsByCamp = new Map();
  for (const tournament of publicTournaments) {
    if (!tournament.campId) continue;
    const campTournaments = tournamentsByCamp.get(tournament.campId) ?? [];
    campTournaments.push(tournament);
    tournamentsByCamp.set(tournament.campId, campTournaments);
  }
  const standaloneTournaments = publicTournaments.filter((tournament) => !tournament.campId);
  const registrationCampIds = new Set(registrationInfo.camps.map((camp) => camp.id));
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>TeamCamp</h1><p class="muted">Camps · Turniere · Events</p></div></section>
    <section id="login-area" class="panel form-card" hidden></section>
    <section class="public-list"><h2>Öffentliche Camps</h2>
      ${result.camps.length ? `<div class="grid">${result.camps.map((camp) => `
        <details class="card public-camp-card" ${campOpen} data-camp-id="${escapeHtml(camp.id)}">
          <summary class="public-camp-summary">
            ${camp.logo_url ? `<img src="${escapeHtml(camp.logo_url)}" alt="" width="80" height="64">` : ""}
            <span class="public-camp-summary-copy"><strong>${escapeHtml(camp.title)}</strong>
              <span>${date(camp.starts_on)} – ${date(camp.ends_on)}</span>
              <span>${escapeHtml(camp.location)}</span></span>
            <span class="public-camp-expand" aria-hidden="true"></span>
          </summary>
          <div class="public-camp-details">
            <div class="actions public-camp-actions">
              ${camp.gallery_visible ? `<a class="button" href="/?gallery=${encodeURIComponent(camp.id)}">Camp-Galerie ansehen</a>` : ""}
              ${registrationCampIds.has(camp.id) ? `<a class="button primary public-registration-link" href="#public-registration" data-camp-id="${camp.id}">Für dieses Camp anmelden</a>` : ""}
            </div>
          ${(tournamentsByCamp.get(camp.id) ?? []).length ? `<section class="public-camp-tournaments">
            <h3>Öffentliche Turniere</h3>
            ${(tournamentsByCamp.get(camp.id) ?? []).map((tournament) => `
              <article class="public-camp-tournament">
                <div><strong>${escapeHtml(tournament.name)}</strong>
                  <p>${date(tournament.startDate)} · ${escapeHtml(tournament.startTime)}${tournament.location ? ` · ${escapeHtml(tournament.location)}` : ""}</p></div>
                <a class="button primary" href="/turnier/${encodeURIComponent(tournament.token)}">Spielplan</a>
              </article>`).join("")}
          </section>` : ""}
          ${camp.promoHtml ? `<section class="public-camp-promotion">
            <h3>Über dieses Camp</h3><div class="public-camp-promo-body">${camp.promoHtml}</div>
          </section>` : ""}
          ${camp.flyerUrl ? `<section class="public-camp-flyer"><h3>Camp-Flyer</h3>
            ${camp.flyerMimeType === "application/pdf"
              ? `<iframe src="${escapeHtml(camp.flyerUrl)}" title="Flyer für ${escapeHtml(camp.title)}" loading="lazy"></iframe>`
              : `<img src="${escapeHtml(camp.flyerUrl)}" alt="Flyer für ${escapeHtml(camp.title)}" loading="lazy">`}
            <a href="${escapeHtml(camp.flyerUrl)}" target="_blank" rel="noopener noreferrer">Flyer in neuem Tab öffnen</a>
          </section>` : ""}
          </div>
        </details>`).join("")}</div>` : `<div class="empty">Aktuell sind keine Camps öffentlich freigegeben.</div>`}
    </section>
    <section class="public-list"><h2>Öffentliche Turniere außerhalb von Camps</h2>
      ${standaloneTournaments.length ? `<div class="grid">${standaloneTournaments.map((tournament) => `
        <article class="card"><h3>${escapeHtml(tournament.name)}</h3>
          <p>${date(tournament.startDate)} · ${escapeHtml(tournament.startTime)}${tournament.location ? ` · ${escapeHtml(tournament.location)}` : ""}</p>
          <a class="button primary" href="/turnier/${encodeURIComponent(tournament.token)}">Spielplan und Ergebnisse</a>
        </article>`).join("")}</div>` : `<div class="empty">Aktuell sind keine Turniere öffentlich freigegeben.</div>`}
    </section>
    <section class="panel public-registration" id="public-registration"><h2>Camp-Anmeldung</h2>
        <p class="muted">Sende eine unverbindliche Anfrage. Deine Anmeldung ist erst nach Prüfung und Bestätigung durch das Camp-Team verbindlich.</p>
        ${registrationInfo.available && registrationInfo.camps.length ? `<button type="button" class="button primary public-registration-toggle" id="public-registration-toggle" aria-expanded="false" aria-controls="public-registration-content">Jetzt für ein Camp anmelden</button>
        <div id="public-registration-content" hidden><form id="public-registration-form">
          <div class="form-grid">
            <div class="field full"><label for="request-camp">Bevorstehendes Camp</label><select id="request-camp" name="campId" required>
              <option value="">Bitte Camp auswählen</option>${registrationInfo.camps.map((camp) => `<option value="${camp.id}" data-shirt-available="${camp.shirtAvailable ? "true" : "false"}" data-spots-remaining="${camp.spotsRemaining ?? ""}" data-waitlist-mode="${camp.waitlistMode ? "true" : "false"}" data-club="${escapeHtml(camp.club || "")}" data-member-fee="${camp.memberFee}" data-non-member-fee="${camp.nonMemberFee}">${escapeHtml(camp.title)} · ${date(camp.startsOn)}–${date(camp.endsOn)} · ${escapeHtml(camp.location)} · Mitglied ${money(camp.memberFee)} / Nichtmitglied ${money(camp.nonMemberFee)}${camp.waitlistMode ? " · Warteliste" : camp.spotsRemaining === null ? "" : ` · noch ${camp.spotsRemaining} ${camp.spotsRemaining === 1 ? "Platz" : "Plätze"}`}</option>`).join("")}
            </select></div>
            <p class="field full waitlist-notice" id="request-waitlist-notice" hidden><strong>Alle Plätze sind belegt.</strong> Deine Anmeldung geht automatisch auf die Warteliste. Das Camp-Team meldet sich, sobald ein Platz frei wird.</p>
                <h3 class="field full registration-section-heading">Kind</h3>
            <div class="field"><label for="request-child-first-name">Vorname des Kindes</label><input id="request-child-first-name" name="childFirstName" maxlength="80" autocomplete="given-name" required></div>
            <div class="field"><label for="request-child-last-name">Nachname des Kindes</label><input id="request-child-last-name" name="childLastName" maxlength="80" autocomplete="family-name" required></div>
            <div class="field"><label for="request-birth-date">Geburtsdatum</label><input id="request-birth-date" name="childBirthDate" type="date" required></div>
                <h3 class="field full registration-section-heading">Sorgeberechtigte und Notfallkontakt</h3>
            <div class="field"><label for="request-guardian-name">Name Sorgeberechtigte/r</label><input id="request-guardian-name" name="guardianName" maxlength="120" autocomplete="name" required></div>
            <div class="field"><label for="request-guardian-email">E-Mail für Bestätigungen</label><input id="request-guardian-email" name="guardianEmail" type="email" maxlength="254" autocomplete="email" required></div>
            <div class="field"><label for="request-guardian-phone">Telefon Sorgeberechtigte/r</label><input id="request-guardian-phone" name="guardianPhone" maxlength="40" autocomplete="tel" required></div>
            <div class="field full"><label for="request-address">Adresse</label><input id="request-address" name="address" maxlength="250" autocomplete="street-address" required></div>
            <label class="check-field field full"><input id="request-emergency-same" type="checkbox" checked>
              Notfalltelefon ist identisch mit der Telefonnummer des/der Sorgeberechtigten</label>
            <div class="field" id="request-emergency-field" hidden><label for="request-emergency-phone">Abweichendes Notfalltelefon</label><input id="request-emergency-phone" name="emergencyPhone" maxlength="40" autocomplete="tel" disabled></div>
            <h3 class="field full registration-section-heading">Fußball, Gesundheit und Verpflegung</h3>
            <div class="field" id="request-shirt-field" hidden><label for="request-shirt-size">Trikotgröße</label><select id="request-shirt-size" name="shirtSize" disabled>
              <option value="">Bitte auswählen</option>${["140", "152", "164", "S", "M", "L"].map((size) => `<option value="${size}">${size}</option>`).join("")}
            </select></div>
            <div class="field"><label for="request-position">Lieblingsposition</label><select id="request-position" name="position" required>
              <option value="">Bitte auswählen</option>${["Torwart", "Abwehr", "Mittelfeld", "Sturm"].map((position) => `<option value="${position}">${position}</option>`).join("")}
            </select></div>
            <div class="field"><label for="request-preferred-foot">Lieblingsfuß (optional)</label><select id="request-preferred-foot" name="preferredFoot">
              <option value="">Keine Angabe</option>${["links", "rechts", "beidseitig"].map((foot) => `<option value="${foot}">${foot[0].toUpperCase()}${foot.slice(1)}</option>`).join("")}
            </select></div>
            <div class="field"><label for="request-favorite-club">Lieblingsverein (optional)</label><input id="request-favorite-club" name="favoriteClub" maxlength="120"></div>
            <div class="field"><label for="request-is-member">Mitglied bei <span class="camp-club-placeholder">Verein</span>?</label><select id="request-is-member" name="isMember" required>
              <option value="">Bitte auswählen</option><option value="yes">Ja</option><option value="no">Nein</option>
            </select></div>
            <div class="field full fee-hint" id="request-fee-hint" hidden><small class="muted"></small></div>
            <div class="field"><label for="request-home-club">Heimatverein (optional)</label><input id="request-home-club" name="homeClub" maxlength="120" placeholder="z. B. SG Westum/Löhndorf" title="Dein aktueller Verein, z. B. SG Westum/Löhndorf"></div>
            <div class="field"><label for="request-team">Mannschaft (optional)</label><input id="request-team" name="team" maxlength="120" placeholder="z. B. C2, E3 oder D1" title="Beispiel: C2, E3 oder D1"></div>
            <div class="field"><label for="request-allergies">Allergien / Unverträglichkeiten (optional)</label><textarea id="request-allergies" name="allergies" maxlength="2000"></textarea></div>
            <div class="field"><label for="request-food-notes">Essenshinweise (optional)</label><textarea id="request-food-notes" name="foodNotes" maxlength="2000"></textarea></div>
            <div class="field full"><label for="request-notes">Zusätzliche Hinweise (optional)</label><textarea id="request-notes" name="notes" maxlength="5000"></textarea></div>
            <label class="check-field field full"><input type="checkbox" name="emailConsent" required>
              Ich bin einverstanden, dass meine Angaben einschließlich Allergien und Notfallkontakt in den Bestätigungsmails an die angegebene E-Mail-Adresse übermittelt werden. <a href="/datenschutz.html" target="_blank" rel="noopener noreferrer">Datenschutzhinweise</a>.</label>
          </div>
          <p class="muted">Du erhältst eine Eingangsbestätigung. Nach Prüfung durch das Camp-Team folgt eine Teilnahmebestätigung oder Rückmeldung. Allergie- und Notfallangaben können besonders sensible Informationen enthalten.</p>
          <div class="form-actions"><button class="button primary" type="submit" id="request-submit-button">Anfrage senden</button></div>
        </form></div>` : `<p class="empty">${registrationInfo.available ? "Derzeit sind keine Camps für Online-Anfragen freigeschaltet." : "Das Anmeldeportal ist noch nicht für den E-Mail-Versand konfiguriert. Bitte wende dich direkt an den Camp-Veranstalter."}</p>`}
    </section>
    <section class="panel public-registration" id="newsletter-subscription"><h2>Neuigkeiten per E-Mail</h2>
      <p class="muted">Abonniere unseren Newsletter mit Neuigkeiten. Das Abo wird erst nach Bestätigung per E-Mail aktiv und kann jederzeit über den Abmeldelink beendet werden.</p>
      <form id="newsletter-subscription-form"><div class="form-grid">
        <div class="field full"><label for="newsletter-email">E-Mail-Adresse</label>
          <input id="newsletter-email" name="email" type="email" maxlength="254" autocomplete="email" required ${registrationInfo.available ? "" : "disabled"}></div>
        <label class="check-field field full"><input type="checkbox" name="consent" required ${registrationInfo.available ? "" : "disabled"}>
          Ich möchte den Newsletter erhalten. Meine Einwilligung kann ich jederzeit widerrufen.</label>
      </div><div class="form-actions"><button class="button primary" type="submit" ${registrationInfo.available ? "" : "disabled"}>Newsletter abonnieren</button></div></form>
      ${registrationInfo.available ? "" : `<p class="muted">Der E-Mail-Versand ist derzeit nicht verfügbar.</p>`}
    </section>`;
  document.querySelector('a[href="#login"]')?.addEventListener("click", (event) => {
    event.preventDefault();
    window.location.hash = "#login";
    renderLogin();
  });
  if (singleCamp) {
    document.querySelectorAll(".public-camp-card").forEach((card) => {
      card.addEventListener("toggle", () => {
        sessionStorage.setItem("teamcamp-camp-expanded", String(card.open));
      });
    });
  }
  const registrationContent = document.querySelector("#public-registration-content");
  const registrationToggle = document.querySelector("#public-registration-toggle");
  const registrationCampSelect = document.querySelector("#request-camp");
  const clubPlaceholder = document.querySelector(".camp-club-placeholder");
  const homeClubInput = document.querySelector("#request-home-club");
  const isMemberSelect = document.querySelector("#request-is-member");
  const feeHintField = document.querySelector("#request-fee-hint");
  const feeHintText = feeHintField?.querySelector("small");
  const shirtField = document.querySelector("#request-shirt-field");
  const shirtSelect = document.querySelector("#request-shirt-size");
  const waitlistNotice = document.querySelector("#request-waitlist-notice");
  const submitButton = document.querySelector("#request-submit-button");
  const updateRegistrationShirtField = () => {
    if (!shirtField || !shirtSelect) return;
    const shirtAvailable = registrationCampSelect?.selectedOptions[0]?.dataset.shirtAvailable === "true";
    shirtField.hidden = !shirtAvailable;
    shirtSelect.disabled = !shirtAvailable;
    shirtSelect.required = shirtAvailable;
    if (!shirtAvailable) shirtSelect.value = "";
  };
  const updateCampClubPlaceholder = () => {
    const selectedOption = registrationCampSelect?.selectedOptions[0];
    const clubName = selectedOption?.dataset.club || "Verein";
    if (clubPlaceholder) clubPlaceholder.textContent = clubName;
  };
  const updateFeeHint = () => {
    const selectedOption = registrationCampSelect?.selectedOptions[0];
    const memberFee = selectedOption?.dataset.memberFee;
    const nonMemberFee = selectedOption?.dataset.nonMemberFee;
    const isMember = isMemberSelect?.value;
    if (!feeHintField || !feeHintText || !memberFee || !nonMemberFee) return;
    if (isMember === "yes") {
      feeHintField.hidden = false;
      feeHintText.textContent = `Beitrag für Mitglieder: ${money(memberFee)}`;
    } else if (isMember === "no") {
      feeHintField.hidden = false;
      feeHintText.textContent = `Beitrag für Nichtmitglieder: ${money(nonMemberFee)}`;
    } else {
      feeHintField.hidden = true;
    }
  };
  const autoFillHomeClub = () => {
    const selectedOption = registrationCampSelect?.selectedOptions[0];
    const clubName = selectedOption?.dataset.club;
    if (isMemberSelect?.value === "yes" && clubName && homeClubInput) {
      homeClubInput.value = clubName;
    }
  };
  const updateRegistrationWaitlistMode = () => {
    const waitlistMode = registrationCampSelect?.selectedOptions[0]?.dataset.waitlistMode === "true";
    if (waitlistNotice) waitlistNotice.hidden = !waitlistMode;
    if (submitButton) submitButton.textContent = waitlistMode ? "Auf die Warteliste setzen" : "Anfrage senden";
  };
  registrationCampSelect?.addEventListener("change", () => {
    updateRegistrationShirtField();
    updateRegistrationWaitlistMode();
    updateCampClubPlaceholder();
    updateFeeHint();
    autoFillHomeClub();
  });
  isMemberSelect?.addEventListener("change", () => {
    updateFeeHint();
    autoFillHomeClub();
  });
  updateRegistrationShirtField();
  updateRegistrationWaitlistMode();
  updateCampClubPlaceholder();
  updateFeeHint();
  const toggleRegistrationForm = (campId = "") => {
    if (!registrationContent || !registrationToggle) return;
    registrationContent.hidden = false;
    registrationToggle.setAttribute("aria-expanded", "true");
    registrationToggle.textContent = "Anmeldeformular schließen";
    if (registrationCampSelect && campId) registrationCampSelect.value = campId;
    updateRegistrationShirtField();
    updateRegistrationWaitlistMode();
    updateCampClubPlaceholder();
    updateFeeHint();
    autoFillHomeClub();
    registrationContent.scrollIntoView({ behavior: "smooth", block: "start" });
    if (!campId) registrationCampSelect?.focus({ preventScroll: true });
  };
  registrationToggle?.addEventListener("click", () => {
    if (registrationContent.hidden) toggleRegistrationForm();
    else {
      registrationContent.hidden = true;
      registrationToggle.setAttribute("aria-expanded", "false");
      registrationToggle.textContent = "Jetzt für ein Camp anmelden";
    }
  });
  document.querySelectorAll(".public-registration-link").forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault();
    toggleRegistrationForm(link.dataset.campId);
  }));
  const emergencySame = document.querySelector("#request-emergency-same");
  const emergencyField = document.querySelector("#request-emergency-field");
  const emergencyPhone = document.querySelector("#request-emergency-phone");
  emergencySame?.addEventListener("change", () => {
    const same = emergencySame.checked;
    emergencyField.hidden = same;
    emergencyPhone.disabled = same;
    emergencyPhone.required = !same;
    if (same) emergencyPhone.value = "";
  });
  document.querySelector("#public-registration-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const registrationForm = event.currentTarget;
    const form = new FormData(registrationForm);
    const body = Object.fromEntries(form.entries());
    body.emailConsent = form.has("emailConsent");
    body.isMember = form.get("isMember") === "yes";
    body.emergencyPhone = form.has("emergencyPhone") ? form.get("emergencyPhone") : body.guardianPhone;
    const campLabel = registrationForm.querySelector("#request-camp").selectedOptions[0]?.textContent.trim() ?? "";
    const selectedCampOption = registrationForm.querySelector("#request-camp").selectedOptions[0];
    const memberFee = selectedCampOption?.dataset.memberFee;
    const nonMemberFee = selectedCampOption?.dataset.nonMemberFee;
    const feeInfo = body.isMember && memberFee ? `Beitrag (Mitglied): ${money(memberFee)}` :
                    !body.isMember && nonMemberFee ? `Beitrag (Nichtmitglied): ${money(nonMemberFee)}` : "";
    const confirmationSummary = [
      `Camp: ${campLabel}`,
      `Kind: ${body.childFirstName} ${body.childLastName}`,
      `Geburtsdatum: ${date(body.childBirthDate)}`,
      `Sorgeberechtigte/r: ${body.guardianName}`,
      `E-Mail: ${body.guardianEmail}`,
      `Telefon: ${body.guardianPhone}`,
      `Adresse: ${body.address}`,
      `Notfalltelefon: ${body.emergencyPhone}`,
      ...(body.shirtSize ? [`Trikotgröße: ${body.shirtSize}`] : []),
      `Lieblingsposition: ${body.position}`,
      `Lieblingsfuß: ${body.preferredFoot || "Keine Angabe"}`,
      `Lieblingsverein: ${body.favoriteClub || "Keine Angabe"}`,
      `Heimatverein: ${body.homeClub || "Keine Angabe"}`,
      `Mannschaft: ${body.team || "Keine Angabe"}`,
      `Mitglied bei ${selectedCampOption?.dataset.club || "Verein"}: ${body.isMember ? "Ja" : "Nein"}`,
      ...(feeInfo ? [feeInfo] : []),
      `Allergien / Unverträglichkeiten: ${body.allergies || "Keine Angabe"}`,
      `Essenshinweise: ${body.foodNotes || "Keine Angabe"}`,
      `Zusätzliche Hinweise: ${body.notes || "Keine Angabe"}`,
      `E-Mail-Einwilligung: ${body.emailConsent ? "Erteilt" : "Nicht erteilt"}`
    ].join("\n");
    if (!await confirmDialog(confirmationSummary, {
      title: "Anmeldung prüfen",
      confirmLabel: "Daten korrekt – Anfrage senden"
    })) return;
    try {
      const result = await api("/api/public/registration-requests", {
        method: "POST", body: JSON.stringify(body)
      });
      showNotice(result.message, !result.confirmationSent);
      // Kontaktdaten der Browsersitzung für Geschwister-Anmeldung vormerken (tab-spezifisch)
      sessionStorage.setItem("teamcamp-registration-contact", JSON.stringify({
        guardianName: body.guardianName, guardianEmail: body.guardianEmail,
        guardianPhone: body.guardianPhone, address: body.address,
        emergencyPhone: body.emergencyPhone, emailConsent: body.emailConsent,
        isMember: body.isMember
      }));
      showSiblingContinuePrompt();
      if (result.waitlisted) {
        window.setTimeout(() => window.location.reload(), 2500);
      }
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#newsletter-subscription-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api("/api/public/newsletter/subscribe", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), consent: form.has("consent") })
      });
      event.currentTarget.reset();
      showNotice(result.message);
    } catch (error) { showNotice(error.message, true); }
  });
}

async function renderRegistrationRequests(status = "pending") {
  const { requests } = await api(`/api/registration-requests?status=${encodeURIComponent(status)}`);
  const statusLabels = { pending: "Offen", approved: "Freigegeben", rejected: "Abgelehnt" };
  const emailStatus = (value) => value === "sent" ? "Versendet"
    : value === "failed" ? "Versand fehlgeschlagen"
      : value === "processing" ? "Wird versendet"
        : value === "queued" ? "Wartet auf Versand" : "Noch nicht versendet";
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>Camp-Anfragen</h1>
      <p class="muted">Prüfe Anträge, verknüpfe sie mit einem passenden Teilnehmerprofil oder lege ein neues Profil an.</p></div>
      <label class="field"><span>Status</span><select id="registration-request-filter">
        ${[["pending", "Offen"], ["all", "Alle"], ["approved", "Freigegeben"], ["rejected", "Abgelehnt"]]
          .map(([value, label]) => `<option value="${value}" ${status === value ? "selected" : ""}>${label}</option>`).join("")}
      </select></label></section>
    ${requests.length ? requests.map((item) => `<article class="panel registration-request" data-request-id="${item.id}">
      <div class="toolbar"><div><h2>${escapeHtml(item.childLastName)}, ${escapeHtml(item.childFirstName)}</h2>
        <p class="muted">${escapeHtml(item.campTitle)} · ${date(item.campStartsOn)}–${date(item.campEndsOn)} · eingegangen ${dateTime(item.submittedAt)}</p></div>
        <span class="pill">${statusLabels[item.status] ?? escapeHtml(item.status)}</span></div>
      <div class="registration-request-details">
        <p><strong>Geburtsdatum:</strong> ${date(item.childBirthDate)}</p>
        <p><strong>Sorgeberechtigte/r:</strong> ${escapeHtml(item.guardianName)} · ${escapeHtml(item.guardianEmail)} · ${escapeHtml(item.guardianPhone || "Kein Telefon angegeben")}</p>
        <p><strong>Adresse:</strong> ${escapeHtml(item.address || "Keine Angabe")}</p>
        <p><strong>Notfalltelefon:</strong> ${escapeHtml(item.emergencyPhone || "Keine Angabe")}</p>
        <p><strong>Trikotgröße:</strong> ${escapeHtml(item.shirtSize || "Keine Angabe")} · <strong>Lieblingsposition:</strong> ${escapeHtml(item.position || "Keine Angabe")}</p>
        ${item.status === "pending" ? `<div class="form-grid registration-request-profile-edit">
          <div class="field"><label for="request-foot-${item.id}">Lieblingsfuß (optional, anpassbar)</label><select id="request-foot-${item.id}" class="registration-request-foot">
            <option value="" ${item.preferredFoot ? "" : "selected"}>Keine Angabe</option>${["links", "rechts", "beidseitig"].map((foot) => `<option value="${foot}" ${item.preferredFoot === foot ? "selected" : ""}>${foot[0].toUpperCase()}${foot.slice(1)}</option>`).join("")}
          </select></div>
          <div class="field"><label for="request-club-${item.id}">Lieblingsverein (optional, anpassbar)</label><input id="request-club-${item.id}" class="registration-request-club" maxlength="120" value="${escapeHtml(item.favoriteClub || "")}"></div>
          <div class="field"><label for="request-member-${item.id}">Mitglied im Verein?</label><select id="request-member-${item.id}" class="registration-request-member">
            <option value="yes" ${item.isMember ? "selected" : ""}>Ja</option><option value="no" ${item.isMember ? "" : "selected"}>Nein</option>
          </select></div>
        </div>` : `<p><strong>Lieblingsfuß:</strong> ${escapeHtml(item.preferredFoot || "Keine Angabe")} · <strong>Lieblingsverein:</strong> ${escapeHtml(item.favoriteClub || "Keine Angabe")} · <strong>Vereinsmitglied:</strong> ${item.isMember ? "Ja" : "Nein"}</p>`}
        <p><strong>Allergien:</strong> ${escapeHtml(item.allergies || "Keine Angabe")}</p>
        <p><strong>Essenshinweise:</strong> ${escapeHtml(item.foodNotes || "Keine Angabe")}</p>
        <p><strong>Weitere Hinweise:</strong> ${escapeHtml(item.notes || "Keine Angabe")}</p>
        <p class="muted">Eingangsbestätigung: ${emailStatus(item.receiptEmailStatus)}
          ${item.decisionEmailStatus ? ` · Entscheidungs-E-Mail: ${emailStatus(item.decisionEmailStatus)}` : ""}</p>
      </div>
      ${item.status === "pending" ? `<div class="registration-request-review">
        <label class="field"><span>Passendes Teilnehmerprofil (Name, Vorname und Geburtsdatum müssen übereinstimmen)</span>
          <select class="registration-request-participant" aria-label="Passendes Teilnehmerprofil auswählen">
            <option value="" selected disabled>Bitte Zuordnung auswählen</option>
            <option value="new">Neues Teilnehmerprofil anlegen</option>
            ${item.possibleMatches.map((person) => `<option value="${person.id}">${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)} · ${date(person.birthDate)}${person.email ? ` · ${escapeHtml(person.email)}` : ""}</option>`).join("")}
          </select></label>
        <div class="actions"><button class="button primary registration-request-decision" data-decision="approve">Teilnahme freigeben</button>
          <button class="button danger registration-request-decision" data-decision="reject">Anfrage ablehnen</button></div>
      </div>${item.receiptEmailStatus !== "sent" ? `<div class="actions"><button class="button retry-registration-email" data-email-type="receipt">Eingangsbestätigung erneut senden</button></div>` : ""}` : `<div class="actions">
        ${item.receiptEmailStatus !== "sent" ? `<button class="button retry-registration-email" data-email-type="receipt">Eingangsbestätigung erneut senden</button>` : ""}
        ${item.decisionEmailStatus && item.decisionEmailStatus !== "sent" ? `<button class="button retry-registration-email" data-email-type="${item.status}">Entscheidungs-E-Mail erneut senden</button>` : ""}
      </div>`}
    </article>`).join("") : `<div class="panel empty">${status === "pending" ? "Es liegen keine offenen Camp-Anfragen vor." : "Keine Anfragen für diesen Filter gefunden."}</div>`}`;
  document.querySelector("#registration-request-filter").addEventListener("change", (event) => {
    renderRegistrationRequests(event.currentTarget.value).catch((error) => showNotice(error.message, true));
  });
  document.querySelectorAll(".registration-request-decision").forEach((button) => button.addEventListener("click", async () => {
    const panel = button.closest(".registration-request");
    const decision = button.dataset.decision;
    if (decision === "approve" && !await confirmDialog("Diese Anfrage freigeben und damit das Kind verbindlich zum Camp anmelden?")) return;
    if (decision === "reject" && !await confirmDialog("Diese Camp-Anfrage wirklich ablehnen?")) return;
    const body = { decision };
    if (decision === "approve") {
      const selectedParticipantId = panel.querySelector(".registration-request-participant").value;
      if (!selectedParticipantId) {
        showNotice("Bitte ein bestehendes Profil auswählen oder ausdrücklich ein neues Profil anlegen.", true);
        return;
      }
      body.participantId = selectedParticipantId === "new" ? null : selectedParticipantId;
      body.preferredFoot = panel.querySelector(".registration-request-foot").value;
      body.favoriteClub = panel.querySelector(".registration-request-club").value.trim();
      body.isMember = panel.querySelector(".registration-request-member").value === "yes";
    }
    try {
      const result = await api(`/api/registration-requests/${panel.dataset.requestId}/decision`, {
        method: "POST", body: JSON.stringify(body)
      });
      showNotice(result.message, !result.confirmationSent);
      await renderRegistrationRequests(status);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".retry-registration-email").forEach((button) => button.addEventListener("click", async () => {
    try {
      await api(`/api/registration-requests/${button.closest(".registration-request").dataset.requestId}/retry-email`, {
        method: "POST", body: JSON.stringify({ emailType: button.dataset.emailType })
      });
      showNotice("E-Mail erfolgreich versendet.");
      await renderRegistrationRequests(status);
    } catch (error) { showNotice(error.message, true); }
  }));
}


function renderLogin() {
  appRoot.innerHTML = `
    <section class="panel form-card">
      <h1>Login</h1>
      <p class="muted">Melde dich mit deinem Vereinszugang an.</p>
      <form id="login-form">
        <div class="field"><label for="username">Benutzername</label><input id="username" name="username" autocomplete="username" required maxlength="80"></div>
        <div class="field" style="margin-top:.8rem"><label for="password">Passwort</label><input id="password" name="password" type="password" autocomplete="current-password" required></div>
        <div class="form-actions"><button class="button primary" type="submit">Login</button><a class="button" href="/">Zurück zur Startseite</a></div>
      </form>
    </section>`;
  document.querySelector("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: form.get("username"), password: form.get("password") })
      });
      currentUser = result.user;
      csrfToken = result.csrfToken;
      state.csrfToken = csrfToken;
      navigateAppRoute("dashboard", true);
    } catch (error) { showNotice(error.message, true); }
  });
}

async function renderPublicGallery(campId, uploadToken = "") {
  nav.hidden = true;
  if (gallerySlideshowTimer) window.clearInterval(gallerySlideshowTimer);
  gallerySlideshowTimer = null;
  const endpoint = uploadToken
    ? `/api/public/camps/${encodeURIComponent(campId)}/gallery/upload?token=${encodeURIComponent(uploadToken)}`
    : `/api/public/camps/${encodeURIComponent(campId)}/gallery`;
  const { camp, images, locked } = await api(endpoint, uploadToken ? {
    headers: { "X-Camp-Upload-Token": uploadToken }
  } : {});
  if (locked && !uploadToken) {
    appRoot.innerHTML = `
      <section class="page-heading"><div><h1>${escapeHtml(camp.title)} · Galerie</h1>
        <p class="muted">Diese Galerie ist durch einen Zugangscode geschützt.</p></div>
        <a class="button" href="/">Zur Camp-Übersicht</a></section>
      <section class="panel form-card gallery-unlock"><h2>Zugangscode eingeben</h2>
        <form id="gallery-unlock-form"><div class="field"><label for="gallery-unlock-code">Code oder PIN</label>
          <input id="gallery-unlock-code" name="code" maxlength="20" autocomplete="off" required>
          <p class="muted">Einfache Codes wie eine 4-stellige PIN sind erlaubt. Nach korrekter Eingabe bleibt der Zugang für diese Browser-Sitzung freigeschaltet.</p></div>
          <p class="notice" id="gallery-unlock-error" role="alert" hidden></p>
          <div class="form-actions"><button class="button primary" type="submit">Galerie entsperren</button></div>
        </form></section>`;
    document.querySelector("#gallery-unlock-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorBox = document.querySelector("#gallery-unlock-error");
      try {
        await api(`/api/public/camps/${encodeURIComponent(campId)}/gallery/unlock`, {
          method: "POST",
          body: JSON.stringify({ code: new FormData(event.currentTarget).get("code").toString() })
        });
        await renderPublicGallery(campId);
      } catch (error) {
        errorBox.hidden = false;
        errorBox.textContent = error.message;
      }
    });
    return;
  }
  const startIndex = images.length > 1 ? Math.floor(Math.random() * images.length) : 0;
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>${escapeHtml(camp.title)} · Galerie</h1>
      <p class="muted">Öffentlich freigegebene Camp-Bilder.</p></div><a class="button" href="/">Zur Camp-Übersicht</a></section>
    ${images.length ? `<section class="panel gallery-presentation">
      <div class="gallery-feature"><img id="public-gallery-current" src="${escapeHtml(images[startIndex].imageUrl)}" alt="${escapeHtml(images[startIndex].title)}"></div>
      <div class="gallery-presentation-info"><strong id="public-gallery-title">${escapeHtml(images[startIndex].title)}</strong>
        <span id="public-gallery-counter">${startIndex + 1} / ${images.length}</span></div>
      <div class="actions gallery-controls">
        <button class="button" type="button" id="gallery-previous">Zurück</button>
        <button class="button primary" type="button" id="gallery-play">Diashow starten</button>
        <button class="button" type="button" id="gallery-next">Weiter</button>
        <button class="button" type="button" id="gallery-download" aria-label="Bild herunterladen">⬇ Download</button>
        <label class="check-field"><input id="gallery-random" type="checkbox"> Zufallsmodus</label>
        <label for="gallery-interval">Intervall (Sek.)</label>
        <input id="gallery-interval" type="number" min="1" max="30" value="5">
      </div>
      <p class="muted" style="margin-top:.5rem;font-size:.85em">Tipp: Klicke auf ein Thumbnail, um ein Bild als Startpunkt zu wählen. Für weitere Fotos den QR-Code erneut scannen oder die Seite nicht neu laden.</p>
    </section><div class="gallery-thumbnails">${images.map((image, index) => `<button type="button" class="gallery-thumb${index === startIndex ? " gallery-thumb-active" : ""}" data-index="${index}" aria-label="Bild ${index + 1}: ${escapeHtml(image.title)}">
      <img src="${escapeHtml(image.imageUrl)}" alt=""><span>${escapeHtml(image.title)}</span></button>`).join("")}</div>`
      : `<div class="panel empty">Es wurden noch keine Bilder für diese öffentliche Galerie freigegeben.</div>`}
    ${uploadToken ? `<section class="panel public-gallery-upload"><h2>Bild zum Camp beitragen</h2>
      <p class="muted">Hochgeladene Bilder werden erst nach Freigabe durch die Camp-Verwaltung öffentlich angezeigt.</p>
      <form id="public-gallery-upload-form"><div class="form-grid">
        <div class="field"><label for="public-gallery-title-input">Bildtitel (optional)</label><input id="public-gallery-title-input" name="title" maxlength="120"></div>
        <div class="field"><label for="public-gallery-file">Bild (JPEG, PNG oder GIF; max. 8 MB)</label><input id="public-gallery-file" name="image" type="file" accept="image/jpeg,image/png,image/gif" required></div>
      </div><div class="form-actions"><button class="button primary" type="submit">Bild hochladen</button></div></form>
      <p id="public-gallery-upload-result" class="muted" role="status"></p></section>` : ""}`;
  if (images.length) {
    let currentIndex = startIndex;
    const show = (index) => {
      currentIndex = (index + images.length) % images.length;
      const image = images[currentIndex];
      document.querySelector("#public-gallery-current").src = image.imageUrl;
      document.querySelector("#public-gallery-current").alt = image.title;
      document.querySelector("#public-gallery-title").textContent = image.title;
      document.querySelector("#public-gallery-counter").textContent = `${currentIndex + 1} / ${images.length}`;
    };
    const next = () => {
      const random = document.querySelector("#gallery-random").checked && images.length > 1;
      show(random ? (currentIndex + 1 + Math.floor(Math.random() * (images.length - 1))) % images.length : currentIndex + 1);
    };
    document.querySelector("#gallery-previous").addEventListener("click", () => show(currentIndex - 1));
    document.querySelector("#gallery-next").addEventListener("click", next);
    document.querySelector("#gallery-download").addEventListener("click", async () => {
      const image = images[currentIndex];
      try {
        const response = await fetch(image.imageUrl);
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${image.title.replace(/[^a-zA-Z0-9äöüÄÖÜß_-]/g, "_")}.jpg`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch {
        window.open(image.imageUrl, "_blank");
      }
    });
    document.querySelector("#gallery-play").addEventListener("click", (event) => {
      if (gallerySlideshowTimer) {
        window.clearInterval(gallerySlideshowTimer);
        gallerySlideshowTimer = null;
        event.currentTarget.textContent = "Diashow starten";
      } else {
        const seconds = Number(document.querySelector("#gallery-interval").value);
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 30) {
          showNotice("Das Diashow-Intervall muss zwischen 1 und 30 Sekunden liegen.", true);
          return;
        }
        gallerySlideshowTimer = window.setInterval(next, seconds * 1000);
        event.currentTarget.textContent = "Diashow pausieren";
      }
    });
    document.querySelectorAll(".gallery-thumb").forEach((button) => button.addEventListener("click", () => {
      const index = Number(button.dataset.index);
      show(index);
      document.querySelectorAll(".gallery-thumb").forEach((thumb, i) => thumb.classList.toggle("gallery-thumb-active", i === index));
      // Diashow automatisch starten ab diesem Bild, wenn sie läuft oder nicht
      if (!gallerySlideshowTimer) {
        const seconds = Number(document.querySelector("#gallery-interval").value);
        if (Number.isInteger(seconds) && seconds >= 1 && seconds <= 30) {
          gallerySlideshowTimer = window.setInterval(next, seconds * 1000);
          document.querySelector("#gallery-play").textContent = "Diashow pausieren";
        }
      }
    }));
  }
  document.querySelector("#public-gallery-upload-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("image");
    if (!(file instanceof File) || !file.size) {
      showNotice("Bitte eine Bilddatei auswählen.", true);
      return;
    }
    try {
      const csrf = await api("/api/csrf");
      csrfToken = csrf.token;
      state.csrfToken = csrfToken;
      const body = new FormData();
      body.append("image", file);
      body.append("title", new FormData(form).get("title").toString());
      const result = await api(`/api/public/camps/${encodeURIComponent(campId)}/gallery`, {
        method: "POST",
        body,
        headers: { "X-Camp-Upload-Token": uploadToken }
      });
      document.querySelector("#public-gallery-upload-result").textContent = result.message;
      form.reset();
    } catch (error) {
      showNotice(error.message, true);
    }
  });
}

async function renderDashboard() {
  const [stats, campResult] = await Promise.all([api("/api/dashboard"), api("/api/camps")]);
  camps = campResult.camps;
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>Dashboard</h1><p class="muted">Übersicht deiner Camp-Verwaltung.</p></div>
      <div class="actions"><button class="button" id="refresh">Aktualisieren</button>
      <button class="button primary" id="new-camp">Camp anlegen</button></div></section>
    <section class="grid" aria-label="Kennzahlen">
      <article class="card"><div class="muted">Camps gesamt</div><div class="metric">${stats.campCount}</div></article>
      <article class="card"><div class="muted">Personen im Teilnehmer-Pool</div><div class="metric">${stats.participantCount}</div></article>
      <button type="button" class="card dashboard-request-card ${stats.pendingRegistrationRequestCount ? "has-pending-requests" : ""}" id="dashboard-open-requests" aria-label="${stats.pendingRegistrationRequestCount} offene Camp-Anfragen prüfen">
        <span class="muted">Offene Camp-Anfragen</span><span class="metric">${stats.pendingRegistrationRequestCount}</span>
        <span class="dashboard-request-action">${stats.pendingRegistrationRequestCount ? "Jetzt prüfen →" : "Anfragen ansehen →"}</span>
      </button>
      ${stats.failedEmailCount ? `<button type="button" class="card dashboard-request-card has-pending-requests" id="dashboard-failed-emails" aria-label="${stats.failedEmailCount} fehlgeschlagene E-Mails prüfen" style="border-color:#c0392b;background:#fdf0ef">
        <span class="muted">Fehlgeschlagene E-Mails</span><span class="metric" style="color:#a22f2f">${stats.failedEmailCount}</span>
        <span class="dashboard-request-action" style="color:#a22f2f">Im Bereich „Anfragen" erneut senden →</span>
      </button>` : ""}
    </section>
    <section class="toolbar"><h2>Camps</h2></section>
    ${camps.length ? `<div class="table-wrap"><table><thead><tr><th>Camp</th><th>Zeitraum</th><th>Ort</th><th>Gebühren</th><th>Öffentlich</th><th>Camp-Bereich</th></tr></thead>
      <tbody>${camps.map((camp) => `<tr>
        <td><div class="camp-title">${camp.logoUrl ? `<img src="${escapeHtml(camp.logoUrl)}" alt="">` : ""}${escapeHtml(camp.title)}</div></td>
        <td>${date(camp.startsOn)} – ${date(camp.endsOn)}</td>
        <td>${escapeHtml(camp.location)}</td>
        <td>${money(camp.memberFee)} / ${money(camp.nonMemberFee)}</td>
        <td>${camp.isPublic ? '<span class="pill">Ja</span>' : "Nein"}</td>
        <td><button class="button primary open-camp" data-id="${camp.id}">Camp öffnen <span aria-hidden="true">→</span></button></td>
      </tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Noch keine Camps angelegt. Lege das erste Camp an.</div>`}`;
  document.querySelector("#new-camp").addEventListener("click", () => renderCampForm());
  document.querySelector("#refresh").addEventListener("click", renderDashboard);
  document.querySelector("#dashboard-open-requests").addEventListener("click", () => navigateAppRoute("requests"));
  document.querySelector("#dashboard-failed-emails")?.addEventListener("click", () => navigateAppRoute("requests"));
  document.querySelectorAll(".open-camp").forEach((button) => button.addEventListener("click", () => openCamp(button.dataset.id)));
}

function openCamp(campId) {
  if (!camps.some((camp) => camp.id === campId)) return;
  navigateAppRoute(`camp/${encodeURIComponent(campId)}/overview`);
}

async function renderPublicTournament(token) {
  const { tournament } = await api(`/api/public/tournaments/${encodeURIComponent(token)}`);
  const standingTable = (rows, rankKey = null) => `<div class="table-wrap"><table class="public-standing-table"><thead><tr>
    ${rankKey ? "<th>Platz</th>" : ""}<th>Team</th><th>Sp</th><th>S</th><th>U</th><th>N</th><th>Tore</th><th>Diff.</th><th>Pkt.</th>
    </tr></thead><tbody>${rows.map((row, index) => `<tr>
      ${rankKey ? `<td><strong>${escapeHtml(row[rankKey] ?? String(index + 1))}</strong></td>` : ""}
      <td>${escapeHtml(row.name)}</td><td>${row.played}</td><td>${row.wins}</td><td>${row.draws}</td><td>${row.losses}</td>
      <td>${row.goalsFor}:${row.goalsAgainst}</td><td>${row.goalDifference > 0 ? "+" : ""}${row.goalDifference}</td><td>${row.points}</td>
      </tr>`).join("")}</tbody></table></div>`;

  const matchGroups = new Map();
  const addMatchGroup = (key, title, match) => {
    const group = matchGroups.get(key) ?? { title, matches: [] };
    group.matches.push(match);
    matchGroups.set(key, group);
  };
  if (tournament.system === "roundRobin") {
    for (const match of tournament.matches) {
      addMatchGroup(`day-${match.round}`, `Spieltag ${match.round}`, match);
    }
  } else if (tournament.system === "worldCup") {
    for (const match of tournament.matches.filter((item) => item.bracket === "groups")) {
      addMatchGroup(`day-${match.round}`, `Spieltag ${match.round}`, match);
    }
  }
  const knockout = tournament.system === "roundRobin"
    ? []
    : tournament.matches.filter((match) => match.bracket !== "groups");
  if (knockout.length) {
    const bracketRounds = new Map();
    for (const match of knockout) {
      const key = `${match.bracket}-${match.round}`;
      const roundMatches = bracketRounds.get(key) ?? [];
      roundMatches.push(match);
      bracketRounds.set(key, roundMatches);
    }
    const bracketOrder = { winners: 0, losers: 1, final: 2, thirdPlace: 3 };
    for (const [key, matches] of [...bracketRounds].sort(([left], [right]) => {
      const [leftBracket, leftRound] = left.split("-");
      const [rightBracket, rightRound] = right.split("-");
      return bracketOrder[leftBracket] - bracketOrder[rightBracket] || Number(leftRound) - Number(rightRound);
    })) {
      const [bracket, round] = key.split("-");
      const roundNumber = Number(round);
      const roundCount = Math.max(...knockout.filter((match) => match.bracket === bracket).map((match) => match.round));
      const hasByes = bracket === "winners" && tournament.byes?.some((bye) => bye.bracket === bracket && bye.round === 1);
      const title = bracket === "thirdPlace" ? "Spiel um Platz 3"
        : `${tournamentMatchPhaseName(bracket)} · ${knockoutRoundName(roundNumber, roundCount, hasByes, bracket)}`;
      for (const match of matches) addMatchGroup(key, title, match);
    }
  }

  let phaseIndex = 0;
  const phases = [...matchGroups.values()].map(({ title, matches }) => {
    const currentPhase = phaseIndex++;
    const isWorldCup = tournament.system === "worldCup" && title.startsWith("Spieltag");
    const groupName = new Map(tournament.groups.map((group) => [group.groupNumber, group.name]));
    const rows = matches.map((match) => `<tr data-phase="${currentPhase}"
      data-team-search="${escapeHtml(`${match.homeTeam} ${match.awayTeam}`.toLocaleLowerCase("de"))}">
      <td>${match.number}</td>
      ${isWorldCup ? `<td>${match.groupNumber ? groupName.get(match.groupNumber) || `Gruppe ${match.groupNumber}` : "–"}</td>` : ""}
      <td>${match.scheduledAt ? dateTimeLocal(match.scheduledAt) : "–"}</td>
      <td>${escapeHtml(match.homeTeam)}</td>
      <td class="public-match-score"><strong>${match.homeScore === null ? "– : –" : `${match.homeScore} : ${match.awayScore}`}</strong></td>
      <td>${escapeHtml(match.awayTeam)}</td><td>${match.court}</td></tr>`).join("");
    return `<section class="public-match-phase"><h3>${escapeHtml(title)}</h3><div class="table-wrap">
      <table class="public-match-table"><thead><tr><th>Nr.</th>${isWorldCup ? "<th>Gruppe</th>" : ""}<th>Uhrzeit</th><th>Heim</th><th>Ergebnis</th><th>Gast</th><th>Platz</th></tr></thead>
      <tbody>${rows}</tbody></table></div></section>`;
  }).join("");
  const phaseOptions = [...matchGroups.values()].map(({ title }, index) =>
    `<option value="${index}">${escapeHtml(title)}</option>`).join("");

  appRoot.innerHTML = `<section class="page-heading public-tournament-heading"><div class="public-tournament-brand">
    ${tournament.logoUrl ? `<img src="${escapeHtml(tournament.logoUrl)}" alt="${escapeHtml(tournament.organizerName || "Veranstalter")}">` : ""}
    <div><p class="eyebrow">${tournament.organizerName ? escapeHtml(tournament.organizerName) : "ÖFFENTLICHES TURNIER"}</p>
      <h1>${escapeHtml(tournament.name)}</h1><p class="muted">${tournamentSystemName(tournament.system)} · ${date(tournament.startDate)} · ${escapeHtml(tournament.startTime)}
        ${tournament.location ? ` · ${escapeHtml(tournament.location)}` : ""}</p>
      ${tournament.winner ? `<p class="pill">Turniersieger: ${escapeHtml(tournament.winner)}</p>` : ""}</div></div>
    <div class="actions"><img class="tournament-qr" src="/api/public/tournaments/${encodeURIComponent(token)}/qr.svg" alt="QR-Code zum öffentlichen Turnier"></div></section>
    <section class="public-tournament-content">
      <aside class="public-tournament-sidebar">
        ${tournament.system === "roundRobin" && tournament.standings.length ? `<section class="panel public-standings-panel">
          <h2>Aktuelle Ligatabelle</h2>${standingTable(tournament.standings, "rankLabel")}</section>` : ""}
        ${tournament.groups.map((group) => `<section class="panel public-standings-panel"><h2>${escapeHtml(group.name)} · Tabelle</h2>
          ${standingTable(group.standings, "rankLabel")}</section>`).join("")}
        ${tournament.teams.length ? `<details class="panel public-team-list"><summary>Mannschaften${tournament.teams.length ? ` · ${tournament.teams.length}` : ""}</summary>
          <ul>${tournament.teams.map((team) => `<li><strong>${escapeHtml(team.name)}</strong>
            ${team.players.length ? `<span>${team.players.map(escapeHtml).join(", ")}</span>` : ""}</li>`).join("")}</ul></details>` : ""}
      </aside>
      <section class="public-matches">
        <div class="public-matches-heading"><div><p class="eyebrow">LIVE-ÜBERSICHT</p><h2>Spielplan und Ergebnisse</h2>
          <p class="muted">${tournament.matches.filter((match) => match.homeScore !== null && match.awayScore !== null).length}
            von ${tournament.matches.length} Spielen beendet · Nur Lesenzugriff</p></div></div>
        ${tournament.matches.length ? `<div class="public-match-filters">
          <label for="public-match-search">Mannschaft suchen</label><input id="public-match-search" type="search" placeholder="Teamname eingeben">
          <label for="public-phase-filter">Turnierphase</label><select id="public-phase-filter"><option value="">Alle Phasen</option>${phaseOptions}</select>
        </div><div id="public-match-phases">${phases}</div>` : `<div class="panel empty">Der Spielplan wurde noch nicht veröffentlicht.</div>`}
      </section>
    </section>
    ${tournament.finalStandings.length ? `<section class="panel final-standings public-final-standings"><h2>Abschlusstabelle</h2>
      ${standingTable(tournament.finalStandings, "rankLabel")}</section>` : ""}
    <p class="muted public-readonly-note">Diese öffentliche Seite dient der Ergebniskontrolle und dem Überblick über den Turnierablauf. Ergebnisse werden von der Turnierleitung gepflegt.</p>`;
  const updateMatches = () => {
    const search = document.querySelector("#public-match-search")?.value.trim().toLocaleLowerCase("de") ?? "";
    const phase = document.querySelector("#public-phase-filter")?.value ?? "";
    for (const row of document.querySelectorAll("#public-match-phases tbody tr")) {
      row.hidden = (phase !== "" && row.dataset.phase !== phase) ||
        (search !== "" && !row.dataset.teamSearch.includes(search));
    }
    for (const section of document.querySelectorAll("#public-match-phases .public-match-phase")) {
      section.hidden = !section.querySelector("tbody tr:not([hidden])");
    }
  };
  document.querySelector("#public-match-search")?.addEventListener("input", updateMatches);
  document.querySelector("#public-phase-filter")?.addEventListener("change", updateMatches);
}

function beamerStandingTable(rows, showRank = false, rankKey = null, compact = false, qualifiedCount = 0) {
  const headers = compact
    ? "<th>Pl.</th><th>Team</th><th>Sp.</th><th>Tore</th><th>Pkt.</th>"
    : `${showRank ? "<th>#</th>" : ""}<th>Mannschaft</th><th>Sp</th><th>S</th><th>U</th><th>N</th><th>Tore</th><th>Diff.</th><th>Pkt.</th>`;
  return `<div class="beamer-table-wrap"><table class="beamer-table"><thead><tr>${headers}</tr></thead>
    <tbody>${rows.map((row, index) => `<tr${index < qualifiedCount ? ' class="beamer-qualified"' : ""}>${showRank || compact ? `<td>${escapeHtml(rankKey ? row[rankKey] : index + 1)}</td>` : ""}
      <td>${escapeHtml(row.name)}</td><td>${row.played}</td>${compact
        ? `<td>${row.goalsFor}:${row.goalsAgainst}</td><td>${row.points}</td>`
        : `<td>${row.wins}</td><td>${row.draws}</td><td>${row.losses}</td><td>${row.goalsFor}:${row.goalsAgainst}</td>
          <td>${row.goalDifference > 0 ? "+" : ""}${row.goalDifference}</td><td>${row.points}</td>`}</tr>`).join("")}</tbody></table></div>`;
}

function beamerGroupLetter(groupNumber) {
  return groupNumber >= 1 && groupNumber <= 26
    ? String.fromCharCode(64 + groupNumber)
    : String(groupNumber);
}

function beamerAdvancedSettingsMarkup(tournament, prefix) {
  const selectedMode = tournament.beamerLayoutMode ?? "compact";
  const preview = tournament.beamerAdUrl
    ? tournament.beamerAdMimeType?.startsWith("video/")
      ? `<video class="beamer-ad-preview" src="${escapeHtml(tournament.beamerAdUrl)}" controls muted playsinline></video>`
      : `<img class="beamer-ad-preview" src="${escapeHtml(tournament.beamerAdUrl)}" alt="Aktuelles Werbemedium">`
    : `<p class="muted">Noch kein Werbemedium hinterlegt.</p>`;
  return `<details class="beamer-advanced-settings">
    <summary>Erweiterte Beamer-Einstellungen (Layout & Werbung)</summary>
    <div class="form-grid">
      <div class="field"><label for="${prefix}-beamer-layout">Layout für Gruppen- und Ligaphasen</label>
        <select id="${prefix}-beamer-layout" name="beamerLayoutMode">
          <option value="compact" ${selectedMode === "compact" ? "selected" : ""}>Kompakt – Alles auf einer Seite</option>
          <option value="enlarged" ${selectedMode === "enlarged" ? "selected" : ""}>Vergrößert – 2 Tabellen pro Slide</option>
          <option value="grid" ${selectedMode === "grid" ? "selected" : ""}>Raster – Tabellen-Matrix & separate Spiel-Slides</option>
        </select>
      </div>
      <label class="check-field"><input name="beamerAdEnabled" type="checkbox" ${tournament.beamerAdEnabled ? "checked" : ""}>
        Werbe-Slide aktivieren</label>
      <div class="field"><label for="${prefix}-beamer-ad-duration">Anzeigedauer (Sekunden)</label>
        <input id="${prefix}-beamer-ad-duration" name="beamerAdDurationSeconds" type="number" min="5" max="120"
          value="${tournament.beamerAdDurationSeconds ?? 15}" required></div>
      <div class="field"><label for="${prefix}-beamer-ad-file">Werbemedium (Bild oder Video, max. 30 MB)</label>
        <input id="${prefix}-beamer-ad-file" name="beamerAdFile" type="file"
          accept="image/jpeg,image/png,image/webp,video/mp4,video/webm"></div>
      <div class="beamer-ad-preview-wrap">${preview}
        ${tournament.beamerAdUrl ? `<button class="button danger" id="${prefix}-remove-beamer-ad" type="button">Werbung entfernen</button>` : ""}
      </div>
    </div>
  </details>`;
}

function wireBeamerAdRemove(buttonId, endpoint, rerender) {
  document.querySelector(`#${buttonId}`)?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api(endpoint, { method: "DELETE" });
      showNotice("Werbemedium entfernt.");
      await rerender();
    } catch (error) {
      button.disabled = false;
      showNotice(error.message, true);
    }
  });
}

function beamerKnockoutMatch(match, roundIndex, slot) {
  const score = match.homeScore === null ? "–" : `${match.homeScore} : ${match.awayScore}`;
  const detail = match.isBye ? "Freilos · direkt weiter" : match.isPlaceholder ? (match.winnerLabel ?? "Sieger folgt")
    : `Sp. ${match.number} · Platz ${match.court}${match.scheduledAt ? ` · ${escapeHtml(match.scheduledAt.slice(11, 16))}` : ""}`;
  return `<article class="beamer-bracket-match${match.isBye ? " beamer-bracket-bye" : ""}${match.isPlaceholder ? " beamer-bracket-placeholder" : ""}" data-round="${roundIndex}" data-slot="${slot}"
      aria-label="${escapeHtml(match.homeTeam)} ${escapeHtml(score)} ${escapeHtml(match.awayTeam)}">
    <small class="beamer-bracket-match-header">${detail}</small>
    <div><span title="${escapeHtml(match.homeTeam)}">${escapeHtml(match.homeTeam)}</span><strong>${match.homeScore ?? "–"}</strong></div>
    <div><span title="${escapeHtml(match.awayTeam)}">${escapeHtml(match.awayTeam)}</span><strong>${match.awayScore ?? "–"}</strong></div>
  </article>`;
}

function beamerKnockoutBracket(blocks) {
  const primaryBracket = blocks.some((block) => block.bracket === "winners") ? "winners"
    : blocks.some((block) => block.bracket === "losers") ? "losers" : null;
  const primaryBlocks = blocks.filter((block) => block.bracket === primaryBracket);
  const otherBlocks = blocks.filter((block) => block.bracket !== primaryBracket);
  const rounds = primaryBlocks.map((block, roundIndex) => `<section class="beamer-bracket-round">
    <h3>${escapeHtml(block.title.replace(/^K\.-o\.-Phase\s*·\s*/i, ""))}</h3>
    <div>${block.matches.map((match, slot) => beamerKnockoutMatch(match, roundIndex, slot)).join("")}</div>
  </section>`).join("");
  const extras = otherBlocks.map((block) => `<section class="beamer-bracket-extra">
    <h3>${escapeHtml(block.title)}</h3>${block.matches.map((match, slot) => beamerKnockoutMatch(match, -1, slot)).join("")}
  </section>`).join("");
  return `<div class="beamer-bracket-rounds" style="--beamer-round-count:${Math.max(1, primaryBlocks.length)}">
    <svg class="beamer-bracket-connectors" aria-hidden="true"></svg>${rounds}</div>${extras}`;
}

function drawBeamerBracketConnections() {
  for (const bracket of document.querySelectorAll(".beamer-bracket-rounds")) {
    const svg = bracket.querySelector(".beamer-bracket-connectors");
    const rounds = [...bracket.querySelectorAll(".beamer-bracket-round")];
    if (!svg || rounds.length < 2) continue;
    const bounds = bracket.getBoundingClientRect();
    const width = bracket.clientWidth;
    const height = bracket.clientHeight;
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    const paths = [];
    for (let roundIndex = 0; roundIndex < rounds.length - 1; roundIndex += 1) {
      const sources = [...rounds[roundIndex].querySelectorAll(".beamer-bracket-match")];
      const targets = [...rounds[roundIndex + 1].querySelectorAll(".beamer-bracket-match")];
      for (let slot = 0; slot < sources.length; slot += 1) {
        const target = targets[Math.floor(slot / 2)];
        if (!target) continue;
        const sourceBox = sources[slot].getBoundingClientRect();
        const targetBox = target.getBoundingClientRect();
        const x1 = sourceBox.right - bounds.left;
        const y1 = sourceBox.top + sourceBox.height / 2 - bounds.top;
        const x2 = targetBox.left - bounds.left;
        const y2 = targetBox.top + targetBox.height / 2 - bounds.top;
        const middle = x1 + (x2 - x1) / 2;
        paths.push(`<path d="M ${x1} ${y1} H ${middle} V ${y2} H ${x2}"/>`);
      }
    }
    svg.innerHTML = paths.join("");
  }
}

function beamerFinalStandingTable(rows) {
  return `<div class="beamer-table-wrap"><table class="beamer-table beamer-final-table"><thead><tr>
    <th>Pl.</th><th>Team</th><th>Sp.</th><th>Tore</th><th>Pkt.</th></tr></thead><tbody>
    ${rows.map((row) => `<tr><td>${escapeHtml(row.rankLabel)}</td><td title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</td>
      <td>${row.played}</td><td>${row.goalsFor}:${row.goalsAgainst}</td><td>${row.points}</td></tr>`).join("")}
  </tbody></table></div>`;
}

function beamerRoundRobinMatchCards(matches, columns = null) {
  // Group matches by matchday
  const matchdayGroups = new Map();
  for (const match of matches) {
    const day = match.round || 1;
    const dayMatches = matchdayGroups.get(day) ?? [];
    dayMatches.push(match);
    matchdayGroups.set(day, dayMatches);
  }
  
  const sortedDays = [...matchdayGroups.keys()].sort((a, b) => a - b);
  
  return `<div class="beamer-match-cards-grid">${sortedDays.map((day, dayIndex) => {
    const dayMatches = matchdayGroups.get(day);
    const bgClass = dayIndex % 2 === 0 ? 'beamer-matchday-odd' : 'beamer-matchday-even';
    return `<div class="beamer-matchday-block ${bgClass}">
      <div class="beamer-matchday-header">Spieltag ${day}</div>
      <table class="beamer-match-table">
        <thead>
          <tr>
            <th>Nr</th>
            <th>Zeit</th>
            <th>Feld</th>
            <th>Heim</th>
            <th>Erg.</th>
            <th>Gast</th>
          </tr>
        </thead>
        <tbody>
          ${dayMatches.map((match) => `<tr>
            <td>${match.number}</td>
            <td>${match.scheduledAt ? escapeHtml(match.scheduledAt.slice(11, 16)) : "–"}</td>
            <td>${match.court}</td>
            <td title="${escapeHtml(match.homeTeam)}">${escapeHtml(match.homeTeam)}</td>
            <td class="beamer-score">${match.homeScore === null ? "-:-" : `${match.homeScore}:${match.awayScore}`}</td>
            <td title="${escapeHtml(match.awayTeam)}">${escapeHtml(match.awayTeam)}</td>
          </tr>`).join("")}
        </tbody>
      </table>
    </div>`;
  }).join("")}</div>`;
}

function beamerWorldCupMatchCards(matches) {
  // Group matches by matchday only (alle Gruppen eines Spieltags zusammen)
  const matchdayGroups = new Map();
  for (const match of matches) {
    const day = match.round || 1;
    const dayMatches = matchdayGroups.get(day) ?? [];
    dayMatches.push(match);
    matchdayGroups.set(day, dayMatches);
  }
  
  const sortedDays = [...matchdayGroups.keys()].sort((a, b) => a - b);
  
  return `<div class="beamer-match-cards-grid">${sortedDays.map((day, dayIndex) => {
    const dayMatches = matchdayGroups.get(day);
    // Sortiere innerhalb des Spieltags nach Gruppe, dann nach Spielnummer
    dayMatches.sort((a, b) => {
      if (a.groupNumber !== b.groupNumber) return a.groupNumber - b.groupNumber;
      return a.number - b.number;
    });
    const bgClass = dayIndex % 2 === 0 ? 'beamer-matchday-odd' : 'beamer-matchday-even';
    return `<div class="beamer-matchday-block ${bgClass}">
      <div class="beamer-matchday-header">Spieltag ${day}</div>
      <table class="beamer-match-table">
        <thead>
          <tr>
            <th>Nr</th>
            <th>Zeit</th>
            <th>Feld</th>
            <th>Grp</th>
            <th>Heim</th>
            <th>Erg.</th>
            <th>Gast</th>
          </tr>
        </thead>
        <tbody>
          ${dayMatches.map((match) => `<tr>
            <td>${match.number}</td>
            <td>${match.scheduledAt ? escapeHtml(match.scheduledAt.slice(11, 16)) : "–"}</td>
            <td>${match.court}</td>
            <td>${match.groupNumber ? String.fromCharCode(64 + match.groupNumber) : "–"}</td>
            <td title="${escapeHtml(match.homeTeam)}">${escapeHtml(match.homeTeam)}</td>
            <td class="beamer-score">${match.homeScore === null ? "-:-" : `${match.homeScore}:${match.awayScore}`}</td>
            <td title="${escapeHtml(match.awayTeam)}">${escapeHtml(match.awayTeam)}</td>
          </tr>`).join("")}
        </tbody>
      </table>
    </div>`;
  }).join("")}</div>`;
}

function beamerGroupMatchCapacity() {
  // Kapazität für einzeilige Tabellenzeilen bei 1920×1080:
  // nutzbare Höhe = viewport - Header (120px) - Slide-Padding/Heading (~140px)
  // pro Zeile ~26px (inkl. Spieltag-Blöcken mit ~30px Header pro Block)
  const usableHeight = Math.max(360, window.innerHeight - 260);
  // grob 30 Zeilen plus Puffer für Spieltag-Header
  return Math.max(8, Math.floor(usableHeight / 30) * 2);
}

function beamerCompleteBracketBlocks(matches, byes, tournament) {
  const bracketTeamCount = tournament.system === "worldCup"
    ? tournament.knockoutTeamCount ?? 0
    : tournament.teamCount ?? tournament.teams.length;
  const bracketSize = 2 ** Math.ceil(Math.log2(Math.max(2, bracketTeamCount)));
  const winnerRoundCount = Math.ceil(Math.log2(bracketSize));
  const firstRoundHasByes = byes.some((bye) => bye.bracket === "winners" && bye.round === 1);
  const matchByRound = new Map();
  const byeByRound = new Map();
  for (const match of matches) {
    const key = `${match.bracket}-${match.round}`;
    const items = matchByRound.get(key) ?? [];
    items.push(match);
    matchByRound.set(key, items);
  }
  for (const bye of byes) {
    const key = `${bye.bracket}-${bye.round}`;
    const items = byeByRound.get(key) ?? [];
    items.push(bye);
    byeByRound.set(key, items);
  }
  const blocks = [];
  const roundName = (bracket, round, total) => knockoutRoundName(round, total, firstRoundHasByes, bracket);
  const addTree = (bracket, roundCount, expectedCountForRound) => {
    let previousCards = [];
    for (let round = 1; round <= roundCount; round += 1) {
      const key = `${bracket}-${round}`;
      const roundByes = (byeByRound.get(key) ?? []).slice().sort((left, right) => left.slotOrder - right.slotOrder);
      const roundMatches = (matchByRound.get(key) ?? []).slice().sort((left, right) => left.number - right.number);
      const cards = roundByes.map((bye) => ({
        isBye: true, number: null, homeTeam: bye.name, awayTeam: "Freilos",
        homeScore: null, awayScore: null, court: null, scheduledAt: null, winnerLabel: bye.name
      })).concat(roundMatches.map((match) => ({
        ...match, winnerLabel: `Sieger Sp. ${match.number}`
      })));
      const expectedCount = expectedCountForRound(round);
      while (cards.length < expectedCount) {
        const index = cards.length;
        const sources = previousCards.slice(index * 2, index * 2 + 2);
        const finalTeams = bracket === "final" && round === 1
          ? ["Sieger Siegerbaum", "Sieger Verliererbaum"] : [];
        const homeTeam = sources[0]?.winnerLabel ?? finalTeams[0] ?? "Team folgt";
        const awayTeam = sources[1]?.winnerLabel ?? finalTeams[1] ?? "Team folgt";
        cards.push({
          isPlaceholder: true, number: null, homeTeam, awayTeam, homeScore: null, awayScore: null,
          court: null, scheduledAt: null, winnerLabel: `Sieger ${roundName(bracket, round, roundCount)} ${index + 1}`
        });
      }
      const title = bracket === "final" && round === 2 ? "Rückspiel-Finale (falls nötig)"
        : bracket === "thirdPlace" ? "Spiel um Platz 3"
          : tournament.system === "worldCup" && bracket === "winners"
            ? `K.-o.-Phase · ${roundName(bracket, round, roundCount)}`
            : `${tournamentMatchPhaseName(bracket)} · ${roundName(bracket, round, roundCount)}`;
      blocks.push({ title, bracket, matches: cards, byes: [], round });
      previousCards = cards;
    }
  };
  addTree("winners", winnerRoundCount, (round) => Math.ceil(bracketSize / 2 ** round));
  if (tournament.system === "doubleElimination") {
    const loserRoundCount = Math.max(0, winnerRoundCount * 2 - 2);
    addTree("losers", loserRoundCount, (round) =>
      Math.ceil(bracketSize / 2 ** (Math.floor((round + 1) / 2) + 1)));
    addTree("final", matchByRound.has("final-2") || !tournament.complete ? 2 : 1, () => 1);
  }
  if (tournament.system === "worldCup" && tournament.thirdPlaceMatch) {
    if (!matchByRound.has("thirdPlace-1")) {
      matchByRound.set("thirdPlace-1", []);
    }
    const thirdPlace = matchByRound.get("thirdPlace-1");
    if (thirdPlace.length) {
      blocks.push({
        title: "Spiel um Platz 3", bracket: "thirdPlace", matches: thirdPlace,
        byes: [], round: 1
      });
    } else {
      blocks.push({
        title: "Spiel um Platz 3", bracket: "thirdPlace", matches: [{
          isPlaceholder: true, number: null, homeTeam: "Verlierer Halbfinale 1",
          awayTeam: "Verlierer Halbfinale 2", homeScore: null, awayScore: null, court: null, scheduledAt: null
        }], byes: [], round: 1
      });
    }
  }
  return blocks;
}

function buildBeamerSlides(tournament) {
  const slides = [];
  const groupMatches = tournament.matches.filter((match) => match.bracket === "groups");
  if (tournament.system === "roundRobin") {
    const matchdays = new Map();
    for (const match of tournament.matches) {
      const dayMatches = matchdays.get(match.round) ?? [];
      dayMatches.push(match);
      matchdays.set(match.round, dayMatches);
    }
    const allMatches = [...matchdays].sort(([left], [right]) => left - right);
    const urlLayout = new URLSearchParams(window.location.search).get("layout");
    const layoutMode = ["compact", "enlarged", "grid"].includes(urlLayout)
      ? urlLayout
      : (tournament.beamerLayoutMode ?? "compact");
    const gridLayout = layoutMode === "grid";
    // Kapazität: nutzbare Höhe minus Header (120px), geschätzt ~26px pro einzeilige Zeile
    const usableHeight = window.innerHeight - 120 - 100;
    const matchCapacity = Math.max(6, Math.floor(usableHeight / 26) * 2);
    const pages = [];
    let page = [];
    let pageMatchCount = 0;
    const addPage = () => {
      if (page.length) pages.push(page);
      page = [];
      pageMatchCount = 0;
    };
    for (const [matchday, matches] of allMatches) {
      for (let offset = 0; offset < matches.length; offset += matchCapacity) {
        const pageMatches = matches.slice(offset, offset + matchCapacity);
        if (pageMatchCount && pageMatchCount + pageMatches.length > matchCapacity) addPage();
        page.push({ matchday, matches: pageMatches, offset, total: matches.length });
        pageMatchCount += pageMatches.length;
        if (offset + pageMatches.length < matches.length) addPage();
      }
    }
    addPage();
    if (gridLayout && tournament.standings.length) {
      slides.push({
        title: tournament.complete ? "Abschlusstabelle · Liga" : "Ligatabelle",
        content: `<div class="beamer-standings-full">${beamerStandingTable(tournament.standings, true, null, true)}</div>`
      });
    }
    for (const pageDays of pages) {
      const firstDay = pageDays[0].matchday;
      const lastDay = pageDays[pageDays.length - 1].matchday;
      const title = firstDay === lastDay
        ? `Spieltag ${firstDay} von ${matchdays.size}${pageDays[0].total > pageDays[0].matches.length
          ? ` · Spiele ${pageDays[0].offset + 1}–${pageDays[0].offset + pageDays[0].matches.length}` : ""}`
        : `Spieltage ${firstDay}–${lastDay} von ${matchdays.size}`;
      const pageMatches = pageDays.flatMap((day) =>
        day.matches.map((match) => ({ ...match, groupName: `Spieltag ${day.matchday}` })));
      slides.push({
        title,
        content: gridLayout
          ? `<div class="beamer-grid-match-slide">${beamerRoundRobinMatchCards(pageMatches)}</div>`
          : `<div class="beamer-columns beamer-league-layout">
              <aside class="beamer-standings"><h3>${tournament.complete ? "Abschlusstabelle" : "Aktuelle Ligatabelle"}</h3>
                ${beamerStandingTable(tournament.standings, true, null, true)}</aside>
              <section class="beamer-fixtures"><h3>Spiele auf einen Blick</h3>${beamerRoundRobinMatchCards(pageMatches)}</section>
            </div>`
      });
    }
    if (!allMatches.length && !gridLayout) {
      slides.push({
        title: tournament.complete ? "Abschlusstabelle · Liga" : "Aktueller Tabellenstand · Liga",
        content: `<div class="beamer-standings-full">${beamerStandingTable(tournament.standings, true, null, true)}</div>`
      });
    }
  }
  if (tournament.system === "worldCup") {
    // Layout-Modus: Backend-Wert mit Fallback 'compact'; URL-Parameter ?layout=... überschreibt zum Testen
    const urlLayout = new URLSearchParams(window.location.search).get("layout");
    const layoutMode = ["compact", "enlarged", "grid"].includes(urlLayout)
      ? urlLayout
      : (tournament.beamerLayoutMode ?? "compact");
    const groupMatchCapacity = beamerGroupMatchCapacity();
    if (layoutMode === "grid" && tournament.groups.length) {
      // Layout 3a: Tabellen-Matrix (2 Gruppen → 2×1, 4 Gruppen → 2×2, 5–6 Gruppen → 3×2)
      const columns = tournament.groups.length <= 2 ? 2 : tournament.groups.length <= 4 ? 2 : 3;
      slides.push({
        title: "Gruppentabellen",
        content: `<div class="beamer-group-grid" style="--beamer-group-columns:${columns}">
          ${tournament.groups.map((group) => `<section class="beamer-group-grid-card">
            <h3>Grp ${beamerGroupLetter(group.groupNumber)}</h3>
            ${beamerStandingTable(group.standings, true, null, true, tournament.qualifiersPerGroup ?? 2)}
          </section>`).join("")}
        </div>`
      });
      // Layout 3b: Spielplan-Slides mit 3 gleich breiten Grids
      const matches = groupMatches.slice().sort((left, right) => left.round - right.round || left.number - right.number);
      const perColumn = Math.max(1, Math.floor(matches.length / 3) + (matches.length % 3 ? 1 : 0));
      const capacity = perColumn * 3;
      for (let offset = 0; offset < matches.length; offset += capacity) {
        const pageMatches = matches.slice(offset, offset + capacity);
        slides.push({
          title: `Gruppenspiele · ${Math.floor(offset / capacity) + 1}`,
          content: `<div class="beamer-grid-match-slide beamer-grid-match-slide-3">${beamerWorldCupMatchCards(pageMatches)}</div>`
        });
      }
    } else {
      // Layout 1 (compact): 4 Gruppen pro Slide · Layout 2 (enlarged): max. 2 Gruppen pro Slide
      const groupsPerSlide = layoutMode === "enlarged" ? 2 : 4;
      for (let offset = 0; offset < tournament.groups.length; offset += groupsPerSlide) {
        const groups = tournament.groups.slice(offset, offset + groupsPerSlide);
        const groupNumbers = new Set(groups.map((group) => group.groupNumber));
        const matches = groupMatches
          .filter((match) => groupNumbers.has(match.groupNumber))
          .sort((left, right) => left.round - right.round || left.number - right.number);
        const pageCount = Math.max(1, Math.ceil(matches.length / groupMatchCapacity));
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
          const pageMatches = matches.slice(pageIndex * groupMatchCapacity, (pageIndex + 1) * groupMatchCapacity);
          const segment = pageCount > 1
            ? ` · Spiele ${pageIndex * groupMatchCapacity + 1}–${pageIndex * groupMatchCapacity + pageMatches.length}`
            : "";
          slides.push({
            title: `Gruppenphase · Tabellen & alle Spiele${segment}`,
            content: `<div class="beamer-worldcup-groups-layout${layoutMode === "enlarged" ? " beamer-enlarged" : ""}">
              <aside class="beamer-group-standings" aria-label="Gruppentabellen">
                ${groups.map((group) => `<section><h3>Grp ${beamerGroupLetter(group.groupNumber)}</h3>
                  ${beamerStandingTable(group.standings, true, null, true, tournament.qualifiersPerGroup ?? 2)}</section>`).join("")}
              </aside>
              <section class="beamer-group-all-matches">
                ${beamerWorldCupMatchCards(pageMatches)}
              </section>
            </div>`
          });
        }
      }
    }
  }
  const knockout = tournament.system === "roundRobin"
    ? []
    : tournament.matches.filter((match) => match.bracket !== "groups");
  if (knockout.length || tournament.byes.length) {
    const roundBlocks = beamerCompleteBracketBlocks(knockout, tournament.byes, tournament);
    if (tournament.system === "doubleElimination") {
      const winners = roundBlocks.filter((block) => block.bracket === "winners");
      const lower = roundBlocks.filter((block) => block.bracket === "losers" || block.bracket === "final");
      slides.push({
        title: "Siegerbaum",
        content: `<div class="beamer-worldcup-knockout"><section class="beamer-worldcup-bracket">
          ${beamerKnockoutBracket(winners)}</section></div>`
      });
      slides.push({
        title: "Verliererbaum & Finale",
        content: `<div class="beamer-worldcup-knockout"><section class="beamer-worldcup-bracket">
          ${beamerKnockoutBracket(lower)}</section></div>`
      });
    } else {
      const title = tournament.system === "worldCup" ? "K.-o.-Phase" : "K.-o.-Baum";
      const includeFinalTable = tournament.system === "worldCup" && tournament.complete &&
        tournament.finalStandings.length > 0 && tournament.finalStandings.length <= 8;
      slides.push({
        title,
        content: `<div class="beamer-worldcup-knockout${includeFinalTable ? " has-final-table" : ""}">
          <section class="beamer-worldcup-bracket">${beamerKnockoutBracket(roundBlocks)}</section>
          ${includeFinalTable ? `<aside class="beamer-worldcup-final"><h3>Abschlusstabelle</h3>${beamerFinalStandingTable(tournament.finalStandings)}</aside>` : ""}
        </div>`
      });
    }
  }
  if (tournament.system !== "roundRobin" && tournament.finalStandings.length &&
      !(slides.some((slide) => slide.content.includes("beamer-knockout-final") ||
        slide.content.includes("beamer-worldcup-final")))) {
    slides.push({
      title: "Abschlusstabelle",
      content: `<div class="beamer-standings-full">${beamerStandingTable(tournament.finalStandings, true, "rankLabel")}</div>`
    });
  }
  if (tournament.beamerAdEnabled && tournament.beamerAdUrl) {
    const mediaUrl = escapeHtml(tournament.beamerAdUrl);
    const media = tournament.beamerAdMimeType.startsWith("video/")
      ? `<video class="beamer-ad-media beamer-ad-video" src="${mediaUrl}" autoplay muted playsinline loop></video>`
      : `<img class="beamer-ad-media" src="${mediaUrl}" alt="Werbung">`;
    slides.push({
      title: "Werbung",
      kind: "ad",
      durationSeconds: tournament.beamerAdDurationSeconds ?? 15,
      content: `<div class="beamer-ad-slide-content">${media}</div>`
    });
  }
  return slides.length ? slides : [{ title: "Turnierübersicht", content: `<p class="beamer-empty">Der Spielplan wurde noch nicht veröffentlicht.</p>` }];
}

async function renderBeamer() {
  nav.hidden = true;
  document.body.classList.add("beamer-mode");
  let slideIndex = 0;
  let slides = [];
  let tournament = null;
  let slideTimer = null;
  let refreshTimer = null;
  let clockTimer = null;
  let isPaused = false;
  let lastUpdateTime = null;
  const handleKeyDown = (event) => {
    if (event.key === "ArrowRight") document.querySelector("#beamer-next")?.click();
    if (event.key === "ArrowLeft") document.querySelector("#beamer-prev")?.click();
    if (event.key === " " || event.code === "Space") {
      event.preventDefault();
      togglePause();
    }
  };
  const togglePause = () => {
    isPaused = !isPaused;
    const badge = document.querySelector("#beamer-live-badge");
    if (badge) {
      badge.textContent = isPaused ? "Pausiert" : "Live";
      badge.className = isPaused ? "beamer-live-badge beamer-live-paused" : "beamer-live-badge beamer-live-active";
    }
    if (isPaused) {
      window.clearTimeout(slideTimer);
      window.clearInterval(refreshTimer);
      slideTimer = null;
      refreshTimer = null;
      document.querySelectorAll(".beamer-ad-video").forEach((video) => video.pause());
    } else {
      document.querySelectorAll(".beamer-ad-video").forEach((video) => video.play().catch((error) => {
        console.error("Werbevideo konnte nicht fortgesetzt werden.", error);
      }));
      resumeTimers();
    }
  };
  const scheduleSlideAdvance = () => {
    window.clearTimeout(slideTimer);
    slideTimer = null;
    if (isPaused || slides.length < 2) return;
    const duration = (slides[slideIndex]?.durationSeconds ?? 20) * 1000;
    slideTimer = window.setTimeout(() => {
      slideIndex = (slideIndex + 1) % slides.length;
      draw();
    }, duration);
  };
  const resumeTimers = () => {
    if (isPaused) return;
    scheduleSlideAdvance();
    if (!refreshTimer) {
      refreshTimer = window.setInterval(() => fetchData().catch(() => {
        const badge = document.querySelector("#beamer-live-badge");
        if (badge) {
          badge.textContent = `Verbindung unterbrochen – Retry in 12s`;
          badge.className = "beamer-live-badge beamer-live-error";
        }
      }), 12000);
    }
  };
  const updateLiveBadge = () => {
    const badge = document.querySelector("#beamer-live-badge");
    if (badge) {
      if (lastUpdateTime) {
        badge.textContent = `Aktualisiert um ${lastUpdateTime}`;
        badge.className = "beamer-live-badge beamer-live-active";
      } else {
        badge.textContent = "Live";
        badge.className = "beamer-live-badge beamer-live-active";
      }
    }
  };
  const publicView = window.location.pathname.startsWith("/turnier/");
  const token = window.location.pathname.match(/^\/turnier\/([^/]+)\/beamer\/?$/)?.[1];
  const privateId = window.location.pathname.match(/^\/turnier-intern\/([^/]+)\/beamer\/?$/)?.[1];
  
  // Layout-Modus aus URL-Parameter lesen (für Testing: ?layout=compact|enlarged|grid)
  const urlParams = new URLSearchParams(window.location.search);
  const layoutFromUrl = urlParams.get('layout');
  if (layoutFromUrl && ['compact', 'enlarged', 'grid'].includes(layoutFromUrl)) {
    document.documentElement.classList.add('beamer-theme');
    if (layoutFromUrl !== 'compact') {
      document.documentElement.setAttribute('data-beamer-layout', layoutFromUrl);
    }
  }
  const fetchData = async () => {
    const endpoint = publicView
      ? `/api/public/tournaments/${encodeURIComponent(token)}`
      : `/api/tournaments/${encodeURIComponent(privateId)}/beamer`;
    const result = await api(endpoint);
    const nextTournament = result.tournament;
    const activeSlide = slides[slideIndex];
    const keepActiveAd = activeSlide?.kind === "ad" && tournament &&
      nextTournament.beamerAdUrl === tournament.beamerAdUrl &&
      nextTournament.beamerAdMimeType === tournament.beamerAdMimeType &&
      nextTournament.beamerAdDurationSeconds === tournament.beamerAdDurationSeconds;
    const changed = !tournament || JSON.stringify(tournament) !== JSON.stringify(nextTournament);
    tournament = nextTournament;
    if (changed) {
      slides = buildBeamerSlides(tournament);
      slideIndex %= slides.length;
    }
    lastUpdateTime = new Intl.DateTimeFormat("de-DE", { timeStyle: "short", timeZone: "Europe/Berlin" }).format(new Date());
    if (changed && !keepActiveAd) draw();
    else updateLiveBadge();
  };
  const draw = () => {
    const slide = slides[slideIndex];
    if (!slide || !tournament) return;
    const publicToken = tournament.publicToken && (publicView || tournament.isPublic)
      ? tournament.publicToken : null;
    appRoot.innerHTML = `<main class="beamer-screen">
      <header class="beamer-header">
        <div class="beamer-brand">
          <img class="beamer-app-logo" src="/TeamCamp_logo.png" alt="TeamCamp">
          ${tournament.logoUrl ? `<img class="beamer-tournament-logo" src="${escapeHtml(tournament.logoUrl)}" alt="">` : ""}
          <div class="beamer-title">
            ${tournament.organizerName ? `<p>${escapeHtml(tournament.organizerName)}</p>` : ""}
            <h1>${escapeHtml(tournament.name)}</h1>
          </div>
        </div>
        <div class="beamer-meta">
          <span class="beamer-meta-chip">${tournamentSystemName(tournament.system)}</span>
          <span class="beamer-meta-event">${date(tournament.startDate)} · ${escapeHtml(tournament.startTime)}${tournament.location ? ` · ${escapeHtml(tournament.location)}` : ""}</span>
          <time id="beamer-clock"></time>
        </div>
        <div class="beamer-header-tools">
          <span class="beamer-slide-count">${slideIndex + 1}/${slides.length}</span>
          <span id="beamer-live-badge" class="beamer-live-badge beamer-live-active">Live</span>
          <div class="beamer-controls">
            <button class="button beamer-button" type="button" id="beamer-pause" aria-label="Pause oder Fortsetzen" title="Pause oder Fortsetzen">${isPaused ? "▶" : "⏸"}</button>
            <button class="button beamer-button" type="button" id="beamer-prev" aria-label="Vorherige Ansicht" title="Vorherige Ansicht">‹</button>
            <button class="button beamer-button" type="button" id="beamer-next" aria-label="Nächste Ansicht" title="Nächste Ansicht">›</button>
            <button class="button beamer-button beamer-fullscreen-button" type="button" id="beamer-fullscreen" aria-label="Vollbild" title="Vollbild">Vollbild</button>
          </div>
          ${publicToken
            ? `<a class="beamer-qr-link" href="/turnier/${encodeURIComponent(publicToken)}" target="_blank" rel="noopener noreferrer">
                <img class="beamer-qr" src="/api/public/tournaments/${encodeURIComponent(publicToken)}/qr.svg" alt="">
              </a>`
            : `<span class="beamer-status">Intern</span>`}
        </div>
      </header>
      <section class="beamer-slide${slide.kind === "ad" ? " beamer-ad-slide" : ""}">${slide.kind === "ad" ? slide.content
        : `<div class="beamer-slide-heading"><h2>${escapeHtml(slide.title)}</h2>
          ${tournament.winner ? `<span class="beamer-winner">Sieger: ${escapeHtml(tournament.winner)}</span>` : ""}</div>
          ${slide.content}`}</section>
    </main>`;
    drawBeamerBracketConnections();
    document.querySelector("#beamer-pause").addEventListener("click", togglePause);
    document.querySelector("#beamer-prev").addEventListener("click", () => { slideIndex = (slideIndex - 1 + slides.length) % slides.length; draw(); });
    document.querySelector("#beamer-next").addEventListener("click", () => { slideIndex = (slideIndex + 1) % slides.length; draw(); });
    document.querySelector("#beamer-fullscreen").addEventListener("click", () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch((error) => showNotice(error.message, true));
      else document.exitFullscreen();
    });
    updateClock();
    scheduleSlideAdvance();
  };
  const updateClock = () => {
    const clock = document.querySelector("#beamer-clock");
    if (clock) clock.textContent = new Intl.DateTimeFormat("de-DE", {
      timeStyle: "medium", timeZone: "Europe/Berlin"
    }).format(new Date());
  };
  let resizeTimer = null;
  let resizeObserver = null;
  const rebuildSlides = () => {
    if (!tournament) return;
    slides = buildBeamerSlides(tournament);
    slideIndex %= slides.length;
    draw();
  };
  const handleResize = () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(rebuildSlides, 150);
  };
  if ("ResizeObserver" in window) {
    resizeObserver = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(rebuildSlides, 250);
    });
    resizeObserver.observe(appRoot);
  }
  await fetchData();
  resumeTimers();
  clockTimer = window.setInterval(updateClock, 1000);
  window.addEventListener("keydown", handleKeyDown);
  window.addEventListener("resize", handleResize);
  window.addEventListener("beforeunload", () => {
    if (slideTimer) window.clearTimeout(slideTimer);
    if (refreshTimer) window.clearInterval(refreshTimer);
    window.clearInterval(clockTimer);
    window.clearTimeout(resizeTimer);
    resizeObserver?.disconnect();
    window.removeEventListener("keydown", handleKeyDown);
    window.removeEventListener("resize", handleResize);
    document.body.classList.remove("beamer-mode");
  }, { once: true });
}

async function renderStandaloneTournaments(tournamentId = null, mixAssignments = null) {
  activeCampId = null;
  sessionStorage.removeItem("activeCampId");
  if (!tournamentId) {
    const { tournaments } = await api("/api/tournaments");
    appRoot.innerHTML = `<section class="page-heading"><div><h1>Eigenständige Turniere</h1>
      <p class="muted">Turniere unabhängig von einem Camp planen, Mannschaften mischen und Spielpläne verwalten.</p></div>
      <div class="actions"><button class="button primary" type="button" id="standalone-new-tournament">+ Turnier anlegen</button></div></section>
      <details id="standalone-tournament-details" class="panel"><summary class="button" style="cursor:pointer;list-style:none">Turnier-Formular ein-/ausblenden</summary>
      <form id="standalone-tournament-create" style="margin-top:.8rem"><h2>Turnier anlegen</h2><div class="form-grid">
        <div class="field"><label for="standalone-name">Name</label><input id="standalone-name" name="name" maxlength="120" required></div>
        <div class="field"><label for="standalone-location">Spielort</label><input id="standalone-location" name="location" maxlength="160"></div>
        <div class="field"><label for="standalone-system">Spielsystem</label><select id="standalone-system" name="system">
          <option value="roundRobin">Liga / Round-Robin</option><option value="singleElimination">Einfaches K.-o.</option>
          <option value="doubleElimination">Double-K.-o.</option><option value="worldCup">WM-Modus</option></select></div>
        <div class="field"><label for="standalone-teams">Anzahl Mannschaften</label><input id="standalone-teams" name="teamCount" type="number" min="2" max="32" value="4" required></div>
        <div class="field"><label for="standalone-size">Spieler je Team (max.)</label><input id="standalone-size" name="teamSize" type="number" min="1" max="30" value="5" required></div>
        <div class="field"><label for="standalone-venues">Spielfelder</label><input id="standalone-venues" name="venueCount" type="number" min="1" max="32" value="2" required></div>
        <div class="field"><label for="standalone-date">Turniertag</label><input id="standalone-date" name="startDate" type="date" value="${localDateValue()}" required></div>
        <div class="field"><label for="standalone-time">Startzeit (24 Std.)</label>${timeInput("standalone-time", "startTime", "09:00")}</div>
        <div class="field"><label for="standalone-duration">Minuten je Partie</label><input id="standalone-duration" name="matchDurationMinutes" type="number" min="1" max="300" value="15" required></div>
        <div class="field"><label for="standalone-break">Wechsel-/Pufferzeit</label><input id="standalone-break" name="breakMinutes" type="number" min="0" max="240" value="5" required></div>
        <div class="field"><label for="standalone-group-size">Teams pro Gruppe (WM)</label><input name="groupSize" type="number" min="2" max="16" value="4"></div>
        <div class="field"><label for="standalone-qualifiers">Qualifizierte je Gruppe (WM)</label><input name="qualifiersPerGroup" type="number" min="1" max="16" value="2"></div>
      </div><h3>Mannschaftsnamen</h3><p class="muted">Lege die Teams bereits vor dem Turnierstart mit ihren Namen an.</p>
      <div id="standalone-team-name-list" class="form-grid">${standaloneTeamNameMarkup(4)}</div>
      <label class="check-field"><input type="checkbox" name="isPublic"> Öffentliches Turnier mit Lesezugang und QR-Code</label>
      <p class="muted">Öffentliche Turniere erscheinen auf der Startseite. Der QR-Code öffnet Spielplan und Ergebnisse ohne Anmeldung.</p>
      <button class="button primary" type="submit">Turnier erstellen</button></form></details>
      <section class="toolbar"><h2>Turniere</h2></section>
      ${tournaments.length ? `<div class="table-wrap"><table><thead><tr><th>Turnier</th><th>System</th><th>Datum / Ort</th><th>Spieler</th><th>Sichtbarkeit</th><th></th></tr></thead><tbody>
        ${tournaments.map((tournament) => `<tr><td>${escapeHtml(tournament.name)}</td><td>${tournamentSystemName(tournament.system)}</td>
          <td>${date(tournament.startDate)} · ${escapeHtml(tournament.location)}</td><td>${tournament.playerCount}</td>
          <td>${tournament.isPublic ? "Öffentlich" : "Geschlossen"}</td><td><div class="actions">
            <button type="button" class="button open-standalone-tournament" data-id="${tournament.id}">Öffnen</button>
            <button type="button" class="button danger delete-standalone-tournament" data-id="${tournament.id}">Löschen</button>
          </div></td></tr>`).join("")}</tbody></table></div>`
        : `<div class="panel empty">Noch keine eigenständigen Turniere angelegt.</div>`}`;
    document.querySelector("#standalone-new-tournament")?.addEventListener("click", () => {
      const details = document.querySelector("#standalone-tournament-details");
      if (details) details.open = true;
      document.querySelector("#standalone-name")?.focus();
    });
    document.querySelector("#standalone-tournament-create").addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      try {
        const created = await api("/api/tournaments", { method: "POST", body: JSON.stringify({
          name: values.get("name"), location: values.get("location"), system: values.get("system"),
          teamCount: Number(values.get("teamCount")), teamSize: Number(values.get("teamSize")),
          venueCount: Number(values.get("venueCount")), startDate: values.get("startDate"),
          startTime: values.get("startTime"), matchDurationMinutes: Number(values.get("matchDurationMinutes")),
          breakMinutes: Number(values.get("breakMinutes")), groupSize: Number(values.get("groupSize")),
          qualifiersPerGroup: Number(values.get("qualifiersPerGroup")), isPublic: values.get("isPublic") === "on",
          teamNames: values.getAll("teamNames")
        }) });
        navigateAppRoute(`tournaments/${encodeURIComponent(created.tournament.id)}`);
      } catch (error) { showNotice(error.message, true); }
    });
    document.querySelector("#standalone-teams").addEventListener("input", (event) => {
      const currentNames = [...document.querySelectorAll("#standalone-team-name-list input")].map((input) => input.value);
      const count = Math.max(2, Math.min(32, Number(event.currentTarget.value) || 2));
      document.querySelector("#standalone-team-name-list").innerHTML = standaloneTeamNameMarkup(count, currentNames);
    });
    document.querySelectorAll(".open-standalone-tournament").forEach((button) => button.addEventListener("click", () =>
      navigateAppRoute(`tournaments/${encodeURIComponent(button.dataset.id)}`)));
    document.querySelectorAll(".delete-standalone-tournament").forEach((button) => button.addEventListener("click", async () => {
      if (!await confirmDialog("Turnier einschließlich Spielern, Ergebnissen und Spielplan löschen?")) return;
      try {
        await api(`/api/tournaments/${button.dataset.id}`, { method: "DELETE" });
        await renderStandaloneTournaments();
      } catch (error) { showNotice(error.message, true); }
    }));
    return;
  }

  const tournament = await api(`/api/tournaments/${tournamentId}`);
  const assignedTeamByPlayer = new Map((mixAssignments ?? []).map((assignment) => [assignment.playerId, assignment.teamId]));
  const teams = tournament.teams;
  const hasResults = tournament.matches.some((match) => match.homeScore !== null || match.awayScore !== null);
  const canEditRoster = tournament.matches.length === 0 || (!tournament.planConfirmed && !hasResults);
  const rosterTable = tournament.players.length ? `<div class="table-wrap"><table><thead><tr><th>Spieler/in</th><th>Stärke</th>
    <th>Mannschaft</th>${canEditRoster ? "<th></th>" : ""}</tr></thead><tbody>${tournament.players.map((player) =>
      `<tr><td>${escapeHtml(player.firstName)} ${escapeHtml(player.lastName)}</td><td>${player.skill}/10</td>
       <td>${canEditRoster ? `<select name="team-${player.id}" aria-label="Team von ${escapeHtml(player.firstName)} ${escapeHtml(player.lastName)}">
         <option value="">Noch nicht zugeordnet</option>${teams.map((team) => `<option value="${team.id}" ${
           (assignedTeamByPlayer.get(player.id) ?? player.teamId) === team.id ? "selected" : ""}>${escapeHtml(team.name)}</option>`).join("")}</select>`
        : escapeHtml(teams.find((team) => team.id === player.teamId)?.name ?? "–")}</td>
       ${canEditRoster ? `<td><button class="button danger remove-tournament-player" data-id="${player.id}" type="button">Entfernen</button></td>` : ""}
       </tr>`).join("")}</tbody></table></div>` : `<div class="empty">Füge zunächst Spieler/innen hinzu.</div>`;
  const groupsMarkup = tournament.groups.map((group) => !tournament.planConfirmed
    ? `<section class="panel wc-draft-group" data-group-number="${group.groupNumber}"><h3>${escapeHtml(group.name)} · Gruppeneinteilung</h3>
        <p class="muted">Ziehe ein Team auf ein anderes, um die Gruppenplätze zu tauschen.</p>
        <div class="wc-draft-team-list">${group.standings.map((row) => `<article class="wc-draft-team" draggable="true"
          data-team-id="${row.teamId}" tabindex="0" aria-label="${escapeHtml(row.name)}, verschiebbares Team">
          <span class="drag-grip" aria-hidden="true">⠿</span><strong>${escapeHtml(row.name)}</strong>
          ${(teams.find((team) => team.id === row.teamId)?.players ?? []).length
            ? `<small>${teams.find((team) => team.id === row.teamId).players
              .map((player) => escapeHtml(`${player.firstName} ${player.lastName}`)).join(", ")}</small>` : ""}
          <select class="wc-draft-team-group" id="draft-group-${row.teamId}" data-team-id="${row.teamId}"
            aria-label="Gruppe für ${escapeHtml(row.name)}">
            ${tournament.groups.map((option) => `<option value="${option.groupNumber}" ${option.groupNumber === group.groupNumber ? "selected" : ""}>${escapeHtml(option.name)}</option>`).join("")}
          </select></article>`).join("")}</div></section>`
    : `<section class="panel"><h3>${escapeHtml(group.name)} · aktueller Tabellenstand</h3>
    <div class="table-wrap"><table><thead><tr><th>Pl.</th><th>Team</th><th>Sp</th><th>S</th><th>U</th><th>N</th><th>Tore</th><th>Diff.</th><th>Pkt.</th>
    ${!tournament.knockoutStarted ? "<th>Weiter</th>" : ""}</tr></thead><tbody>${group.standings.map((row, index) =>
      `<tr><td>${index + 1}</td><td>${escapeHtml(row.name)}</td><td>${row.played}</td><td>${row.wins}</td><td>${row.draws}</td>
      <td>${row.losses}</td><td>${row.goalsFor}:${row.goalsAgainst}</td><td>${row.goalDifference}</td><td>${row.points}</td>
      ${!tournament.knockoutStarted ? `<td><input type="checkbox" name="qualifyingTeamIds" form="standalone-start-knockout" value="${row.teamId}" ${
        index < tournament.qualifiersPerGroup ? "checked" : ""} aria-label="${escapeHtml(row.name)} qualifizieren"></td>` : ""}</tr>`).join("")}</tbody></table></div></section>`).join("");
  appRoot.innerHTML = `<section class="page-heading"><div><button type="button" class="text-link" id="back-standalone-tournaments">← Turnierübersicht</button>
    <h1>${escapeHtml(tournament.name)}</h1><p class="muted">${tournamentSystemName(tournament.system)} · ${date(tournament.startDate)} · ${escapeHtml(tournament.location || "Kein Spielort angegeben")}</p></div>
    <div class="actions"><a class="button" href="/api/tournaments/${tournamentId}/export.csv">CSV exportieren</a>
      <a class="button" href="/api/tournaments/${tournamentId}/export.pdf">PDF exportieren</a>
      ${tournament.isPublic ? `<a class="button primary" href="/turnier/${encodeURIComponent(tournament.publicToken)}" target="_blank" rel="noopener">Öffentliche Ansicht</a>` : ""}
    </div></section>
    <form id="standalone-beamer-settings" class="panel"><h2>Beamer- und Leseansicht</h2>
      <label class="check-field"><input name="isPublic" type="checkbox" ${tournament.isPublic ? "checked" : ""}>
        Öffentlichen Lesezugang und QR-Code aktivieren</label>
      <label class="check-field"><input name="showPlayerNames" type="checkbox" ${tournament.showPlayerNames ? "checked" : ""}>
        Spielernamen in öffentlicher und Beameransicht anzeigen (standardmäßig aus)</label>
      <div class="field"><label for="standalone-organizer-name">Veranstaltername</label>
        <input id="standalone-organizer-name" name="organizerName" maxlength="120" value="${escapeHtml(tournament.organizerName || "")}"></div>
      <div class="field"><label for="standalone-logo">Veranstalterlogo (JPEG, PNG oder GIF)</label><input id="standalone-logo" name="logo" type="file" accept="image/jpeg,image/png,image/gif"></div>
      ${beamerAdvancedSettingsMarkup(tournament, "standalone")}
      <div class="tournament-display-actions">
        <button class="button primary" type="submit">Einstellungen speichern</button>
        <a class="button" href="${tournament.isPublic
    ? `/turnier/${encodeURIComponent(tournament.publicToken)}/beamer`
    : `/turnier-intern/${encodeURIComponent(tournamentId)}/beamer`}" target="_blank" rel="noopener">Beameransicht öffnen</a>
        ${tournament.isPublic ? `<img class="tournament-qr" src="/api/tournaments/${tournamentId}/public-qr.svg" alt="QR-Code zur öffentlichen Turnierübersicht">
          <span class="muted">QR-Code zur öffentlichen Übersicht</span>` : `<span class="muted">Turnier bleibt geschlossen</span>`}
      </div>
    </form>
    ${canEditRoster ? `<section class="panel"><h2>Kader (optional)</h2>
      <p class="muted">Ein Turnier kann auch ohne Spielerliste durchgeführt werden.</p>
      <button class="button" type="button" id="toggle-standalone-roster" aria-expanded="${mixAssignments ? "true" : "false"}">
        ${tournament.players.length ? "Kader verwalten" : "Spieler/innen hinzufügen (optional)"}</button>
      <div id="standalone-roster-editor" ${mixAssignments ? "" : "hidden"}>
      <form id="standalone-player-create" class="form-grid">
      <div class="field"><label for="player-first">Vorname</label><input id="player-first" name="firstName" maxlength="80" required></div>
      <div class="field"><label for="player-last">Nachname</label><input id="player-last" name="lastName" maxlength="80" required></div>
      <div class="field"><label for="player-skill">Spielstärke (1–10)</label><input id="player-skill" name="skill" type="number" min="1" max="10" value="5" required></div>
      <button class="button" type="submit">Spieler/in hinzufügen</button></form>
      <form id="tournament-mix-preview" class="actions"><label>Vorschlag <select name="mode"><option value="skill">Nach Spielstärke ausgleichen</option><option value="random">Zufällig</option></select></label>
        <button class="button" type="submit">Mischvorschlag erstellen</button></form>
      <form id="standalone-assignments"><h3>Teamzuordnung prüfen</h3>${rosterTable}
        ${tournament.players.length ? `<button class="button primary" type="submit">Teamzuordnung übernehmen</button>` : ""}</form>
      <p class="muted">Teams: ${teams.map((team) => escapeHtml(team.name)).join(" · ")}. Während des WM-Planentwurfs kann der Kader noch geändert werden.</p>
      </div>
    </section>` : `<section class="panel"><h2>Teams</h2><div class="grid">${teams.map((team) =>
      `<article class="card"><h3>${escapeHtml(team.name)}</h3><ul>${team.players.map((player) =>
        `<li>${escapeHtml(player.firstName)} ${escapeHtml(player.lastName)}</li>`).join("")}</ul></article>`).join("")}</div></section>`}
    ${!tournament.matches.length ? `<button class="button primary" id="generate-standalone-matches">${tournament.system === "worldCup" ? "Gruppen- und Spielplan als Entwurf erzeugen" : "Spielplan erzeugen"}</button>` : ""}
    ${tournament.system === "worldCup" ? `<section class="world-cup-groups"><h2>Gruppenphase · ${tournament.groups.length} Gruppen</h2>
      ${!tournament.knockoutStarted && tournament.matches.filter(m => m.bracket === "groups").some(m => m.homeScore === null || m.awayScore === null) ?
        `<button type="button" class="button" id="open-standalone-group-assignment-modal">Gruppenzugehörigkeit ändern</button>` : ""}
      ${!tournament.planConfirmed && tournament.matches.length ? `<div class="panel"><h3>Turnierplan prüfen</h3>
        <p>Du kannst Teams zwischen den Gruppen tauschen und den optionalen Kader noch bearbeiten. Ergebnisse sind erst nach der Bestätigung möglich.</p>
        <button class="button primary" type="button" id="confirm-standalone-plan">Turnierplan bestätigen</button></div>` : ""}
      ${groupsMarkup}${!tournament.knockoutStarted && tournament.matches.filter((match) => match.bracket === "groups").length &&
        tournament.planConfirmed &&
        tournament.matches.filter((match) => match.bracket === "groups").every((match) => match.homeScore !== null && match.awayScore !== null)
        ? `<form id="standalone-start-knockout" class="panel"><h3>K.-o.-Phase starten</h3>${scheduleFields(tournament, "standalone-knockout")}
          <label class="check-field"><input type="checkbox" name="thirdPlaceMatch"> Spiel um Platz 3</label>
          <button class="button primary" type="submit">K.-o.-Phase vorbereiten</button></form>` : ""}</section>` : ""}
    ${renderCurrentLeagueStandings(tournament)}
    ${tournament.planConfirmed && tournament.matches.length && tournament.matches.some((match) => match.bracket !== "groups")
      ? renderTournamentScheduleEditor(tournament) : ""}
    ${tournament.matches.length ? `<section class="panel"><h2>Spielplan und Ergebnisse</h2>
      ${["singleElimination", "doubleElimination", "worldCup"].includes(tournament.system) && tournament.matches.some((match) => match.bracket !== "groups")
        ? `<div class="actions" style="margin-bottom:.8rem"><button class="button" type="button" id="standalone-view-toggle" data-view="bracket">Turnierbaum anzeigen</button></div>`
        : ""}
      <div id="standalone-matches-view">${renderStandaloneMatches(tournament.matches, tournament.venueCount, tournament.knockoutStarted, tournament.planConfirmed, tournament.system)}</div>
      <div id="standalone-bracket-view" hidden>${
        tournament.matches.some((match) => match.bracket !== "groups")
          ? (tournament.system === "doubleElimination" ? renderDoubleEliminationBracket(tournament)
            : renderKnockoutBracket({ ...tournament, byes: tournament.byes ?? [] }))
          : ""
      }</div>
      ${tournament.complete ? `<h2>Abschlusstabelle</h2>${renderFinalStandings(tournament)}` : ""}</section>` : ""}`;

  document.querySelector("#back-standalone-tournaments").addEventListener("click", () => navigateAppRoute("tournaments"));
  document.querySelector("#standalone-view-toggle")?.addEventListener("click", (event) => {
    const bracketView = document.querySelector("#standalone-bracket-view");
    const matchesView = document.querySelector("#standalone-matches-view");
    const showingBracket = !bracketView.hidden;
    bracketView.hidden = showingBracket;
    matchesView.hidden = !showingBracket;
    event.currentTarget.textContent = showingBracket ? "Turnierbaum anzeigen" : "Tabelle anzeigen";
    localStorage.setItem("teamcamp-standalone-view", showingBracket ? "table" : "bracket");
  });
  if (localStorage.getItem("teamcamp-standalone-view") === "bracket") {
    const bracketView = document.querySelector("#standalone-bracket-view");
    const matchesView = document.querySelector("#standalone-matches-view");
    const toggle = document.querySelector("#standalone-view-toggle");
    if (bracketView && matchesView && toggle && bracketView.innerHTML.trim()) {
      bracketView.hidden = false;
      matchesView.hidden = true;
      toggle.textContent = "Tabelle anzeigen";
    }
  }
  document.querySelector("#tournament-schedule-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    try {
      await api(`/api/tournaments/${tournamentId}/schedule`, { method: "PUT", body: JSON.stringify({
        venueCount: Number(values.get("venueCount")), matchDurationMinutes: Number(values.get("matchDurationMinutes")),
        breakMinutes: Number(values.get("breakMinutes")), startDate: values.get("startDate"), startTime: values.get("startTime")
      }) });
      showNotice("Zeitplan gespeichert.");
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#toggle-standalone-roster")?.addEventListener("click", (event) => {
    const editor = document.querySelector("#standalone-roster-editor");
    editor.hidden = !editor.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!editor.hidden));
  });
  document.querySelector("#standalone-beamer-settings").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    try {
      await api(`/api/tournaments/${tournamentId}/display-settings`, {
        method: "PUT",
        body: JSON.stringify({
          isPublic: values.has("isPublic"),
          showPlayerNames: values.has("showPlayerNames"),
          organizerName: values.get("organizerName"),
          beamerLayoutMode: values.get("beamerLayoutMode"),
          beamerAdEnabled: values.has("beamerAdEnabled"),
          beamerAdDurationSeconds: Number(values.get("beamerAdDurationSeconds"))
        })
      });
      const logo = values.get("logo");
      if (logo?.size) {
        const upload = new FormData();
        upload.append("logo", logo);
        await api(`/api/tournaments/${tournamentId}/logo`, { method: "POST", body: upload });
      }
      const ad = values.get("beamerAdFile");
      if (ad?.size) {
        const upload = new FormData();
        upload.append("ad", ad);
        await api(`/api/tournaments/${tournamentId}/beamer-ad`, { method: "POST", body: upload });
      }
      showNotice("Anzeigeeinstellungen gespeichert.");
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  });
  wireBeamerAdRemove("standalone-remove-beamer-ad",
    `/api/tournaments/${tournamentId}/beamer-ad`,
    () => renderStandaloneTournaments(tournamentId));
  document.querySelector("#standalone-player-create")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    try {
      await api(`/api/tournaments/${tournamentId}/players`, { method: "POST", body: JSON.stringify({
        firstName: values.get("firstName"), lastName: values.get("lastName"), skill: Number(values.get("skill"))
      }) });
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".remove-tournament-player").forEach((button) => button.addEventListener("click", async () => {
    try {
      await api(`/api/tournaments/${tournamentId}/players/${button.dataset.id}`, { method: "DELETE" });
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelector("#tournament-mix-preview")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const values = new FormData(event.currentTarget);
      const preview = await api(`/api/tournaments/${tournamentId}/mix-preview`, {
        method: "POST", body: JSON.stringify({ mode: values.get("mode") })
      });
      showNotice("Mischvorschlag erstellt. Prüfe die Teams und übernimm die Zuordnung.");
      await renderStandaloneTournaments(tournamentId, preview.assignments);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#standalone-assignments")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const assignments = tournament.players.map((player) => ({
      playerId: player.id, teamId: form.get(`team-${player.id}`)
    }));
    if (assignments.some((assignment) => !assignment.teamId)) {
      showNotice("Ordne bitte alle Spieler/innen einem Team zu.", true);
      return;
    }
    try {
      await api(`/api/tournaments/${tournamentId}/assignments`, { method: "POST", body: JSON.stringify({ assignments }) });
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".wc-draft-team[draggable='true']").forEach((teamCard) => {
    teamCard.addEventListener("dragstart", (event) => {
      event.dataTransfer.setData("text/plain", teamCard.dataset.teamId);
      event.dataTransfer.effectAllowed = "move";
    });
    teamCard.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    });
    teamCard.addEventListener("drop", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sourceTeamId = event.dataTransfer.getData("text/plain");
      if (sourceTeamId && sourceTeamId !== teamCard.dataset.teamId) {
        await swapStandaloneDraftTeams(tournamentId, tournament, sourceTeamId, teamCard.dataset.teamId);
      }
    });
  });
  document.querySelectorAll(".wc-draft-team-group").forEach((select) => {
    select.addEventListener("change", async (event) => {
      const sourceTeamId = event.currentTarget.dataset.teamId;
      const destination = tournament.groups.find((group) => group.groupNumber === Number(event.currentTarget.value));
      const target = destination?.standings.find((team) => team.teamId !== sourceTeamId);
      if (target) await swapStandaloneDraftTeams(tournamentId, tournament, sourceTeamId, target.teamId);
    });
  });
  document.querySelector("#generate-standalone-matches")?.addEventListener("click", async () => {
    const message = tournament.system === "worldCup"
      ? "Gruppen- und Spielplan als Entwurf erzeugen? Teams und der optionale Kader bleiben bis zur Bestätigung änderbar."
      : "Spielplan jetzt erzeugen?";
    if (!await confirmDialog(message)) return;
    try {
      await api(`/api/tournaments/${tournamentId}/generate-matches`, { method: "POST", body: "{}" });
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#confirm-standalone-plan")?.addEventListener("click", async () => {
    if (!await confirmDialog("Turnierplan bestätigen? Danach sind Gruppen und Kader gesperrt und Ergebnisse können eingetragen werden.")) return;
    try {
      await api(`/api/tournaments/${tournamentId}/confirm-plan`, { method: "POST", body: "{}" });
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#open-standalone-group-assignment-modal")?.addEventListener("click", () => {
    openStandaloneGroupAssignmentModal(tournamentId, tournament);
  });
  document.querySelector("#standalone-start-knockout")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const qualifyingTeamIds = [...document.querySelectorAll('input[name="qualifyingTeamIds"]:checked')]
      .map((checkbox) => checkbox.value);
    if (qualifyingTeamIds.length < 2) {
      showNotice("Wähle mindestens zwei Teams für die K.-o.-Phase aus.", true);
      return;
    }
    const thirdPlaceMatch = values.get("thirdPlaceMatch") === "on";
    if (thirdPlaceMatch && qualifyingTeamIds.length < 4) {
      showNotice("Ein Spiel um Platz 3 benötigt mindestens vier qualifizierte Teams.", true);
      return;
    }
    if (!await confirmDialog(`Die Gruppenphase wird eingefroren und ${qualifyingTeamIds.length} Teams wechseln in die K.-o.-Phase. Fortfahren?`)) return;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/tournaments/${tournamentId}/start-knockout`, { method: "POST", body: JSON.stringify({
        qualifyingTeamIds, thirdPlaceMatch,
        schedule: { venueCount: Number(values.get("venueCount")), matchDurationMinutes: Number(values.get("matchDurationMinutes")),
          breakMinutes: Number(values.get("breakMinutes")), startDate: values.get("startDate"), startTime: values.get("startTime") }
      }) });
      showNotice("K.-o.-Phase wurde gestartet.");
      await renderStandaloneTournaments(tournamentId);
    } catch (error) {
      button.disabled = false;
      showNotice(error.message, true);
    }
  });
  document.querySelectorAll(".save-standalone-match").forEach((button) => button.addEventListener("click", async () => {
    const row = button.closest("[data-match-id]");
    const home = row.querySelector('[name="homeScore"]').value;
    const away = row.querySelector('[name="awayScore"]').value;
    const body = { homeScore: home === "" ? null : Number(home), awayScore: away === "" ? null : Number(away),
      court: Number(row.querySelector('[name="court"]').value), resetDependent: false };
    try {
      try {
        await api(`/api/tournaments/${tournamentId}/matches/${button.dataset.id}`, { method: "PUT", body: JSON.stringify(body) });
      } catch (error) {
        if (!error.message.includes("Spätere Runden") || !await confirmDialog(`${error.message} Fortfahren?`)) throw error;
        body.resetDependent = true;
        await api(`/api/tournaments/${tournamentId}/matches/${button.dataset.id}`, { method: "PUT", body: JSON.stringify(body) });
      }
      await renderStandaloneTournaments(tournamentId);
    } catch (error) { showNotice(error.message, true); }
  }));
}

async function swapStandaloneDraftTeams(tournamentId, tournament, sourceTeamId, targetTeamId) {
  const groups = tournament.groups.map((group) => group.standings.map((team) => team.teamId));
  const sourceGroup = groups.findIndex((group) => group.includes(sourceTeamId));
  const targetGroup = groups.findIndex((group) => group.includes(targetTeamId));
  if (sourceGroup < 0 || targetGroup < 0 || sourceGroup === targetGroup) return;
  const sourceIndex = groups[sourceGroup].indexOf(sourceTeamId);
  const targetIndex = groups[targetGroup].indexOf(targetTeamId);
  [groups[sourceGroup][sourceIndex], groups[targetGroup][targetIndex]] =
    [groups[targetGroup][targetIndex], groups[sourceGroup][sourceIndex]];
  try {
    await api(`/api/tournaments/${tournamentId}/groups`, {
      method: "PUT",
      body: JSON.stringify({ groups })
    });
    await renderStandaloneTournaments(tournamentId);
  } catch (error) {
    showNotice(error.message, true);
  }
}

function renderStandaloneMatches(matches, venueCount, knockoutStarted, planConfirmed = true, system = "") {
  const editable = (match) => planConfirmed && !(match.bracket === "groups" && knockoutStarted);
  return `<div class="table-wrap"><table><thead><tr><th>Phase</th><th>Spiel</th><th>Heim</th><th>Ergebnis</th><th>Gast</th><th>Platz</th><th>Start</th><th></th></tr></thead>
    <tbody>${matches.map((match) => `<tr data-match-id="${match.id}">
      <td>${escapeHtml(tournamentMatchPhase(system, match))}</td>
      <td>${match.number}${match.scheduledAt ? `<small class="schedule-time">${dateTimeLocal(match.scheduledAt)}</small>` : ""}</td>
      <td>${escapeHtml(match.homeTeam)}</td><td>${editable(match) ? `<div class="actions">
        <input name="homeScore" type="number" min="0" max="99" value="${match.homeScore ?? ""}" aria-label="Tore ${escapeHtml(match.homeTeam)}">
        <span>:</span><input name="awayScore" type="number" min="0" max="99" value="${match.awayScore ?? ""}" aria-label="Tore ${escapeHtml(match.awayTeam)}"></div>`
        : !planConfirmed ? "Nach Planbestätigung" : `${match.homeScore ?? "–"} : ${match.awayScore ?? "–"}`}</td>
      <td>${escapeHtml(match.awayTeam)}</td><td>${editable(match) ? `<input name="court" type="number" min="1" max="${venueCount}" value="${match.court}" aria-label="Platz">` : match.court}</td>
      <td>${match.scheduledAt ? dateTimeLocal(match.scheduledAt) : "–"}</td>
      <td>${editable(match) ? `<button class="button save-standalone-match" type="button" data-id="${match.id}">Speichern</button>` : "Gesperrt"}</td>
    </tr>`).join("")}</tbody></table></div>`;
}

function leaveCamp() {
  activeCampId = null;
  sessionStorage.removeItem("activeCampId");
  navigateAppRoute("dashboard");
}

const campMenuIcons = {
  overview: '<svg viewBox="0 0 24 24"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
  participants: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3"/><path d="M3.5 20v-1.5a5.5 5.5 0 0 1 11 0V20zM16 5.5a3 3 0 0 1 0 5.8M17 14a4 4 0 0 1 3.5 4v2h-4"/></svg>',
  attendance: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 5 2 2 4-4"/></svg>',
  schedule: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-12 4h3m-3 3h3"/><circle cx="16" cy="16" r="3"/><path d="M16 14v2l1 1"/></svg>',
  groups: '<svg viewBox="0 0 24 24"><circle cx="8" cy="8" r="3"/><circle cx="17" cy="9" r="2.5"/><path d="M2.5 20v-1a5.5 5.5 0 0 1 11 0v1zm12 0v-1a4.5 4.5 0 0 1 7 0v1z"/></svg>',
  badges: '<svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
  training: '<svg viewBox="0 0 24 24"><path d="M12 6c-2-2-5-2-9-1v14c4-1 7-1 9 1m0-14c2-2 5-2 9-1v14c-4-1-7-1-9 1zm0 0v14"/></svg>',
  gallery: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="1.5"/><path d="m21 15-5-5L5 20"/></svg>',
  tournaments: '<svg viewBox="0 0 24 24"><path d="M8 4h8v5a4 4 0 0 1-8 0zm4 9v5m-4 3h8m-7-3h6M8 6H4v2a4 4 0 0 0 4 4m8-6h4v2a4 4 0 0 1-4 4"/></svg>',
  finances: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M16 8.5a4 4 0 0 0-3-1.5 4.5 4.5 0 0 0 0 9 4 4 0 0 0 3-1.5M7 10h7m-7 4h7"/></svg>'
};

const campMetricIcons = {
  registered: campMenuIcons.participants,
  paid: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/></svg>',
  open: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  present: campMenuIcons.attendance,
  income: campMenuIcons.finances,
  expense: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v10m-4-4 4 4 4-4"/></svg>',
  balance: '<svg viewBox="0 0 24 24"><path d="M4 7h16M4 17h16M8 7l-3 5h6L8 7zm8 10-3-5h6l-3 5z"/></svg>'
};

function campMetricMarkup(key, label, value, description = label) {
  return `<article class="camp-metric camp-overview-metric" title="${escapeHtml(description)}">
    <span class="camp-metric-icon" aria-hidden="true">${campMetricIcons[key]}</span>
    <span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong>
  </article>`;
}

function campMenuMarkup(camp, selected) {
  const links = [
    ["overview", "Camp-Übersicht"],
    ["participants", "Teilnehmende"],
    ["attendance", "Anwesenheit"],
    ["schedule", "Wochenplanung"],
    ["groups", "Gruppen"],
    ["badges", "Abzeichen"],
    ["training", "Trainingsbibliothek"],
    ["gallery", "Galerie"],
    ["tournaments", "Turniere"],
    ["finances", "Finanzen"]
  ];
  return `<section class="camp-masthead">
    <div class="camp-masthead-top">
      <div class="camp-masthead-identity">
        ${camp.logoUrl ? `<img class="camp-masthead-logo" src="${escapeHtml(camp.logoUrl)}" alt="Logo: ${escapeHtml(camp.title)}">` : ""}
        <div><div class="camp-eyebrow">AKTIVES CAMP</div><h1>${escapeHtml(camp.title)}</h1>
        <p>${date(camp.startsOn)} – ${date(camp.endsOn)} <span aria-hidden="true">·</span> ${escapeHtml(camp.location)}</p></div>
      </div>
    </div>
    <button class="camp-menu-toggle" id="camp-menu-toggle" type="button" aria-expanded="false" aria-controls="camp-menu">
      <span class="hamburger-icon" aria-hidden="true"><span></span><span></span><span></span></span>
      <span>Camp-Menü</span><span class="menu-current">${links.find(([key]) => key === selected)?.[1] ?? ""}</span>
    </button>
    <nav class="camp-menu" id="camp-menu" aria-label="Camp-Bereiche">
      ${links.map(([key, label]) => `<button type="button" class="camp-menu-item ${selected === key ? "selected" : ""}"
        data-camp-page="${key}" ${selected === key ? 'aria-current="page"' : ""}>
        <span class="camp-menu-icon" aria-hidden="true">${campMenuIcons[key]}</span><span class="camp-menu-label">${label}</span></button>`).join("")}
    </nav>
  </section>`;
}

function wireCampMenu(campId, selected) {
  document.querySelector("#camp-menu-toggle")?.addEventListener("click", (event) => {
    const button = event.currentTarget;
    const expanded = button.getAttribute("aria-expanded") === "true";
    button.setAttribute("aria-expanded", String(!expanded));
    document.querySelector("#camp-menu")?.classList.toggle("mobile-open", !expanded);
  });
  document.querySelectorAll(".camp-menu-item").forEach((button) => button.addEventListener("click", () => {
    const menuToggle = document.querySelector("#camp-menu-toggle");
    const menu = document.querySelector("#camp-menu");
    menuToggle?.setAttribute("aria-expanded", "false");
    menu?.classList.remove("mobile-open");
    navigateCampModule(campId, button.dataset.campPage);
  }));
  document.querySelector("#camp-menu-toggle")?.setAttribute("aria-label", `Camp-Menü. Aktuell: ${
    ({ overview: "Camp-Übersicht", participants: "Teilnehmende", attendance: "Anwesenheit", schedule: "Wochenplanung", groups: "Gruppen", badges: "Abzeichen", training: "Trainingsbibliothek", gallery: "Galerie", tournaments: "Turniere", finances: "Finanzen" })[selected]
  }`);
}

document.addEventListener("pointerdown", (event) => {
  const toggle = document.querySelector("#camp-menu-toggle");
  const menu = document.querySelector("#camp-menu");
  if (!toggle || !menu || toggle.getAttribute("aria-expanded") !== "true") return;
  if (event.target instanceof Node && (toggle.contains(event.target) || menu.contains(event.target))) return;
  toggle.setAttribute("aria-expanded", "false");
  menu.classList.remove("mobile-open");
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const toggle = document.querySelector("#camp-menu-toggle");
  const menu = document.querySelector("#camp-menu");
  if (!toggle || !menu || toggle.getAttribute("aria-expanded") !== "true") return;
  toggle.setAttribute("aria-expanded", "false");
  menu.classList.remove("mobile-open");
  toggle.focus();
});

async function navigateCampModule(campId, page, detailId = null) {
  navigateAppRoute(`camp/${encodeURIComponent(campId)}/${page}${detailId ? `/${encodeURIComponent(detailId)}` : ""}`);
}

async function renderCampModule(campId, page, detailId = null) {
  try {
    if (page === "overview") await renderCampHome(campId);
    if (page === "participants") await renderCampRegistrations(campId);
    if (page === "attendance") await renderCampAttendance(campId);
    if (page === "schedule") {
      const camp = camps.find((item) => item.id === campId) ?? (await api(`/api/camps/${campId}`)).camp;
      await renderCampSchedule(campId, camp.startsOn);
    }
    if (page === "groups") await renderCampGroups(campId);
    if (page === "badges") await renderCampBadges(campId);
    if (page === "training") await renderTrainingResources(campId);
    if (page === "gallery") await renderCampGallery(campId);
    if (page === "tournaments") await renderCampTournaments(campId, detailId);
    if (page === "finances") await renderCampFinances(campId);
  } catch (error) {
    showNotice(error instanceof Error ? error.message : "Der Camp-Bereich konnte nicht geladen werden.", true);
  }
}

async function renderCampHome(campId) {
  const camp = camps.find((item) => item.id === campId);
  if (!camp) return leaveCamp();
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  const today = localDateValue();
  const [registrations, finances, attendance] = await Promise.all([
    api(`/api/camps/${campId}/registrations`),
    api(`/api/camps/${campId}/finances`),
    today >= camp.startsOn && today <= camp.endsOn
      ? api(`/api/camps/${campId}/attendance?date=${today}`)
      : Promise.resolve({ summary: { presentCount: 0 } })
  ]);
  const active = registrations.registrations.filter((row) => row.status === "registered");
  const paid = active.filter((row) => row.paymentStatus === "paid");
  const open = active.filter((row) => row.paymentStatus === "open");
  appRoot.innerHTML = `${campMenuMarkup(camp, "overview")}
    <section class="camp-content">
      <div class="camp-welcome"><div><span class="pill">Camp-Arbeitsbereich</span>
        <h2>Willkommen im Camp</h2><p class="muted">Wähle einen Bereich im Camp-Menü, um Planung und Durchführung zu verwalten.</p></div></div>
      <section class="camp-metrics camp-overview-metrics" aria-label="Camp-Kennzahlen">
        ${campMetricMarkup("registered", "Angemeldet", `${active.length}${camp.maxParticipants === null ? "" : ` / ${camp.maxParticipants}`}`,
          camp.maxParticipants === null ? "Angemeldete Teilnehmende" : `Angemeldete Teilnehmende / Kontingent: maximal ${camp.maxParticipants}`)}
        ${campMetricMarkup("paid", "Bezahlt", String(paid.length), "Bezahlte Teilnahmebeiträge")}
        ${campMetricMarkup("open", "Offene Beiträge", String(open.length), "Noch offene Teilnahmebeiträge")}
        ${campMetricMarkup("present", "Anwesend", String(attendance.summary.presentCount), "Heute auf dem Platz")}
        ${campMetricMarkup("income", "Einnahmen", money(finances.summary.actualIncomeCents / 100), "Einnahmen (Ist)")}
        ${campMetricMarkup("expense", "Ausgaben", money(finances.summary.manualExpenseCents / 100))}
        ${campMetricMarkup("balance", "Saldo", money(finances.summary.balanceCents / 100))}
      </section>
      <details class="camp-settings"><summary>Camp-Stammdaten und Verwaltung</summary>
        <div class="actions">
          <button class="button edit-camp">Camp bearbeiten</button>
          <button class="button logo-camp">Logo hochladen</button>
          <button class="button" id="camp-add-staff">Trainer/Betreuer zum Camp hinzufügen</button>
          <button class="button" id="camp-coaches-overview">Trainer- &amp; Betreuerübersicht</button>
          <button class="button danger delete-camp">Camp löschen</button>
        </div>
        <p class="muted coach-become-hint">Du möchtest Trainer/in oder Betreuer/in werden? Kontaktiere die Camp-Leitung unter <a href="mailto:t.wittenborg@gmx.de">t.wittenborg@gmx.de</a>.</p>
      </details>
    </section>`;
  wireCampMenu(campId, "overview");
  document.querySelector(".edit-camp").addEventListener("click", () => renderCampForm(camp));
  document.querySelector(".logo-camp").addEventListener("click", () => uploadLogo(campId));
  document.querySelector("#camp-add-staff").addEventListener("click", () => openAddCampStaffDialog(campId, () => renderCampHome(campId)));
  document.querySelector("#camp-coaches-overview").addEventListener("click", () => showCampCoachesOverview(campId));
  document.querySelector(".delete-camp").addEventListener("click", () => deleteCamp(campId));
}

// Dialog: Trainer/Betreuer aus dem Pool zum Camp hinzufügen (Camp-Übersicht)
async function openAddCampStaffDialog(campId, onAdded) {
  try {
    const { candidates } = await api(`/api/camps/${campId}/staff`);
    if (!candidates.length) {
      showNotice("Im Teilnehmer-Pool sind keine Trainer oder Betreuer verfügbar, die noch nicht zum Camp hinzugefügt wurden.");
      return;
    }
    const contentHtml = `<div class="field"><label for="camp-staff-select">Person aus dem Teilnehmer-Pool</label>
      <select id="camp-staff-select" name="participantId" required>
        <option value="">Bitte auswählen</option>
        ${candidates.map((person) => `<option value="${person.id}">${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}${person.isCoach ? " · Trainer/in" : " · Betreuer/in"}</option>`).join("")}
      </select></div>`;
    openEditDialog({
      title: "Trainer/Betreuer zum Camp hinzufügen",
      contentHtml,
      submitLabel: "Hinzufügen",
      onSubmit: async (form) => {
        const participantId = form.querySelector("#camp-staff-select").value;
        if (!participantId) throw new Error("Bitte eine Person auswählen.");
        await api(`/api/camps/${campId}/staff`, { method: "POST", body: JSON.stringify({ participantId }) });
        showNotice("Trainer/Betreuer zum Camp hinzugefügt.");
        await onAdded();
      }
    });
  } catch (error) { showNotice(error.message, true); }
}

async function showCampCoachesOverview(campId) {
  try {
    const { camp, coaches } = await api(`/api/camps/${campId}/coaches`);
    const days = [];
    for (let cursor = camp.startsOn; cursor <= camp.endsOn;) {
      days.push(cursor);
      const next = new Date(`${cursor}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      cursor = next.toISOString().slice(0, 10);
    }
    const dialog = document.createElement("dialog");
    dialog.className = "app-dialog staff-attendance-dialog";
    dialog.innerHTML = `<form method="dialog">
      <h2>Trainer- &amp; Betreuerübersicht</h2>
      <p class="muted">Ein Klick setzt die Anwesenheit direkt für diesen Camp-Tag.</p>
      ${coaches.length ? `<div class="staff-attendance-scroll"><table class="staff-attendance-table"><thead><tr>
        <th>Name</th><th>Rolle</th>${days.map((day) => `<th>${escapeHtml(new Intl.DateTimeFormat("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`)))}</th>`).join("")}
      </tr></thead><tbody>${coaches.map((staff) => {
        const attended = new Set(staff.attendance.map((entry) => entry.date));
        return `<tr data-staff-id="${staff.id}">
          <td><strong>${escapeHtml(staff.firstName)} ${escapeHtml(staff.lastName)}</strong><small>${escapeHtml(staff.phone || "Keine Telefonnummer")}</small><small>${escapeHtml(staff.description || "Keine Beschreibung")}</small></td>
          <td>${staff.isCoach ? "Trainer" : ""}${staff.isCoach && staff.isCaregiver ? " &amp; " : ""}${staff.isCaregiver ? "Betreuer" : ""}</td>
          ${days.map((day) => `<td><label class="staff-day-toggle"><input type="checkbox" data-date="${day}" ${attended.has(day) ? "checked" : ""} aria-label="${escapeHtml(staff.firstName)} ${escapeHtml(staff.lastName)} am ${escapeHtml(day)}"><span aria-hidden="true"></span></label></td>`).join("")}
        </tr>`;
      }).join("")}</tbody></table></div>` : `<p class="muted">Keine Trainer oder Betreuerprofile vorhanden.</p>`}
      <div class="app-dialog-actions"><button class="button" type="button" data-staff-dialog-close>Schließen</button>${coaches.length ? `<button class="button primary" type="submit" value="save">Anwesenheit speichern</button>` : ""}</div>
    </form>`;
    document.body.append(dialog);
    dialog.querySelector("[data-staff-dialog-close]").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.addEventListener("submit", async (event) => {
      event.preventDefault();
      const attendance = [...dialog.querySelectorAll("tbody tr")].flatMap((row) =>
        [...row.querySelectorAll("input[data-date]")].map((input) => ({
          staffId: row.dataset.staffId,
          date: input.dataset.date,
          present: input.checked
        })));
      try {
        await api(`/api/camps/${campId}/staff-attendance`, {
          method: "PUT",
          body: JSON.stringify({ attendance })
        });
        showNotice("Anwesenheit übernommen.");
        dialog.close();
      } catch (error) {
        showNotice(error.message, true);
      }
    });
    dialog.showModal();
  } catch (error) {
    showNotice(error.message, true);
  }
}

const PARTICIPANT_PRESETS = {
  kompakt: ["birthDate", "isMember", "isCoach", "contact"],
  standard: ["birthDate", "isMember", "isCoach", "contact", "email", "phone"],
  ausfuehrlich: ["birthDate", "isMember", "isCoach", "contact", "email", "phone", "address", "emergencyPhone", "preferredFoot", "favoriteClub"]
};
const PARTICIPANT_COLUMN_LABELS = {
  birthDate: "Geburtsdatum", isMember: "Mitglied", isCoach: "Trainer",
  contact: "Kontakt", email: "E-Mail", phone: "Telefon", address: "Adresse",
  emergencyPhone: "Notfalltel.", preferredFoot: "Lieblingsfuß", favoriteClub: "Lieblingsverein"
};
const participantCell = (person, column) => {
  switch (column) {
    case "birthDate": return `<td>${date(person.birthDate)}</td>`;
    case "isMember": return `<td>${person.isMember ? "Ja" : "Nein"}</td>`;
    case "isCoach": return `<td>${person.isCoach ? "Ja" : "Nein"}</td>`;
    case "contact": return `<td>${escapeHtml(person.email || person.phone || "–")}</td>`;
    case "email": return `<td>${escapeHtml(person.email || "–")}</td>`;
    case "phone": return `<td>${escapeHtml(person.phone || "–")}</td>`;
    case "address": return `<td>${escapeHtml(person.address || "–")}</td>`;
    case "emergencyPhone": return `<td>${escapeHtml(person.emergencyPhone || "–")}</td>`;
    case "preferredFoot": return `<td>${escapeHtml(person.preferredFoot || "–")}</td>`;
    case "favoriteClub": return `<td>${escapeHtml(person.favoriteClub || "–")}</td>`;
    default: return "";
  }
};
const participantSortValue = (person, column) => {
  switch (column) {
    case "name": return `${person.lastName} ${person.firstName}`.toLowerCase();
    case "birthDate": return person.birthDate ?? "";
    case "isMember": return person.isMember ? 1 : 0;
    case "isCoach": return person.isCoach ? 1 : 0;
    case "contact": return (person.email || person.phone || "").toLowerCase();
    case "email": return (person.email || "").toLowerCase();
    case "phone": return person.phone || "";
    case "address": return (person.address || "").toLowerCase();
    case "emergencyPhone": return person.emergencyPhone || "";
    case "preferredFoot": return person.preferredFoot || "";
    case "favoriteClub": return (person.favoriteClub || "").toLowerCase();
    default: return "";
  }
};

const savedParticipantSort = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("teamcamp-participant-sort") ?? "null");
    return saved && typeof saved.column === "string" && ["asc", "desc"].includes(saved.direction)
      ? saved : { column: "name", direction: "asc" };
  } catch {
    return { column: "name", direction: "asc" };
  }
})();
let participantSort = savedParticipantSort;
const persistParticipantSort = () => {
  try { localStorage.setItem("teamcamp-participant-sort", JSON.stringify(participantSort)); } catch { /* ignore */ }
};

function sortedParticipants(participants, columns) {
  const { column, direction } = participantSort;
  const valid = column === "name" || columns.includes(column);
  const factor = direction === "asc" ? 1 : -1;
  return [...participants].sort((left, right) => {
    if (!valid) return participantSortValue(left, "name").localeCompare(participantSortValue(right, "name"), "de");
    const leftValue = participantSortValue(left, column);
    const rightValue = participantSortValue(right, column);
    if (typeof leftValue === "number" && typeof rightValue === "number") return (leftValue - rightValue) * factor;
    return String(leftValue).localeCompare(String(rightValue), "de", { numeric: true }) * factor;
  });
}

const participantSortIndicator = (column) => participantSort.column === column
  ? (participantSort.direction === "asc" ? " ▲" : " ▼") : "";

async function renderParticipants(search = "") {
  const result = await api(`/api/participants${search ? `?search=${encodeURIComponent(search)}` : ""}`);
  const savedPreset = ["kompakt", "standard", "ausfuehrlich"].includes(localStorage.getItem("teamcamp-participant-preset"))
    ? localStorage.getItem("teamcamp-participant-preset") : "standard";
  const columns = PARTICIPANT_PRESETS[savedPreset];
  const participantProfiles = result.participants.filter((person) => !person.isCoach && !person.isCaregiver);
  const coachProfiles = result.participants.filter((person) => person.isCoach);
  const caregiverProfiles = result.participants.filter((person) => person.isCaregiver);
  const sorted = sortedParticipants(participantProfiles, columns);
  const sortedCoaches = sortedParticipants(coachProfiles, columns);
  const sortedCaregivers = sortedParticipants(caregiverProfiles, columns);
  const sortableHeader = (column, label) => `<th><button type="button" class="participant-sort" data-column="${column}">${label}${participantSortIndicator(column)}</button></th>`;
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>Teilnehmer-Pool</h1><p class="muted">Teilnehmende, Trainer und Betreuer verwalten.</p></div>
      <button class="button primary" id="new-participant">Person anlegen</button></section>
    <form id="participant-search" class="toolbar"><input aria-label="Teilnehmer suchen" name="search" placeholder="Nach Vor- oder Nachname suchen" value="${escapeHtml(search)}" style="max-width:340px">
      <button class="button" type="submit">Suchen</button>
      <label for="participant-preset" style="margin-left:auto">Anzeige</label>
      <select id="participant-preset" aria-label="Spaltenanzeige wählen">
        <option value="kompakt" ${savedPreset === "kompakt" ? "selected" : ""}>Kompakt</option>
        <option value="standard" ${savedPreset === "standard" ? "selected" : ""}>Standard</option>
        <option value="ausfuehrlich" ${savedPreset === "ausfuehrlich" ? "selected" : ""}>Ausführlich</option>
      </select></form>
    <section class="participant-table-section"><h2>Teilnehmende</h2>
    ${participantProfiles.length ? `<div class="table-wrap participants-preset-${savedPreset}"><table><thead><tr>
        ${sortableHeader("name", "Name")}${columns.map((column) => sortableHeader(column, PARTICIPANT_COLUMN_LABELS[column])).join("")}<th>Aktionen</th>
      </tr></thead><tbody>
      ${sorted.map((person) => `<tr>
        <td><button class="text-link participant-detail" data-id="${person.id}">${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</button></td>
        ${columns.map((column) => participantCell(person, column)).join("")}
        <td><div class="actions"><button class="button edit-participant" data-id="${person.id}">Bearbeiten</button><button class="button danger delete-participant" data-id="${person.id}">Löschen</button></div></td>
      </tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Keine Teilnehmenden gefunden.</div>`}</section>
    <section class="participant-table-section coach-table-section"><h2>Trainer</h2>
    ${coachProfiles.length ? `<div class="table-wrap"><table><thead><tr>
      ${sortableHeader("name", "Name")}<th>Telefon</th><th>E-Mail</th><th>Trainerbeschreibung / Hinweis</th><th>Aktionen</th>
      </tr></thead><tbody>
      ${sortedCoaches.map((coach) => `<tr>
        <td><button class="text-link participant-detail" data-id="${coach.id}">${escapeHtml(coach.lastName)}, ${escapeHtml(coach.firstName)}</button></td>
        <td>${escapeHtml(coach.phone || "–")}</td>
        <td>${escapeHtml(coach.email || "–")}</td>
        <td>${escapeHtml(coach.notes || "–")}</td>
        <td><div class="actions"><button class="button edit-participant" data-id="${coach.id}">Bearbeiten</button><button class="button danger delete-participant" data-id="${coach.id}">Löschen</button></div></td>
      </tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Keine Trainerprofile gefunden.</div>`}</section>
    <section class="participant-table-section caregiver-table-section"><h2>Betreuer</h2>
    ${caregiverProfiles.length ? `<div class="table-wrap"><table><thead><tr>
      ${sortableHeader("name", "Name")}<th>Telefon</th><th>E-Mail</th><th>Betreuerbeschreibung / Hinweis</th><th>Aktionen</th>
      </tr></thead><tbody>
      ${sortedCaregivers.map((caregiver) => `<tr>
        <td><button class="text-link participant-detail" data-id="${caregiver.id}">${escapeHtml(caregiver.lastName)}, ${escapeHtml(caregiver.firstName)}</button></td>
        <td>${escapeHtml(caregiver.phone || "–")}</td>
        <td>${escapeHtml(caregiver.email || "–")}</td>
        <td>${escapeHtml(caregiver.notes || "–")}</td>
        <td><div class="actions"><button class="button edit-participant" data-id="${caregiver.id}">Bearbeiten</button><button class="button danger delete-participant" data-id="${caregiver.id}">Löschen</button></div></td>
      </tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Keine Betreuerprofile gefunden.</div>`}</section>`;
  document.querySelector("#new-participant").addEventListener("click", () => renderParticipantForm());
  document.querySelector("#participant-preset").addEventListener("change", (event) => {
    localStorage.setItem("teamcamp-participant-preset", event.currentTarget.value);
    renderParticipants(search);
  });
  document.querySelector("#participant-search").addEventListener("submit", (event) => {
    event.preventDefault();
    renderParticipants(new FormData(event.currentTarget).get("search").toString().trim());
  });
  document.querySelectorAll(".participant-sort").forEach((button) => button.addEventListener("click", () => {
    const column = button.dataset.column;
    if (participantSort.column === column) {
      participantSort = { column, direction: participantSort.direction === "asc" ? "desc" : "asc" };
    } else {
      participantSort = { column, direction: "asc" };
    }
    persistParticipantSort();
    renderParticipants(search);
  }));
  document.querySelectorAll(".edit-participant").forEach((button) => button.addEventListener("click", async () => {
    const { participant } = await api(`/api/participants/${button.dataset.id}`);
    renderParticipantForm(participant);
  }));
  document.querySelectorAll(".delete-participant").forEach((button) => button.addEventListener("click", () => deleteParticipant(button.dataset.id)));
  document.querySelectorAll(".participant-detail").forEach((button) => button.addEventListener("click", () => renderParticipantDetail(button.dataset.id)));
}

function renderParticipantForm(person = null, returnToCamp = null) {
  const value = (key) => escapeHtml(person?.[key] ?? "");
  appRoot.innerHTML = `
    <section class="panel form-card"><h1>${person ? "Person bearbeiten" : "Person anlegen"}</h1>
      <form id="participant-form"><div class="form-grid">
        <div class="field"><label for="firstName">Vorname</label><input id="firstName" name="firstName" required maxlength="80" value="${value("firstName")}"></div>
        <div class="field"><label for="lastName">Nachname</label><input id="lastName" name="lastName" required maxlength="80" value="${value("lastName")}"></div>
        <div class="field"><label for="birthDate">Geburtsdatum</label><input id="birthDate" name="birthDate" type="date" required value="${value("birthDate")}"></div>
        <div class="field"><label for="email">E-Mail</label><input id="email" name="email" type="email" maxlength="254" value="${value("email")}"></div>
        <div class="field"><label for="phone">Telefon</label><input id="phone" name="phone" maxlength="40" value="${value("phone")}"></div>
        <div class="field"><label for="emergencyPhone">Notfalltelefon</label><input id="emergencyPhone" name="emergencyPhone" maxlength="40" value="${value("emergencyPhone")}"></div>
        <div class="field full"><label for="address">Adresse</label><input id="address" name="address" maxlength="250" value="${value("address")}"></div>
        <label class="check-field field"><input type="checkbox" name="isMember" ${person?.isMember ? "checked" : ""}> Vereinsmitglied</label>
        <label class="check-field field"><input type="checkbox" name="isCoach" ${person?.isCoach ? "checked" : ""}> Trainer/in</label>
        <label class="check-field field"><input type="checkbox" name="isCaregiver" ${person?.isCaregiver ? "checked" : ""}> Betreuer/in</label>
        <p class="muted field full">Trainer und Betreuer können nicht zugleich für ein Camp als Teilnehmende angemeldet sein.</p>
        <div class="field"><label for="preferredFoot">Lieblingsfuß (optional)</label><select id="preferredFoot" name="preferredFoot">
          <option value="">Keine Angabe</option>${["links", "rechts", "beidseitig"].map((foot) => `<option value="${foot}" ${person?.preferredFoot === foot ? "selected" : ""}>${foot[0].toUpperCase()}${foot.slice(1)}</option>`).join("")}
        </select></div>
        <div class="field"><label for="favoriteClub">Lieblingsverein (optional)</label><input id="favoriteClub" name="favoriteClub" maxlength="120" value="${value("favoriteClub")}"></div>
        <div class="field"><label for="homeClub">Heimatverein (optional)</label><input id="homeClub" name="homeClub" maxlength="120" placeholder="z. B. SG Westum/Löhndorf" title="Dein aktueller Verein, z. B. SG Westum/Löhndorf" value="${value("homeClub")}"></div>
        <div class="field"><label for="team">Mannschaft (optional)</label><input id="team" name="team" maxlength="120" placeholder="z. B. C2, E3 oder D1" title="Beispiel: C2, E3 oder D1" value="${value("team")}"></div>
        <div class="field full"><label for="allergies">Allergien</label><textarea id="allergies" name="allergies" maxlength="2000">${value("allergies")}</textarea></div>
        <div class="field full"><label for="foodNotes">Essenshinweise</label><textarea id="foodNotes" name="foodNotes" maxlength="2000">${value("foodNotes")}</textarea></div>
        <div class="field full"><label for="notes">Trainerbeschreibung / Hinweis (optional)</label>
          <textarea id="notes" name="notes" maxlength="5000" placeholder="Kurzbeschreibung, Qualifikation oder besonderer Hinweis für dieses Trainerprofil">${value("notes")}</textarea></div>
      </div><div class="form-actions"><button class="button" type="button" id="cancel">Abbrechen</button><button class="button primary" type="submit">Speichern</button></div></form>
    </section>`;
  document.querySelector("#cancel").addEventListener("click", () => renderParticipants());
  document.querySelector("#participant-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = Object.fromEntries(form.entries());
    body.isMember = form.has("isMember");
    body.isCoach = form.has("isCoach");
    body.isCaregiver = form.has("isCaregiver");
    try {
      await api(person ? `/api/participants/${person.id}` : "/api/participants", {
        method: person ? "PUT" : "POST",
        body: JSON.stringify(body)
      });
      showNotice(person ? "Teilnehmerprofil gespeichert." : "Teilnehmerprofil angelegt.");
      if (returnToCamp) await renderCampRegistrations(returnToCamp);
      else await renderParticipants();
    } catch (error) { showNotice(error.message, true); }
  });
}

async function renderParticipantDetail(id) {
  const { participant, logs, registrations, groupMemberships, badgeResults, documents } = await api(`/api/participants/${id}`);
  const today = localDateValue();
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>${escapeHtml(participant.firstName)} ${escapeHtml(participant.lastName)}</h1><p class="muted">Teilnehmerakte</p></div>
      <div class="actions"><button class="button" id="edit-person">Bearbeiten</button><button class="button" id="back">Zurück</button></div></section>
    <section class="grid">
      <article class="card"><h2>Kontaktdaten</h2><p>${escapeHtml(participant.address || "Keine Adresse")}</p><p>${escapeHtml(participant.email || "Keine E-Mail")} · ${escapeHtml(participant.phone || "Kein Telefon")}</p><p>Notfall: ${escapeHtml(participant.emergencyPhone || "–")}</p></article>
      <article class="card"><h2>Profil</h2><p>Geburtsdatum: ${date(participant.birthDate)}</p><p>Mitglied: ${participant.isMember ? "Ja" : "Nein"} · Trainer/in: ${participant.isCoach ? "Ja" : "Nein"} · Betreuer/in: ${participant.isCaregiver ? "Ja" : "Nein"}</p>      <p>Lieblingsfuß: ${escapeHtml(participant.preferredFoot || "Keine Angabe")}</p><p>Lieblingsverein: ${escapeHtml(participant.favoriteClub || "Keine Angabe")}</p><p>Heimatverein: ${escapeHtml(participant.homeClub || "Keine Angabe")}</p><p>Mannschaft: ${escapeHtml(participant.team || "Keine Angabe")}</p><p>Allergien: ${escapeHtml(participant.allergies || "Keine angegeben")}</p><p>Essenshinweise: ${escapeHtml(participant.foodNotes || "Keine")}</p><p>Trainer-/Betreuerbeschreibung / Hinweis: ${escapeHtml(participant.notes || "Keine")}</p></article>
    </section>
    <section class="toolbar"><h2>Camp-Historie</h2></section>
    ${registrations.length ? `<div class="table-wrap"><table><thead><tr><th>Camp</th><th>Angemeldet</th><th>Status</th><th>Zahlung</th><th>Skill</th><th>Trikot</th><th>Lieblingsposition</th><th>Gebühr</th><th>Aktion</th></tr></thead><tbody>
      ${registrations.map((row) => `<tr><td>${escapeHtml(row.campTitle)}</td><td>${date(String(row.registeredAt).slice(0, 10))}</td>
        <td>${row.status === "registered" ? "Angemeldet" : row.status === "waitlist" ? "Warteliste" : "Abgemeldet"}</td>
        <td>${row.status === "waitlist" ? "–" : row.paymentStatus === "paid" ? `Bezahlt am ${dateTime(row.paidAt)}` : "Offen"}</td>
        <td>${row.skill}</td><td>${escapeHtml(row.shirtSize || "–")}</td><td>${escapeHtml(row.position || "–")}</td><td>${money(row.feeCents / 100)}</td>
        <td><button class="button edit-registration" data-id="${row.id}">Bearbeiten</button></td></tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Noch keine Camp-Anmeldungen.</div>`}
    <section class="toolbar"><h2>Gruppenzugehörigkeiten</h2></section>
    ${groupMemberships.length ? `<div class="table-wrap"><table><thead><tr><th>Status</th><th>Camp</th><th>Gruppierung</th><th>Team</th><th>Eventdatum</th></tr></thead><tbody>
      ${groupMemberships.map((group) => {
        const active = group.registrationStatus === "registered" && group.campEndsOn >= today;
        return `<tr><td>${active ? "Aktuell" : "Ehemalig"}</td><td>${escapeHtml(group.campTitle)}</td><td>${escapeHtml(group.sessionName)}</td><td>${escapeHtml(group.teamName)}</td><td>${date(group.eventDate)}</td></tr>`;
      }).join("")}</tbody></table></div>` : `<div class="panel empty">Noch keine gespeicherten Gruppenzugehörigkeiten.</div>`}
    <section class="toolbar"><div><h2>Abzeichen / Fußballprüfungen</h2><p class="muted">Prüfungen können vor, während oder nach dem Camp stattfinden; eine aktive Camp-Anmeldung ist erforderlich. DFB-Punkteschwellen richten sich nach dem Alter am Prüfungstag.</p></div>
      <button class="button primary" id="new-badge">Ergebnis erfassen</button></section>
    ${badgeResults.length ? `<div class="table-wrap"><table><thead><tr><th>Prüfung</th><th>Camp</th><th>Datum</th><th>Stationen</th><th>Gesamt</th><th>Stufe</th><th>Aktionen</th></tr></thead><tbody>
      ${badgeResults.map((badge) => `<tr><td>${escapeHtml(badge.eventName)}</td><td>${escapeHtml(badge.campTitle)}</td><td>${date(badge.eventDate)}</td>
        <td>${badge.stations.map((station, index) => `${escapeHtml(station.name)}: ${badge.scores[index] ?? 0}/${station.maxScore}`).join("<br>")}</td>
        <td>${badge.totalScore}</td><td>${escapeHtml(badge.level)}</td><td><div class="actions">
          ${badge.type === "neutral" ? "" : `<button class="button edit-badge" data-id="${badge.id}">Bearbeiten</button>`}
          <button class="button danger delete-badge" data-id="${badge.id}">Löschen</button></div></td></tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Noch keine Prüfungsergebnisse erfasst.</div>`}
    <div id="badge-editor"></div>
    <section class="toolbar"><div><h2>Dokumente</h2><p class="muted">Vertraulich und nur nach Anmeldung abrufbar. PDF, JPEG, PNG und GIF, maximal 10 MB je Datei.</p></div></section>
    <form id="participant-document-form" class="panel"><div class="form-grid">
      <div class="field"><label for="document-type">Dokumenttyp</label><input id="document-type" name="documentType" maxlength="80" required placeholder="z. B. Anmeldeformular, Foto"></div>
      <div class="field"><label for="document-registration">Camp-Anmeldung (optional)</label><select id="document-registration" name="registrationId"><option value="">Nicht zuordnen</option>
        ${registrations.map((registration) => `<option value="${registration.id}">${escapeHtml(registration.campTitle)} · ${date(String(registration.registeredAt).slice(0, 10))}</option>`).join("")}
      </select></div>
      <div class="field"><label for="participant-document">Datei</label><input id="participant-document" name="document" type="file" accept="application/pdf,image/jpeg,image/png,image/gif" required></div>
    </div><div class="form-actions"><button class="button primary" type="submit">Dokument hochladen</button></div></form>
    ${documents.length ? `<div class="table-wrap"><table><thead><tr><th>Datei</th><th>Dokumenttyp</th><th>Camp</th><th>Hochgeladen</th><th>Aktion</th></tr></thead><tbody>
      ${documents.map((document) => {
        const registration = registrations.find((row) => row.id === document.registrationId);
        const contentUrl = `/api/participants/${id}/documents/${document.id}/content`;
        return `<tr><td><a href="${contentUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(document.originalName)}</a></td>
          <td>${escapeHtml(document.documentType)}</td><td>${escapeHtml(registration?.campTitle ?? "–")}</td>
          <td>${dateTime(document.uploadedAt)}</td>
          <td><div class="actions"><a class="button" href="${contentUrl}" download>Herunterladen</a><button class="button danger delete-document" data-id="${document.id}">Löschen</button></div></td></tr>`;
      }).join("")}</tbody></table></div>` : `<div class="panel empty">Noch keine Dokumente gespeichert.</div>`}
    <section class="toolbar"><h2>Chronik</h2></section>
    <div class="panel">${logs.length ? logs.map((log) => `<p>${escapeHtml(log.event)} · ${escapeHtml(log.detail)} <span class="muted">${dateTime(log.occurredAt)}</span></p>`).join("") : "Noch keine Ereignisse."}</div>`;
  document.querySelector("#back").addEventListener("click", () => renderParticipants());
  document.querySelector("#edit-person").addEventListener("click", () => renderParticipantForm(participant));
  document.querySelectorAll(".edit-registration").forEach((button) => button.addEventListener("click", () => {
    const registration = registrations.find((row) => row.id === button.dataset.id);
    renderRegistrationEditor(registration, () => renderParticipantDetail(id));
  }));
  document.querySelector("#new-badge").addEventListener("click", () => renderBadgeEditor(id, registrations));
  document.querySelectorAll(".edit-badge").forEach((button) => button.addEventListener("click", () => {
    renderBadgeEditor(id, registrations, badgeResults.find((badge) => badge.id === button.dataset.id));
  }));
  document.querySelectorAll(".delete-badge").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Dieses Prüfungsergebnis wirklich löschen?")) return;
    try {
      await api(`/api/participants/${id}/badges/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Prüfungsergebnis gelöscht.");
      await renderParticipantDetail(id);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelector("#participant-document-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const file = form.get("document");
    if (!(file instanceof File) || !file.size) {
      showNotice("Bitte eine PDF- oder Bilddatei auswählen.", true);
      return;
    }
    const body = new FormData();
    body.append("document", file);
    body.append("documentType", form.get("documentType").toString());
    body.append("registrationId", form.get("registrationId").toString());
    try {
      await api(`/api/participants/${id}/documents`, { method: "POST", body });
      showNotice("Teilnehmerdokument gespeichert.");
      await renderParticipantDetail(id);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".delete-document").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Dieses Teilnehmerdokument und die lokale Datei wirklich löschen?")) return;
    try {
      await api(`/api/participants/${id}/documents/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Teilnehmerdokument gelöscht.");
      await renderParticipantDetail(id);
    } catch (error) { showNotice(error.message, true); }
  }));
}

function renderRegistrationEditor(registration, onSaved) {
  const paid = registration.paymentStatus === "paid";
  appRoot.querySelector("#registration-editor")?.remove();
  const editor = document.createElement("section");
  editor.id = "registration-editor";
  editor.className = "panel form-card";
  editor.innerHTML = `
    <h2>Anmeldung für ${escapeHtml(registration.lastName)}, ${escapeHtml(registration.firstName)} (${escapeHtml(registration.campTitle)}) bearbeiten</h2>
    <div class="form-grid" style="margin-bottom:1rem">
      <div class="field"><span class="field-label">Name</span><span>${escapeHtml(registration.lastName)}, ${escapeHtml(registration.firstName)}</span></div>
      <div class="field"><span class="field-label">Geburtsdatum</span><span>${registration.birthDate ? date(registration.birthDate) : "–"}</span></div>
      <div class="field"><span class="field-label">E-Mail</span><span>${escapeHtml(registration.email || "–")}</span></div>
      <div class="field"><span class="field-label">Telefon</span><span>${escapeHtml(registration.phone || "–")}</span></div>
      <div class="field"><span class="field-label">Notfalltelefon</span><span>${escapeHtml(registration.emergencyPhone || "–")}</span></div>
      <div class="field"><span class="field-label">Adresse</span><span>${escapeHtml(registration.address || "–")}</span></div>
      <div class="field"><span class="field-label">Mitgliedschaft (Anmeldung)</span><span>${registration.isMemberAtRegistration ? "Ja" : "Nein"}</span></div>
      <div class="field"><span class="field-label">Anmeldedatum</span><span>${date(String(registration.registeredAt).slice(0, 10))}</span></div>
      <div class="field"><span class="field-label">Abzeichen</span><span>${registration.bestBadgeScore === null ? "–" : `${registration.bestBadgeScore} · ${escapeHtml(registration.bestBadgeLevel)}`}</span></div>
      <div class="field"><span class="field-label">Heimatverein</span><span>${escapeHtml(registration.homeClub || "–")}</span></div>
      <div class="field"><span class="field-label">Mannschaft</span><span>${escapeHtml(registration.team || "–")}</span></div>
      <div class="field"><span class="field-label">Essenshinweise (Profil)</span><span>${escapeHtml(registration.foodNotes || "–")}</span></div>
      <div class="field full"><span class="field-label">Profil-Allergien</span><span>${escapeHtml(registration.profileAllergies || "–")}</span></div>
      <div class="field full"><span class="field-label">Profil-Hinweise</span><span>${escapeHtml(registration.profileNotes || "–")}</span></div>
    </div>
    <form id="registration-details-form"><div class="form-grid">
      <div class="field"><label for="registration-skill">Fester Skill (1–10)</label><input id="registration-skill" name="skill" type="number" min="1" max="10" step="1" required value="${registration.skill}"></div>
      <div class="field"><label for="registration-position">Lieblingsposition</label><select id="registration-position" name="position" required>
        <option value="">Bitte auswählen</option>${["Torwart", "Abwehr", "Mittelfeld", "Sturm"].map((position) =>
          `<option value="${position}" ${registration.position === position || (registration.position === "Tor" && position === "Torwart") ? "selected" : ""}>${position}</option>`).join("")}
      </select></div>
      <div class="field"><label for="registration-shirt-size">Shirtgröße</label><input id="registration-shirt-size" name="shirtSize" maxlength="20" value="${escapeHtml(registration.shirtSize)}"></div>
      <div class="field"><label for="registration-payment-status">Zahlungsstatus</label><select id="registration-payment-status" name="paymentStatus"><option value="open" ${paid ? "" : "selected"}>Offen</option><option value="paid" ${paid ? "selected" : ""}>Bezahlt</option></select></div>
      <div class="field"><label for="registration-paid-on">Bezahlt am</label><input id="registration-paid-on" name="paidOn" type="date" value="${escapeHtml(registration.paidAt?.slice(0, 10) ?? "")}" ${paid ? "required" : "disabled"}></div>
      <div class="field full"><label for="registration-allergies">Campbezogene Allergien</label><textarea id="registration-allergies" name="allergies" maxlength="2000">${escapeHtml(registration.allergies)}</textarea></div>
      <div class="field full"><label for="registration-notes">Campbezogene Anmerkungen</label><textarea id="registration-notes" name="notes" maxlength="5000">${escapeHtml(registration.notes)}</textarea></div>
    </div><div class="form-actions"><button type="button" class="button" id="cancel-registration-edit">Abbrechen</button><button class="button primary" type="submit">Änderungen speichern</button></div></form>`;
  appRoot.append(editor);
  editor.querySelector("#cancel-registration-edit").addEventListener("click", () => editor.remove());
  const paymentStatus = editor.querySelector("#registration-payment-status");
  const paidOn = editor.querySelector("#registration-paid-on");
  paymentStatus.addEventListener("change", () => {
    const isPaid = paymentStatus.value === "paid";
    paidOn.disabled = !isPaid;
    paidOn.required = isPaid;
    if (!isPaid) paidOn.value = "";
  });
  editor.querySelector("#registration-details-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const wasPaid = registration.paymentStatus === "paid";
      const result = await api(`/api/registrations/${registration.id}`, {
        method: "PUT",
        body: JSON.stringify({
          skill: Number(form.get("skill")),
          shirtSize: form.get("shirtSize").toString(),
          position: form.get("position").toString(),
          allergies: form.get("allergies").toString(),
          notes: form.get("notes").toString(),
          paymentStatus: form.get("paymentStatus"),
          paidOn: form.get("paymentStatus") === "paid" ? form.get("paidOn").toString() : ""
        })
      });
      showNotice(result.confirmationSent && !wasPaid
        ? "Camp-Anmeldung aktualisiert. Zahlung verbucht und Bestätigungs-E-Mail in den Versand gegeben."
        : "Camp-Anmeldung aktualisiert.");
      await onSaved();
    } catch (error) { showNotice(error.message, true); }
  });
  editor.scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderBadgeEditor(participantId, registrations, badge = null) {
  const campOptions = [...new Map(registrations.map((registration) => [registration.campId, registration])).values()];
  const editor = document.querySelector("#badge-editor");
  if (!campOptions.length) {
    showNotice("Für ein Abzeichenergebnis muss die Person mindestens einem Camp zugeordnet sein.", true);
    return;
  }
  editor.innerHTML = `
    <section class="panel form-card"><h3>${badge ? "Prüfungsergebnis bearbeiten" : "Prüfungsergebnis erfassen"}</h3>
      <form id="badge-form"><input type="hidden" name="badgeId" value="${badge?.id ?? ""}"><div class="form-grid">
        <div class="field"><label for="badge-camp">Camp</label><select id="badge-camp" name="campId" required>
          ${campOptions.map((camp) => `<option value="${camp.campId}" ${badge?.campId === camp.campId ? "selected" : ""}>${escapeHtml(camp.campTitle)}</option>`).join("")}
        </select></div>
        <div class="field"><label for="badge-event-name">Prüfung / Event</label><input id="badge-event-name" name="eventName" maxlength="120" required value="${escapeHtml(badge?.eventName ?? "")}" placeholder="z. B. DFB-Fußballabzeichen"></div>
        <div class="field"><label for="badge-event-date">Prüfungsdatum</label><input id="badge-event-date" name="eventDate" type="date" required value="${escapeHtml(badge?.eventDate ?? "")}"></div>
        ${[
          ["dribbling", "Dribbeln"], ["shortPass", "Kurzpass"], ["heading", "Kopfball"],
          ["crossing", "Flanke"], ["penalty", "Elfmeter"]
        ].map(([key, label]) => `<div class="field"><label for="badge-${key}">${label} (0–60)</label><input id="badge-${key}" name="${key}" type="number" min="0" max="60" step="1" required value="${badge?.[key] ?? 0}"></div>`).join("")}
      </div><p class="muted">DFB-Stufenschwellen gemäß Camp-Vorgabe: bis 13 Jahre 130/180/230, 14–16 Jahre 140/190/240, ab 17 Jahre 150/200/250 Punkte (Bronze/Silber/Gold).</p>
      <div class="form-actions"><button type="button" class="button" id="cancel-badge-edit">Abbrechen</button><button class="button primary" type="submit">Ergebnis speichern</button></div></form>
    </section>`;
  editor.querySelector("#cancel-badge-edit").addEventListener("click", () => { editor.innerHTML = ""; });
  editor.querySelector("#badge-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      campId: form.get("campId"),
      eventName: form.get("eventName").toString(),
      eventDate: form.get("eventDate").toString(),
      dribbling: Number(form.get("dribbling")),
      shortPass: Number(form.get("shortPass")),
      heading: Number(form.get("heading")),
      crossing: Number(form.get("crossing")),
      penalty: Number(form.get("penalty"))
    };
    const badgeId = form.get("badgeId").toString();
    try {
      const saved = await api(badgeId
        ? `/api/participants/${participantId}/badges/${badgeId}`
        : `/api/participants/${participantId}/badges`, {
        method: badgeId ? "PUT" : "POST",
        body: JSON.stringify(body)
      });
      showNotice(`Prüfungsergebnis gespeichert: ${saved.totalScore} Punkte, ${saved.level}.`);
      await renderParticipantDetail(participantId);
    } catch (error) { showNotice(error.message, true); }
  });
  editor.scrollIntoView({ behavior: "smooth", block: "start" });
}

function countBy(rows, getter) {
  const counts = new Map();
  for (const row of rows) {
    const key = getter(row) || "Keine Angabe";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "de"));
}

function renderRegistrationSummary(rows) {
  if (!rows.length) return "";
  const activeRows = rows.filter((row) => row.status !== "cancelled");
  const sections = [
    { label: "Lieblingsfuß", entries: countBy(activeRows, (row) => row.preferredFoot) },
    { label: "Trikotgrößen", entries: countBy(activeRows, (row) => row.shirtSize) },
    { label: "Lieblingsposition", entries: countBy(activeRows, (row) => row.position) },
    { label: "Mitgliedschaft", entries: countBy(activeRows, (row) => row.isMemberAtRegistration ? "Ja" : "Nein") },
    { label: "Zahlungsstatus", entries: countBy(rows.filter((row) => row.status === "registered"), (row) => row.paymentStatus === "paid" ? "Bezahlt" : "Offen") }
  ].filter((section) => section.entries.length && !(section.entries.length === 1 && section.entries[0][0] === "Keine Angabe"));
  if (!sections.length) return "";
  return `<section class="panel registration-summary"><h3>Auswertung (aktuelle Auswahl: ${rows.length})</h3><div class="registration-summary-grid">
    ${sections.map((section) => `<div class="registration-summary-column"><h4>${escapeHtml(section.label)}</h4><ul>
      ${section.entries.map(([value, count]) => `<li><span>${escapeHtml(value)}</span><strong>${count}x</strong></li>`).join("")}
    </ul></div>`).join("")}
  </div></section>`;
}

async function renderCampRegistrations(campId) {
  const camp = camps.find((item) => item.id === campId);
  if (!camp) return leaveCamp();
  const [result, pool, staffResult] = await Promise.all([
    api(`/api/camps/${campId}/registrations`),
    api("/api/participants"),
    api(`/api/camps/${campId}/staff`)
  ]);
  const active = result.registrations.filter((row) => row.status === "registered");
  const already = new Set(active.map((row) => row.participantId));
  const available = pool.participants.filter((person) =>
    !already.has(person.id) && !person.isCoach && !person.isCaregiver);
  const paidCents = active.filter((row) => row.paymentStatus === "paid").reduce((sum, row) => sum + row.feeCents, 0);
  const savedPreset = ["kompakt", "standard", "ausfuehrlich"].includes(localStorage.getItem("teamcamp-registration-preset"))
    ? localStorage.getItem("teamcamp-registration-preset") : "standard";
  let registrationSearch = "";
  let registrationSort = "name";
  let registrationDirection = 1;
  const ageAtCampStart = (birthDate) => {
    const [birthYear, birthMonth, birthDay] = birthDate.split("-").map(Number);
    const [campYear, campMonth, campDay] = camp.startsOn.split("-").map(Number);
    return campYear - birthYear - (campMonth < birthMonth || (campMonth === birthMonth && campDay < birthDay) ? 1 : 0);
  };
  const visibleRegistrations = () => result.registrations
    .filter((row) => !registrationSearch || [
      row.firstName, row.lastName, row.position, row.shirtSize, row.email, row.phone,
      row.emergencyPhone, row.allergies, row.profileAllergies, row.foodNotes,
      row.profileNotes, row.notes, row.bestBadgeLevel
    ].some((value) => String(value ?? "").toLocaleLowerCase("de-DE").includes(registrationSearch.toLocaleLowerCase("de-DE"))))
    .sort((left, right) => {
      let comparison = 0;
      if (registrationSort === "name") {
        comparison = `${left.lastName} ${left.firstName}`.localeCompare(`${right.lastName} ${right.firstName}`, "de", { sensitivity: "base" });
      } else if (registrationSort === "age") comparison = ageAtCampStart(left.birthDate) - ageAtCampStart(right.birthDate);
      else if (registrationSort === "registeredAt") comparison = String(left.registeredAt).localeCompare(String(right.registeredAt));
      else if (registrationSort === "membership") comparison = left.isMemberAtRegistration - right.isMemberAtRegistration;
      else if (registrationSort === "payment") comparison = left.paymentStatus.localeCompare(right.paymentStatus);
      else if (registrationSort === "skill") comparison = left.skill - right.skill;
      else if (registrationSort === "badge") comparison = (left.bestBadgeScore ?? -1) - (right.bestBadgeScore ?? -1);
      else if (registrationSort === "shirtSize") comparison = left.shirtSize.localeCompare(right.shirtSize, "de", { sensitivity: "base" });
      else if (registrationSort === "position") comparison = left.position.localeCompare(right.position, "de", { sensitivity: "base" });
      return comparison * registrationDirection;
    });
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "participants")}
    <section class="camp-content camp-module-content">
    <section class="page-heading"><div><h2>Teilnehmende</h2><p class="muted">Anmeldungen, Gebühren und Zahlungsstatus dieses Camps.</p></div></section>
    <section class="grid">
      <article class="card"><div class="muted">Angemeldet</div><div class="metric">${active.length}</div></article>
      <article class="card"><div class="muted">Bezahlte Beiträge</div><div class="metric">${active.filter((row) => row.paymentStatus === "paid").length}</div></article>
      <article class="card"><div class="muted">Offene Beiträge</div><div class="metric">${active.filter((row) => row.paymentStatus === "open").length}</div></article>
      <article class="card"><div class="muted">Einnahmen (Ist)</div><div class="metric">${money(paidCents / 100)}</div></article>
    </section>
    <details id="new-registration-details" class="panel"><summary class="button" style="cursor:pointer;list-style:none">+ Neue Anmeldung</summary>
    <div class="panel actions" style="flex-wrap:wrap;gap:.5rem;margin-top:.8rem">
      ${available.length ? `<form id="registration-form" style="display:flex;gap:.5rem;align-items:center;flex:1;min-width:250px"><label for="participant-select" style="white-space:nowrap">Teilnehmerprofil</label><select id="participant-select" name="participantId" required style="flex:1">
        <option value="">Bitte auswählen</option>${available.map((person) => `<option value="${person.id}">${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}${person.isMember ? " · Mitglied" : ""}</option>`).join("")}
        </select><button class="button primary" type="submit">Anmelden</button></form>` : ""}
      <button class="button" type="button" id="new-from-camp">+ Neue Person anlegen</button>
    </div>
    ${!available.length ? `<div class="panel empty" style="margin-top:.5rem">Alle Personen im Pool sind bereits angemeldet oder der Teilnehmer-Pool ist leer.</div>` : ""}
    </details>
    <section class="toolbar"><h2>Anmeldungen</h2>
      <a class="button" href="/api/camps/${campId}/registrations/export.csv" download>Teilnehmerliste als CSV exportieren</a></section>
    <section class="panel toolbar registration-list-controls align-end" aria-label="Teilnehmerliste filtern und sortieren">
      <label class="field">Suche
        <input id="registration-search" type="search" placeholder="Name, Position, Kontakt oder Hinweis" autocomplete="off">
      </label>
      <label class="field">Sortieren nach
        <select id="registration-sort">
          <option value="name">Name</option><option value="age">Alter</option><option value="registeredAt">Anmeldedatum</option>
          <option value="membership">Mitgliedschaft</option><option value="payment">Zahlungsstatus</option>
          <option value="skill">Skill</option><option value="badge">Abzeichenergebnis</option>
          <option value="shirtSize">Trikotgröße</option><option value="position">Lieblingsposition</option>
        </select>
      </label>
      <button class="button" id="registration-sort-direction" type="button" style="align-self:flex-end">Aufsteigend</button>
      <label class="field" for="registration-preset" style="margin-left:auto">Anzeige
      <select id="registration-preset" aria-label="Spaltenanzeige wählen">
        <option value="kompakt" ${savedPreset === "kompakt" ? "selected" : ""}>Kompakt</option>
        <option value="standard" ${savedPreset === "standard" ? "selected" : ""}>Standard</option>
        <option value="ausfuehrlich" ${savedPreset === "ausfuehrlich" ? "selected" : ""}>Ausführlich</option>
      </select>
      </label>
    </section>
    <div class="table-wrap camp-registration-table-wrap"><table class="camp-registration-roster"><thead id="camp-registration-head"></thead>
      <tbody id="camp-registration-rows"></tbody></table></div>
    <div id="camp-registration-cards" class="camp-registration-cards" aria-label="Camp-Anmeldungen"></div>
    <div id="camp-registration-summary"></div>
    <section class="toolbar"><h2>Trainer und Betreuer in diesem Camp</h2>
      <span class="muted">Neue Personen über „Camp-Stammdaten und Verwaltung" auf der Camp-Übersicht hinzufügen.</span></section>
    ${staffResult.staff.length ? `<div class="table-wrap"><table><thead><tr>
      <th>Name</th><th>Rolle</th><th>Telefon</th><th>E-Mail</th><th></th>
    </tr></thead><tbody>
      ${staffResult.staff.map((person) => `<tr>
        <td><strong>${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</strong></td>
        <td>${person.role === "coach" ? "Trainer/in" : "Betreuer/in"}</td>
        <td>${escapeHtml(person.phone || "–")}</td>
        <td>${escapeHtml(person.email || "–")}</td>
        <td><div class="actions"><button type="button" class="button danger remove-camp-staff" data-participant-id="${person.participantId}">Entfernen</button></div></td>
      </tr>`).join("")}
    </tbody></table></div>` : `<div class="panel empty">Noch keine Trainer oder Betreuer für dieses Camp hinzugefügt. Über "Camp-Stammdaten und Verwaltung" auf der Camp-Übersicht kannst du Personen aus dem Pool hinzufügen.</div>`}
    </section>`;
  wireCampMenu(campId, "participants");
    const registrationRows = document.querySelector("#camp-registration-rows");
    const registrationCards = document.querySelector("#camp-registration-cards");
    const waitlist = result.registrations.filter((row) => row.status === "waitlist");
    const statusLabel = (status) => status === "registered" ? "Angemeldet"
      : status === "waitlist" ? "Warteliste" : "Abgemeldet";
    const registrationActions = (row, preset) => row.status === "registered"
      ? `<button class="button edit-camp-registration" data-id="${row.id}">Bearbeiten</button>${preset === "ausfuehrlich" ? `<button class="button danger cancel-registration" data-id="${row.id}">Abmelden</button>` : ""}`
      : row.status === "waitlist"
        ? `<button class="button primary promote-waitlist" data-id="${row.id}">Nachrücken</button>
           <button class="button danger cancel-registration" data-id="${row.id}">Von Warteliste nehmen</button>`
        : `<button class="button edit-camp-registration" data-id="${row.id}">Bearbeiten</button>
           <button class="button danger delete-cancelled-registration" data-id="${row.id}">Anmeldung entfernen</button>`;
    const registrationPreset = () => document.querySelector("#registration-preset")?.value || savedPreset;
    const updateRegistrationRows = () => {
      const rows = visibleRegistrations();
      const preset = registrationPreset();
      const table = document.querySelector(".camp-registration-roster");
      table.classList.remove("participants-preset-kompakt", "participants-preset-standard", "participants-preset-ausfuehrlich");
      table.classList.add(`participants-preset-${preset}`);
      document.querySelector("#camp-registration-head").innerHTML = `<tr>
        <th>Name</th><th>Alter</th><th>Status</th>${preset !== "kompakt" ? "<th>Mitglied (Anmeldung)</th><th>Skill</th>" : ""}${preset === "ausfuehrlich" ? "<th>Abzeichen</th><th>Shirt</th><th>Lieblingsposition</th>" : ""}<th>Gebühr</th>${preset === "ausfuehrlich" ? "<th>Anmeldedatum</th>" : ""}<th>Zahlung</th><th>Aktionen</th></tr>`;
      registrationRows.innerHTML = rows.length ? rows.map((row) => `<tr class="${row.status === "cancelled" ? "muted" : ""}${row.status === "waitlist" ? " waitlist-row" : ""}">
        <td data-label="Name">${escapeHtml(row.lastName)}, ${escapeHtml(row.firstName)}</td>
        <td data-label="Alter">${ageAtCampStart(row.birthDate)}</td>
        <td data-label="Status">${row.status === "waitlist" ? `<span class="pill waitlist-pill">Warteliste</span>` : statusLabel(row.status)}</td>
        ${preset !== "kompakt" ? `<td data-label="Mitglied">${row.isMemberAtRegistration ? "Ja" : "Nein"}</td>
        <td data-label="Skill">${row.skill}</td>` : ""}
        ${preset === "ausfuehrlich" ? `<td data-label="Abzeichen">${row.bestBadgeScore === null ? "–" : `${row.bestBadgeScore} · ${escapeHtml(row.bestBadgeLevel)}`}</td>
        <td data-label="Shirt">${escapeHtml(row.shirtSize || "–")}</td>
        <td data-label="Lieblingsposition">${escapeHtml(row.position || "–")}</td>` : ""}
        <td data-label="Gebühr">${money(row.feeCents / 100)}</td>
        ${preset === "ausfuehrlich" ? `<td data-label="Anmeldedatum">${date(String(row.registeredAt).slice(0, 10))}</td>` : ""}
        <td data-label="Zahlung">${row.status === "cancelled" ? "Abgemeldet" : row.status === "waitlist" ? "–" : row.paymentStatus === "paid" ? `Bezahlt am ${dateTime(row.paidAt)}` : "Offen"}</td>
        <td data-label="Aktionen"><div class="actions">${registrationActions(row, preset)}</div></td>
      </tr>`).join("") : `<tr><td colspan="12">${result.registrations.length ? "Keine passenden Anmeldungen gefunden." : "Noch keine Anmeldungen für dieses Camp."}</td></tr>`;
      registrationCards.innerHTML = rows.length ? rows.map((row) => {
        const paymentLabel = row.status === "cancelled" ? "Abgemeldet"
          : row.status === "waitlist" ? "Warteliste"
            : row.paymentStatus === "paid" ? "Bezahlt" : "Beitrag offen";
        return `<details class="camp-registration-card${row.status === "cancelled" ? " camp-registration-card-cancelled" : ""}${row.status === "waitlist" ? " camp-registration-card-waitlist" : ""}">
          <summary class="camp-registration-card-summary">
            <strong>${escapeHtml(row.lastName)}, ${escapeHtml(row.firstName)}</strong>
            <span>${ageAtCampStart(row.birthDate)} Jahre · ${paymentLabel}</span>
          </summary>
          <div class="camp-registration-card-details">
            <dl>
              <div><dt>Status</dt><dd>${statusLabel(row.status)}</dd></div>
              <div><dt>Mitglied (Anmeldung)</dt><dd>${row.isMemberAtRegistration ? "Ja" : "Nein"}</dd></div>
              <div><dt>Skill</dt><dd>${row.skill}</dd></div>
              <div><dt>Abzeichen</dt><dd>${row.bestBadgeScore === null ? "–" : `${row.bestBadgeScore} · ${escapeHtml(row.bestBadgeLevel)}`}</dd></div>
              <div><dt>Trikot</dt><dd>${escapeHtml(row.shirtSize || "–")}</dd></div>
              <div><dt>Lieblingsposition</dt><dd>${escapeHtml(row.position || "–")}</dd></div>
              <div><dt>Heimatverein</dt><dd>${escapeHtml(row.homeClub || "–")}</dd></div>
              <div><dt>Mannschaft</dt><dd>${escapeHtml(row.team || "–")}</dd></div>
              <div><dt>Gebühr</dt><dd>${money(row.feeCents / 100)}</dd></div>
              <div><dt>Anmeldedatum</dt><dd>${date(String(row.registeredAt).slice(0, 10))}</dd></div>
              <div><dt>Zahlung</dt><dd>${row.status === "cancelled" ? "Abgemeldet" : row.status === "waitlist" ? "–" : row.paymentStatus === "paid" ? `Bezahlt am ${dateTime(row.paidAt)}` : "Offen"}</dd></div>
            </dl>
            <div class="actions">${registrationActions(row)}</div>
          </div>
        </details>`;
      }).join("") : `<div class="panel empty">${result.registrations.length ? "Keine passenden Anmeldungen gefunden." : "Noch keine Anmeldungen für dieses Camp."}</div>`;
      document.querySelector("#camp-registration-summary").innerHTML = renderRegistrationSummary(rows);
      document.querySelectorAll(".edit-camp-registration").forEach((button) => button.addEventListener("click", () => {
        const registration = result.registrations.find((row) => row.id === button.dataset.id);
        renderRegistrationEditor(registration, () => renderCampRegistrations(campId));
      }));
      document.querySelectorAll(".promote-waitlist").forEach((button) => button.addEventListener("click", async () => {
        if (!await confirmDialog("Diese Person von der Warteliste auf einen regulären Platz nachrücken lassen? Die Bestätigungsmail mit Zahlungsangaben wird in die Warteschlange gestellt.")) return;
        try {
          await api(`/api/camps/${campId}/waitlist/promote`, { method: "POST", body: JSON.stringify({ registrationId: button.dataset.id }) });
          showNotice("Person wurde auf einen regulären Platz nachgerückt. Die Bestätigungsmail ist in der Warteschlange.");
          await renderCampRegistrations(campId);
        } catch (error) { showNotice(error.message, true); }
      }));
      document.querySelectorAll(".cancel-registration").forEach((button) => button.addEventListener("click", async () => {
        if (!await confirmDialog("Person wirklich aus diesem Camp abmelden? Das Teilnehmerprofil bleibt erhalten.")) return;
        try {
          await api(`/api/registrations/${button.dataset.id}/cancel`, { method: "POST", body: "{}" });
          showNotice("Person wurde abgemeldet.");
          await renderCampRegistrations(campId);
        } catch (error) { showNotice(error.message, true); }
      }));
      document.querySelectorAll(".delete-cancelled-registration").forEach((button) => button.addEventListener("click", async () => {
        if (!await confirmDialog("Diese abgemeldete Camp-Anmeldung wirklich entfernen? Das Teilnehmerprofil bleibt bestehen. Bezahlte Gebühren und verknüpfte Anwesenheits-, Gruppen- oder Turnierhistorie werden geschützt.")) return;
        try {
          await api(`/api/registrations/${button.dataset.id}`, { method: "DELETE" });
          showNotice("Camp-Anmeldung entfernt. Das Teilnehmerprofil bleibt erhalten.");
          await renderCampRegistrations(campId);
        } catch (error) { showNotice(error.message, true); }
      }));
    };
    updateRegistrationRows();
    document.querySelector("#registration-search").addEventListener("input", (event) => {
      registrationSearch = event.currentTarget.value.trim();
      updateRegistrationRows();
    });
    document.querySelector("#registration-sort").addEventListener("change", (event) => {
      registrationSort = event.currentTarget.value;
      updateRegistrationRows();
    });
    document.querySelector("#registration-sort-direction").addEventListener("click", (event) => {
      registrationDirection *= -1;
      event.currentTarget.textContent = registrationDirection === 1 ? "Aufsteigend" : "Absteigend";
      updateRegistrationRows();
    });
    document.querySelector("#registration-preset")?.addEventListener("change", () => {
      localStorage.setItem("teamcamp-registration-preset", registrationPreset());
      updateRegistrationRows();
    });
    document.querySelector("#registration-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const participantId = new FormData(event.currentTarget).get("participantId");
    try {
      await api(`/api/camps/${campId}/registrations`, { method: "POST", body: JSON.stringify({ participantId }) });
      showNotice("Teilnehmer zum Camp angemeldet.");
      await renderCampRegistrations(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#new-from-camp")?.addEventListener("click", () => renderParticipantForm(null, campId));
  document.querySelectorAll(".remove-camp-staff").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Diese Person wirklich aus dem Camp-Team entfernen?")) return;
    try {
      await api(`/api/camps/${campId}/staff/${button.dataset.participantId}`, { method: "DELETE" });
      showNotice("Person aus dem Camp-Team entfernt.");
      await renderCampRegistrations(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
}

async function renderCampAttendance(campId, selectedDate = null) {
  const camp = camps.find((item) => item.id === campId) ?? (await api(`/api/camps/${campId}`)).camp;
  const day = selectedDate ?? campDayOrStart(camp);
  const result = await api(`/api/camps/${campId}/attendance?date=${encodeURIComponent(day)}`);
  const stateLabels = {
    expected: "Noch nicht eingecheckt",
    present: "Auf dem Platz",
    absent: "Abwesend",
    checked_out: "Abgemeldet"
  };
  const eventLabels = { check_in: "Eingecheckt", check_out: "Abgemeldet", absence: "Abwesenheit erfasst" };
  const attendanceActionMarkup = (person) => person.state === "present"
    ? `<button class="button" data-attendance-action="checkOut" data-registration-id="${person.registrationId}">Abmelden</button>
       <button class="button" data-attendance-action="absence" data-registration-id="${person.registrationId}">Abwesenheit</button>`
    : `<button class="button primary" data-attendance-action="checkIn" data-registration-id="${person.registrationId}">${person.state === "expected" ? "Einchecken" : "Wieder einchecken"}</button>
       ${person.state === "expected" ? `<button class="button" data-attendance-action="absence" data-registration-id="${person.registrationId}">Abwesenheit</button>` : ""}`;
  const lastAttendanceMarkup = (person) => person.lastRecordedAt
    ? `${eventLabels[person.lastEventType]} · ${dateTime(person.lastRecordedAt)}${person.lastReason ? `<br><span class="muted">${escapeHtml(person.lastReason)}</span>` : ""}`
    : "Noch kein Eintrag";
  const attendanceHistoryMarkup = (person) => person.events.length
    ? `<ol>${person.events.map((entry) => `<li>${eventLabels[entry.type]} · ${dateTime(entry.recordedAt)}${entry.reason ? ` — ${escapeHtml(entry.reason)}` : ""}</li>`).join("")}</ol>`
    : `<p class="muted">Noch keine Ereignisse.</p>`;
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "attendance")}
    <section class="camp-content camp-module-content">
      <section class="page-heading"><div><h2>Anwesenheit</h2>
        <p class="muted">Tägliche An- und Abmeldungen. Für Gruppeneinteilungen können nicht eingecheckte Kinder bei Bedarf über die entsprechende Option zugelassen werden.</p></div>
        <label class="field attendance-date-picker">Camptag
          <input id="attendance-date" type="date" min="${escapeHtml(camp.startsOn)}" max="${escapeHtml(camp.endsOn)}" value="${escapeHtml(day)}">
        </label>
      </section>
      <section class="camp-metrics" aria-label="Anwesenheitsübersicht">
        <article class="camp-metric"><span>Für diesen Tag angemeldet</span><strong>${result.summary.registeredCount}</strong></article>
        <article class="camp-metric"><span>Derzeit auf dem Platz</span><strong>${result.summary.presentCount}</strong></article>
        <article class="camp-metric"><span>Noch erwartet</span><strong>${result.summary.expectedCount}</strong></article>
        <article class="camp-metric"><span>Abwesenheit</span><strong>${result.summary.absentCount}</strong></article>
        <article class="camp-metric"><span>Abgemeldet</span><strong>${result.summary.checkedOutCount}</strong></article>
      </section>
      ${result.participants.length ? `<div class="table-wrap attendance-table-wrap"><table class="attendance-roster"><thead><tr>
        <th>Kind</th><th>Notfalltelefon</th><th>Status</th><th>Letzter Eintrag</th><th>Aktion</th><th>Verlauf</th>
      </tr></thead><tbody>
        ${result.participants.map((person) => `<tr>
          <td data-label="Kind"><strong>${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</strong></td>
          <td data-label="Notfalltelefon">${escapeHtml(person.emergencyPhone || "–")}</td>
          <td data-label="Status"><span class="attendance-state attendance-state-${person.state}">${stateLabels[person.state]}</span></td>
          <td data-label="Letzter Eintrag">${lastAttendanceMarkup(person)}</td>
          <td data-label="Aktion"><div class="actions">${attendanceActionMarkup(person)}</div></td>
          <td data-label="Verlauf"><button type="button" class="text-link attendance-history-toggle" data-registration-id="${person.registrationId}" aria-expanded="false">Verlauf (${person.events.length})</button></td>
        </tr>
        <tr class="attendance-history-row" data-registration-id="${person.registrationId}" hidden><td colspan="6">
          <div class="attendance-history-panel">
            ${attendanceHistoryMarkup(person)}
          </div>
        </td></tr>`).join("")}
      </tbody></table></div>
      <div class="attendance-person-cards" aria-label="Anwesenheit pro Kind">
        ${result.participants.map((person) => `<details class="attendance-person-card">
          <summary class="attendance-person-card-summary">
            <strong>${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</strong>
            <span class="attendance-state attendance-state-${person.state}">${stateLabels[person.state]}</span>
          </summary>
          <div class="attendance-person-card-details">
            <dl>
              <div><dt>Notfalltelefon</dt><dd>${escapeHtml(person.emergencyPhone || "–")}</dd></div>
              <div><dt>Letzter Eintrag</dt><dd>${lastAttendanceMarkup(person)}</dd></div>
            </dl>
            <div class="actions">${attendanceActionMarkup(person)}</div>
            <details class="attendance-person-history">
              <summary>Verlauf (${person.events.length})</summary>
              ${attendanceHistoryMarkup(person)}
            </details>
          </div>
        </details>`).join("")}
      </div>` : `<div class="panel empty">Für diesen Tag sind keine aktiven Teilnehmenden angemeldet.</div>`}
      <section class="toolbar"><h2>Trainer und Betreuer</h2></section>
      ${result.staff?.length ? `<div class="table-wrap attendance-table-wrap"><table class="attendance-roster"><thead><tr>
        <th>Name</th><th>Rolle</th><th>Status</th><th>Letzter Eintrag</th><th></th>
      </tr></thead><tbody>
        ${result.staff.map((person) => `<tr>
          <td data-label="Name"><strong>${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</strong></td>
          <td data-label="Rolle">${person.role === "coach" ? "Trainer/in" : "Betreuer/in"}</td>
          <td data-label="Status"><span class="attendance-state attendance-state-${person.state}">${stateLabels[person.state]}</span></td>
          <td data-label="Letzter Eintrag">${lastAttendanceMarkup(person)}</td>
          <td data-label=""><div class="actions"><button type="button" class="button danger remove-camp-staff" data-participant-id="${person.participantId}">Entfernen</button></div></td>
        </tr>`).join("")}
      </tbody></table></div>` : `<div class="panel empty">Noch keine Trainer oder Betreuer für dieses Camp hinzugefügt.</div>`}
    </section>`;
  wireCampAttendanceStaff(campId, day);
  wireCampMenu(campId, "attendance");
  document.querySelectorAll(".attendance-history-toggle").forEach((button) => button.addEventListener("click", () => {
    const historyRow = document.querySelector(`.attendance-history-row[data-registration-id="${button.dataset.registrationId}"]`);
    if (!historyRow) return;
    const isHidden = historyRow.hidden;
    historyRow.hidden = !isHidden;
    button.setAttribute("aria-expanded", String(isHidden));
  }));
  document.querySelector("#attendance-date").addEventListener("change", (event) => {
    if (event.currentTarget.value) renderCampAttendance(campId, event.currentTarget.value)
      .catch((error) => showNotice(error.message, true));
  });
  document.querySelectorAll("[data-attendance-action]").forEach((button) => button.addEventListener("click", async () => {
    const action = button.dataset.attendanceAction;
    const promptText = action === "absence"
      ? "Grund der Abwesenheit (z. B. Krankheit oder Arzttermin):"
      : action === "checkOut" ? "Optionaler Hinweis zur Abmeldung:" : "";
    const reason = promptText ? await promptDialog(promptText, "", {
      inputLabel: "Hinweis oder Grund",
      confirmLabel: "Speichern"
    }) : "";
    if (reason === null) return;
    try {
      await api(`/api/camps/${campId}/attendance/${encodeURIComponent(day)}/${button.dataset.registrationId}`, {
        method: "POST",
        body: JSON.stringify({ action, reason: reason.trim() })
      });
      showNotice(action === "checkIn" ? "Kind eingecheckt."
        : action === "checkOut" ? "Kind abgemeldet." : "Abwesenheit erfasst.");
      await renderCampAttendance(campId, day);
    } catch (error) { showNotice(error.message, true); }
  }));
}

// Trainer/Betreuer zum Camp hinzufügen und entfernen (Anwesenheitsansicht)
function wireCampAttendanceStaff(campId, day) {
  document.querySelectorAll(".remove-camp-staff").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Diese Person wirklich aus dem Camp-Team entfernen?")) return;
    try {
      await api(`/api/camps/${campId}/staff/${button.dataset.participantId}`, { method: "DELETE" });
      showNotice("Person aus dem Camp-Team entfernt.");
      await renderCampAttendance(campId, day);
    } catch (error) { showNotice(error.message, true); }
  }));
}

const financeEntryFormMarkup = (editing, today) => `
  <div class="grid">
    <label class="field">Typ
      <select name="type" required>
        <option value="income" ${editing?.type === "income" ? "selected" : ""}>Einnahme</option>
        <option value="expense" ${editing?.type === "expense" ? "selected" : ""}>Ausgabe</option>
      </select>
    </label>
    <label class="field">Betrag (€)
      <input name="amount" type="number" min="0" max="99999999.99" step="0.01" required
        value="${editing ? (editing.amountCents / 100).toFixed(2) : ""}">
    </label>
    <label class="field">Datum
      <input name="date" type="date" required value="${escapeHtml(editing?.date ?? today)}">
    </label>
    <label class="field">Kategorie
      <input name="category" type="text" maxlength="80" required placeholder="z. B. Verpflegung"
        value="${escapeHtml(editing?.category ?? "")}">
    </label>
    <label class="field">Beschreibung
      <input name="description" type="text" maxlength="240" required
        value="${escapeHtml(editing?.description ?? "")}">
    </label>
  </div>`;

function openFinanceEditDialog(campId, entry, today, onSaved) {
  openEditDialog({
    title: "Buchung bearbeiten",
    contentHtml: financeEntryFormMarkup(entry, today),
    submitLabel: "Änderungen speichern",
    onSubmit: async (form) => {
      const values = new FormData(form);
      await api(`/api/camps/${campId}/finances/${entry.id}`, {
        method: "PUT",
        body: JSON.stringify({
          type: values.get("type"),
          amount: Number(values.get("amount")),
          date: values.get("date"),
          category: values.get("category"),
          description: values.get("description")
        })
      });
      showNotice("Buchung aktualisiert.");
      await onSaved();
    }
  });
}

async function renderCampFinances(campId) {
  const camp = camps.find((item) => item.id === campId) ?? (await api(`/api/camps/${campId}`)).camp;
  const result = await api(`/api/camps/${campId}/finances`);
  const today = localDateValue();
  const savedFinanceSort = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem("teamcamp-finance-sort") ?? "");
      if (saved && typeof saved.column === "string" && ["date", "type", "category", "description", "amount"].includes(saved.column) && ["asc", "desc"].includes(saved.direction)) return saved;
    } catch { /* ignore */ }
    return { column: "date", direction: "desc" };
  })();
  let financeSort = savedFinanceSort;
  const persistFinanceSort = () => {
    try { localStorage.setItem("teamcamp-finance-sort", JSON.stringify(financeSort)); } catch { /* ignore */ }
  };
  const financeSortValue = (entry, column) => {
    switch (column) {
      case "date": return entry.date;
      case "type": return entry._isFee ? "Teilnahmebeitrag" : entry.type === "income" ? "Einnahme" : "Ausgabe";
      case "category": return entry.category;
      case "description": return entry.description;
      case "amount": return entry.amountCents;
      default: return entry.date;
    }
  };
  const savedPaymentSort = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem("teamcamp-payment-sort") ?? "");
      if (saved && typeof saved.column === "string" && ["name", "fee", "status", "paidAt"].includes(saved.column) && ["asc", "desc"].includes(saved.direction)) return saved;
    } catch { /* ignore */ }
    return { column: "name", direction: "asc" };
  })();
  let paymentSort = savedPaymentSort;
  const persistPaymentSort = () => {
    try { localStorage.setItem("teamcamp-payment-sort", JSON.stringify(paymentSort)); } catch { /* ignore */ }
  };
  const paymentSortValue = (row, column) => {
    switch (column) {
      case "name": return `${row.lastName}, ${row.firstName}`;
      case "fee": return row.feeCents;
      case "status": return row.paymentStatus === "paid" ? "1" : "0";
      case "paidAt": return row.paidAt ?? "";
      default: return `${row.lastName}, ${row.firstName}`;
    }
  };
  const paymentSortIndicator = (column) => paymentSort.column === column
    ? (paymentSort.direction === "asc" ? " ▲" : " ▼") : "";
  const paymentSortableHeader = (column, label) => `<th><button type="button" class="participant-sort payment-sort" data-column="${column}">${label}${paymentSortIndicator(column)}</button></th>`;
  const financeSortIndicator = (column) => financeSort.column === column
    ? (financeSort.direction === "asc" ? " ▲" : " ▼") : "";
  const financeSortableHeader = (column, label) => `<th><button type="button" class="participant-sort finance-sort" data-column="${column}">${label}${financeSortIndicator(column)}</button></th>`;
  const sortWithFinanceSort = (list) => [...list].sort((left, right) => {
    const factor = financeSort.direction === "asc" ? 1 : -1;
    const leftValue = financeSortValue(left, financeSort.column);
    const rightValue = financeSortValue(right, financeSort.column);
    if (typeof leftValue === "number" && typeof rightValue === "number") return (leftValue - rightValue) * factor;
    return String(leftValue).localeCompare(String(rightValue), "de") * factor;
  });
  const feeEntriesSorted = sortWithFinanceSort(result.paidFeeEntries ?? []);
  const manualEntriesSorted = sortWithFinanceSort(result.entries);
  const feeSummaryTotalCents = feeEntriesSorted.reduce((sum, entry) => sum + entry.amountCents, 0);
  const expenseEntries = manualEntriesSorted.filter((entry) => entry.type === "expense");
  const incomeEntries = manualEntriesSorted.filter((entry) => entry.type === "income");
  const expenseSumCents = expenseEntries.reduce((sum, entry) => sum + entry.amountCents, 0);
  const incomeSumCents = feeSummaryTotalCents + incomeEntries.reduce((sum, entry) => sum + entry.amountCents, 0);
  const balanceCents = incomeSumCents - expenseSumCents;
  const balanceNegative = balanceCents < 0;
  const balanceOnIncomeSide = balanceCents < 0;
  const feeGroupRow = `<tr class="finance-fee-group-row finance-entry-fee" data-fee-group-toggle="fees">
    <td colspan="4"><button type="button" class="finance-fee-group-toggle" aria-expanded="false">
      <span aria-hidden="true">▸</span> Teilnahmebeiträge (${feeEntriesSorted.length} Zahlung${feeEntriesSorted.length === 1 ? "" : "en"})</button></td>
    <td class="finance-guv-amount">+${money(feeSummaryTotalCents / 100)}</td>
    <td><span class="muted">Automatisch</span></td>
  </tr>`;
  const feeDetailRows = feeEntriesSorted.map((entry) => `<tr class="finance-entry-fee finance-fee-detail-row" data-fee-group="fees" hidden>
    <td>${date(entry.date)}</td><td>Teilnahmebeitrag</td>
    <td>${escapeHtml(entry.category)}</td><td>${escapeHtml(entry.description)}</td>
    <td>+${money(entry.amountCents / 100)}</td>
    <td><span class="muted">Automatisch</span></td>
  </tr>`).join("");
  const manualRows = manualEntriesSorted.map((entry) => `<tr class="${entry.type === "income" ? "finance-entry-income" : "finance-entry-expense"}">
    <td>${date(entry.date)}</td><td>${entry.type === "income" ? "Einnahme" : "Ausgabe"}</td>
    <td>${escapeHtml(entry.category)}</td><td>${escapeHtml(entry.description)}</td>
    <td>${entry.type === "income" ? "+" : "−"}${money(entry.amountCents / 100)}</td>
    <td><div class="actions"><button class="button edit-finance-entry" data-id="${entry.id}">Bearbeiten</button>
      <button class="button danger delete-finance-entry" data-id="${entry.id}">Löschen</button></div></td>
  </tr>`).join("");
  const paymentRows = [...(result.paymentRows ?? [])].sort((left, right) => {
    const factor = paymentSort.direction === "asc" ? 1 : -1;
    const leftValue = paymentSortValue(left, paymentSort.column);
    const rightValue = paymentSortValue(right, paymentSort.column);
    if (typeof leftValue === "number" && typeof rightValue === "number") return (leftValue - rightValue) * factor;
    return String(leftValue).localeCompare(String(rightValue), "de") * factor;
  });
  const paidCount = paymentRows.filter((row) => row.paymentStatus === "paid").length;
  const openCount = paymentRows.length - paidCount;
  const paidTotalCents = paymentRows.filter((row) => row.paymentStatus === "paid").reduce((sum, row) => sum + row.feeCents, 0);
  const openTotalCents = paymentRows.filter((row) => row.paymentStatus === "open").reduce((sum, row) => sum + row.feeCents, 0);
  const totalFeeCents = paidTotalCents + openTotalCents;
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "finances")}
    <section class="camp-content camp-module-content">
      <section class="page-heading"><div><h2>Finanzen</h2>
        <p class="muted">T-Konten-Saldo, alle Buchungen und der Zahlungsstatus aller Teilnehmenden auf einen Blick.</p></div>
        <div class="actions"><button class="button primary" type="button" id="finance-new-booking">+ Neue Buchung</button></div></section>
      <section class="finance-taccount" aria-label="T-Konto-Saldo">
        <div class="finance-taccount-side">
          <h3 class="finance-guv-title">Ausgaben</h3>
          <table class="finance-guv-table"><tbody>
            ${expenseEntries.length ? expenseEntries.map((entry) => `<tr>
              <td>${date(entry.date)} · ${escapeHtml(entry.description)}</td>
              <td class="finance-guv-amount">${money(entry.amountCents / 100)}</td></tr>`).join("")
              : `<tr><td class="muted">Keine manuellen Ausgaben</td><td class="finance-guv-amount">–</td></tr>`}
            <tr class="finance-guv-total"><td>Summe Ausgaben</td><td class="finance-guv-amount">${money(expenseSumCents / 100)}</td></tr>
            ${!balanceOnIncomeSide && balanceCents !== 0 ? `<tr class="finance-guv-balance">
              <td><strong>Saldo (Überschuss)</strong></td><td class="finance-guv-amount">${money(balanceCents / 100)}</td></tr>` : ""}
          </tbody></table>
        </div>
        <div class="finance-taccount-divider" aria-hidden="true"></div>
        <div class="finance-taccount-side">
          <h3 class="finance-guv-title">Einnahmen</h3>
          <table class="finance-guv-table"><tbody>
            <tr><td>Teilnahmebeiträge (${feeEntriesSorted.length} Zahlung${feeEntriesSorted.length === 1 ? "" : "en"})</td>
              <td class="finance-guv-amount">${money(feeSummaryTotalCents / 100)}</td></tr>
            ${incomeEntries.map((entry) => `<tr>
              <td>${date(entry.date)} · ${escapeHtml(entry.description)}</td>
              <td class="finance-guv-amount">${money(entry.amountCents / 100)}</td></tr>`).join("")}
            <tr class="finance-guv-total"><td>Summe Einnahmen</td><td class="finance-guv-amount">${money(incomeSumCents / 100)}</td></tr>
            ${balanceOnIncomeSide && balanceCents !== 0 ? `<tr class="finance-guv-balance negative">
              <td><strong>Saldo (Fehlbetrag)</strong></td><td class="finance-guv-amount">−${money(Math.abs(balanceCents) / 100)}</td></tr>` : ""}
          </tbody></table>
        </div>
      </section>
      <div class="finance-guv-note">${balanceCents === 0
        ? "Das Camp ist ausgeglichen."
        : balanceNegative ? "Ausgaben übersteigen die Einnahmen – Fehlbetrag ausgewiesen auf der Einnahmenseite."
          : "Überschuss – ausgewiesen auf der Ausgabenseite."}</div>
      <div class="finance-metric-group" aria-label="Zahlungsstatus">
        <article class="card"><div class="muted">Bezahlt</div><div class="metric">${money(paidTotalCents / 100)}</div>
          <div class="muted">${paidCount} von ${paymentRows.length} Teilnehmenden</div></article>
        <article class="card finance-outstanding-card"><div class="muted">Offen</div><div class="metric">${money(openTotalCents / 100)}</div>
          <div class="muted">${openCount} offene Beiträge</div></article>
        <article class="card"><div class="muted">Gesamtebeiträge</div><div class="metric">${money(totalFeeCents / 100)}</div>
          <div class="muted">Teilnahmebeiträge aller Angemeldeten</div></article>
      </div>
      <details id="finance-form-details" class="panel form-card">
        <summary class="button" style="cursor:pointer;list-style:none">+ Neue Buchung</summary>
        <form id="finance-form">
          <h3>Buchung erfassen</h3>
          <p class="muted">Teilnahmegebühren werden automatisch aus den Zahlungen berechnet und hier nicht manuell eingetragen.</p>
          ${financeEntryFormMarkup(null, today)}
          <div class="actions">
            <button class="button primary" type="submit">Buchung speichern</button>
          </div>
        </form>
      </details>
      <section class="toolbar"><h3>Buchungen</h3>
        <span class="muted">${manualEntriesSorted.length + feeEntriesSorted.length} Einträge</span></section>
      ${manualEntriesSorted.length || feeEntriesSorted.length ? `<div class="table-wrap"><table class="finance-bookings-table"><thead><tr>
        ${financeSortableHeader("date", "Datum")}
        ${financeSortableHeader("type", "Typ")}
        ${financeSortableHeader("category", "Kategorie")}
        ${financeSortableHeader("description", "Beschreibung")}
        ${financeSortableHeader("amount", "Betrag")}
        <th>Aktionen</th></tr></thead><tbody>
        ${feeEntriesSorted.length ? feeGroupRow + feeDetailRows : ""}
        ${manualRows}</tbody></table></div>` : `<div class="panel empty">Noch keine Buchungen für dieses Camp.</div>`}
      <section class="toolbar"><h3>Zahlungen der Teilnehmenden</h3>
        <span class="muted">${paymentRows.length} Teilnehmende · ${paidCount} bezahlt · ${openCount} offen</span></section>
      ${paymentRows.length ? `<div class="table-wrap"><table class="finance-payment-table"><thead><tr>
        ${paymentSortableHeader("name", "Name")}
        ${paymentSortableHeader("fee", "Beitrag")}
        ${paymentSortableHeader("status", "Status")}
        ${paymentSortableHeader("paidAt", "Bezahlt am")}
        <th>Aktionen</th></tr></thead><tbody>
        ${paymentRows.map((row) => `<tr class="${row.paymentStatus === "paid" ? "finance-entry-income" : ""}">
          <td><strong>${escapeHtml(row.lastName)}, ${escapeHtml(row.firstName)}</strong></td>
          <td>${money(row.feeCents / 100)}</td>
          <td>${row.paymentStatus === "paid"
            ? `<span class="pill">Bezahlt</span>`
            : `<span class="pill waitlist-pill">Offen</span>`}</td>
          <td>${row.paymentStatus === "paid" && row.paidAt ? dateTime(row.paidAt) : "–"}</td>
          <td><div class="actions">
            ${row.paymentStatus === "open"
              ? `<button class="button primary mark-paid" data-id="${row.id}">Als bezahlt markieren</button>
                 <button class="button payment-reminder" data-id="${row.id}">E-Mail-Erinnerung</button>`
              : `<button class="button danger revoke-payment" data-id="${row.id}">Bezahlung stornieren</button>`}
          </div></td>
        </tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Keine aktiven Anmeldungen für dieses Camp.</div>`}
    </section>`;
  wireCampMenu(campId, "finances");
  document.querySelector(".finance-fee-group-toggle")?.addEventListener("click", (event) => {
    const button = event.currentTarget;
    const expanded = button.getAttribute("aria-expanded") === "true";
    button.setAttribute("aria-expanded", String(!expanded));
    button.querySelector("span").textContent = expanded ? "▸" : "▾";
    document.querySelectorAll(".finance-fee-detail-row").forEach((row) => { row.hidden = expanded; });
  });
  document.querySelectorAll(".finance-sort").forEach((button) => button.addEventListener("click", () => {
    const column = button.dataset.column;
    if (financeSort.column === column) {
      financeSort = { column, direction: financeSort.direction === "asc" ? "desc" : "asc" };
    } else {
      financeSort = { column, direction: "asc" };
    }
    persistFinanceSort();
    renderCampFinances(campId);
  }));
  document.querySelector("#finance-new-booking")?.addEventListener("click", () => {
    const details = document.querySelector("#finance-form-details");
    if (details) details.open = true;
    details?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.querySelectorAll(".payment-sort").forEach((button) => button.addEventListener("click", () => {
    const column = button.dataset.column;
    if (paymentSort.column === column) {
      paymentSort = { column, direction: paymentSort.direction === "asc" ? "desc" : "asc" };
    } else {
      paymentSort = { column, direction: "asc" };
    }
    persistPaymentSort();
    renderCampFinances(campId);
  }));
  document.querySelectorAll(".mark-paid").forEach((button) => button.addEventListener("click", async () => {
    try {
      await api(`/api/registrations/${button.dataset.id}/payment`, {
        method: "PATCH", body: JSON.stringify({ paid: true })
      });
      showNotice("Zahlung als bezahlt gespeichert.");
      await renderCampFinances(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".revoke-payment").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Diese Bezahlung wirklich stornieren? Der Beitrag wird wieder als offen geführt.")) return;
    try {
      await api(`/api/registrations/${button.dataset.id}/payment`, {
        method: "PATCH", body: JSON.stringify({ paid: false })
      });
      showNotice("Bezahlung storniert.");
      await renderCampFinances(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".payment-reminder").forEach((button) => button.addEventListener("click", async () => {
    const note = await promptDialog(
      "Optionale persönliche Nachricht für die Erinnerung:",
      "",
      { inputLabel: "Nachricht (optional)", confirmLabel: "Erinnerung senden" }
    );
    if (note === null) return;
    try {
      await api(`/api/registrations/${button.dataset.id}/payment-reminder`, {
        method: "POST", body: JSON.stringify({ note: note.trim() })
      });
      showNotice("E-Mail-Erinnerung in die Warteschlange gestellt.");
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelector("#finance-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const payload = {
      type: form.get("type"),
      amount: Number(form.get("amount")),
      date: form.get("date"),
      category: form.get("category"),
      description: form.get("description")
    };
    try {
      await api(`/api/camps/${campId}/finances`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      showNotice("Buchung gespeichert.");
      await renderCampFinances(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".edit-finance-entry").forEach((button) => button.addEventListener("click", () => {
    const entry = result.entries.find((item) => item.id === button.dataset.id);
    if (entry) openFinanceEditDialog(campId, entry, today, () => renderCampFinances(campId));
  }));
  document.querySelectorAll(".delete-finance-entry").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Diese manuelle Buchung wirklich löschen?")) return;
    try {
      await api(`/api/camps/${campId}/finances/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Buchung gelöscht.");
      await renderCampFinances(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
}

async function renderCampBadges(campId) {
  let camp = camps.find((item) => item.id === campId);
  if (!camp) camp = (await api(`/api/camps/${campId}`)).camp;
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  const { events } = await api(`/api/camps/${campId}/badge-events`);
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "badges")}
    <section class="camp-content camp-module-content">
      <section class="page-heading"><div><h2>Abzeichen / Prüfungs-Events</h2>
        <p class="muted">Prüfungen können vor, während oder nach dem Camp stattfinden. Voraussetzung ist eine aktive Camp-Anmeldung; ein Anwesenheits-Check-in ist nicht erforderlich.</p></div>
        <a class="button" href="/api/camps/${campId}/badge-results/export.csv">Ergebnisse als CSV exportieren</a></section>
      <details id="badge-event-details" class="panel"><summary class="button" style="cursor:pointer;list-style:none">+ Prüfungsevent anlegen</summary>
      <form id="badge-event-create" style="margin-top:.8rem"><h3>Prüfungsevent anlegen</h3><div class="form-grid">
        <div class="field"><label for="badge-event-name">Name</label><input id="badge-event-name" name="name" maxlength="120" required placeholder="z. B. DFB-Fußballabzeichen"></div>
        <div class="field"><label for="badge-event-date">Prüfungsdatum</label><input id="badge-event-date" name="eventDate" type="date" value="${escapeHtml(campDayOrStart(camp))}" required></div>
        <div class="field"><label for="badge-event-type">Eventtyp</label><select id="badge-event-type" name="type">
          <option value="dfb">DFB-Abzeichen (5 Stationen, je 0–60 Punkte)</option>
          <option value="neutral">Neutrales Event (1–10 eigene Stationen)</option>
        </select></div>
      </div><div id="badge-neutral-stations" hidden>${badgeStationEditorMarkup([{ name: "Station 1", maxScore: 10 }])}</div>
      <div class="form-actions"><button class="button primary" type="submit">Event anlegen</button></div></form></details>
      <section class="toolbar"><h2>Prüfungsevents</h2></section>
      ${events.length ? events.map((event) => `<article class="panel badge-event" data-event-id="${event.id}">
        <div class="toolbar"><div><h3>${escapeHtml(event.name)}</h3><p class="muted">${date(event.eventDate)} · ${event.type === "dfb" ? "DFB-Abzeichen" : "Neutrales Event"} · ${event.results.length} Ergebnisse erfasst</p></div></div>
        ${event.results.length ? `<div class="table-wrap"><table><thead><tr><th>Teilnehmer/in</th>${event.stations.map((station) => `<th>${escapeHtml(station.name)}</th>`).join("")}<th>Gesamt</th><th>Stufe</th><th>Aktionen</th></tr></thead><tbody>
          ${event.results.map((result) => `<tr><td>${escapeHtml(result.lastName)}, ${escapeHtml(result.firstName)}</td>
            ${event.stations.map((station, index) => `<td>${result.scores[index] ?? 0}/${station.maxScore}</td>`).join("")}
            <td>${result.totalScore}</td><td>${escapeHtml(result.level)}</td>
            <td><div class="actions"><button class="button edit-camp-badge-result" data-event-id="${event.id}" data-result-id="${result.id}">Bearbeiten</button>
              <button class="button danger delete-camp-badge-result" data-event-id="${event.id}" data-result-id="${result.id}">Löschen</button></div></td>
          </tr>`).join("")}</tbody></table></div>` : `<p class="empty compact-empty">Für dieses Event sind noch keine Ergebnisse erfasst.</p>`}
        ${event.candidates.length ? `<form class="badge-event-result-create panel" data-event-id="${event.id}">
          <h4>Ergebnis hinzufügen</h4><div class="form-grid">
            <div class="field"><label for="badge-participant-${event.id}">Teilnehmer/in</label><select id="badge-participant-${event.id}" name="participantId" required>
              <option value="">Bitte auswählen</option>${event.candidates.map((person) => `<option value="${person.participantId}">${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</option>`).join("")}
            </select></div>
            ${event.stations.map((station, index) => `<div class="field"><label for="badge-${event.id}-${index}">${escapeHtml(station.name)} (0–${station.maxScore})</label><input id="badge-${event.id}-${index}" name="score-${index}" type="number" min="0" max="${station.maxScore}" step="1" value="0" required></div>`).join("")}
          </div><div class="form-actions"><button class="button primary" type="submit">Ergebnis speichern</button></div>
        </form>` : `<p class="muted">${event.results.length
          ? "Alle aktiv angemeldeten Teilnehmenden haben ein Ergebnis."
          : "Keine aktive Camp-Anmeldung zur Ergebniseingabe vorhanden."}</p>`}
      </article>`).join("") : `<div class="panel empty">Noch keine Prüfungsevents für dieses Camp angelegt.</div>`}
      <div id="camp-badge-result-editor"></div>
    </section>`;
  wireCampMenu(campId, "badges");
  const eventType = document.querySelector("#badge-event-type");
  const stationEditor = document.querySelector("#badge-neutral-stations");
  eventType.addEventListener("change", () => { stationEditor.hidden = eventType.value !== "neutral"; });
  stationEditor.addEventListener("click", (event) => {
    if (!event.target.closest(".add-badge-station") && !event.target.closest(".remove-badge-station")) return;
    const rows = [...stationEditor.querySelectorAll(".badge-station-row")];
    const stations = rows.map((row) => ({
      name: row.querySelector('[name="stationName"]').value,
      maxScore: Number(row.querySelector('[name="stationMax"]').value)
    }));
    if (event.target.closest(".remove-badge-station")) {
      if (rows.length <= 1) return;
      stations.splice(Number(event.target.closest(".remove-badge-station").dataset.index), 1);
    } else if (stations.length < 10) {
      stations.push({ name: `Station ${stations.length + 1}`, maxScore: 10 });
    }
    stationEditor.innerHTML = badgeStationEditorMarkup(stations);
  });
  document.querySelector("#badge-event-create").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api(`/api/camps/${campId}/badge-events`, {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          eventDate: form.get("eventDate"),
          type: form.get("type"),
          ...(form.get("type") === "neutral" ? {
            stations: form.getAll("stationName").map((name, index) => ({
              name: name.toString().trim(),
              maxScore: Number(form.getAll("stationMax")[index])
            }))
          } : {})
        })
      });
      showNotice("Prüfungsevent angelegt.");
      await renderCampBadges(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".badge-event-result-create").forEach((form) => form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    const eventRecord = events.find((item) => item.id === form.dataset.eventId);
    const body = {
      participantId: values.get("participantId"),
      scores: eventRecord.stations.map((_, index) => Number(values.get(`score-${index}`)))
    };
    try {
      const saved = await api(`/api/camps/${campId}/badge-events/${form.dataset.eventId}/results`, {
        method: "POST", body: JSON.stringify(body)
      });
      showNotice(`Ergebnis gespeichert: ${saved.totalScore} Punkte, ${saved.level}.`);
      await renderCampBadges(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".edit-camp-badge-result").forEach((button) => button.addEventListener("click", () => {
    const eventRecord = events.find((item) => item.id === button.dataset.eventId);
    const result = eventRecord?.results.find((item) => item.id === button.dataset.resultId);
    if (eventRecord && result) renderCampBadgeResultEditor(campId, eventRecord, result);
  }));
  document.querySelectorAll(".delete-camp-badge-result").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Dieses Prüfungsergebnis wirklich löschen?")) return;
    try {
      await api(`/api/camps/${campId}/badge-events/${button.dataset.eventId}/results/${button.dataset.resultId}`, { method: "DELETE" });
      showNotice("Prüfungsergebnis gelöscht.");
      await renderCampBadges(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
}

function badgeScoreFields() {
  return [["dribbling", "Dribbeln"], ["shortPass", "Kurzpass"], ["heading", "Kopfball"],
    ["crossing", "Flanke"], ["penalty", "Elfmeter"]];
}

function badgeStationEditorMarkup(stations) {
  return `<h4>Prüfungsstationen</h4><div class="form-grid badge-station-list">
    ${stations.map((station, index) => `<div class="badge-station-row form-grid">
      <div class="field"><label for="badge-station-name-${index}">Stationsname</label>
        <input id="badge-station-name-${index}" name="stationName" maxlength="80" required value="${escapeHtml(station.name)}"></div>
      <div class="field"><label for="badge-station-max-${index}">Maximalpunkte</label>
        <input id="badge-station-max-${index}" name="stationMax" type="number" min="1" max="10000" step="1" required value="${station.maxScore}"></div>
      ${stations.length > 1 ? `<button class="button remove-badge-station" type="button" data-index="${index}">Station entfernen</button>` : ""}
    </div>`).join("")}</div>
    <button class="button add-badge-station" type="button" ${stations.length >= 10 ? "disabled" : ""}>Station hinzufügen (${stations.length}/10)</button>`;
}

function renderCampBadgeResultEditor(campId, eventRecord, result) {
  const editor = document.querySelector("#camp-badge-result-editor");
  editor.innerHTML = `<section class="panel form-card"><h3>Ergebnis von ${escapeHtml(result.lastName)}, ${escapeHtml(result.firstName)} bearbeiten</h3>
    <form id="camp-badge-result-edit"><div class="form-grid">
      ${eventRecord.stations.map((station, index) => `<div class="field"><label for="camp-badge-${index}">${escapeHtml(station.name)} (0–${station.maxScore})</label>
        <input id="camp-badge-${index}" name="score-${index}" type="number" min="0" max="${station.maxScore}" step="1" value="${result.scores[index] ?? 0}" required></div>`).join("")}
    </div><div class="form-actions"><button type="button" class="button" id="cancel-camp-badge-edit">Abbrechen</button>
      <button class="button primary" type="submit">Änderungen speichern</button></div></form></section>`;
  editor.querySelector("#cancel-camp-badge-edit").addEventListener("click", () => { editor.innerHTML = ""; });
  editor.querySelector("#camp-badge-result-edit").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const body = { scores: eventRecord.stations.map((_, index) => Number(values.get(`score-${index}`))) };
    try {
      const saved = await api(`/api/camps/${campId}/badge-events/${eventRecord.id}/results/${result.id}`, {
        method: "PUT", body: JSON.stringify(body)
      });
      showNotice(`Ergebnis aktualisiert: ${saved.totalScore} Punkte, ${saved.level}.`);
      await renderCampBadges(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  editor.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function renderTrainingResources(campId, editingId = null) {
  let camp = camps.find((item) => item.id === campId);
  if (!camp) camp = (await api(`/api/camps/${campId}`)).camp;
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  const { resources, coaches } = await api(`/api/camps/${campId}/training-resources`);
  const editing = resources.find((resource) => resource.id === editingId) ?? null;
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "training")}
    <section class="camp-content camp-module-content">
      <section class="page-heading"><div><h2>Trainingsbibliothek</h2>
        <p class="muted">Campbezogene Trainingsunterlagen als PDF verwalten und Trainern zuweisen.</p></div></section>
      <details id="training-form-details" class="panel" ${editing ? "open" : ""}>
        <summary class="button" style="cursor:pointer;list-style:none">${editing ? "Trainingsunterlage bearbeiten" : "+ PDF hochladen"}</summary>
      <form id="training-resource-form" style="margin-top:.8rem">
        <h3>${editing ? "Trainingsunterlage bearbeiten" : "PDF hochladen"}</h3>
        <div class="form-grid">
          <div class="field"><label for="training-title">Titel</label><input id="training-title" name="title" maxlength="120" required value="${escapeHtml(editing?.title ?? "")}"></div>
          <div class="field"><label for="training-category">Kategorie</label><select id="training-category" name="category" required>
            ${["Allgemein", "Aufwärmen", "Technik", "Taktik", "Kondition", "Spielformen"].map((category) =>
    `<option value="${category}" ${editing?.category === category ? "selected" : ""}>${category}</option>`).join("")}
          </select></div>
          <div class="field full"><label for="training-description">Beschreibung</label><textarea id="training-description" name="description" maxlength="4000">${escapeHtml(editing?.description ?? "")}</textarea></div>
          ${editing ? "" : `<div class="field full"><label for="training-document">PDF-Datei (max. 20 MB)</label><input id="training-document" name="document" type="file" accept="application/pdf,.pdf" required></div>`}
          ${coaches.length ? `<fieldset class="field full"><legend>Trainer/innen</legend><div class="coach-checklist">
            ${coaches.map((coach) => `<label class="check-field"><input type="checkbox" name="coachIds" value="${coach.id}" ${editing?.coaches.some((item) => item.id === coach.id) ? "checked" : ""}>
              ${escapeHtml(coach.lastName)}, ${escapeHtml(coach.firstName)}</label>`).join("")}
          </div></fieldset>` : `<p class="muted field full">Noch keine Personen als Trainer/innen markiert.</p>`}
        </div>
        <div class="form-actions">${editing ? `<button type="button" class="button" id="cancel-training-edit">Abbrechen</button>` : ""}
          <button class="button primary" type="submit">${editing ? "Änderungen speichern" : "PDF hochladen"}</button></div>
      </form></details>
      <section class="toolbar"><h2>Gespeicherte Unterlagen</h2></section>
      ${resources.length ? `<div class="grid training-resource-list">${resources.map((resource) => `<article class="panel training-resource">
        <div class="toolbar"><div><span class="pill">${escapeHtml(resource.category)}</span><h3>${escapeHtml(resource.title)}</h3></div></div>
        <p class="muted">${escapeHtml(resource.description || "Keine Beschreibung.")}</p>
        <p class="muted">${escapeHtml(resource.originalName)} · ${(resource.sizeBytes / 1024 / 1024).toFixed(1)} MB · hochgeladen ${dateTime(resource.uploadedAt)}</p>
        <p><strong>Trainer/innen:</strong> ${resource.coaches.length
    ? resource.coaches.map((coach) => escapeHtml(`${coach.lastName}, ${coach.firstName}`)).join(", ") : "Keine zugewiesen"}</p>
        <div class="actions"><a class="button" href="${resource.previewUrl}" target="_blank" rel="noopener noreferrer">Vorschau öffnen</a>
          <a class="button" href="${resource.downloadUrl}">Herunterladen</a>
          <button class="button edit-training-resource" type="button" data-id="${resource.id}">Bearbeiten</button>
          <button class="button danger delete-training-resource" type="button" data-id="${resource.id}">Löschen</button></div>
      </article>`).join("")}</div>` : `<div class="panel empty">Für dieses Camp gibt es noch keine Trainingsunterlagen.</div>`}
    </section>`;
  wireCampMenu(campId, "training");
  document.querySelector("#cancel-training-edit")?.addEventListener("click", () => renderTrainingResources(campId));
  document.querySelector("#training-resource-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const selectedCoachIds = [...form.querySelectorAll('input[name="coachIds"]:checked')].map((input) => input.value);
    const metadata = {
      title: values.get("title").toString(),
      description: values.get("description").toString(),
      category: values.get("category").toString(),
      coachIds: selectedCoachIds
    };
    try {
      if (editing) {
        await api(`/api/camps/${campId}/training-resources/${editing.id}`, {
          method: "PUT",
          body: JSON.stringify(metadata)
        });
        showNotice("Trainingsunterlage aktualisiert.");
      } else {
        const file = values.get("document");
        if (!(file instanceof File) || !file.size) {
          showNotice("Bitte eine PDF-Datei auswählen.", true);
          return;
        }
        const upload = new FormData();
        upload.append("document", file);
        upload.append("title", metadata.title);
        upload.append("description", metadata.description);
        upload.append("category", metadata.category);
        for (const coachId of selectedCoachIds) upload.append("coachIds", coachId);
        await api(`/api/camps/${campId}/training-resources`, { method: "POST", body: upload });
        showNotice("Trainingsunterlage gespeichert.");
      }
      await renderTrainingResources(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".edit-training-resource").forEach((button) => button.addEventListener("click", () => {
    renderTrainingResources(campId, button.dataset.id);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }));
  document.querySelectorAll(".delete-training-resource").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Diese Trainingsunterlage und die lokal gespeicherte PDF-Datei löschen?")) return;
    try {
      await api(`/api/camps/${campId}/training-resources/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Trainingsunterlage gelöscht.");
      await renderTrainingResources(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
}

async function renderCampGallery(campId) {
  let camp = camps.find((item) => item.id === campId);
  if (!camp) camp = (await api(`/api/camps/${campId}`)).camp;
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  const gallery = await api(`/api/camps/${campId}/gallery`);
  const absoluteUploadUrl = gallery.uploadUrl ? new URL(gallery.uploadUrl, window.location.origin).toString() : null;
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "gallery")}
    <section class="camp-content camp-module-content">
      <section class="page-heading"><div><h2>Camp-Galerie</h2>
        <p class="muted">Verwalte Bilder, veröffentliche freigegebene Motive und teile den Upload per QR-Code.</p></div>
        ${gallery.publicGalleryUrl ? `<a class="button" href="${gallery.publicGalleryUrl}" target="_blank" rel="noopener noreferrer">Öffentliche Galerie ansehen</a>` : ""}
      </section>
      <form class="panel gallery-publishing-settings" id="gallery-publishing-settings">
        <h3>Galerie-Freigaben</h3>
        <label class="check-field"><input id="gallery-published" type="checkbox" ${gallery.settings.isPublic ? "checked" : ""}>
          Galerie veröffentlichen</label>
        <p class="muted">Nur freigegebene Bilder sind dann über die öffentliche Galerie erreichbar.</p>
        <div id="gallery-homepage-setting" ${gallery.settings.isPublic ? "" : "hidden"}>
          <label class="check-field"><input id="gallery-show-homepage" type="checkbox"
            ${gallery.settings.showOnHomepage ? "checked" : ""} ${gallery.settings.isPublic ? "" : "disabled"}>
            Galerie im Camp-Kasten auf der Startseite anzeigen</label>
        </div>
        <div id="gallery-access-setting" ${gallery.settings.isPublic ? "" : "hidden"}>
          <label class="check-field"><input id="gallery-access-enabled" type="checkbox"
            ${gallery.settings.accessEnabled ? "checked" : ""}>
            Passwortschutz für öffentliche Galerie aktivieren</label>
          <div class="field" id="gallery-access-code-field" ${gallery.settings.accessEnabled ? "" : "hidden"}>
            <label for="gallery-access-code">Zugangscode / PIN</label>
            <input id="gallery-access-code" name="accessCode" maxlength="20" placeholder="z. B. 2026" autocomplete="off">
            <p class="muted">Einfache Codes wie eine 4-stellige PIN sind erlaubt. Gäste geben den Code einmalig ein; der Zugang bleibt für die Browser-Sitzung freigeschaltet.</p>
          </div>
        </div>
        <label class="check-field gallery-upload-toggle"><input id="gallery-upload-enabled" type="checkbox" ${gallery.settings.uploadEnabled ? "checked" : ""}>
          Gehashten Gast-Upload-Link und QR-Code aktivieren</label>
        <p class="muted">Gäste können damit Bilder hochladen. Diese erscheinen erst nach deiner Freigabe in der Galerie.</p>
        <div class="form-actions"><button class="button primary" type="submit">Freigaben speichern</button></div>
      </form>
      ${gallery.settings.uploadEnabled ? `<section class="grid gallery-share">
        <article class="panel"><h3>Gast-Upload-Link</h3>
          <p class="muted">Der geheime Link erlaubt ausschließlich Bild-Uploads für dieses Camp.</p>
          <label for="gallery-upload-url">Upload-Adresse</label><input id="gallery-upload-url" readonly value="${escapeHtml(absoluteUploadUrl)}">
          <div class="actions gallery-share-actions"><button class="button" type="button" id="copy-gallery-upload-url">Link kopieren</button>
            <button class="button danger" type="button" id="rotate-gallery-upload-token">Upload-Link erneuern</button></div>
        </article>
        <article class="panel gallery-qr-panel"><h3>QR-Code</h3>
          <img class="gallery-qr" src="/api/camps/${campId}/gallery/upload-qr.svg" alt="QR-Code für Gast-Uploads in der Camp-Galerie">
          <p class="muted">QR-Code scannen, Bild auswählen und hochladen.</p>
        </article>
      </section>` : ""}
      ${!gallery.camp.isPublic ? `<p class="panel muted">Dieses Camp ist nicht öffentlich freigegeben. Veröffentlichte Bilder werden erst sichtbar, wenn das Camp öffentlich geschaltet ist.</p>` : ""}
      <form id="camp-gallery-upload" class="panel"><h3>Bild direkt hinzufügen</h3><p class="muted">JPEG, PNG oder GIF; maximal 8 MB. Bilder sind nach dem Upload standardmäßig nicht öffentlich.</p>
        <div class="form-grid"><div class="field"><label for="camp-gallery-title">Bildtitel</label><input id="camp-gallery-title" name="title" maxlength="120" required></div>
          <div class="field"><label for="camp-gallery-file">Bilddatei</label><input id="camp-gallery-file" name="image" type="file" accept="image/jpeg,image/png,image/gif" required></div></div>
        <div class="form-actions"><button class="button primary" type="submit">Bild hochladen</button></div>
      </form>
      <section class="toolbar"><div><h2>Bilder</h2><p class="muted">Öffentlich: ${gallery.images.filter((image) => image.isPublic).length} von ${gallery.images.length}</p></div></section>
      ${gallery.images.length ? `<div class="grid gallery-admin-list">${gallery.images.map((image) => `<article class="panel gallery-admin-card" data-image-id="${image.id}">
        <button type="button" class="gallery-image-preview" data-src="${image.imageUrl}" data-title="${escapeHtml(image.title)}">
          <img src="${image.imageUrl}" alt="${escapeHtml(image.title)}" loading="lazy">
        </button>
        <form class="gallery-image-edit" data-id="${image.id}">
          <div class="field"><label for="gallery-title-${image.id}">Titel</label><input id="gallery-title-${image.id}" name="title" maxlength="120" required value="${escapeHtml(image.title)}"></div>
          <label class="check-field"><input type="checkbox" name="isPublic" ${image.isPublic ? "checked" : ""}> Öffentlich anzeigen</label>
          <p class="muted">${escapeHtml(image.originalName)} · ${(image.sizeBytes / 1024 / 1024).toFixed(1)} MB · ${dateTime(image.uploadedAt)}
            · ${image.isPublic ? "Freigegeben" : "Wartet auf Freigabe"}</p>
          <div class="actions"><button class="button primary" type="submit">Speichern</button>
            <button class="button danger delete-gallery-image" type="button" data-id="${image.id}">Löschen</button></div>
        </form>
      </article>`).join("")}</div>` : `<div class="panel empty">Noch keine Bilder in der Camp-Galerie.</div>`}
      <dialog id="gallery-lightbox" class="gallery-lightbox"><form method="dialog"><button class="button" aria-label="Vorschau schließen">Schließen</button></form>
        <img alt=""><p></p></dialog>
    </section>`;
  wireCampMenu(campId, "gallery");
  const galleryPublished = document.querySelector("#gallery-published");
  const homepageSetting = document.querySelector("#gallery-homepage-setting");
  const homepageCheckbox = document.querySelector("#gallery-show-homepage");
  const accessSetting = document.querySelector("#gallery-access-setting");
  const accessEnabled = document.querySelector("#gallery-access-enabled");
  const accessCodeField = document.querySelector("#gallery-access-code-field");
  const accessCodeInput = document.querySelector("#gallery-access-code");
  galleryPublished.addEventListener("change", () => {
    homepageSetting.hidden = !galleryPublished.checked;
    homepageCheckbox.disabled = !galleryPublished.checked;
    if (!galleryPublished.checked) homepageCheckbox.checked = false;
    accessSetting.hidden = !galleryPublished.checked;
    accessEnabled.disabled = !galleryPublished.checked;
    accessCodeField.hidden = !accessEnabled.checked;
    if (!galleryPublished.checked) accessEnabled.checked = false;
    if (!accessEnabled.checked) accessCodeInput.value = "";
  });
  accessEnabled.addEventListener("change", () => {
    accessCodeField.hidden = !accessEnabled.checked;
    if (!accessEnabled.checked) accessCodeInput.value = "";
  });
  document.querySelector("#gallery-publishing-settings").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api(`/api/camps/${campId}/gallery/settings`, {
        method: "PUT",
        body: JSON.stringify({
          isPublic: galleryPublished.checked,
          showOnHomepage: galleryPublished.checked && homepageCheckbox.checked,
          uploadEnabled: document.querySelector("#gallery-upload-enabled").checked,
          accessEnabled: galleryPublished.checked && accessEnabled.checked,
          accessCode: galleryPublished.checked && accessEnabled.checked ? accessCodeInput.value.trim() : ""
        })
      });
      showNotice("Galerie-Freigaben gespeichert.");
      await renderCampGallery(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#copy-gallery-upload-url")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(absoluteUploadUrl);
      showNotice("Upload-Link kopiert.");
    } catch (error) { showNotice("Der Link konnte nicht in die Zwischenablage kopiert werden.", true); }
  });
  document.querySelector("#rotate-gallery-upload-token")?.addEventListener("click", async () => {
    if (!await confirmDialog("Den bisherigen Upload-Link sofort ungültig machen und einen neuen QR-Code erstellen?")) return;
    try {
      await api(`/api/camps/${campId}/gallery/upload-link/rotate`, { method: "POST", body: "{}" });
      showNotice("Upload-Link erneuert. Der bisherige QR-Code ist ungültig.");
      await renderCampGallery(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#camp-gallery-upload").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const image = values.get("image");
    if (!(image instanceof File) || !image.size) {
      showNotice("Bitte eine Bilddatei auswählen.", true);
      return;
    }
    const upload = new FormData();
    upload.append("image", image);
    upload.append("title", values.get("title").toString());
    try {
      await api(`/api/camps/${campId}/gallery`, { method: "POST", body: upload });
      showNotice("Bild hochgeladen. Es ist zunächst nicht öffentlich.");
      await renderCampGallery(campId);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".gallery-image-edit").forEach((form) => form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    try {
      await api(`/api/camps/${campId}/gallery/${form.dataset.id}`, {
        method: "PUT",
        body: JSON.stringify({
          title: values.get("title"),
          isPublic: values.get("isPublic") === "on"
        })
      });
      showNotice("Galeriebild aktualisiert.");
      await renderCampGallery(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".delete-gallery-image").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Dieses Bild und die lokal gespeicherte Datei wirklich löschen?")) return;
    try {
      await api(`/api/camps/${campId}/gallery/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Galeriebild gelöscht.");
      await renderCampGallery(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
  const lightbox = document.querySelector("#gallery-lightbox");
  document.querySelectorAll(".gallery-image-preview").forEach((button) => button.addEventListener("click", () => {
    lightbox.querySelector("img").src = button.dataset.src;
    lightbox.querySelector("img").alt = button.dataset.title;
    lightbox.querySelector("p").textContent = button.dataset.title;
    lightbox.showModal();
  }));
}

async function deleteParticipant(id) {
  if (!await confirmDialog("Teilnehmerprofil wirklich löschen? Profile mit Camp-Anmeldungen können nicht gelöscht werden.")) return;
  try {
    await api(`/api/participants/${id}`, { method: "DELETE" });
    showNotice("Teilnehmerprofil gelöscht.");
    await renderParticipants();
  } catch (error) { showNotice(error.message, true); }
}

const scheduleCategories = [
  "Anreise", "Begrüßung", "Aufwärmen", "Training", "Technik", "Taktik",
  "Turnier", "Spiel", "Pause", "Essen", "Freizeit", "Abschluss", "Abreise"
];
const scheduleCategoryClass = (category) => {
  const index = scheduleCategories.indexOf(category);
  return index < 0 ? "" : `schedule-category-${index}`;
};

function renderSchoolSchedule(camp, days, activities) {
  const toMinutes = (value) => {
    const [hours, minutes] = value.split(":").map(Number);
    return hours * 60 + minutes;
  };
  const start = toMinutes(camp.dailyStart);
  const end = toMinutes(camp.dailyEnd);
  const duration = end - start;
  const hourLabels = [];
  for (let minute = Math.ceil(start / 60) * 60; minute < end; minute += 60) {
    const offset = minute - start;
    hourLabels.push(`<span class="school-plan-time-label" style="top:${(offset / duration) * 100}%;transform:translateY(${offset === 0 ? "0" : "-50%"})">${String(Math.floor(minute / 60)).padStart(2, "0")}:00</span>`);
  }
  const dateLabel = (day) => new Intl.DateTimeFormat("de-DE", {
    weekday: "short", day: "numeric", month: "2-digit", timeZone: "UTC"
  }).format(new Date(`${day}T00:00:00Z`));
  const dayMarkup = days.map((day) => {
    const laneEnds = [];
    const scheduled = activities.filter((activity) => activity.date === day)
      .sort((left, right) => left.startsAt.localeCompare(right.startsAt) || left.endsAt.localeCompare(right.endsAt))
      .map((activity) => {
        const activityStart = toMinutes(activity.startsAt);
        const activityEnd = toMinutes(activity.endsAt);
        let lane = laneEnds.findIndex((laneEnd) => laneEnd <= activityStart);
        if (lane < 0) lane = laneEnds.length;
        laneEnds[lane] = activityEnd;
        return { activity, lane, activityStart, activityEnd };
      });
    const laneCount = Math.max(laneEnds.length, 1);
    const blocks = scheduled.map(({ activity, lane, activityStart, activityEnd }) => `
      <article class="school-plan-activity ${scheduleCategoryClass(activity.category)}${activityEnd - activityStart < 45 ? " school-plan-activity-compact" : ""}" title="${escapeHtml([
        `${dateLabel(activity.date)} · ${activity.startsAt}–${activity.endsAt}`,
        activity.category,
        activity.title,
        activity.description,
        activity.location ? `Ort: ${activity.location}` : "",
        activity.coaches.length ? `Trainer: ${activity.coaches.map((coach) => `${coach.firstName} ${coach.lastName}`).join(", ")}` : "Keine Trainer zugewiesen"
      ].filter(Boolean).join("\n"))}"
        style="top:${((activityStart - start) / duration) * 100}%;height:${((activityEnd - activityStart) / duration) * 100}%;left:${(lane / laneCount) * 100}%;width:${100 / laneCount}%">
        <strong>${escapeHtml(activity.title)}</strong>
        <span>${escapeHtml(activity.startsAt)}–${escapeHtml(activity.endsAt)} · ${escapeHtml(activity.category)}</span>
        ${activity.location ? `<small>${escapeHtml(activity.location)}</small>` : ""}
        ${activity.coaches.length ? `<small>${activity.coaches.map((coach) => `${escapeHtml(coach.firstName)} ${escapeHtml(coach.lastName)}`).join(", ")}</small>` : ""}
        <div class="actions"><button class="button edit-activity" data-id="${activity.id}">Bearbeiten</button>
          <button class="button copy-activity" data-id="${activity.id}">Kopieren</button>
          <button class="button danger delete-activity" data-id="${activity.id}">Löschen</button></div>
      </article>`).join("");
    return `<section class="school-plan-day-grid" aria-label="Plan für ${escapeHtml(dateLabel(day))}">
        ${blocks || `<span class="school-plan-empty">Keine Aktivitäten</span>`}
      </section>`;
  }).join("");
  const firstDate = dateLabel(days[0]);
  const lastDate = dateLabel(days[days.length - 1]);
  const startOffset = start % 60;
  const hourHeight = (duration * 1.5) / ((end - start) / 60);
  const gridOffsetPx = (startOffset / 60) * hourHeight;
  return `<section id="school-plan-print" class="school-plan-print">
    <header class="school-plan-print-heading"><h2>${escapeHtml(camp.title)} · Wochenstundenplan</h2>
      <p class="muted">${escapeHtml(firstDate)}–${escapeHtml(lastDate)} · ${escapeHtml(camp.dailyStart)}–${escapeHtml(camp.dailyEnd)}</p></header>
    <div class="school-plan-scroll" role="region" aria-label="Stundenplan, horizontal scrollbar" tabindex="0">
      <div class="school-plan" style="--school-day-count:${days.length};--school-plan-height:${duration * 1.5}px;--grid-hour-height:${hourHeight}px;--grid-offset:${gridOffsetPx}px">
        <div class="school-plan-header">Zeit</div>${days.map((day) => `<div class="school-plan-header school-plan-header-day">${escapeHtml(dateLabel(day))}</div>`).join("")}
        <div class="school-plan-time-axis">${hourLabels.join("")}</div>${dayMarkup}
      </div>
    </div>
  </section>`;
}

async function renderCampSchedule(campId, from, editing = null, view = "days") {
  let camp = camps.find((item) => item.id === campId);
  if (!camp) {
    const result = await api(`/api/camps/${campId}`);
    camp = result.camp;
  }
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  const endDate = (value) => {
    const result = new Date(`${value}T00:00:00Z`);
    result.setUTCDate(result.getUTCDate() + 6);
    return result.toISOString().slice(0, 10) > camp.endsOn ? camp.endsOn : result.toISOString().slice(0, 10);
  };
  const to = endDate(from);
  const query = new URLSearchParams({ from, to });
  const result = await api(`/api/camps/${campId}/schedule?${query}`);
  const days = [];
  for (let cursor = from; cursor <= to;) {
    days.push(cursor);
    const next = new Date(`${cursor}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    cursor = next.toISOString().slice(0, 10);
  }
  const attendance = new Map();
  for (const item of result.attendance) {
    const assigned = attendance.get(item.date) ?? new Set();
    assigned.add(item.coachId);
    attendance.set(item.date, assigned);
  }
  const scheduleView = view === "school" ? renderSchoolSchedule(camp, days, result.activities) : null;
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "schedule")}
    <section class="camp-content camp-module-content">
    <section class="page-heading"><div><h2>Wochenplanung</h2>
      <p class="muted">Tageszeiten ${camp.dailyStart}–${camp.dailyEnd} · Aktivitäten und Trainer/Betreuer planen.</p></div></section>
    <section class="schedule-toolbar">
      <button class="button" id="schedule-previous" ${from <= camp.startsOn ? "disabled" : ""}>← Vorherige Woche</button>
      <label for="schedule-date">Wochenbeginn</label><input id="schedule-date" type="date" min="${camp.startsOn}" max="${camp.endsOn}" value="${from}">
      <button class="button" id="schedule-next" ${to >= camp.endsOn ? "disabled" : ""}>Nächste Woche →</button>
      <button class="button" id="schedule-view-toggle">${view === "school" ? "Tagesansicht" : "Stundenplan-Ansicht"}</button>
      ${view === "school" ? `<button class="button" id="schedule-print">Drucken / PDF speichern</button>` : ""}
      <a class="button" href="/api/camps/${campId}/schedule.csv?${query}" download>CSV exportieren</a>
    </section>
    <div id="schedule-form-region"></div>
    ${scheduleView ?? `<section class="schedule-days">${days.map((day) => {
      const activities = result.activities.filter((activity) => activity.date === day);
      const assigned = attendance.get(day) ?? new Set();
      return `<article class="panel schedule-day">
        <div class="schedule-day-heading"><div><h2>${new Intl.DateTimeFormat("de-DE", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`))}</h2><span class="muted">${date(day)}</span></div>
          <button class="button primary new-activity" data-date="${day}">Aktivität +</button></div>
        ${activities.length ? `<div class="schedule-activities">${activities.map((activity) => `<article class="activity-card ${scheduleCategoryClass(activity.category)}">
          <div class="activity-time">${escapeHtml(activity.startsAt)}–${escapeHtml(activity.endsAt)}</div>
          <div><span class="pill">${escapeHtml(activity.category)}</span><h3>${escapeHtml(activity.title)}</h3>
            ${activity.location ? `<p class="muted">${escapeHtml(activity.location)}</p>` : ""}
            ${activity.description ? `<p>${escapeHtml(activity.description)}</p>` : ""}
            <p class="muted">${activity.coaches.length ? `Trainer: ${activity.coaches.map((coach) => `${escapeHtml(coach.firstName)} ${escapeHtml(coach.lastName)}`).join(", ")}` : "Keine Trainer zugewiesen"}</p>
          </div><div class="actions"><button class="button edit-activity" data-id="${activity.id}">Bearbeiten</button>
            <button class="button copy-activity" data-id="${activity.id}">Kopieren</button>
            <button class="button danger delete-activity" data-id="${activity.id}">Löschen</button></div>
        </article>`).join("")}</div>` : `<p class="empty compact-empty">Keine geplanten Aktivitäten.</p>`}
        <details class="attendance-details"><summary>Anwesende Trainer &amp; Betreuer verwalten (${assigned.size})</summary>
          <form class="attendance-form" data-date="${day}">
            ${result.coaches.length ? `<div class="coach-checklist">${result.coaches.map((coach) => `<label class="check-field"><input type="checkbox" name="coachIds" value="${coach.id}" ${assigned.has(coach.id) ? "checked" : ""}>${escapeHtml(coach.firstName)} ${escapeHtml(coach.lastName)}</label>`).join("")}</div>` : `<p class="muted">Im Teilnehmer-Pool sind keine Personen als Trainer/in oder Betreuer/in markiert.</p>`}
            <button class="button" type="submit" ${result.coaches.length ? "" : "disabled"}>Anwesenheit speichern</button>
          </form>
        </details>
      </article>`;
    }).join("")}</section>`}
    </section>`;

  wireCampMenu(campId, "schedule");
  document.querySelector("#schedule-view-toggle").addEventListener("click", () => {
    renderCampSchedule(campId, from, null, view === "school" ? "days" : "school");
  });
  document.querySelector("#schedule-print")?.addEventListener("click", () => window.print());
  document.querySelector("#schedule-previous").addEventListener("click", () => {
    const previous = new Date(`${from}T00:00:00Z`);
    previous.setUTCDate(previous.getUTCDate() - 7);
    const value = previous.toISOString().slice(0, 10);
    renderCampSchedule(campId, value < camp.startsOn ? camp.startsOn : value, null, view);
  });
  document.querySelector("#schedule-next").addEventListener("click", () => {
    const next = new Date(`${from}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 7);
    renderCampSchedule(campId, next.toISOString().slice(0, 10), null, view);
  });
  document.querySelector("#schedule-date").addEventListener("change", (event) => {
    if (event.currentTarget.value) renderCampSchedule(campId, event.currentTarget.value, null, view);
  });
  document.querySelectorAll(".new-activity").forEach((button) => button.addEventListener("click", () => {
    renderScheduleActivityForm(camp, from, button.dataset.date, null, result.coaches, view);
  }));
  document.querySelectorAll(".edit-activity").forEach((button) => button.addEventListener("click", () => {
    const activity = result.activities.find((item) => item.id === button.dataset.id);
    if (activity) renderScheduleActivityForm(camp, from, activity.date, activity, result.coaches, view);
  }));
  document.querySelectorAll(".copy-activity").forEach((button) => button.addEventListener("click", () => {
    const activity = result.activities.find((item) => item.id === button.dataset.id);
    if (!activity) return;
    const nextDate = new Date(`${activity.date}T00:00:00Z`);
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    const copiedDate = nextDate.toISOString().slice(0, 10);
    const targetDate = copiedDate <= camp.endsOn ? copiedDate : activity.date;
    renderScheduleActivityForm(camp, from, targetDate, activity, result.coaches, view, true);
  }));
  document.querySelectorAll(".delete-activity").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Aktivität wirklich löschen?")) return;
    try {
      await api(`/api/camps/${campId}/activities/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Aktivität gelöscht.");
      await renderCampSchedule(campId, from, null, view);
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".attendance-form").forEach((form) => form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const coachIds = new FormData(event.currentTarget).getAll("coachIds");
    try {
      await api(`/api/camps/${campId}/attendance/${form.dataset.date}`, {
        method: "PUT", body: JSON.stringify({ coachIds })
      });
      showNotice("Traineranwesenheit gespeichert.");
      await renderCampSchedule(campId, from, null, view);
    } catch (error) { showNotice(error.message, true); }
  }));
  if (editing) renderScheduleActivityForm(camp, from, editing.date, editing, result.coaches, view);
}

function renderScheduleActivityForm(camp, from, activityDate, activity = null, coaches = [], view = "days", copying = false) {
  const region = document.querySelector("#schedule-form-region");
  const checked = new Set((activity?.coaches ?? []).map((coach) => coach.id));
  region.innerHTML = `
    <section class="panel schedule-editor"><div class="page-heading"><div><h2>${copying ? "Aktivität kopieren" : activity ? "Aktivität bearbeiten" : "Aktivität planen"}</h2><p class="muted">Zeitfenster im 15-Minuten-Raster (${camp.dailyStart}–${camp.dailyEnd}), Uhrzeiten im 24-Stunden-Format.</p></div>
      <button class="button" type="button" id="close-schedule-form">Schließen</button></div>
      <form id="schedule-activity-form"><div class="form-grid">
        <div class="field"><label for="activity-date">Tag</label><input id="activity-date" name="date" type="date" min="${camp.startsOn}" max="${camp.endsOn}" required value="${copying ? activityDate : activity?.date ?? activityDate}"></div>
        <div class="field"><label for="activity-category">Kategorie</label><select id="activity-category" name="category">${scheduleCategories.map((category) => `<option value="${category}" ${activity?.category === category ? "selected" : ""}>${category}</option>`).join("")}</select></div>
        <div class="field full"><label for="activity-title">Titel</label><input id="activity-title" name="title" maxlength="120" required value="${escapeHtml(activity?.title ?? "")}"></div>
        <div class="field"><label for="activity-start">Beginn (24 Std.)</label>${timeInput("activity-start", "startsAt", activity?.startsAt ?? camp.dailyStart, { min: camp.dailyStart, max: camp.dailyEnd, quarters: true })}</div>
        <div class="field"><label for="activity-end">Ende (24 Std.)</label>${timeInput("activity-end", "endsAt", activity?.endsAt ?? camp.dailyEnd, { min: camp.dailyStart, max: camp.dailyEnd, quarters: true })}</div>
        <div class="field"><label for="activity-location">Ort</label><input id="activity-location" name="location" maxlength="160" value="${escapeHtml(activity?.location ?? "")}"></div>
        <div class="field full"><label for="activity-description">Beschreibung</label><textarea id="activity-description" name="description" maxlength="2000">${escapeHtml(activity?.description ?? "")}</textarea></div>
        <div class="field full"><span class="field-label">Trainer/Betreuer</span>
          ${coaches.length ? `<div class="coach-checklist">${coaches.map((coach) => `<label class="check-field"><input type="checkbox" name="coachIds" value="${coach.id}" ${checked.has(coach.id) ? "checked" : ""}>${escapeHtml(coach.firstName)} ${escapeHtml(coach.lastName)}</label>`).join("")}</div>` : `<p class="muted">Es sind keine Trainerprofile angelegt. Trainer können im Teilnehmer-Pool gekennzeichnet werden.</p>`}
        </div>
      </div><div class="form-actions"><button class="button primary" type="submit">${copying ? "Kopie speichern" : activity ? "Änderungen speichern" : "Aktivität speichern"}</button></div></form>
    </section>`;
  const closeForm = () => renderCampSchedule(camp.id, from, null, view);
  document.querySelector("#close-schedule-form").addEventListener("click", closeForm);
  document.querySelector("#schedule-activity-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      date: form.get("date"),
      title: form.get("title"),
      description: form.get("description"),
      startsAt: form.get("startsAt"),
      endsAt: form.get("endsAt"),
      location: form.get("location"),
      category: form.get("category"),
      coachIds: form.getAll("coachIds")
    };
    try {
      await api(activity && !copying
        ? `/api/camps/${camp.id}/activities/${activity.id}`
        : `/api/camps/${camp.id}/activities`, {
        method: activity && !copying ? "PUT" : "POST",
        body: JSON.stringify(body)
      });
      showNotice(copying ? "Aktivität kopiert." : activity ? "Aktivität aktualisiert." : "Aktivität geplant.");
      await renderCampSchedule(camp.id, from, null, view);
    } catch (error) { showNotice(error.message, true); }
  });
}

async function renderCampGroups(campId, sessionId = null, eventDate = null, includeAbsent = null, preservedRegistrationIds = null, includeCoaches = false, preservedCoachIds = null) {
  const camp = camps.find((item) => item.id === campId) ?? (await api(`/api/camps/${campId}`)).camp;
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  let loadedSession = null;
  let initialTeams = null;
  if (sessionId) {
    const loaded = await api(`/api/camps/${campId}/groups/${sessionId}`);
    loadedSession = loaded.session;
    initialTeams = loaded.teams;
  }
  const selectedDate = eventDate ?? loadedSession?.eventDate ?? campDayOrStart(camp);
  const includeAbsentCandidates = includeAbsent ?? Boolean(loadedSession?.includeAbsent);
  const result = await api(`/api/camps/${campId}/groups?date=${encodeURIComponent(selectedDate)}&includeAbsent=${includeAbsentCandidates}&includeCoaches=${includeCoaches}`);
  const selectedIds = new Set(preservedRegistrationIds
    ?? (initialTeams ?? []).flatMap((team) => team.members.map((member) => member.registrationId)));
  const selectedCoachIds = new Set(preservedCoachIds
    ?? (initialTeams ?? []).flatMap((team) => team.members.map((member) => member.participantId)).filter(Boolean));
  const candidates = result.participants;
  const previewTeams = initialTeams ? structuredClone(initialTeams) : null;
  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "groups")}
    <section class="camp-content camp-module-content group-module">
      <section class="page-heading"><div><h2>Gruppeneinteilung</h2><p class="muted">Teams ausgewogen zusammenstellen und Sitzungen dauerhaft speichern.</p></div>
        ${loadedSession ? `<span class="pill">Sitzung: ${escapeHtml(loadedSession.name)}</span>` : ""}</section>
      <section class="panel group-builder">
        <div class="form-grid">
          <div class="field"><label for="group-name">Name der Gruppierung</label><input id="group-name" maxlength="120" required value="${escapeHtml(loadedSession?.name ?? "")}" placeholder="z. B. Dienstagstraining"></div>
          <div class="field"><label for="group-mode">Verteilung</label><select id="group-mode">
            <option value="skill" ${loadedSession?.mode === "skill" ? "selected" : ""}>Skill (ausgewogen)</option>
            <option value="temporarySkill" ${loadedSession?.mode === "temporarySkill" ? "selected" : ""}>Temporärer Skill (ausgewogen)</option>
            <option value="skillDescending" ${loadedSession?.mode === "skillDescending" ? "selected" : ""}>Skill (beste → schwächste)</option>
            <option value="temporarySkillDescending" ${loadedSession?.mode === "temporarySkillDescending" ? "selected" : ""}>Temporärer Skill (beste → schwächste)</option>
            <option value="age" ${loadedSession?.mode === "age" ? "selected" : ""}>Alter (ausgewogen)</option>
            <option value="ageDescending" ${loadedSession?.mode === "ageDescending" ? "selected" : ""}>Alter (älteste → jüngste)</option>
            <option value="random" ${loadedSession?.mode === "random" ? "selected" : ""}>Zufall</option>
          </select></div>
          <div class="field"><label for="group-team-count">Anzahl Teams</label><input id="group-team-count" type="number" min="2" max="16" step="1" required value="${loadedSession?.teamCount ?? 2}"></div>
          <div class="field"><label for="group-event-date">Relevantes Event-Datum</label><input id="group-event-date" type="date" min="${camp.startsOn}" max="${camp.endsOn}" required value="${selectedDate}"></div>
        </div>
        <section class="group-candidate-section">
          <div class="group-section-heading"><div><h3>Teilnehmende auswählen <span class="group-selection-count" id="group-selection-count"></span></h3><p class="muted">Temporäre Skills ändern nicht den dauerhaften Skill.</p></div>
            <div class="actions"><button type="button" class="button" id="select-all-groups">Alle</button><button type="button" class="button" id="select-none-groups">Keine</button></div></div>
          <label class="check-field group-include-absent"><input id="group-include-absent" type="checkbox" ${includeAbsentCandidates ? "checked" : ""}>
            Auch nicht eingecheckte Kinder in die Gruppenauswahl aufnehmen</label>
          <p class="muted group-include-absent-help">Sie werden nicht automatisch ausgewählt. Inaktive Camp-Anmeldungen bleiben ausgeschlossen.</p>
          <label class="check-field group-include-coaches"><input id="group-include-coaches" type="checkbox" ${includeCoaches ? "checked" : ""}>
            Trainer &amp; Betreuer gezielt zur Gruppenauswahl hinzufügen</label>
          ${candidates.length ? `<div class="table-wrap group-candidates"><table><thead><tr><th>Teilnehmen</th><th>Name</th><th>Anwesenheit</th><th>Alter am Event</th><th>Dauerhafter Skill</th><th>Temporärer Skill</th></tr></thead><tbody>
            ${candidates.map((person) => {
              const savedMember = (initialTeams ?? []).flatMap((team) => team.members).find((member) => member.registrationId === person.registrationId);
              const isSelected = preservedRegistrationIds !== null || initialTeams ? selectedIds.has(person.registrationId) : true;
              return `<tr><td><input class="group-select-person" type="checkbox" value="${person.registrationId}" ${isSelected ? "checked" : ""} aria-label="${escapeHtml(person.firstName)} ${escapeHtml(person.lastName)} auswählen"></td>
                <td>${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</td>
                <td><span class="group-candidate-presence ${person.isPresent ? "present" : "absent"}">${person.isPresent ? "Eingecheckt" : "Nicht anwesend"}</span></td>
                <td>${groupAge(person.birthDate, selectedDate)}</td><td>${person.skill}</td>
                <td><input class="temporary-skill" type="number" min="1" max="10" step="1" value="${savedMember?.temporarySkill ?? person.skill}" aria-label="Temporärer Skill für ${escapeHtml(person.firstName)} ${escapeHtml(person.lastName)}"></td></tr>`;
            }).join("")}</tbody></table></div>` : `<div class="empty">${includeAbsentCandidates
              ? "Für dieses Camp sind keine aktiven Anmeldungen vorhanden."
              : "Für diesen Tag sind keine Kinder eingecheckt. Aktiviere die Option oben, um auch andere aktive Anmeldungen auszuwählen."}</div>`}
          ${includeCoaches ? `<div class="group-coach-section"><h3>Trainer &amp; Betreuer gezielt auswählen</h3>
            ${result.coaches.length ? `<div class="table-wrap"><table><thead><tr><th>Auswählen</th><th>Name</th><th>Telefon</th><th>Temporärer Skill</th></tr></thead><tbody>
              ${result.coaches.map((coach) => `<tr>
                <td><input class="group-select-coach" type="checkbox" value="${coach.participantId}" ${selectedCoachIds.has(coach.participantId) ? "checked" : ""} aria-label="${escapeHtml(coach.firstName)} ${escapeHtml(coach.lastName)} auswählen"></td>
                <td>${escapeHtml(coach.lastName)}, ${escapeHtml(coach.firstName)}</td>
                <td>${escapeHtml(coach.phone || "–")}</td>
                <td><input class="coach-temporary-skill" type="number" min="1" max="10" step="1" value="5" aria-label="Temporärer Skill für ${escapeHtml(coach.firstName)} ${escapeHtml(coach.lastName)}"></td>
              </tr>`).join("")}</tbody></table></div>` : `<div class="empty">Keine Trainerprofile vorhanden.</div>`}</div>` : ""}
        </section>
        <div class="form-actions">
          ${loadedSession ? `<button class="button" id="cancel-group-edit">Abbrechen</button>` : ""}
          <button type="button" class="button primary" id="generate-groups" ${candidates.length ? "" : "disabled"}>Vorschau erstellen</button>
        </div>
      </section>
      <div id="group-preview"></div>
      <section class="saved-groups"><div class="toolbar"><h3>Gespeicherte Gruppierungen</h3></div>
        ${result.sessions.length ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Modus</th><th>Datum</th><th>Teams</th><th>Personen</th><th>Aktionen</th></tr></thead><tbody>
          ${result.sessions.map((saved) => `<tr><td>${escapeHtml(saved.name)}</td><td>${groupModeLabel(saved.mode)}</td><td>${date(saved.eventDate)}</td><td>${saved.actualTeamCount}</td><td>${saved.memberCount}</td>
            <td><div class="actions"><button class="button load-group" data-id="${saved.id}">Öffnen</button><button class="button danger delete-group" data-id="${saved.id}">Löschen</button></div></td></tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Noch keine Gruppierungen gespeichert.</div>`}
      </section>
    </section>`;
  wireCampMenu(campId, "groups");
  document.querySelector("#group-event-date").addEventListener("change", (event) => {
    if (event.currentTarget.value) renderCampGroups(
      campId, sessionId, event.currentTarget.value, includeAbsentCandidates,
      [...document.querySelectorAll(".group-select-person:checked")].map((checkbox) => checkbox.value),
      includeCoaches,
      [...document.querySelectorAll(".group-select-coach:checked")].map((checkbox) => checkbox.value)
    )
      .catch((error) => showNotice(error.message, true));
  });
  document.querySelector("#group-include-absent").addEventListener("change", (event) => {
    renderCampGroups(
      campId, sessionId, selectedDate, event.currentTarget.checked,
      [...document.querySelectorAll(".group-select-person:checked")].map((checkbox) => checkbox.value),
      includeCoaches,
      [...document.querySelectorAll(".group-select-coach:checked")].map((checkbox) => checkbox.value)
    ).catch((error) => showNotice(error.message, true));
  });
  document.querySelector("#group-include-coaches").addEventListener("change", (event) => {
    renderCampGroups(
      campId, sessionId, selectedDate, includeAbsentCandidates,
      [...document.querySelectorAll(".group-select-person:checked")].map((checkbox) => checkbox.value),
      event.currentTarget.checked,
      [...document.querySelectorAll(".group-select-coach:checked")].map((checkbox) => checkbox.value)
    ).catch((error) => showNotice(error.message, true));
  });
  const updateGroupSelectionCount = () => {
    const counter = document.querySelector("#group-selection-count");
    if (!counter) return;
    const total = document.querySelectorAll(".group-select-person").length +
      document.querySelectorAll(".group-select-coach").length;
    const selected = document.querySelectorAll(".group-select-person:checked").length +
      document.querySelectorAll(".group-select-coach:checked").length;
    counter.textContent = `${selected} von ${total} ausgewählt · ${total - selected} nicht ausgewählt`;
  };
  document.querySelectorAll(".group-select-person").forEach((checkbox) => checkbox.addEventListener("change", updateGroupSelectionCount));
  document.querySelectorAll(".group-select-coach").forEach((checkbox) => checkbox.addEventListener("change", updateGroupSelectionCount));
  updateGroupSelectionCount();
  document.querySelector("#select-all-groups").addEventListener("click", () => {
    document.querySelectorAll(".group-select-person").forEach((checkbox) => { checkbox.checked = true; });
    document.querySelectorAll(".group-select-coach").forEach((checkbox) => { checkbox.checked = true; });
    updateGroupSelectionCount();
  });
  document.querySelector("#select-none-groups").addEventListener("click", () => {
    document.querySelectorAll(".group-select-person").forEach((checkbox) => { checkbox.checked = false; });
    document.querySelectorAll(".group-select-coach").forEach((checkbox) => { checkbox.checked = false; });
    updateGroupSelectionCount();
  });
  document.querySelector("#generate-groups").addEventListener("click", async () => {
    const registrationIds = [...document.querySelectorAll(".group-select-person:checked")].map((checkbox) => checkbox.value);
    const participantIds = [...document.querySelectorAll(".group-select-coach:checked")].map((checkbox) => checkbox.value);
    const temporarySkills = [
      ...[...document.querySelectorAll(".group-candidates tbody tr")].map((row) => ({
      registrationId: row.querySelector(".group-select-person").value,
      skill: Number(row.querySelector(".temporary-skill").value)
      })),
      ...[...document.querySelectorAll(".group-coach-section tbody tr")].filter((row) =>
        row.querySelector(".group-select-coach").checked).map((row) => ({
        participantId: row.querySelector(".group-select-coach").value,
        skill: Number(row.querySelector(".coach-temporary-skill").value)
      }))
    ];
    try {
      const preview = await api(`/api/camps/${campId}/groups/preview`, {
        method: "POST",
        body: JSON.stringify({
          name: document.querySelector("#group-name").value,
          mode: document.querySelector("#group-mode").value,
          eventDate: document.querySelector("#group-event-date").value,
          teamCount: Number(document.querySelector("#group-team-count").value),
          includeAbsent: includeAbsentCandidates,
          registrationIds,
          participantIds,
          temporarySkills
        })
      });
      renderGroupPreview(preview.teams, {
        campId,
        sessionId: loadedSession?.id ?? null,
        includeAbsent: includeAbsentCandidates,
        onSaved: () => renderCampGroups(campId)
      });
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelector("#cancel-group-edit")?.addEventListener("click", () => renderCampGroups(campId));
  document.querySelectorAll(".load-group").forEach((button) => button.addEventListener("click", () => renderCampGroups(campId, button.dataset.id)));
  document.querySelectorAll(".delete-group").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Diese Gruppierung und alle zugehörigen Teams wirklich löschen?")) return;
    try {
      await api(`/api/camps/${campId}/groups/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Gruppierung gelöscht.");
      await renderCampGroups(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
  if (previewTeams) {
    if (preservedRegistrationIds === null) {
      renderGroupPreview(previewTeams, {
        campId,
        sessionId: loadedSession.id,
        includeAbsent: includeAbsentCandidates,
        onSaved: () => renderCampGroups(campId)
      });
    } else {
      document.querySelector("#group-preview").innerHTML =
        `<div class="panel empty">Die Auswahl wurde geändert. Erstelle eine neue Vorschau, bevor du diese Gruppierung speicherst.</div>`;
    }
  }
}

async function renderCampTournaments(campId, tournamentId = null) {
  const camp = camps.find((item) => item.id === campId) ?? (await api(`/api/camps/${campId}`)).camp;
  activeCampId = campId;
  sessionStorage.setItem("activeCampId", campId);
  const result = await api(`/api/camps/${campId}/tournaments`);
  if (tournamentId) {
    const tournament = await api(`/api/camps/${campId}/tournaments/${tournamentId}`);
    appRoot.innerHTML = `
      ${campMenuMarkup(camp, "tournaments")}
      <section class="camp-content camp-module-content">
        <section class="page-heading"><div><button type="button" class="text-link" id="back-tournaments">← Turnierübersicht</button>
          <h2>${escapeHtml(tournament.name)}</h2><p class="muted">${tournamentSystemName(tournament.system)} · ${tournament.teams.length}/${tournament.teamCount} Teams · maximal ${tournament.teamSize} Spieler/innen je Team · ${tournament.venueCount} Plätze</p>
          <p class="muted">Start ${date(tournament.startDate)} · ${escapeHtml(tournament.startTime)} · ${tournament.matchDurationMinutes} Min. je Partie + ${tournament.breakMinutes} Min. Puffer · voraussichtliche Dauer: ${durationLabel(tournament.estimatedDurationMinutes)}</p></div>
          <div class="actions"><a class="button" href="/api/camps/${campId}/tournaments/${tournamentId}/export.csv">CSV exportieren</a>
            <a class="button primary" href="/api/camps/${campId}/tournaments/${tournamentId}/export.pdf">PDF exportieren</a>
            <a class="button" href="${tournament.isPublic
    ? `/turnier/${encodeURIComponent(tournament.publicToken)}/beamer`
    : `/turnier-intern/${encodeURIComponent(tournamentId)}/beamer`}" target="_blank" rel="noopener">Beameransicht öffnen</a></div></section>
        <form id="camp-beamer-settings" class="panel"><h3>Beamer- und Leseansicht</h3>
          <label class="check-field"><input name="isPublic" type="checkbox" ${tournament.isPublic ? "checked" : ""}>
            Öffentlichen Lesezugang und QR-Code aktivieren</label>
          <label class="check-field"><input name="showPlayerNames" type="checkbox" ${tournament.showPlayerNames ? "checked" : ""}>
            Spielernamen veröffentlichen (standardmäßig aus)</label>
          <div class="field"><label for="camp-tournament-organizer">Veranstaltername</label>
            <input id="camp-tournament-organizer" name="organizerName" maxlength="120" value="${escapeHtml(tournament.organizerName || camp.title)}"></div>
          <div class="field"><label for="camp-tournament-logo">Eigenes Turnierlogo (JPEG, PNG oder GIF; sonst Camp-Logo)</label>
            <input id="camp-tournament-logo" name="logo" type="file" accept="image/jpeg,image/png,image/gif"></div>
          ${beamerAdvancedSettingsMarkup(tournament, "camp")}
          <div class="tournament-display-actions">
            <button class="button primary" type="submit">Einstellungen speichern</button>
            ${tournament.isPublic ? `<a class="button" href="/turnier/${encodeURIComponent(tournament.publicToken)}" target="_blank" rel="noopener">Öffentliche Übersicht öffnen</a>
              <img class="tournament-qr" src="/api/public/tournaments/${encodeURIComponent(tournament.publicToken)}/qr.svg" alt="QR-Code zur öffentlichen Turnierübersicht">
              <span class="muted">QR-Code zur öffentlichen Übersicht</span>` : `<span class="muted">Turnier bleibt geschlossen</span>`}
          </div>
        </form>
        ${tournament.matches.length ? "" : `<section class="grid">
          <form id="import-groups-form" class="panel"><h3>Gespeicherte Gruppierung importieren</h3>
            ${result.groupSessions.length ? `<div class="field"><label for="import-session">Gruppierung</label><select id="import-session" required>
              ${result.groupSessions.map((group) => `<option value="${group.id}">${escapeHtml(group.name)} · ${group.teamCount} Teams, ${group.memberCount} Spieler/innen</option>`).join("")}
            </select></div><button class="button primary" type="submit">Teams und Spieler/innen übernehmen</button>
            <p class="muted">Der Import ersetzt die bisherigen Teams, ist nach der Spielerzeugung gesperrt und passt die konfigurierte Teamanzahl an.</p>` : `<p class="muted">Noch keine gespeicherten Gruppierungen in diesem Camp.</p>`}
          </form>
          <form id="new-tournament-team" class="panel"><h3>Team hinzufügen</h3><div class="field"><label for="new-team-name">Teamname</label><input id="new-team-name" name="name" maxlength="80" required></div><button class="button primary" type="submit">Team hinzufügen</button></form>
        </section>`}
        <section class="toolbar"><h3>Teams und Spieler/innen</h3>
          ${!tournament.matches.length || tournament.matches.some(m => m.homeScore === null || m.awayScore === null) ?
            `<button type="button" class="button" id="open-player-assignment-modal" data-tournament-id="${tournamentId}" data-camp-id="${campId}">Spieler zuweisen</button>` : ""}
          ${tournament.system === "worldCup" && !tournament.knockoutStarted && tournament.matches.filter(m => m.bracket === "groups").some(m => m.homeScore === null || m.awayScore === null) ?
            `<button type="button" class="button" id="open-group-assignment-modal">Gruppenzugehörigkeit ändern</button>` : ""}
        </section>
        ${tournament.teams.length ? `<div class="grid">${tournament.teams.map((team) => `<article class="card tournament-team" data-team-id="${team.id}">
          ${tournament.matches.length ? `<h3>${escapeHtml(team.name)}</h3>` : `<form class="rename-tournament-team actions"><input name="name" maxlength="80" required value="${escapeHtml(team.name)}" aria-label="Teamname">
            <button class="button" type="submit">Name speichern</button><button class="button danger delete-tournament-team" type="button" data-id="${team.id}">Team löschen</button></form>`}
          ${tournament.system === "doubleElimination" && team.losses ? `<p class="muted">${team.losses} Niederlage${team.losses === 1 ? "" : "n"}${team.eliminated ? " · ausgeschieden" : ""}</p>` : ""}
          <ul>${team.members.map((member) => `<li>${escapeHtml(member.lastName)}, ${escapeHtml(member.firstName)}
            ${tournament.matches.length ? "" : `<button type="button" class="text-link remove-tournament-member" data-team-id="${team.id}" data-registration-id="${member.registrationId}">Entfernen</button>`}</li>`).join("") || "<li class='muted'>Noch keine Spieler/innen zugewiesen.</li>"}</ul>
          ${tournament.matches.length ? `<p class="muted">Der Kader ist mit der Spielplanerzeugung eingefroren.</p>` : tournament.candidates.length ? `<form class="add-tournament-member actions" data-team-id="${team.id}"><select name="registrationId" required aria-label="Spieler/in hinzufügen">
            <option value="">Spieler/in auswählen</option>${tournament.candidates.map((person) => `<option value="${person.registrationId}">${escapeHtml(person.lastName)}, ${escapeHtml(person.firstName)}</option>`).join("")}
          </select><button class="button" type="submit">Hinzufügen</button></form>` : `<p class="muted">Alle aktiven Camp-Anmeldungen sind bereits einem Team zugeordnet.</p>`}
        </article>`).join("")}</div>` : `<div class="panel empty">Noch keine Teams angelegt. Füge ein Team hinzu oder importiere eine gespeicherte Gruppierung.</div>`}
        ${tournament.system !== "worldCup" || (!tournament.knockoutStarted &&
          tournament.matches.filter((match) => match.bracket === "groups").some((match) => match.homeScore === null || match.awayScore === null))
          ? renderTournamentScheduleEditor(tournament) : ""}
        <section class="panel">
          <div class="toolbar"><div><h3>${tournament.system === "roundRobin" ? "Spielplan" : tournament.system === "worldCup" ? "WM-Modus" : "K.-o.-Baum"}</h3><p class="muted">${tournament.system === "roundRobin"
            ? "Jedes Team spielt einmal gegen jedes andere. Bei ungerader Teamanzahl hat pro Runde ein Team spielfrei."
            : tournament.system === "doubleElimination"
              ? "Zwei getrennte Bäume: Nach der zweiten Niederlage scheidet ein Team aus. Ein Gleichstand braucht ein Siegergebnis nach Verlängerung oder Elfmeterschießen."
              : tournament.system === "worldCup"
                ? `Gruppen zu maximal ${tournament.groupSize} Teams; die besten ${tournament.qualifiersPerGroup} je Gruppe sind vorausgewählt.`
                : "Gewinner kommen automatisch in die nächste Runde. Gleichstände müssen nach Verlängerung oder Elfmeterschießen mit einem Siegergebnis erfasst werden."} Plätze werden verteilt.</p></div>
            <button type="button" class="button primary" id="generate-tournament-matches" ${tournament.matches.length || tournament.teams.length !== tournament.teamCount ? "disabled" : ""}>${tournament.system === "worldCup" ? "Gruppenphase" : "Spielplan"} erzeugen (${tournament.teamCount} Teams)</button>
          </div>
          ${tournament.winner ? `<p class="pill">Turniersieger: ${escapeHtml(tournament.winner)}</p>` : ""}
          ${tournament.matches.length && tournament.system === "singleElimination" ? renderKnockoutBracket(tournament) : ""}
          ${tournament.matches.length && tournament.system === "doubleElimination" ? renderDoubleEliminationBracket(tournament) : ""}
          ${tournament.matches.length && tournament.system === "roundRobin" ? renderMatchTable(tournament.matches, tournament.venueCount, false, false, tournament.system) : ""}
          ${tournament.matches.length && tournament.system === "worldCup" ? renderWorldCupGroups(tournament) : ""}
          ${tournament.matches.length ? "" : `<p class="muted">Es gibt noch keinen Spielplan.</p>`}
        </section>
        ${tournament.matches.length && tournament.system === "roundRobin" ? `<section class="panel"><h3>Aktuelle Ligatabelle</h3><div class="table-wrap"><table><thead><tr><th>Platz</th><th>Team</th><th>Sp</th><th>S</th><th>U</th><th>N</th><th>Tore</th><th>Diff.</th><th>Punkte</th></tr></thead><tbody>
          ${tournament.standings.map((row, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(row.name)}</td><td>${row.played}</td><td>${row.wins}</td><td>${row.draws}</td><td>${row.losses}</td><td>${row.goalsFor}:${row.goalsAgainst}</td><td>${row.goalDifference}</td><td>${row.points}</td></tr>`).join("")}</tbody></table></div>
          <p class="muted">Wertung: Sieg 3 Punkte, Unentschieden 1 Punkt. Gleichstände werden nach Tordifferenz, erzielten Toren und anschließend alphabetisch aufgelöst.</p></section>` : ""}
        ${renderFinalStandings(tournament)}
      </section>`;
    wireCampMenu(campId, "tournaments");
    document.querySelector("#camp-beamer-settings").addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/display-settings`, {
          method: "PUT",
          body: JSON.stringify({
            isPublic: values.has("isPublic"),
            showPlayerNames: values.has("showPlayerNames"),
            organizerName: values.get("organizerName"),
            beamerLayoutMode: values.get("beamerLayoutMode"),
            beamerAdEnabled: values.has("beamerAdEnabled"),
            beamerAdDurationSeconds: Number(values.get("beamerAdDurationSeconds"))
          })
        });
        const logo = values.get("logo");
        if (logo?.size) {
          const upload = new FormData();
          upload.append("logo", logo);
          await api(`/api/camps/${campId}/tournaments/${tournamentId}/logo`, { method: "POST", body: upload });
        }
        const ad = values.get("beamerAdFile");
        if (ad?.size) {
          const upload = new FormData();
          upload.append("ad", ad);
          await api(`/api/camps/${campId}/tournaments/${tournamentId}/beamer-ad`, { method: "POST", body: upload });
        }
        showNotice("Anzeigeeinstellungen gespeichert.");
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    });
    wireBeamerAdRemove(`camp-remove-beamer-ad`,
      `/api/camps/${campId}/tournaments/${tournamentId}/beamer-ad`,
      () => renderCampTournaments(campId, tournamentId));
    if (tournament.system !== "roundRobin" && tournament.matches.length) {
      requestAnimationFrame(drawKnockoutBracketConnections);
    }
    document.querySelector("#back-tournaments").addEventListener("click", () => navigateCampModule(campId, "tournaments"));
    document.querySelector("#tournament-schedule-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/schedule`, {
          method: "PUT",
          body: JSON.stringify({
            startDate: values.get("startDate"),
            startTime: values.get("startTime"),
            matchDurationMinutes: Number(values.get("matchDurationMinutes")),
            breakMinutes: Number(values.get("breakMinutes")),
            venueCount: Number(values.get("venueCount"))
          })
        });
        showNotice("Zeitplanung aktualisiert.");
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    });
    document.querySelector("#start-worldcup-knockout")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const selectedTeamIds = [...document.querySelectorAll(".world-cup-qualifier:checked")]
        .map((checkbox) => checkbox.value);
      if (selectedTeamIds.length < 2) {
        showNotice("Wähle mindestens zwei Teams für die K.-o.-Phase aus.", true);
        return;
      }
      const form = event.currentTarget;
      const values = new FormData(form);
      const thirdPlaceMatch = values.get("thirdPlaceMatch") === "on";
      if (thirdPlaceMatch && selectedTeamIds.length < 4) {
        showNotice("Ein Spiel um Platz 3 benötigt mindestens vier qualifizierte Teams.", true);
        return;
      }
      const confirmed = await confirmDialog(
        `Die Gruppenphase wird jetzt eingefroren. ${selectedTeamIds.length} ausgewählte Teams wechseln in die K.-o.-Phase. ` +
        "Aufstellungen und Gruppenergebnisse können danach nicht mehr geändert werden. " +
        "Die Zeitplanung (Startzeit, Spielfelder, Spielzeit und Puffer) gilt für den weiteren Ablauf. Fortfahren?"
      );
      if (!confirmed) return;
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/start-knockout`, {
          method: "POST",
          body: JSON.stringify({
            qualifyingTeamIds: selectedTeamIds,
            thirdPlaceMatch,
            schedule: {
              startDate: values.get("startDate"),
              startTime: values.get("startTime"),
              matchDurationMinutes: Number(values.get("matchDurationMinutes")),
              breakMinutes: Number(values.get("breakMinutes")),
              venueCount: Number(values.get("venueCount"))
            }
          })
        });
        showNotice("Gruppenphase eingefroren; K.-o.-Phase gestartet.");
        await renderCampTournaments(campId, tournamentId);
      } catch (error) {
        button.disabled = false;
        showNotice(error.message, true);
      }
    });
    document.querySelector("#open-group-assignment-modal")?.addEventListener("click", () => {
      openGroupAssignmentModal(tournamentId, campId, tournament);
    });
    document.querySelector("#import-groups-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (tournament.teams.length && !await confirmDialog("Der Import ersetzt alle derzeitigen Turnierteams und ihre Aufstellungen. Fortfahren?")) return;
      try {
        const imported = await api(`/api/camps/${campId}/tournaments/${tournamentId}/import-groups`, {
          method: "POST", body: JSON.stringify({ sessionId: document.querySelector("#import-session").value })
        });
        showNotice(`${imported.importedTeams} Teams samt Spieler/innen übernommen.`);
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    });
    document.querySelector("#new-tournament-team")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams`, {
          method: "POST", body: JSON.stringify({ name: new FormData(event.currentTarget).get("name") })
        });
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    });
    document.querySelectorAll(".rename-tournament-team").forEach((form) => form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const teamId = form.closest(".tournament-team").dataset.teamId;
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${teamId}`, {
          method: "PUT", body: JSON.stringify({ name: new FormData(form).get("name") })
        });
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    }));
    document.querySelectorAll(".delete-tournament-team").forEach((button) => button.addEventListener("click", async () => {
      if (!await confirmDialog("Team und alle Spieler/innen-Zuweisungen löschen?")) return;
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${button.dataset.id}`, { method: "DELETE" });
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    }));
    document.querySelectorAll(".add-tournament-member").forEach((form) => form.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${form.dataset.teamId}/members`, {
          method: "POST", body: JSON.stringify({ registrationId: new FormData(form).get("registrationId") })
        });
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    }));
    document.querySelectorAll(".remove-tournament-member").forEach((button) => button.addEventListener("click", async () => {
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${button.dataset.teamId}/members/${button.dataset.registrationId}`, { method: "DELETE" });
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    }));
    document.querySelector("#open-player-assignment-modal")?.addEventListener("click", () => {
      openPlayerAssignmentModal(tournamentId, campId, tournament);
    });
    document.querySelector("#generate-tournament-matches").addEventListener("click", async () => {
      if (!await confirmDialog("Den Spielplan jetzt erzeugen? Teams und Aufstellungen können danach nicht mehr geändert werden.")) return;
      try {
        const generated = await api(`/api/camps/${campId}/tournaments/${tournamentId}/generate-matches`, {
          method: "POST", body: "{}"
        });
        showNotice(`${generated.matchCount} Spiele in ${generated.roundCount} Runden erstellt.`);
        await renderCampTournaments(campId, tournamentId);
      } catch (error) { showNotice(error.message, true); }
    });
    document.querySelectorAll(".save-tournament-match").forEach((button) => button.addEventListener("click", async () => {
      const row = button.closest("[data-match-id]");
      const homeScore = row.querySelector('[name="homeScore"]').value;
      const awayScore = row.querySelector('[name="awayScore"]').value;
      const currentMatch = tournament.matches.find((match) => match.id === button.dataset.id);
      const updatedHomeScore = homeScore === "" ? null : Number(homeScore);
      const updatedAwayScore = awayScore === "" ? null : Number(awayScore);
      if ((updatedHomeScore === null) !== (updatedAwayScore === null)) {
        showNotice("Bitte beide Tore eintragen oder beide Ergebnisfelder leeren.", true);
        return;
      }
      const oldWinner = currentMatch.homeScore === null || currentMatch.awayScore === null ? null
        : currentMatch.homeScore > currentMatch.awayScore ? currentMatch.homeTeamId : currentMatch.awayTeamId;
      const newWinner = updatedHomeScore === null || updatedAwayScore === null ? null
        : updatedHomeScore > updatedAwayScore ? currentMatch.homeTeamId : currentMatch.awayTeamId;
      const hasScoredResult = (match) => match.homeScore !== null || match.awayScore !== null;
      const resetDependent = oldWinner !== newWinner && (
        tournament.system === "singleElimination"
          ? tournament.matches.some((match) => match.round > currentMatch.round && hasScoredResult(match))
          : tournament.system === "worldCup" && currentMatch.bracket === "winners"
            ? tournament.matches.some((match) => hasScoredResult(match) &&
              ((match.bracket === "winners" && match.round > currentMatch.round) ||
                (match.bracket === "thirdPlace" && match.round < Math.max(...tournament.matches
                  .filter((candidate) => candidate.bracket === "winners").map((candidate) => candidate.round)))))
          : tournament.system === "doubleElimination" && tournament.matches.some((match) => {
            if (!hasScoredResult(match)) return false;
            if (currentMatch.bracket === "winners") {
              const firstAffectedLosersRound = currentMatch.round === 1 ? 1 : 2 * currentMatch.round - 2;
              return (match.bracket === "winners" && match.round > currentMatch.round) ||
                (match.bracket === "losers" && match.round >= firstAffectedLosersRound) ||
                match.bracket === "final";
            }
            if (currentMatch.bracket === "losers") {
              return (match.bracket === "losers" && match.round > currentMatch.round) || match.bracket === "final";
            }
            return match.bracket === "final" && match.round > currentMatch.round;
          })
      );
      if (resetDependent && !await confirmDialog("Der geänderte Sieger macht spätere Ergebnisse ungültig. Alle Ergebnisse der späteren Runden werden zurückgesetzt. Fortfahren?")) return;
      button.disabled = true;
      button.textContent = "Speichert…";
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/matches/${button.dataset.id}`, {
          method: "PUT",
          body: JSON.stringify({
            homeScore: updatedHomeScore,
            awayScore: updatedAwayScore,
            court: Number(row.querySelector('[name="court"]').value),
            resetDependent
          })
        });
        showNotice(resetDependent ? "Spielstand gespeichert; spätere Runden wurden zurückgesetzt." : "Spielstand gespeichert.");
        await renderCampTournaments(campId, tournamentId);
      } catch (error) {
        button.disabled = false;
        button.textContent = "Speichern";
        showNotice(error.message, true);
      }
    }));
    return;
  }

  appRoot.innerHTML = `
    ${campMenuMarkup(camp, "tournaments")}
    <section class="camp-content camp-module-content">
      <section class="page-heading"><div><h2>Turniere</h2><p class="muted">Liga-Spielpläne, Spielergebnisse und Tabellen für dieses Camp verwalten.</p></div></section>
      <form id="create-tournament" class="panel"><h3>Turnier anlegen</h3><div class="form-grid">
        <div class="field"><label for="tournament-name">Name</label><input id="tournament-name" name="name" maxlength="120" required placeholder="z. B. Abschlussturnier"></div>
        <div class="field"><label for="tournament-system">System</label><select id="tournament-system" name="system"><option value="roundRobin">Liga / Round-Robin</option><option value="singleElimination">Einfaches K.-o.</option><option value="doubleElimination">Double-K.-o.</option><option value="worldCup">WM-Modus</option></select></div>
        <div class="field"><label for="tournament-team-count">Anzahl Teams</label><input id="tournament-team-count" name="teamCount" type="number" min="2" max="32" value="4" required></div>
        <div class="field"><label for="tournament-team-size">Mannschaftsgröße</label><input id="tournament-team-size" name="teamSize" type="number" min="1" max="30" value="8" required></div>
        <div class="field"><label for="tournament-venue-count">Verfügbare Plätze</label><input id="tournament-venue-count" name="venueCount" type="number" min="1" max="32" value="2" required></div>
        <div class="field world-cup-setting" hidden><label for="tournament-group-size">Teams pro Gruppe (max.)</label><input id="tournament-group-size" name="groupSize" type="number" min="2" max="16" value="4"></div>
        <div class="field world-cup-setting" hidden><label for="tournament-qualifiers">Qualifizierte je Gruppe</label><input id="tournament-qualifiers" name="qualifiersPerGroup" type="number" min="1" max="16" value="2"></div>
        <div class="field"><label for="tournament-start-date">Turniertag</label><input id="tournament-start-date" name="startDate" type="date" value="${escapeHtml(camp.startsOn)}" required></div>
        <div class="field"><label for="tournament-start-time">Startzeit (24 Std.)</label>${timeInput("tournament-start-time", "startTime", "09:00")}</div>
        <div class="field"><label for="tournament-match-duration">Minuten je Partie</label><input id="tournament-match-duration" name="matchDurationMinutes" type="number" min="1" max="300" value="15" required></div>
        <div class="field"><label for="tournament-break">Wechsel-/Pufferzeit je Feld</label><input id="tournament-break" name="breakMinutes" type="number" min="0" max="240" value="5" required></div>
      </div><div class="form-actions"><button class="button primary" type="submit">Turnier erstellen</button></div></form>
      ${result.tournaments.length ? `<div class="table-wrap"><table><thead><tr><th>Turnier</th><th>Teams</th><th>Spiele</th><th>Aktionen</th></tr></thead><tbody>
        ${result.tournaments.map((tournament) => `<tr><td>${escapeHtml(tournament.name)}</td><td>${tournament.actualTeamCount}/${tournament.teamCount}</td><td>${tournament.matchCount}</td><td>
          <div class="actions"><button class="button open-tournament" data-id="${tournament.id}">Öffnen</button><button class="button danger delete-tournament" data-id="${tournament.id}">Löschen</button></div></td></tr>`).join("")}
      </tbody></table></div>` : `<div class="panel empty">Noch keine Turniere angelegt.</div>`}
    </section>`;
  wireCampMenu(campId, "tournaments");
  const systemPicker = document.querySelector("#tournament-system");
  const updateWorldCupFields = () => document.querySelectorAll(".world-cup-setting")
    .forEach((field) => { field.hidden = systemPicker.value !== "worldCup"; });
  systemPicker.addEventListener("change", updateWorldCupFields);
  updateWorldCupFields();
  document.querySelector("#create-tournament").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    try {
      const created = await api(`/api/camps/${campId}/tournaments`, {
        method: "POST",
        body: JSON.stringify({
          name: values.get("name"),
          system: values.get("system"),
          teamCount: Number(values.get("teamCount")),
          teamSize: Number(values.get("teamSize")),
          venueCount: Number(values.get("venueCount")),
          groupSize: Number(values.get("groupSize")),
          qualifiersPerGroup: Number(values.get("qualifiersPerGroup")),
          matchDurationMinutes: Number(values.get("matchDurationMinutes")),
          breakMinutes: Number(values.get("breakMinutes")),
          startDate: values.get("startDate"),
          startTime: values.get("startTime")
        })
      });
      showNotice("Turnier erstellt.");
      navigateCampModule(campId, "tournaments", created.tournament.id);
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".open-tournament").forEach((button) => button.addEventListener("click", () =>
    navigateCampModule(campId, "tournaments", button.dataset.id)));
  document.querySelectorAll(".delete-tournament").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Turnier einschließlich Teams, Spielen und Ergebnissen löschen?")) return;
    try {
      await api(`/api/camps/${campId}/tournaments/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Turnier gelöscht.");
      await renderCampTournaments(campId);
    } catch (error) { showNotice(error.message, true); }
  }));
}

function renderGroupPreview(teams, options) {
  const container = document.querySelector("#group-preview");
  const mode = document.querySelector("#group-mode").value;
  const eventDate = document.querySelector("#group-event-date").value;
  container.innerHTML = `
    <section class="panel group-preview">
      <div class="group-section-heading"><div><h3>Teamvorschau</h3><p class="muted">Ziehe Personen zwischen Teams oder nutze die Team-Auswahl neben dem Namen.</p></div>
        <button type="button" class="button primary" id="save-groups">${options.sessionId ? "Sitzung aktualisieren" : "Gruppierung speichern"}</button></div>
      <div class="group-teams">${teams.map((team, teamIndex) => `
        <article class="group-team" data-team-index="${teamIndex}">
          <div class="group-team-heading"><input class="group-team-name" maxlength="80" aria-label="Teamname" value="${escapeHtml(team.name)}">
            <span class="pill">${team.members.length} ${team.members.length === 1 ? "Person" : "Personen"}</span></div>
          <div class="team-stats"><span>Skill gesamt: <strong>${team.members.reduce((sum, person) => sum + Number(mode === "temporarySkill" ? person.temporarySkill ?? person.skill : person.skill), 0)}</strong></span>
            <span>Ø Alter: <strong>${team.members.length ? (team.members.reduce((sum, person) => sum + groupAge(person.birthDate, eventDate), 0) / team.members.length).toFixed(1) : "–"}</strong></span></div>
          <div class="group-member-list" data-team-index="${teamIndex}">
            ${team.members.map((member) => groupMemberMarkup(member, teamIndex, teams.length)).join("")}
          </div>
        </article>`).join("")}</div>
    </section>`;

  const redraw = () => renderGroupPreview(teams, options);
  container.querySelectorAll(".group-member").forEach((memberElement) => {
    memberElement.addEventListener("dragstart", (event) => {
      event.dataTransfer.setData("text/plain", memberElement.dataset.memberKey);
      event.dataTransfer.effectAllowed = "move";
    });
    memberElement.querySelector(".member-team-select").addEventListener("change", (event) => {
      moveGroupMember(teams, memberElement.dataset.memberKey, Number(event.currentTarget.value));
      redraw();
    });
  });
  container.querySelectorAll(".group-member-list").forEach((list) => {
    list.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    });
    list.addEventListener("drop", (event) => {
      event.preventDefault();
      moveGroupMember(teams, event.dataTransfer.getData("text/plain"), Number(list.dataset.teamIndex));
      redraw();
    });
  });
  container.querySelectorAll(".group-team-name").forEach((input, teamIndex) => input.addEventListener("input", () => {
    teams[teamIndex].name = input.value;
  }));
  container.querySelector("#save-groups").addEventListener("click", async () => {
    const name = document.querySelector("#group-name").value.trim();
    if (!name) {
      showNotice("Bitte einen Namen für die Gruppierung eingeben.", true);
      document.querySelector("#group-name").focus();
      return;
    }
    const payload = {
      name,
      mode,
      eventDate,
      teamCount: teams.length,
      includeAbsent: options.includeAbsent,
      teams: teams.map((team, index) => ({
        name: container.querySelectorAll(".group-team-name")[index].value.trim(),
        members: team.members.map((member) => ({
          registrationId: member.registrationId ?? null,
          participantId: member.registrationId ? null : (member.participantId ?? null),
          temporarySkill: member.temporarySkill === null ? null : Number(member.temporarySkill)
        }))
      }))
    };
    try {
      await api(options.sessionId
        ? `/api/camps/${options.campId}/groups/${options.sessionId}`
        : `/api/camps/${options.campId}/groups`, {
        method: options.sessionId ? "PUT" : "POST",
        body: JSON.stringify(payload)
      });
      showNotice(options.sessionId ? "Gruppierung aktualisiert." : "Gruppierung gespeichert.");
      options.onSaved();
    } catch (error) { showNotice(error.message, true); }
  });
}

function groupMemberMarkup(member, teamIndex, teamCount) {
  const memberKey = member.registrationId ? `r:${member.registrationId}` : `p:${member.participantId}`;
  return `<div class="group-member" draggable="true" data-member-key="${memberKey}">
    <span class="drag-grip" aria-hidden="true">⠿</span>
    <span class="group-member-name">${escapeHtml(member.lastName)}, ${escapeHtml(member.firstName)}${member.registrationId ? "" : " <span class=\"pill\">Trainer</span>"} <small>Alter ${groupAge(member.birthDate, document.querySelector("#group-event-date").value)} · Skill ${member.skill}</small></span>
    <select class="member-team-select" aria-label="Team für ${escapeHtml(member.firstName)} ${escapeHtml(member.lastName)}">
      ${Array.from({ length: teamCount }, (_, index) => `<option value="${index}" ${index === teamIndex ? "selected" : ""}>Team ${index + 1}</option>`).join("")}
    </select>
  </div>`;
}

function moveGroupMember(teams, memberKey, toTeamIndex) {
  let member;
  for (const team of teams) {
    const index = team.members.findIndex((item) =>
      (item.registrationId ? `r:${item.registrationId}` : `p:${item.participantId}`) === memberKey);
    if (index !== -1) {
      [member] = team.members.splice(index, 1);
      break;
    }
  }
  if (member && teams[toTeamIndex]) teams[toTeamIndex].members.push(member);
}

function groupAge(birthDate, eventDate) {
  const [birthYear, birthMonth, birthDay] = birthDate.split("-").map(Number);
  const [eventYear, eventMonth, eventDay] = eventDate.split("-").map(Number);
  return eventYear - birthYear - (eventMonth < birthMonth || (eventMonth === birthMonth && eventDay < birthDay) ? 1 : 0);
}

function groupModeLabel(mode) {
  return ({
    skill: "Skill (ausgewogen)",
    temporarySkill: "Temporärer Skill (ausgewogen)",
    skillDescending: "Skill (beste → schwächste)",
    temporarySkillDescending: "Temporärer Skill (beste → schwächste)",
    age: "Alter (ausgewogen)",
    ageDescending: "Alter (älteste → jüngste)",
    random: "Zufall"
  })[mode] ?? mode;
}

async function renderEmailManagement() {
  const settings = await api("/api/admin/email-settings");
  const templateLabels = {
    receipt: "Eingangsbestätigung",
    approved: "Aufnahmebestätigung",
    rejected: "Ablehnung",
    payment: "Zahlungsbestätigung",
    waitlist: "Wartelisten-Bestätigung",
    waitlistPromoted: "Nachrücken von der Warteliste"
  };
  const campaigns = settings.campaigns.map((campaign) => `<tr>
    <td>${escapeHtml(campaign.subject)}</td><td>${dateTime(campaign.createdAt)}</td>
    <td>${campaign.sentCount}/${campaign.recipientCount}</td>
    <td>${escapeHtml(campaign.audience === "newsletter" ? "Newsletter" : campaign.audience === "all" ? "Alle Camps" :
      campaign.audience === "paid" ? `${campaign.campTitle || "Camp"} · bezahlt` :
        campaign.audience === "unpaid" ? `${campaign.campTitle || "Camp"} · nicht bezahlt` :
          campaign.campTitle || "Camp")}</td>
    <td>${campaign.failedCount ? `${campaign.failedCount} fehlgeschlagen` : campaign.status === "sent" ? "Versendet" : "Fehlgeschlagen"}</td>
  </tr>`).join("");
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>E-Mail & Newsletter</h1>
      <p class="muted">Automatische Camp-Mails anpassen und Neuigkeiten an bestätigte Newsletter-Abos senden.</p></div>
      <button class="button" id="email-users">Benutzerverwaltung</button></section>
    <section class="panel newsletter-compose"><div class="toolbar"><div><h2>E-Mail verfassen</h2>
      <p class="muted">Wähle zwingend eine Empfängergruppe. Werbung/Neuigkeiten gehen ausschließlich an bestätigte Newsletter-Abos; Camp-Gruppen sind für organisatorische Mitteilungen.</p></div></div>
      <form id="newsletter-import-form" class="newsletter-import-form">
        <div class="field full"><label for="newsletter-import-addresses">E-Mail-Adressen zum Newsletter hinzufügen</label>
          <textarea id="newsletter-import-addresses" name="addresses" rows="3" maxlength="30000"
            placeholder="name@example.de; zweiter@example.de" required ${settings.smtpConfigured ? "" : "disabled"}></textarea>
          <span class="muted">Mit Semikolon oder Zeilenumbruch trennen. Für jede neue oder abgemeldete Adresse wird eine Bestätigungsmail versendet. Der Import aktiviert kein Abo ohne Bestätigung.</span></div>
        <div class="form-actions"><button class="button" type="submit" ${settings.smtpConfigured ? "" : "disabled"}>E-Mail-Adressen zum Newsletter hinzufügen</button></div>
      </form>
      <form id="newsletter-compose-form"><div class="form-grid">
        <div class="field full"><label for="newsletter-audience">Empfängergruppe <span aria-hidden="true">*</span></label>
          <select id="newsletter-audience" name="audience" required ${settings.smtpConfigured ? "" : "disabled"}>
            <option value="">Bitte auswählen …</option>
            <option value="all">An alle (aktive Camp-Anmeldungen aller Camps)</option>
            <option value="camp">An alle Camp-Mitglieder</option>
            <option value="paid">An alle Camp-Mitglieder im Zustand bezahlt</option>
            <option value="unpaid">An alle Camp-Mitglieder im Zustand nicht bezahlt</option>
            <option value="newsletter">An alle aus dem Newsletter (bestätigte Abos)</option>
          </select></div>
        <div class="field full" id="newsletter-camp-field" hidden><label for="newsletter-camp">Camp auswählen <span aria-hidden="true">*</span></label>
          <select id="newsletter-camp" ${settings.smtpConfigured ? "" : "disabled"}>
            <option value="">Bitte Camp auswählen …</option>
            ${settings.camps.map((camp) => `<option value="${camp.id}">${escapeHtml(camp.title)}</option>`).join("")}
          </select></div>
        <p id="newsletter-audience-count" class="muted full">Bitte eine Empfängergruppe auswählen.</p>
        <div class="field full"><label for="newsletter-subject">Betreff</label>
          <input id="newsletter-subject" name="subject" maxlength="200" required ${settings.smtpConfigured ? "" : "disabled"}></div>
        <div class="field full"><label for="newsletter-body">Nachricht</label>
          <textarea id="newsletter-body" name="body" rows="14" maxlength="20000" required ${settings.smtpConfigured ? "" : "disabled"}></textarea>
          <span class="muted">Markdown: # Überschrift · **fett** · *kursiv* · - Liste · [Link](https://…) · Absätze mit Leerzeile trennen. HTML-Code wird als Text behandelt.</span></div>
        <div class="field full newsletter-image-tools"><label for="newsletter-image-file">Bild einfügen (JPEG, PNG oder GIF, max. 4 MB)</label>
          <input id="newsletter-image-file" type="file" accept="image/jpeg,image/png,image/gif" ${settings.smtpConfigured ? "" : "disabled"}>
          <label for="newsletter-image-alt">Alternativtext</label>
          <input id="newsletter-image-alt" maxlength="200" placeholder="Kurze Bildbeschreibung">
          <div class="actions"><button class="button" type="button" id="newsletter-insert-image" ${settings.smtpConfigured ? "" : "disabled"}>Bild hochladen und an Cursorposition einfügen</button></div>
          <span class="muted">Das Bild wird beim Versand direkt in die E-Mail eingebettet.</span></div>
      </div>
      <details class="newsletter-preview"><summary>Vorschau</summary>
        <h3 id="newsletter-preview-subject">Betreff-Vorschau</h3>
        <article id="newsletter-preview-body" class="newsletter-preview-body"></article></details>
      <div class="form-actions"><button class="button primary" type="submit"
        id="newsletter-send" disabled>E-Mail senden</button></div>
      ${settings.smtpConfigured ? "" : `<p class="muted">SMTP ist nicht konfiguriert; der Versand ist deaktiviert.</p>`}
    </form></section>
    <section class="toolbar"><h2>Automatische Camp-E-Mails</h2></section>
    <p class="muted">Platzhalter stehen in doppelten geschweiften Klammern. Dynamische Camp- und Anmeldedaten bleiben dadurch erhalten.</p>
    ${Object.entries(templateLabels).map(([type, label]) => {
      const template = settings.templates[type];
      const variables = Object.entries(settings.placeholders[type]).map(([key, description]) =>
        `<li><code>{{${escapeHtml(key)}}}</code> – ${escapeHtml(description)}</li>`).join("");
      return `<section class="panel email-template-panel"><h3>${label}</h3>
        <form class="email-template-form" data-type="${type}"><div class="form-grid">
          <div class="field full"><label for="mail-subject-${type}">Betreff</label>
            <input id="mail-subject-${type}" name="subject" maxlength="200" required value="${escapeHtml(template.subject)}"></div>
          <div class="field full"><label for="mail-body-${type}">Nachricht</label>
            <textarea id="mail-body-${type}" name="body" rows="10" maxlength="20000" required>${escapeHtml(template.body)}</textarea></div>
        </div><details><summary>Verfügbare Platzhalter</summary><ul>${variables}</ul></details>
        <div class="form-actions"><button class="button primary" type="submit">Vorlage speichern</button></div></form>
      </section>`;
    }).join("")}
    <section class="toolbar"><h2>Letzte E-Mails</h2></section>
    ${campaigns ? `<div class="table-wrap"><table><thead><tr><th>Betreff</th><th>Gesendet am</th><th>Erfolgreich</th><th>Empfängergruppe</th><th>Status</th></tr></thead><tbody>${campaigns}</tbody></table></div>` :
      `<div class="panel empty">Noch keine E-Mails versendet.</div>`}`;
  document.querySelector("#email-users").addEventListener("click", () => navigateAppRoute("users"));
  const newsletterForm = document.querySelector("#newsletter-compose-form");
  const subjectInput = newsletterForm.querySelector("#newsletter-subject");
  const bodyInput = newsletterForm.querySelector("#newsletter-body");
  const previewSubject = newsletterForm.querySelector("#newsletter-preview-subject");
  const previewBody = newsletterForm.querySelector("#newsletter-preview-body");
  const audienceSelect = newsletterForm.querySelector("#newsletter-audience");
  const campField = newsletterForm.querySelector("#newsletter-camp-field");
  const campSelect = newsletterForm.querySelector("#newsletter-camp");
  const recipientCount = newsletterForm.querySelector("#newsletter-audience-count");
  const sendButton = newsletterForm.querySelector("#newsletter-send");
  const importForm = document.querySelector("#newsletter-import-form");
  let currentRecipientCount = 0;
  let currentMissingEmailCount = 0;
  let audienceRequest = 0;
  let previewRequest = 0;
  let previewTimer;
  const updateAudience = async () => {
    const requestId = ++audienceRequest;
    const audience = audienceSelect.value;
    const campAudience = ["camp", "paid", "unpaid"].includes(audience);
    campField.hidden = !campAudience;
    campSelect.required = campAudience;
    if (!campAudience) campSelect.value = "";
    sendButton.disabled = true;
    if (!audience || (campAudience && !campSelect.value)) {
      currentRecipientCount = 0;
      currentMissingEmailCount = 0;
      recipientCount.textContent = campAudience ? "Bitte ein Camp auswählen." : "Bitte eine Empfängergruppe auswählen.";
      return;
    }
    const query = new URLSearchParams({ audience });
    if (campAudience) query.set("campId", campSelect.value);
    try {
      const result = await api(`/api/admin/newsletter/audience?${query.toString()}`);
      if (requestId !== audienceRequest) return;
      currentRecipientCount = result.recipientCount;
      currentMissingEmailCount = result.missingEmailCount;
      recipientCount.textContent = `Empfänger: ${currentRecipientCount}` +
        (currentMissingEmailCount ? ` · ${currentMissingEmailCount} aktive Anmeldung(en) ohne E-Mail-Adresse` : "") + ".";
      sendButton.disabled = !settings.smtpConfigured || currentRecipientCount === 0;
      sendButton.textContent = audience === "newsletter" ? "An bestätigte Newsletter-Abos senden" : "Camp-Mitteilung senden";
    } catch (error) {
      if (requestId !== audienceRequest) return;
      currentRecipientCount = 0;
      sendButton.disabled = true;
      recipientCount.textContent = error.message;
      showNotice(error.message, true);
    }
  };
  const updatePreview = () => {
    previewSubject.textContent = subjectInput.value || "Betreff-Vorschau";
    const requestId = ++previewRequest;
    window.clearTimeout(previewTimer);
    previewTimer = window.setTimeout(async () => {
      try {
        const result = await api("/api/admin/newsletter/preview", {
          method: "POST",
          body: JSON.stringify({ body: bodyInput.value })
        });
        if (requestId === previewRequest) previewBody.innerHTML = result.html;
      } catch (error) {
        if (requestId === previewRequest) {
          previewBody.textContent = error.message;
          showNotice(error.message, true);
        }
      }
    }, 180);
  };
  newsletterForm.addEventListener("input", updatePreview);
  audienceSelect.addEventListener("change", updateAudience);
  campSelect.addEventListener("change", updateAudience);
  updateAudience();
  importForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const addresses = importForm.querySelector("#newsletter-import-addresses");
    const button = importForm.querySelector("button[type=submit]");
    if (!await confirmDialog("Für alle neuen oder abgemeldeten Adressen werden Bestätigungsmails angefordert. Fortfahren?")) return;
    button.disabled = true;
    try {
      const result = await api("/api/admin/newsletter/import", {
        method: "POST",
        body: JSON.stringify({ addresses: addresses.value })
      });
      addresses.value = "";
      if (result.failedAddresses.length) {
        showNotice(`${result.message} Fehlgeschlagen: ${result.failedAddresses.map((item) => item.email).join(", ")}`, true);
      } else showNotice(result.message);
      await renderEmailManagement();
    } catch (error) { showNotice(error.message, true); }
    finally { button.disabled = !settings.smtpConfigured; }
  });
  newsletterForm.querySelector("#newsletter-insert-image").addEventListener("click", async () => {
    const imageInput = newsletterForm.querySelector("#newsletter-image-file");
    const imageFile = imageInput.files[0];
    if (!imageFile) {
      showNotice("Bitte zuerst ein Bild auswählen.", true);
      return;
    }
    if (imageFile.size > 4 * 1024 * 1024) {
      showNotice("Das Bild darf höchstens 4 MB groß sein.", true);
      return;
    }
    const button = newsletterForm.querySelector("#newsletter-insert-image");
    button.disabled = true;
    try {
      const upload = new FormData();
      upload.append("image", imageFile);
      const result = await api("/api/admin/newsletter/images", { method: "POST", body: upload });
      const altText = newsletterForm.querySelector("#newsletter-image-alt").value.trim() ||
        imageFile.name.replace(/\.[^.]+$/, "");
      const marker = `![${altText.replace(/[\]\r\n]/g, " ")}](newsletter-image:${result.id})`;
      const start = bodyInput.selectionStart;
      const end = bodyInput.selectionEnd;
      bodyInput.setRangeText(marker, start, end, "end");
      bodyInput.focus();
      updatePreview();
      imageInput.value = "";
      showNotice("Bild eingefügt. Es wird beim Newsletter-Versand eingebettet.");
    } catch (error) { showNotice(error.message, true); }
    finally { button.disabled = !settings.smtpConfigured; }
  });
  newsletterForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const audience = audienceSelect.value;
    const campaignLabel = audience === "newsletter" ? "Newsletter" : "Camp-Mitteilung";
    if (!await confirmDialog(`${campaignLabel} an ${currentRecipientCount} Empfänger senden?`)) return;
    try {
      const result = await api("/api/admin/newsletter/send", {
        method: "POST",
        body: JSON.stringify({
          subject: subjectInput.value,
          body: bodyInput.value,
          audience,
          ...(campSelect.value ? { campId: campSelect.value } : {})
        })
      });
      const failedRecipientSummary = result.failedRecipients.slice(0, 5)
        .map((item) => `${item.email}: ${item.error}`).join("; ");
      showNotice(failedRecipientSummary ? `${result.message} ${failedRecipientSummary}` : result.message, result.failedCount > 0);
      await renderEmailManagement();
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".email-template-form").forEach((form) => form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(form);
    try {
      await api(`/api/admin/email-templates/${form.dataset.type}`, {
        method: "PUT",
        body: JSON.stringify({ subject: formData.get("subject"), body: formData.get("body") })
      });
      showNotice(`${templateLabels[form.dataset.type]} gespeichert.`);
    } catch (error) { showNotice(error.message, true); }
  }));
}

async function renderUsers() {
  const [{ users }, smtp] = await Promise.all([
    api("/api/admin/users"),
    api("/api/admin/smtp-status")
  ]);
  appRoot.innerHTML = `
    <section class="page-heading"><div><h1>Benutzerverwaltung</h1><p class="muted">Konten und Rollen für Mitarbeitende verwalten.</p></div>
      <button class="button" id="users-dashboard">Zum Dashboard</button></section>
    <section class="panel form-card admin-smtp-panel"><h2>E-Mail-Versand (SMTP)</h2>
      <p class="muted">Status: <strong id="smtp-status">${smtp.configured ? "Konfiguration vorhanden" : "Nicht konfiguriert"}</strong>.
        Zugangsdaten werden ausschließlich auf dem Server verwaltet.</p>
      <form id="smtp-test-form"><div class="form-grid">
        <div class="field full"><label for="smtp-test-email">Testmail senden an</label>
          <input id="smtp-test-email" name="email" type="email" maxlength="254" autocomplete="email" required
            ${smtp.configured ? "" : "disabled"}></div>
      </div><div class="form-actions"><button class="button primary" type="submit" ${smtp.configured ? "" : "disabled"}>Verbindung prüfen und Testmail senden</button></div></form>
      <p id="smtp-test-result" class="muted" role="status" aria-live="polite"></p>
    </section>
    <section class="panel form-card admin-smtp-panel"><h2>Daten-Backup</h2>
      <p class="muted">Erstellt eine konsistente Sicherung der Datenbank (über VACUUM INTO) und der hochgeladenen Dateien.
        Backups älter als 28 Tage werden automatisch entfernt. Für laufende Backups kann zusätzlich ein geplanter Host-Job eingerichtet werden.</p>
      <div class="form-actions"><button class="button primary" type="button" id="create-backup">Jetzt sichern</button></div>
      <p id="backup-result" class="muted" role="status" aria-live="polite"></p>
    </section>
    <section class="panel form-card"><h2>Benutzerkonto anlegen</h2>
      <form id="create-user-form"><div class="form-grid">
        <div class="field"><label for="new-username">Benutzername</label><input id="new-username" name="username" required minlength="3" maxlength="80" autocomplete="off"></div>
        <div class="field"><label for="new-role">Rolle</label><select id="new-role" name="role"><option value="user">Benutzer</option><option value="admin">Administrator</option></select></div>
        <div class="field full"><label for="new-user-password">Startpasswort (mindestens 12 Zeichen)</label><input id="new-user-password" name="password" type="password" required minlength="12" maxlength="200" autocomplete="new-password"></div>
      </div><div class="form-actions"><button class="button primary" type="submit">Konto anlegen</button></div></form>
    </section>
    <section class="toolbar"><h2>Konten</h2></section>
    ${users.length ? `<div class="table-wrap"><table><thead><tr><th>Benutzername</th><th>Rolle</th><th>Angelegt</th><th>Aktionen</th></tr></thead><tbody>
      ${users.map((user) => `<tr><td>${escapeHtml(user.username)}${user.id === currentUser.id ? " (du)" : ""}</td>
        <td><select class="user-role" data-id="${user.id}" aria-label="Rolle für ${escapeHtml(user.username)}">
          <option value="user" ${user.role === "user" ? "selected" : ""}>Benutzer</option>
          <option value="admin" ${user.role === "admin" ? "selected" : ""}>Administrator</option></select></td>
        <td>${dateTime(user.createdAt)}</td>
        <td><div class="actions">${user.id !== currentUser.id ? `<button class="button reset-user-password" data-id="${user.id}">Passwort zurücksetzen</button><button class="button danger delete-user" data-id="${user.id}">Löschen</button>` : "Eigenes Passwort über „Passwort ändern“ aktualisieren"}</div></td>
      </tr>`).join("")}</tbody></table></div>` : `<div class="panel empty">Keine Benutzerkonten vorhanden.</div>`}`;
  document.querySelector("#users-dashboard").addEventListener("click", () => navigateAppRoute("dashboard"));
  document.querySelector("#create-backup").addEventListener("click", async () => {
    const result = document.querySelector("#backup-result");
    const button = document.querySelector("#create-backup");
    button.disabled = true;
    result.textContent = "Backup wird erstellt …";
    try {
      const response = await api("/api/admin/backup", { method: "POST", body: "{}" });
      result.textContent = `${response.message} Gespeichert unter: ${response.databasePath}`;
    } catch (error) {
      result.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  document.querySelector("#smtp-test-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const result = document.querySelector("#smtp-test-result");
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    result.textContent = "SMTP-Verbindung wird geprüft und Testmail gesendet …";
    try {
      await api("/api/admin/smtp-test", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email") })
      });
      result.textContent = "SMTP-Verbindung erfolgreich; Testmail wurde versendet.";
      showNotice("SMTP-Testmail erfolgreich versendet.");
    } catch (error) {
      result.textContent = error.message;
      showNotice(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  document.querySelector("#create-user-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({
          username: form.get("username"),
          password: form.get("password"),
          role: form.get("role")
        })
      });
      showNotice("Benutzerkonto angelegt.");
      await renderUsers();
    } catch (error) { showNotice(error.message, true); }
  });
  document.querySelectorAll(".user-role").forEach((select) => select.addEventListener("change", async () => {
    try {
      await api(`/api/admin/users/${select.dataset.id}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role: select.value })
      });
      if (select.dataset.id === currentUser.id) {
        currentUser.role = select.value;
        setNav();
      }
      showNotice("Benutzerrolle aktualisiert.");
      await renderUsers();
    } catch (error) {
      showNotice(error.message, true);
      await renderUsers();
    }
  }));
  document.querySelectorAll(".reset-user-password").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Ein neues temporäres Passwort erzeugen? Bestehende Sitzungen dieses Kontos werden beendet.")) return;
    try {
      const result = await api(`/api/admin/users/${button.dataset.id}/reset-password`, { method: "POST", body: "{}" });
      await showTemporaryPasswordDialog(result.temporaryPassword);
      showNotice("Passwort zurückgesetzt; bestehende Sitzungen wurden beendet.");
    } catch (error) { showNotice(error.message, true); }
  }));
  document.querySelectorAll(".delete-user").forEach((button) => button.addEventListener("click", async () => {
    if (!await confirmDialog("Benutzerkonto endgültig löschen?")) return;
    try {
      await api(`/api/admin/users/${button.dataset.id}`, { method: "DELETE" });
      showNotice("Benutzerkonto gelöscht.");
      await renderUsers();
    } catch (error) { showNotice(error.message, true); }
  }));
}

function renderPasswordForm() {
  appRoot.innerHTML = `
    <section class="panel form-card"><h1>Passwort ändern</h1>
      <form id="password-form">
        <div class="field"><label for="current-password">Aktuelles Passwort</label><input id="current-password" name="currentPassword" type="password" autocomplete="current-password" required></div>
        <div class="field" style="margin-top:.8rem"><label for="new-password">Neues Passwort (mindestens 12 Zeichen)</label><input id="new-password" name="newPassword" type="password" autocomplete="new-password" minlength="12" maxlength="200" required></div>
        <div class="form-actions"><button class="button" type="button" id="password-cancel">Abbrechen</button><button class="button primary" type="submit">Passwort speichern</button></div>
      </form>
    </section>`;
  document.querySelector("#password-cancel").addEventListener("click", () => restoreAppRoute());
  document.querySelector("#password-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: form.get("currentPassword"),
          newPassword: form.get("newPassword")
        })
      });
      csrfToken = result.csrfToken;
      state.csrfToken = csrfToken;
      showNotice("Passwort geändert. Andere Sitzungen dieses Kontos wurden beendet.");
      await restoreAppRoute();
    } catch (error) { showNotice(error.message, true); }
  });
}

function renderCampForm(camp = null) {
  const value = (key, fallback = "") => escapeHtml(camp?.[key] ?? fallback);
  appRoot.innerHTML = `
    <section class="panel form-card">
      <h1>${camp ? "Camp bearbeiten" : "Camp anlegen"}</h1>
      <form id="camp-form">
        <div class="form-grid">
          <div class="field full"><label for="title">Titel</label><input id="title" name="title" required maxlength="120" value="${value("title")}"></div>
          <div class="field full"><label for="club">Verein</label><input id="club" name="club" maxlength="160" placeholder="z. B. SG Westum/Löhndorf" value="${value("club")}"></div>
          <div class="field full"><label for="location">Veranstaltungsort</label><input id="location" name="location" required maxlength="160" value="${value("location")}"></div>
          <div class="field"><label for="startsOn">Beginn</label><input id="startsOn" name="startsOn" type="date" required value="${value("startsOn")}"></div>
          <div class="field"><label for="endsOn">Ende</label><input id="endsOn" name="endsOn" type="date" required value="${value("endsOn")}"></div>
          <div class="field"><label for="memberFee">Gebühr Mitglied (€)</label><input id="memberFee" name="memberFee" type="number" min="0" max="99999.99" step="0.01" required value="${value("memberFee", "0")}"></div>
          <div class="field"><label for="nonMemberFee">Gebühr Nichtmitglied (€)</label><input id="nonMemberFee" name="nonMemberFee" type="number" min="0" max="99999.99" step="0.01" required value="${value("nonMemberFee", "0")}"></div>
          <div class="field"><label for="dailyStart">Täglicher Beginn (24 Std.)</label>${timeInput("dailyStart", "dailyStart", camp?.dailyStart ?? "08:00", { quarters: true })}</div>
          <div class="field"><label for="dailyEnd">Tägliches Ende (24 Std.)</label>${timeInput("dailyEnd", "dailyEnd", camp?.dailyEnd ?? "17:00", { quarters: true })}</div>
          <div class="field"><label for="maxParticipants">Teilnehmerkontingent (optional)</label>
            <input id="maxParticipants" name="maxParticipants" type="number" min="1" max="10000" step="1"
              placeholder="Unbegrenzt" value="${value("maxParticipants")}"></div>
          <p class="muted field full">Gezählt werden aktive Anmeldungen. Offene Anfragen belegen keinen Platz; bei Erreichen des Kontingents sind keine weiteren Freigaben oder manuellen Anmeldungen möglich.</p>
          <label class="check-field field full"><input type="checkbox" name="shirtAvailable" ${camp ? camp.shirtAvailable ? "checked" : "" : "checked"}>
            Trikot wird bei diesem Camp angeboten (Größe ist bei der Anmeldung verpflichtend)</label>
          <div class="field full"><label for="description">Beschreibung</label><textarea id="description" name="description" maxlength="5000">${value("description")}</textarea></div>
          <div class="field full"><label for="promo-markdown">Werbetext für Eltern (Markdown)</label>
            <textarea id="promo-markdown" name="promoMarkdown" maxlength="10000" placeholder="# Das erwartet euch&#10;&#10;**Training, Spaß und Gemeinschaft**&#10;&#10;- Altersgerechtes Fußballtraining&#10;- Betreuung durch unser Trainerteam">${value("promoMarkdown")}</textarea>
            <small class="muted">Unterstützt Überschriften, Listen, Links sowie Fett- und Kursivschrift. Der Text erscheint beim Aufklappen der öffentlichen Camp-Karte.</small>
          </div>
          <details class="newsletter-preview field full"><summary>Werbetext-Vorschau</summary>
            <article id="camp-promo-preview" class="newsletter-preview-body"></article>
          </details>
          <div class="field full camp-flyer-settings">
            <label for="camp-flyer">Flyer hochladen oder ersetzen (PDF, JPEG, PNG oder GIF; max. 12 MB)</label>
            ${camp?.flyerUrl ? `<p class="muted">Aktueller Flyer: <a href="${escapeHtml(camp.flyerUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(camp.flyerOriginalName)}</a></p>` : `<p class="muted">Ein Flyer wird in den geöffneten Camp-Details eingebettet.</p>`}
            <input id="camp-flyer" type="file" accept="application/pdf,image/jpeg,image/png,image/gif">
            <label class="check-field"><input type="checkbox" id="remove-camp-flyer" ${camp?.flyerUrl ? "" : "disabled"}>
              Vorhandenen Flyer beim Speichern entfernen</label>
          </div>
          <label class="check-field field full"><input type="checkbox" name="isPublic" ${camp?.isPublic ? "checked" : ""}> Camp auf der öffentlichen Startseite anzeigen</label>
          <label class="check-field field full"><input type="checkbox" name="registrationOpen" ${camp?.registrationOpen ? "checked" : ""}> Online-Anfragen annehmen (setzt öffentliche Freigabe voraus)</label>
          <div class="field full camp-payment-settings">
            <h2>Zahlungsmöglichkeiten für dieses Camp</h2>
            <label class="check-field"><input type="checkbox" id="bank-transfer-enabled" name="bankTransferEnabled" ${camp?.bankTransferEnabled ? "checked" : ""}> Überweisung anbieten</label>
            <div class="form-grid payment-fields" id="bank-transfer-fields" ${camp?.bankTransferEnabled ? "" : "hidden"}>
              <div class="field"><label for="payment-recipient">Empfänger/in</label><input id="payment-recipient" name="paymentRecipient" maxlength="120" value="${value("paymentRecipient")}" ${camp?.bankTransferEnabled ? "required" : ""}></div>
              <div class="field"><label for="payment-iban">IBAN</label><input id="payment-iban" name="paymentIban" maxlength="34" autocomplete="off" value="${value("paymentIban")}" ${camp?.bankTransferEnabled ? "required" : ""}></div>
              <div class="field"><label for="payment-bic">BIC</label><input id="payment-bic" name="paymentBic" maxlength="11" autocomplete="off" value="${value("paymentBic")}" ${camp?.bankTransferEnabled ? "required" : ""}></div>
              <div class="field"><label for="payment-reference">Verwendungszweck</label><input id="payment-reference" name="paymentReference" maxlength="140" value="${value("paymentReference")}" ${camp?.bankTransferEnabled ? "required" : ""}></div>
            </div>
            <div class="form-grid payment-fields">
              <div class="field"><label for="payment-link-label">Zahlungslink-Anbieter (optional)</label><input id="payment-link-label" name="paymentLinkLabel" maxlength="40" placeholder="z. B. PayPal oder WERO" value="${value("paymentLinkLabel")}"></div>
              <div class="field"><label for="payment-link-url">Zahlungslink (optional)</label><input id="payment-link-url" name="paymentLinkUrl" type="url" maxlength="500" placeholder="https://" value="${value("paymentLinkUrl")}"></div>
            </div>
            <label class="check-field"><input type="checkbox" name="cashPayment" ${camp?.cashPayment ? "checked" : ""}> Barzahlung am ersten Camptag anbieten</label>
            <p class="muted">Bei freigeschalteter Online-Anmeldung muss mindestens eine Zahlungsart eingerichtet sein.</p>
          </div>
        </div>
        <div class="form-actions"><button class="button" type="button" id="cancel">Abbrechen</button><button class="button primary" type="submit">Speichern</button></div>
      </form>
    </section>`;
  document.querySelector("#cancel").addEventListener("click", () => {
    if (camp && activeCampId === camp.id) renderCampHome(camp.id);
    else renderDashboard();
  });
  document.querySelector("#camp-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = Object.fromEntries(form.entries());
    body.memberFee = Number(body.memberFee);
    body.nonMemberFee = Number(body.nonMemberFee);
    body.maxParticipants = body.maxParticipants === "" ? null : Number(body.maxParticipants);
    body.isPublic = form.has("isPublic");
    body.shirtAvailable = form.has("shirtAvailable");
    body.promoMarkdown = form.get("promoMarkdown").toString();
    body.registrationOpen = form.has("registrationOpen");
    body.bankTransferEnabled = form.has("bankTransferEnabled");
    body.cashPayment = form.has("cashPayment");
    try {
      const editing = Boolean(camp);
      const saved = await api(camp ? `/api/camps/${camp.id}` : "/api/camps", {
        method: camp ? "PUT" : "POST",
        body: JSON.stringify(body)
      });
      camp = saved.camp;
      const flyerFile = document.querySelector("#camp-flyer").files[0];
      const removeFlyer = document.querySelector("#remove-camp-flyer").checked;
      if (flyerFile) {
        const upload = new FormData();
        upload.append("flyer", flyerFile);
        try {
          await api(`/api/camps/${camp.id}/flyer`, { method: "POST", body: upload });
        } catch (error) {
          showNotice(`Campdaten gespeichert, der Flyer konnte nicht gespeichert werden: ${error.message}`, true);
          return;
        }
      } else if (removeFlyer && camp.flyerUrl) {
        try {
          await api(`/api/camps/${camp.id}/flyer`, { method: "DELETE" });
        } catch (error) {
          showNotice(`Campdaten gespeichert, der Flyer konnte nicht entfernt werden: ${error.message}`, true);
          return;
        }
      }
      camps = (await api("/api/camps")).camps;
      showNotice(editing ? "Camp gespeichert." : "Camp angelegt.");
      if (camp && activeCampId === camp.id) await renderCampHome(camp.id);
      else await renderDashboard();
    } catch (error) { showNotice(error.message, true); }
  });
  const bankTransferEnabled = document.querySelector("#bank-transfer-enabled");
  const promoMarkdown = document.querySelector("#promo-markdown");
  const promoPreview = document.querySelector("#camp-promo-preview");
  let promoPreviewTimer;
  let promoPreviewRequest = 0;
  const updatePromoPreview = () => {
    const requestId = ++promoPreviewRequest;
    window.clearTimeout(promoPreviewTimer);
    if (!promoMarkdown.value.trim()) {
      promoPreview.innerHTML = "";
      return;
    }
    promoPreviewTimer = window.setTimeout(async () => {
      try {
        const result = await api("/api/admin/newsletter/preview", {
          method: "POST",
          body: JSON.stringify({ body: promoMarkdown.value })
        });
        if (requestId === promoPreviewRequest) promoPreview.innerHTML = result.html;
      } catch (error) {
        if (requestId === promoPreviewRequest) {
          promoPreview.textContent = error.message;
          showNotice(error.message, true);
        }
      }
    }, 180);
  };
  promoMarkdown.addEventListener("input", updatePromoPreview);
  if (promoMarkdown.value.trim()) updatePromoPreview();
  const flyerInput = document.querySelector("#camp-flyer");
  const removeFlyerInput = document.querySelector("#remove-camp-flyer");
  flyerInput.addEventListener("change", () => {
    if (flyerInput.files.length) removeFlyerInput.checked = false;
  });
  removeFlyerInput.addEventListener("change", () => {
    if (removeFlyerInput.checked) flyerInput.value = "";
  });
  bankTransferEnabled?.addEventListener("change", () => {
    const fields = document.querySelector("#bank-transfer-fields");
    fields.hidden = !bankTransferEnabled.checked;
    fields.querySelectorAll("input").forEach((input) => {
      input.required = bankTransferEnabled.checked;
      input.disabled = !bankTransferEnabled.checked;
    });
  });
}

async function uploadLogo(campId) {
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = "image/jpeg,image/png,image/gif";
  picker.addEventListener("change", async () => {
    if (!picker.files?.[0]) return;
    const form = new FormData();
    form.append("logo", picker.files[0]);
    try {
      await api(`/api/camps/${campId}/logo`, { method: "POST", body: form });
      camps = (await api("/api/camps")).camps;
      showNotice("Camp-Logo gespeichert.");
      if (activeCampId === campId) navigateCampModule(campId, "overview");
      else await renderDashboard();
    } catch (error) { showNotice(error.message, true); }
  });
  picker.click();
}

async function deleteCamp(campId) {
  if (!await confirmDialog("Camp wirklich löschen? Verknüpfte Anmeldungen verhindern das Löschen.")) return;
  try {
    await api(`/api/camps/${campId}`, { method: "DELETE" });
    if (activeCampId === campId) {
      activeCampId = null;
      sessionStorage.removeItem("activeCampId");
    }
    showNotice("Camp gelöscht.");
    navigateAppRoute("dashboard");
  } catch (error) { showNotice(error.message, true); }
}

async function logout() {
  try {
    await api("/api/auth/logout", { method: "POST" });
    currentUser = null;
    csrfToken = "";
    state.csrfToken = csrfToken;
    activeCampId = null;
    sessionStorage.removeItem("activeCampId");
    window.history.replaceState(null, "", "/");
    setNav();
    await loadSession();
  } catch (error) { showNotice(error.message, true); }
}

window.addEventListener("hashchange", () => {
  if (!currentUser) {
    if (window.location.hash === "#login") {
      renderLogin();
    } else {
      // Zurück von #login zur Startseite (oder leerem Hash)
      renderPublicHome().catch((error) => showNotice(error.message, true));
    }
  } else if (currentUser) {
    restoreAppRoute().catch((error) => showNotice(error.message, true));
  }
});

const galleryRoute = new URLSearchParams(window.location.search);
const galleryUploadCampId = galleryRoute.get("gallery-upload");
const galleryUploadToken = window.location.hash.slice(1);
const galleryCampId = galleryRoute.get("gallery");
const beamerRoute = window.location.pathname.match(/^\/turnier\/([^/]+)\/beamer\/?$/) ||
  window.location.pathname.match(/^\/turnier-intern\/([^/]+)\/beamer\/?$/);
const publicTournamentMatch = window.location.pathname.match(/^\/turnier\/([^/]+)\/?$/);
if (beamerRoute) {
  renderBeamer().catch((error) => {
    appRoot.innerHTML = `<section class="panel"><h1>Beameransicht nicht verfügbar</h1><p>${escapeHtml(error.message)}</p></section>`;
  });
} else if (publicTournamentMatch) {
  nav.hidden = true;
  renderPublicTournament(decodeURIComponent(publicTournamentMatch[1])).catch((error) => {
    appRoot.innerHTML = `<section class="panel"><h1>Turnier nicht verfügbar</h1><p>${escapeHtml(error.message)}</p>
      <a class="button" href="/">Zur Startseite</a></section>`;
  });
} else if (galleryUploadCampId) {
  // Token für Reload-Schutz in sessionStorage sichern (tab-spezifisch, wird beim Schließen verworfen)
  sessionStorage.setItem("gallery-upload-camp-id", galleryUploadCampId);
  sessionStorage.setItem("gallery-upload-token", galleryUploadToken);
  window.history.replaceState(null, "", "/");
  renderPublicGallery(galleryUploadCampId, galleryUploadToken).catch((error) => {
    appRoot.innerHTML = `<div class="panel"><h1>Upload-Link ungültig</h1><p>${escapeHtml(error.message)}</p><a class="button" href="/">Zur Startseite</a></div>`;
  });
} else if (sessionStorage.getItem("gallery-upload-camp-id")) {
  // Nach Page-Reload: Upload-Formular aus sessionStorage wiederherstellen
  const savedCampId = sessionStorage.getItem("gallery-upload-camp-id");
  const savedToken = sessionStorage.getItem("gallery-upload-token");
  sessionStorage.removeItem("gallery-upload-camp-id");
  sessionStorage.removeItem("gallery-upload-token");
  renderPublicGallery(savedCampId, savedToken).catch((error) => {
    appRoot.innerHTML = `<div class="panel"><h1>Upload-Link ungültig</h1><p>${escapeHtml(error.message)}</p><a class="button" href="/">Zur Startseite</a></div>`;
  });
} else if (galleryCampId) {
  renderPublicGallery(galleryCampId).catch((error) => {
    appRoot.innerHTML = `<div class="panel"><h1>Galerie nicht verfügbar</h1><p>${escapeHtml(error.message)}</p><a class="button" href="/">Zur Startseite</a></div>`;
  });
} else {
  loadSession().catch((error) => {
    appRoot.innerHTML = `<div class="panel"><h1>Anwendung nicht erreichbar</h1><p>${escapeHtml(error.message)}</p></div>`;
  });
}

// Modal für nachträgliche Spieler-Zuweisung zu Camp-Turnieren
function openPlayerAssignmentModal(tournamentId, campId, tournament) {
  const contentHtml = `
    <div class="player-assignment-modal">
      <p class="muted">Weise Spielern aus dem Teilnehmerpool die Teams zu. Änderungen sind erst nach dem ersten Spielergebnis gesperrt.</p>
      <div class="player-assignment-teams">
        ${tournament.teams.map(team => `
          <div class="player-assignment-team" data-team-id="${team.id}">
            <h4>${escapeHtml(team.name)}</h4>
            <ul class="player-assignment-members">
              ${team.members.map(member => `
                <li data-registration-id="${member.registrationId}">
                  ${escapeHtml(member.lastName)}, ${escapeHtml(member.firstName)}
                  <button type="button" class="text-link remove-assignment" data-team-id="${team.id}" data-registration-id="${member.registrationId}">Entfernen</button>
                </li>
              `).join("") || "<li class='muted'>Keine Spieler zugewiesen</li>"}
            </ul>
            ${tournament.candidates.length ? `
              <form class="add-assignment-form" data-team-id="${team.id}">
                <select name="registrationId" required>
                  <option value="">Spieler wählen</option>
                  ${tournament.candidates.map(c => `<option value="${c.registrationId}">${escapeHtml(c.lastName)}, ${escapeHtml(c.firstName)}</option>`).join("")}
                </select>
                <button type="submit" class="button">Hinzufügen</button>
              </form>
            ` : "<p class='muted'>Alle Spieler bereits zugewiesen.</p>"}
          </div>
        `).join("")}
      </div>
    </div>
  `;

  const dialog = openEditDialog({
    title: "Spieler den Teams zuweisen",
    contentHtml,
    submitLabel: "Schließen",
    onSubmit: async () => {
      // Modal schließen, Änderungen wurden bereits sofort gespeichert
    }
  });

  // Event-Listener für Hinzufügen
  dialog.querySelectorAll(".add-assignment-form").forEach(form => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const teamId = form.dataset.teamId;
      const registrationId = new FormData(form).get("registrationId");
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${teamId}/members`, {
          method: "POST",
          body: JSON.stringify({ registrationId })
        });
        showNotice("Spieler hinzugefügt.");
        dialog.close();
        await renderCampTournaments(campId, tournamentId);
      } catch (error) {
        showNotice(error.message, true);
      }
    });
  });

  // Event-Listener für Entfernen
  dialog.querySelectorAll(".remove-assignment").forEach(button => {
    button.addEventListener("click", async () => {
      const teamId = button.dataset.teamId;
      const registrationId = button.dataset.registrationId;
      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/teams/${teamId}/members/${registrationId}`, {
          method: "DELETE"
        });
        showNotice("Spieler entfernt.");
        dialog.close();
        await renderCampTournaments(campId, tournamentId);
      } catch (error) {
        showNotice(error.message, true);
      }
    });
  });
}

// Modal für nachträgliche Änderung der Gruppenzugehörigkeit (WM-Modus)
function openGroupAssignmentModal(tournamentId, campId, tournament) {
  const groups = tournament.groups;
  const teams = tournament.teams;
  
  // Erstelle eine Map von Team-ID zu aktueller Gruppe
  const teamToGroup = new Map();
  groups.forEach(group => {
    group.standings.forEach(team => {
      teamToGroup.set(team.teamId, group.groupNumber);
    });
  });

  const contentHtml = `
    <div class="group-assignment-modal">
      <p class="muted">Passe die Gruppeneinteilung an. Änderungen sind erst nach dem ersten Spielergebnis gesperrt.</p>
      <form id="group-assignment-form">
        ${groups.map((group, groupIndex) => `
          <div class="group-assignment-group" data-group-number="${group.groupNumber}">
            <h4>${escapeHtml(group.name)}</h4>
            <div class="group-assignment-teams">
              ${group.standings.map(team => `
                <div class="group-assignment-team" data-team-id="${team.teamId}">
                  <span>${escapeHtml(team.name)}</span>
                  <select name="team-${team.teamId}" aria-label="Gruppe für ${escapeHtml(team.name)}">
                    ${groups.map(g => `<option value="${g.groupNumber}" ${g.groupNumber === group.groupNumber ? "selected" : ""}>${escapeHtml(g.name)}</option>`).join("")}
                  </select>
                </div>
              `).join("")}
            </div>
          </div>
        `).join("")}
        <div class="form-actions">
          <button type="submit" class="button primary">Gruppenzugehörigkeit speichern</button>
        </div>
      </form>
    </div>
  `;

  const dialog = openEditDialog({
    title: "Gruppenzugehörigkeit ändern",
    contentHtml,
    submitLabel: "Schließen",
    onSubmit: async (form) => {
      // sammle die neue Gruppeneinteilung
      const assignments = [];
      teams.forEach(team => {
        const select = form.querySelector(`select[name="team-${team.id}"]`);
        if (select) {
          assignments.push({ teamId: team.id, groupNumber: Number(select.value) });
        }
      });

      // Gruppiere nach Gruppe
      const newGroups = groups.map(() => []);
      assignments.forEach(({ teamId, groupNumber }) => {
        const groupIndex = groupNumber - 1;
        if (groupIndex >= 0 && groupIndex < newGroups.length) {
          newGroups[groupIndex].push(teamId);
        }
      });

      try {
        await api(`/api/camps/${campId}/tournaments/${tournamentId}/groups`, {
          method: "PUT",
          body: JSON.stringify({ groups: newGroups })
        });
        showNotice("Gruppenzugehörigkeit gespeichert.");
        dialog.close();
        await renderCampTournaments(campId, tournamentId);
      } catch (error) {
        showNotice(error.message, true);
      }
    }
  });
}

// Modal für nachträgliche Änderung der Gruppenzugehörigkeit (eigenständige Turniere)
function openStandaloneGroupAssignmentModal(tournamentId, tournament) {
  const groups = tournament.groups;
  const teams = tournament.teams;

  const contentHtml = `
    <div class="group-assignment-modal">
      <p class="muted">Passe die Gruppeneinteilung an. Änderungen sind erst nach dem ersten Spielergebnis gesperrt.</p>
      <form id="standalone-group-assignment-form">
        ${groups.map((group) => `
          <div class="group-assignment-group" data-group-number="${group.groupNumber}">
            <h4>${escapeHtml(group.name)}</h4>
            <div class="group-assignment-teams">
              ${group.standings.map(team => `
                <div class="group-assignment-team" data-team-id="${team.teamId}">
                  <span>${escapeHtml(team.name)}</span>
                  <select name="team-${team.teamId}" aria-label="Gruppe für ${escapeHtml(team.name)}">
                    ${groups.map(g => `<option value="${g.groupNumber}" ${g.groupNumber === group.groupNumber ? "selected" : ""}>${escapeHtml(g.name)}</option>`).join("")}
                  </select>
                </div>
              `).join("")}
            </div>
          </div>
        `).join("")}
        <div class="form-actions">
          <button type="submit" class="button primary">Gruppenzugehörigkeit speichern</button>
        </div>
      </form>
    </div>
  `;

  const dialog = openEditDialog({
    title: "Gruppenzugehörigkeit ändern",
    contentHtml,
    submitLabel: "Schließen",
    onSubmit: async (form) => {
      const assignments = [];
      teams.forEach(team => {
        const select = form.querySelector(`select[name="team-${team.id}"]`);
        if (select) {
          assignments.push({ teamId: team.id, groupNumber: Number(select.value) });
        }
      });

      const newGroups = groups.map(() => []);
      assignments.forEach(({ teamId, groupNumber }) => {
        const groupIndex = groupNumber - 1;
        if (groupIndex >= 0 && groupIndex < newGroups.length) {
          newGroups[groupIndex].push(teamId);
        }
      });

      try {
        await api(`/api/tournaments/${tournamentId}/groups`, {
          method: "PUT",
          body: JSON.stringify({ groups: newGroups })
        });
        showNotice("Gruppenzugehörigkeit gespeichert.");
        dialog.close();
        await renderStandaloneTournaments(tournamentId);
      } catch (error) {
        showNotice(error.message, true);
      }
    }
  });
}
