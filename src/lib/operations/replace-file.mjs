import { atomicWrite, pathExists, resolveInside } from "../filesystem.mjs";
import { sha256, sha256File } from "../hash.mjs";

import fs from "node:fs/promises";
import { readValidBackup } from "../backup.mjs";

export async function prepareReplaceFile(operation, context) {
	const targetPath = resolveInside(context.foundryRoot, operation.target, "target");
	const sourcePath = resolveInside(context.patchSetRoot, operation.source, "source");

	if (!(await pathExists(sourcePath))) {
		return {
			state: "ERROR",
			operation,
			targetPath,
			reason: `replacement source is missing: ${operation.source}`,
		};
	}

	const patchedData = await fs.readFile(sourcePath);
	const patchedSha256 = sha256(patchedData);
	if (patchedSha256 !== operation.patchedSha256) {
		return {
			state: "ERROR",
			operation,
			targetPath,
			patchedSha256,
			reason: "replacement source does not match patchedSha256; run refresh-manifest",
		};
	}
	if (!(await pathExists(targetPath))) {
		return { state: "MISSING", operation, targetPath, patchedData, patchedSha256 };
	}

	const currentSha256 = await sha256File(targetPath);
	if (currentSha256 === operation.originalSha256) {
		return {
			state: "ORIGINAL",
			operation,
			targetPath,
			currentSha256,
			patchedData,
			patchedSha256,
			originalData: await fs.readFile(targetPath),
		};
	}
	if (currentSha256 === operation.patchedSha256) {
		return { state: "PATCHED", operation, targetPath, currentSha256, patchedData, patchedSha256 };
	}

	if (operation.legacyPatchedSha256.includes(currentSha256)) {
		const backup = await readValidBackup(context.backupRoot, operation);
		if (backup.status === "VALID") {
			return {
				state: "OUTDATED",
				operation,
				targetPath,
				currentSha256,
				originalData: backup.data,
				patchedData,
				patchedSha256,
				updatingPreviousPatch: true,
			};
		}
		return {
			state: "OUTDATED",
			operation,
			targetPath,
			currentSha256,
			patchedSha256,
			reason: "a valid original backup is required to update this file patch",
		};
	}
	return { state: "UNKNOWN", operation, targetPath, currentSha256, patchedSha256 };
}

export async function applyReplaceFile(prepared) {
	await atomicWrite(prepared.targetPath, prepared.patchedData);
}
