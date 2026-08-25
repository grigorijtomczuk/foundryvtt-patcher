import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { apply, refreshManifest, restore, verify } from "../src/patcher.mjs";
import { pathExists } from "../src/lib/filesystem.mjs";
import { sha256 } from "../src/lib/hash.mjs";
import { transformText } from "../src/lib/operations/replace-text.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function silentLogger() {
  return { line() {}, status() {}, reason() {} };
}

async function writeFile(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, data);
}

async function fixture(t, { target = "original license", replacement = "patched license", includeTarget = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "foundry-patcher-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const foundryRoot = path.join(root, "foundry");
  const patchSetRoot = path.join(root, "patch-set");
  const backupRoot = path.join(root, "backups");
  await fs.mkdir(path.join(foundryRoot, "dist", "core"), { recursive: true });
  await fs.mkdir(path.join(foundryRoot, "dist", "server"), { recursive: true });
  await writeFile(path.join(foundryRoot, "package.json"), JSON.stringify({ version: "14.367" }));
  if (includeTarget) await writeFile(path.join(foundryRoot, "dist", "core", "license.mjs"), target);
  await writeFile(path.join(patchSetRoot, "replacements", "dist", "core", "license.mjs"), replacement);

  const manifest = {
    foundryVersion: "14.367",
    operations: [{
      id: "core-license",
      type: "replaceFile",
      target: "dist/core/license.mjs",
      source: "replacements/dist/core/license.mjs",
      originalSha256: sha256(Buffer.from(target)),
      patchedSha256: sha256(Buffer.from(replacement)),
      legacyPatchedSha256: [],
    }],
  };
  await writeFile(path.join(patchSetRoot, "manifest.json"), JSON.stringify(manifest));
  const options = { logger: silentLogger(), config: { patchSetRoot, backupRoot } };
  return {
    root,
    foundryRoot,
    patchSetRoot,
    backupRoot,
    targetPath: path.join(foundryRoot, "dist", "core", "license.mjs"),
    backupPath: path.join(backupRoot, "dist", "core", "license.mjs"),
    original: target,
    replacement,
    manifest,
    options,
  };
}

async function writeFixtureManifest(f) {
  for (const operation of f.manifest.operations) {
    const originalData = Buffer.from(f.original);
    const originalSha256 = sha256(originalData);
    let patchedSha256;
    try {
      const patchedData = operation.type === "replaceFile"
        ? await fs.readFile(path.join(f.patchSetRoot, operation.source))
        : Buffer.from(transformText(f.original, operation.replacements), "utf8");
      patchedSha256 = sha256(patchedData);
    } catch (error) {
      if (!operation.patchedSha256) throw error;
      patchedSha256 = operation.patchedSha256;
    }
    const history = new Set([
      ...(operation.legacyPatchedSha256 ?? []),
      operation.patchedSha256,
    ].filter(Boolean));
    history.delete(originalSha256);
    history.delete(patchedSha256);
    operation.originalSha256 = originalSha256;
    operation.patchedSha256 = patchedSha256;
    operation.legacyPatchedSha256 = [...history];
  }
  await fs.writeFile(
    path.join(f.patchSetRoot, "manifest.json"),
    JSON.stringify(f.manifest),
  );
}

test("verify reports ORIGINAL and remains read-only", async (t) => {
  const f = await fixture(t);
  const before = await fs.readFile(f.targetPath, "utf8");
  const result = await verify(f.foundryRoot, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.items[0].state, "ORIGINAL");
  assert.equal(await fs.readFile(f.targetPath, "utf8"), before);
  assert.equal(await pathExists(f.backupPath), false);
});

test("dry-run validates but creates neither patch nor backup", async (t) => {
  const f = await fixture(t);
  const result = await apply(f.foundryRoot, { ...f.options, dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), f.original);
  assert.equal(await pathExists(f.backupPath), false);
});

test("apply backs up, patches, and is idempotent", async (t) => {
  const f = await fixture(t);
  const first = await apply(f.foundryRoot, f.options);
  assert.equal(first.ok, true);
  assert.equal(first.patched, 1);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), f.replacement);
  assert.equal(await fs.readFile(f.backupPath, "utf8"), f.original);

  const second = await apply(f.foundryRoot, f.options);
  assert.equal(second.ok, true);
  assert.equal(second.skipped, 1);
  assert.equal(await fs.readFile(f.backupPath, "utf8"), f.original);

  const checked = await verify(f.foundryRoot, f.options);
  assert.equal(checked.items[0].state, "PATCHED");
});

