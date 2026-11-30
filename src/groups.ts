import { randomInt } from "node:crypto";

export type GroupMode = "skill" | "temporarySkill" | "age" | "random";

export interface GroupCandidate {
  registrationId: string;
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
  } else {
    sorted.sort((left, right) => right.effectiveSkill - left.effectiveSkill || compareNames(left, right));
  }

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
