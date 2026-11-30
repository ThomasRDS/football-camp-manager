import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { loadOrCreateSessionSecret } from "../src/session-secret";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

test("session secret is generated once and reused across starts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "camp-secret-"));
  temporaryDirectories.push(directory);
  const first = await loadOrCreateSessionSecret(directory);
  const second = await loadOrCreateSessionSecret(directory);

  assert.equal(first.length, 64);
  assert.equal(second, first);
  assert.equal(await readFile(path.join(directory, "session-secret"), "utf8"), first);
});

test("an explicit session secret must meet the minimum length", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "camp-secret-"));
  temporaryDirectories.push(directory);
  await assert.rejects(
    loadOrCreateSessionSecret(directory, "too-short"),
    /CAMPS_SESSION_SECRET muss mindestens 32 Zeichen enthalten/
  );
});

test("a configured session secret takes precedence over the local generated secret", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "camp-secret-"));
  temporaryDirectories.push(directory);
  const explicit = "explicit-session-secret-with-more-than-32-characters";
  assert.equal(await loadOrCreateSessionSecret(directory, explicit), explicit);
});
