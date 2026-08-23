import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(sourceDirectory, "..");

export function createConfig(foundryVersion, overrides = {}) {
  const projectRoot = overrides.projectRoot ?? PROJECT_ROOT;
  const patchSetName = `v${foundryVersion}`;

  return {
    projectRoot,
    patchSetName,
    patchSetRoot:
      overrides.patchSetRoot ?? path.join(projectRoot, "patches", patchSetName),
    backupRoot:
      overrides.backupRoot ?? path.join(projectRoot, "backups", patchSetName),
  };
}