test("restore validates backup, restores original, and keeps backup", async (t) => {
  const f = await fixture(t);
  await apply(f.foundryRoot, f.options);
  const result = await restore(f.foundryRoot, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.restored, 1);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), f.original);
  assert.equal(await fs.readFile(f.backupPath, "utf8"), f.original);

  const repeated = await restore(f.foundryRoot, f.options);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.skipped, 1);
});

test("UNKNOWN target blocks apply without creating a backup", async (t) => {
  const f = await fixture(t, { target: "expected original" });
  await fs.writeFile(f.targetPath, "locally modified upstream");
  const checked = await verify(f.foundryRoot, f.options);
  assert.equal(checked.ok, false);
  assert.equal(checked.items[0].state, "UNKNOWN");
  const result = await apply(f.foundryRoot, f.options);
  assert.equal(result.ok, false);
  assert.equal(result.items[0].state, "UNKNOWN");
  assert.equal(await fs.readFile(f.targetPath, "utf8"), "locally modified upstream");
  assert.equal(await pathExists(f.backupPath), false);
});

test("missing target is reported and not created by apply", async (t) => {
  const f = await fixture(t, { includeTarget: false });
  const result = await verify(f.foundryRoot, f.options);
  assert.equal(result.ok, false);
  assert.equal(result.items[0].state, "MISSING");
  const applied = await apply(f.foundryRoot, f.options);
  assert.equal(applied.ok, false);
  assert.equal(await pathExists(f.targetPath), false);
});

test("invalid existing backup blocks apply", async (t) => {
  const f = await fixture(t);
  await writeFile(f.backupPath, "corrupt backup");
  const result = await apply(f.foundryRoot, f.options);
  assert.equal(result.ok, false);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), f.original);
  assert.equal(await fs.readFile(f.backupPath, "utf8"), "corrupt backup");
});

test("replaceText applies transactionally and recognizes exact patched state", async (t) => {
  const original = "Hello, Alice! Hello, Bob!";
  const f = await fixture(t, { target: original, replacement: "unused" });
  f.manifest.operations = [{
    id: "localized-greeting",
    type: "replaceText",
    target: "dist/core/license.mjs",
    originalSha256: sha256(Buffer.from(original)),
    replacements: [
      { from: "Hello", to: "Привет", expectedMatches: 2 },
      { from: "Alice", to: "Алиса", expectedMatches: 1 },
    ],
  }];
  await writeFixtureManifest(f);

  const applied = await apply(f.foundryRoot, f.options);
  assert.equal(applied.ok, true);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), "Привет, Алиса! Привет, Bob!");
  const checked = await verify(f.foundryRoot, f.options);
  assert.equal(checked.items[0].state, "PATCHED");
  await fs.rm(f.backupPath);
  const checkedWithoutBackup = await verify(f.foundryRoot, f.options);
  assert.equal(checkedWithoutBackup.items[0].state, "PATCHED");
});

test("replaceText remains idempotent when translated text existed in the original", async (t) => {
  const original = "Hello — Привет";
  const f = await fixture(t, { target: original });
  f.manifest.operations = [{
    id: "collision-safe-localization",
    type: "replaceText",
    target: "dist/core/license.mjs",
    originalSha256: sha256(Buffer.from(original)),
    replacements: [{ from: "Hello", to: "Привет", expectedMatches: 1 }],
  }];
  await writeFixtureManifest(f);
  await apply(f.foundryRoot, f.options);
  const repeated = await apply(f.foundryRoot, f.options);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.skipped, 1);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), "Привет — Привет");
});

test("replaceText validation failure leaves the file untouched", async (t) => {
  const original = "Only one match";
  const f = await fixture(t, { target: original });
  f.manifest.operations = [{
    id: "bad-count",
    patchedSha256: sha256(Buffer.from("unreachable result")),
    legacyPatchedSha256: [],
    type: "replaceText",
    target: "dist/core/license.mjs",
    originalSha256: sha256(Buffer.from(original)),
    replacements: [{ from: "match", to: "замена", expectedMatches: 2 }],
  }];
  await writeFixtureManifest(f);
  const result = await apply(f.foundryRoot, f.options);
  assert.equal(result.ok, false);
  assert.equal(result.items[0].state, "ERROR");
  assert.equal(await fs.readFile(f.targetPath, "utf8"), original);
  assert.equal(await pathExists(f.backupPath), false);
});

