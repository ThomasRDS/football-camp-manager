import assert from "node:assert/strict";
import { test } from "node:test";
import { ageOn, snakeDraft, type GroupCandidate } from "../src/groups";

function candidates(skills: number[]): GroupCandidate[] {
  return skills.map((skill, index) => ({
    registrationId: `registration-${index}`,
    participantId: `participant-${index}`,
    firstName: `Person${index}`,
    lastName: "Test",
    birthDate: `201${index}-06-15`,
    skill,
    temporarySkill: null
  }));
}

test("snake draft alternates direction so high and low skills balance across teams", () => {
  const result = snakeDraft(candidates([10, 9, 8, 7, 6, 5]), 3, "skill", "2026-06-15");
  const teams = [0, 1, 2].map((teamIndex) =>
    result.filter((person) => person.teamIndex === teamIndex).map((person) => person.skill));

  assert.deepEqual(teams, [[10, 5], [9, 6], [8, 7]]);
  assert.deepEqual(teams.map((team) => team.reduce((sum, skill) => sum + skill, 0)), [15, 15, 15]);
});

test("age sorting uses exact birthday boundaries on the event date", () => {
  assert.equal(ageOn("2012-10-11", "2026-10-10"), 13);
  assert.equal(ageOn("2012-10-11", "2026-10-11"), 14);
  assert.equal(ageOn("2012-10-12", "2026-10-11"), 13);

  const people = [
    { ...candidates([3])[0], birthDate: "2015-10-12" },
    { ...candidates([3])[1], birthDate: "2010-10-11" },
    { ...candidates([3])[2], birthDate: "2012-10-11" }
  ];
  const sorted = snakeDraft(people, 2, "age", "2026-10-11");
  assert.deepEqual(sorted.map((person) => person.age), [16, 14, 10]);
});

test("temporary skill mode uses event estimates without mutating permanent skill", () => {
  const people = candidates([3, 9]).map((person, index) => ({
    ...person,
    temporarySkill: index === 0 ? 10 : 1
  }));
  const result = snakeDraft(people, 2, "temporarySkill", "2026-07-01");

  assert.deepEqual(result.map((person) => person.registrationId), ["registration-0", "registration-1"]);
  assert.deepEqual(result.map((person) => person.effectiveSkill), [10, 1]);
  assert.deepEqual(people.map((person) => person.skill), [3, 9]);
});

test("random mode assigns every candidate exactly once", () => {
  const people = candidates([1, 2, 3, 4, 5, 6, 7]);
  const result = snakeDraft(people, 4, "random", "2026-07-01");
  assert.deepEqual(result.map((person) => person.registrationId).sort(),
    people.map((person) => person.registrationId).sort());
  assert.deepEqual(result.map((person) => person.teamIndex).sort(), [0, 1, 1, 2, 2, 3, 3]);
});

test("skillDescending puts the best players into the first team in blocks", () => {
  // 30 Teilnehmer, 3 Teams, Skills 30..1 -> Team 0: Skills 30..21, Team 1: 20..11, Team 2: 10..1
  const people = Array.from({ length: 30 }, (_, index) => ({
    registrationId: `registration-${index}`,
    participantId: `participant-${index}`,
    firstName: `Person${index}`,
    lastName: "Test",
    birthDate: `201${index % 10}-06-15`,
    skill: 30 - index,
    temporarySkill: null
  }));
  const result = snakeDraft(people, 3, "skillDescending", "2026-07-01");
  const teams = [0, 1, 2].map((teamIndex) =>
    result.filter((person) => person.teamIndex === teamIndex).map((person) => person.skill));
  assert.deepEqual(teams[0], Array.from({ length: 10 }, (_, i) => 30 - i));
  assert.deepEqual(teams[1], Array.from({ length: 10 }, (_, i) => 20 - i));
  assert.deepEqual(teams[2], Array.from({ length: 10 }, (_, i) => 10 - i));
});

test("ageDescending puts the oldest into the first team in blocks", () => {
  const people = [
    { ...candidates([3])[0], birthDate: "2010-01-01" },
    { ...candidates([3])[1], birthDate: "2012-01-01" },
    { ...candidates([3])[2], birthDate: "2014-01-01" },
    { ...candidates([3])[3], birthDate: "2016-01-01" }
  ];
  const result = snakeDraft(people, 2, "ageDescending", "2026-07-01");
  const teams = [0, 1].map((teamIndex) =>
    result.filter((person) => person.teamIndex === teamIndex).map((person) => person.age));
  assert.deepEqual(teams, [[16, 14], [12, 10]]);
});

test("temporarySkillDescending sorts by temporary skill with permanent fallback", () => {
  const people = candidates([5, 1]).map((person, index) => ({
    ...person,
    temporarySkill: index === 0 ? 9 : 2
  }));
  const result = snakeDraft(people, 2, "temporarySkillDescending", "2026-07-01");
  assert.deepEqual(result.map((person) => person.registrationId), ["registration-0", "registration-1"]);
  assert.deepEqual(result.map((person) => person.teamIndex), [0, 1]);
});
