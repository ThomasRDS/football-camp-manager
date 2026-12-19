import { randomInt } from "node:crypto";

export type GroupMode = "skill" | "temporarySkill" | "age" | "ageDescending" | "skillDescending" | "temporarySkillDescending" | "random";

export interface GroupCandidate {
  registrationId: string | null;
  participantId: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  skill: number;
  temporarySkill: number | null;
}

export interface GroupAssignment extends GroupCandidate {
  teamIndex: number;
  age: number;
  effectiveSkill: number;
}

export function ageOn(birthDate: string, eventDate: string): number {
  const [birthYear, birthMonth, birthDay] = birthDate.split("-").map(Number);
  const [eventYear, eventMonth, eventDay] = eventDate.split("-").map(Number);
  return eventYear - birthYear - (eventMonth < birthMonth || (eventMonth === birthMonth && eventDay < birthDay) ? 1 : 0);
}

export function snakeDraft(
  candidates: GroupCandidate[],
  teamCount: number,
  mode: GroupMode,
  eventDate: string,
  random: () => number = Math.random
): GroupAssignment[] {
  const sorted = candidates.map((candidate) => ({
    ...candidate,
    age: ageOn(candidate.birthDate, eventDate),
    effectiveSkill: mode === "temporarySkill" ? candidate.temporarySkill ?? candidate.skill : candidate.skill
  }));

  if (mode === "random") {
    for (let index = sorted.length - 1; index > 0; index -= 1) {
      const swapIndex = randomInt(index + 1);
      [sorted[index], sorted[swapIndex]] = [sorted[swapIndex], sorted[index]];
    }
  } else if (mode === "age") {
    sorted.sort((left, right) => right.age - left.age || compareNames(left, right));
  } else if (mode === "ageDescending") {
    sorted.sort((left, right) => right.age - left.age || compareNames(left, right));
  } else if (mode === "skillDescending" || mode === "temporarySkillDescending") {
    const skillKey = mode === "temporarySkillDescending" ? "temporarySkill" : "skill";
    sorted.sort((left, right) => {
      const leftValue = left[skillKey] ?? left.skill;
      const rightValue = right[skillKey] ?? right.skill;
      return rightValue - leftValue || compareNames(left, right);
    });
  } else {
    sorted.sort((left, right) => right.effectiveSkill - left.effectiveSkill || compareNames(left, right));
  }

  // Block-Modi: sortierte Liste in aufeinanderfolgende Blöcke teilen.
  // Gruppe 1 bekommt die besten/ältesten, die letzte Gruppe die schwächsten/jüngsten.
  const isBlockMode = mode === "ageDescending" || mode === "skillDescending" || mode === "temporarySkillDescending";
  if (isBlockMode) {
    const baseSize = Math.floor(sorted.length / teamCount);
    const remainder = sorted.length % teamCount;
    // Erste `remainder` Teams enthalten ein zusätzliches Mitglied.
    const blockBoundaries: number[] = [];
    let boundary = 0;
    for (let team = 0; team < teamCount; team += 1) {
      boundary += baseSize + (team < remainder ? 1 : 0);
      blockBoundaries.push(boundary);
    }
    return sorted.map((candidate, index) => {
      const teamIndex = blockBoundaries.findIndex((limit) => index < limit);
      return { ...candidate, teamIndex: teamIndex === -1 ? teamCount - 1 : teamIndex };
    });
  }

  // Snake-Modi: abwechselnde Verteilung für ausgewogene Teams.
  return sorted.map((candidate, index) => {
    const round = Math.floor(index / teamCount);
    const offset = index % teamCount;
    const teamIndex = round % 2 === 0 ? offset : teamCount - offset - 1;
    return { ...candidate, teamIndex };
  });
}

function compareNames(left: GroupCandidate, right: GroupCandidate): number {
  return left.lastName.localeCompare(right.lastName, "de") || left.firstName.localeCompare(right.firstName, "de");
}