test("missing detected Foundry version is rejected", async (t) => {
  const f = await fixture(t);
  await fs.rm(path.join(f.foundryRoot, "package.json"));
  await assert.rejects(
    verify(f.foundryRoot, f.options),
    /could not detect Foundry version/,
  );
});

test("manifest version must match the detected Foundry version", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(
    path.join(f.foundryRoot, "package.json"),
    JSON.stringify({ version: "14.368" }),
  );
  await assert.rejects(
    verify(f.foundryRoot, f.options),
    /Foundry version 14\.368 does not match patch set 14\.367/,
  );
});

test("replaceText stores hashes in the manifest and restores", async (t) => {
  const original = "v14-only prelude :: English anchor :: changed upstream suffix";
  const f = await fixture(t, { target: original });
  f.manifest.operations = [{
    id: "portable-localization",
    type: "replaceText",
    target: "dist/core/license.mjs",
    replacements: [{ from: "English anchor", to: "Русский якорь", expectedMatches: 1 }],
  }];
  await writeFixtureManifest(f);

  const before = await verify(f.foundryRoot, f.options);
  assert.equal(before.items[0].state, "ORIGINAL");
  const applied = await apply(f.foundryRoot, f.options);
  assert.equal(applied.ok, true);
  assert.equal(
    await fs.readFile(f.targetPath, "utf8"),
    "v14-only prelude :: Русский якорь :: changed upstream suffix",
  );
  assert.equal((await verify(f.foundryRoot, f.options)).items[0].state, "PATCHED");
  assert.equal(await pathExists(`${f.backupPath}.sha256`), false);

  const restored = await restore(f.foundryRoot, f.options);
  assert.equal(restored.ok, true);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), original);
});

test("replaceText uses backup to recognize a patched value containing its source anchor", async (t) => {
  const original = "before {{/if}} after";
  const f = await fixture(t, { target: original });
  f.manifest.operations = [{
    id: "comment-template-block",
    type: "replaceText",
    target: "dist/core/license.mjs",
    replacements: [{ from: "{{/if}}", to: "{{/if}} --}}", expectedMatches: 1 }],
  }];
  await writeFixtureManifest(f);

  assert.equal((await apply(f.foundryRoot, f.options)).ok, true);
  const repeated = await apply(f.foundryRoot, f.options);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.skipped, 1);
  assert.equal((await verify(f.foundryRoot, f.options)).items[0].state, "PATCHED");
});

test("replaceText safely updates a previously applied manifest revision", async (t) => {
  const original = "Status: English";
  const f = await fixture(t, { target: original });
  const operation = {
    id: "evolving-localization",
    type: "replaceText",
    target: "dist/core/license.mjs",
    replacements: [{ from: "English", to: "Старый перевод", expectedMatches: 1 }],
  };
  f.manifest.operations = [operation];
  await writeFixtureManifest(f);
  assert.equal((await apply(f.foundryRoot, f.options)).ok, true);

  operation.replacements[0].to = "Новый перевод";
  await writeFixtureManifest(f);
  assert.equal((await verify(f.foundryRoot, f.options)).items[0].state, "OUTDATED");
  const updated = await apply(f.foundryRoot, f.options);
  assert.equal(updated.ok, true);
  assert.equal(updated.patched, 1);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), "Status: Новый перевод");
  assert.equal((await apply(f.foundryRoot, f.options)).skipped, 1);
  assert.equal((await restore(f.foundryRoot, f.options)).ok, true);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), original);
});

test("replaceFile safely updates a changed replacement source", async (t) => {
  const f = await fixture(t, { replacement: "first replacement" });
  assert.equal((await apply(f.foundryRoot, f.options)).ok, true);
  const sourcePath = path.join(f.patchSetRoot, "replacements", "dist", "core", "license.mjs");
  await fs.writeFile(sourcePath, "second replacement");
  await refreshManifest(f.foundryRoot, f.options);

  assert.equal((await verify(f.foundryRoot, f.options)).items[0].state, "OUTDATED");
  const updated = await apply(f.foundryRoot, f.options);
  assert.equal(updated.ok, true);
  assert.equal(updated.patched, 1);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), "second replacement");
  assert.equal((await restore(f.foundryRoot, f.options)).ok, true);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), f.original);
});

