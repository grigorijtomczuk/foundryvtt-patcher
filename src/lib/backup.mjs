import fs from "node:fs/promises";
import { atomicWrite, pathExists, resolveInside } from "./filesystem.mjs";
import { isSha256, sha256, sha256File } from "./hash.mjs";

export function backupPathFor(backupRoot, target) {
  return resolveInside(backupRoot, target, "backup target");
}

export async function inspectBackup(backupRoot, operation) {
  const backupPath = backupPathFor(backupRoot, operation.target);
  if (!(await pathExists(backupPath))) {
    return { status: "MISSING", path: backupPath };
  }

  const actualSha256 = await sha256File(backupPath);
  let expectedSha256 = operation.originalSha256?.toLowerCase();
  if (!expectedSha256) {
    const metadataPath = `${backupPath}.sha256`;
    if (!(await pathExists(metadataPath))) {
      return { status: "INVALID", path: backupPath, actualSha256, reason: "backup SHA metadata is missing" };
    }
    expectedSha256 = (await fs.readFile(metadataPath, "utf8")).trim().toLowerCase();
    if (!isSha256(expectedSha256)) {
      return { status: "INVALID", path: backupPath, actualSha256, reason: "backup SHA metadata is invalid" };
    }
  }
  if (actualSha256 !== expectedSha256) {
    return { status: "INVALID", path: backupPath, actualSha256 };
  }
  return { status: "VALID", path: backupPath, actualSha256 };
}

export async function createBackup(backupRoot, operation, originalData) {
  const backupPath = backupPathFor(backupRoot, operation.target);
  await atomicWrite(backupPath, originalData);
  if (!operation.originalSha256) {
    await atomicWrite(`${backupPath}.sha256`, `${sha256(originalData)}\n`);
  }
  return backupPath;
}

export async function readValidBackup(backupRoot, operation) {
  const inspection = await inspectBackup(backupRoot, operation);
  if (inspection.status !== "VALID") return { ...inspection, data: null };
  return { ...inspection, data: await fs.readFile(inspection.path) };
}
