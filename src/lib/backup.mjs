import fs from "node:fs/promises";
import { atomicWrite, pathExists, resolveInside } from "./filesystem.mjs";
import { sha256File } from "./hash.mjs";

export function backupPathFor(backupRoot, target) {
  return resolveInside(backupRoot, target, "backup target");
}

export async function inspectBackup(backupRoot, operation) {
  const backupPath = backupPathFor(backupRoot, operation.target);
  if (!(await pathExists(backupPath))) {
    return { status: "MISSING", path: backupPath };
  }

  const actualSha256 = await sha256File(backupPath);
  const expectedSha256 = operation.originalSha256;
  if (actualSha256 !== expectedSha256) {
    return { status: "INVALID", path: backupPath, actualSha256 };
  }
  return { status: "VALID", path: backupPath, actualSha256 };
}

export async function createBackup(backupRoot, operation, originalData) {
  const backupPath = backupPathFor(backupRoot, operation.target);
  await atomicWrite(backupPath, originalData);
  return backupPath;
}

export async function readValidBackup(backupRoot, operation) {
  const inspection = await inspectBackup(backupRoot, operation);
  if (inspection.status !== "VALID") return { ...inspection, data: null };
  return { ...inspection, data: await fs.readFile(inspection.path) };
}