test("a user can skip multiple manifest revisions", async (t) => {
  const original = "Status: original";
  const f = await fixture(t, { target: original });
  const operation = {
    id: "multi-revision-patch",
    type: "replaceText",
    target: "dist/core/license.mjs",
    replacements: [{ from: "original", to: "revision one", expectedMatches: 1 }],
  };
  f.manifest.operations = [operation];
  await writeFixtureManifest(f);
  assert.equal((await apply(f.foundryRoot, f.options)).ok, true);
  const firstPatchedSha256 = operation.patchedSha256;

  operation.replacements[0].to = "revision two";
  await writeFixtureManifest(f);
  const secondPatchedSha256 = operation.patchedSha256;
  operation.replacements[0].to = "revision three";
  await writeFixtureManifest(f);

  assert.deepEqual(
    operation.legacyPatchedSha256,
    [firstPatchedSha256, secondPatchedSha256],
  );
  assert.equal((await verify(f.foundryRoot, f.options)).items[0].state, "OUTDATED");
  const backupData = await fs.readFile(f.backupPath);
  await fs.rm(f.backupPath);
  assert.equal((await verify(f.foundryRoot, f.options)).items[0].state, "OUTDATED");
  assert.equal((await apply(f.foundryRoot, f.options)).ok, false);
  await writeFile(f.backupPath, backupData);
  assert.equal((await apply(f.foundryRoot, f.options)).ok, true);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), "Status: revision three");
});

test("refreshManifest preserves every published patched hash", async (t) => {
  const f = await fixture(t, { replacement: "revision one" });
  const sourcePath = path.join(f.patchSetRoot, "replacements", "dist", "core", "license.mjs");
  const firstPatchedSha256 = f.manifest.operations[0].patchedSha256;

  await fs.writeFile(sourcePath, "revision two");
  let refreshed = await refreshManifest(f.foundryRoot, f.options);
  const secondPatchedSha256 = refreshed.manifest.operations[0].patchedSha256;
  assert.deepEqual(
    refreshed.manifest.operations[0].legacyPatchedSha256,
    [firstPatchedSha256],
  );

  await fs.writeFile(sourcePath, "revision three");
  refreshed = await refreshManifest(f.foundryRoot, f.options);
  assert.deepEqual(
    refreshed.manifest.operations[0].legacyPatchedSha256,
    [firstPatchedSha256, secondPatchedSha256],
  );
});

test("refreshManifest writes hash fields last in a stable order", async (t) => {
  const f = await fixture(t);
  const operation = f.manifest.operations[0];
  delete operation.originalSha256;
  delete operation.patchedSha256;
  delete operation.legacyPatchedSha256;
  await fs.writeFile(
    path.join(f.patchSetRoot, "manifest.json"),
    JSON.stringify(f.manifest),
  );

  await refreshManifest(f.foundryRoot, f.options);

  const writtenManifest = JSON.parse(
    await fs.readFile(path.join(f.patchSetRoot, "manifest.json"), "utf8"),
  );
  assert.deepEqual(
    Object.keys(writtenManifest.operations[0]),
    [
      "id",
      "type",
      "target",
      "source",
      "originalSha256",
      "patchedSha256",
      "legacyPatchedSha256",
    ],
  );
});

test("CLI applies a patch in an isolated standalone repository", async (t) => {
  const f = await fixture(t);
  const isolatedRoot = path.join(f.root, "standalone-patcher");
  await fs.cp(path.join(repositoryRoot, "src"), path.join(isolatedRoot, "src"), { recursive: true });
  await fs.copyFile(path.join(repositoryRoot, "package.json"), path.join(isolatedRoot, "package.json"));
  await fs.cp(f.patchSetRoot, path.join(isolatedRoot, "patches", "v14.367"), { recursive: true });

  const { stdout } = await execFileAsync(process.execPath, [
    path.join(isolatedRoot, "src", "cli.mjs"),
    "apply",
    f.foundryRoot,
  ]);

  assert.match(stdout, /\[PATCHED\].*dist[\\/]core[\\/]license\.mjs/);
  assert.equal(await fs.readFile(f.targetPath, "utf8"), f.replacement);
  assert.equal(
    await fs.readFile(path.join(isolatedRoot, "backups", "v14.367", "dist", "core", "license.mjs"), "utf8"),
    f.original,
  );
});
