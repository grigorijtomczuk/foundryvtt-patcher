import fs from "node:fs/promises";
import { readValidBackup } from "../backup.mjs";
import { atomicWrite, pathExists, resolveInside } from "../filesystem.mjs";
import { sha256 } from "../hash.mjs";

function findOccurrences(content, needle) {
	const indices = [];
	let position = 0;
	while (position <= content.length - needle.length) {
		const index = content.indexOf(needle, position);
		if (index === -1) break;
		indices.push(index);
		position = index + needle.length;
	}
	return indices;
}

export function transformText(content, replacements, direction = "forward") {
	const edits = [];
	for (const [replacementIndex, replacement] of replacements.entries()) {
		const from = direction === "forward" ? replacement.from : replacement.to;
		const to = direction === "forward" ? replacement.to : replacement.from;
		const indices = findOccurrences(content, from);
		if (indices.length !== replacement.expectedMatches) {
			throw new Error(
				`replacement ${replacementIndex + 1} expected ${replacement.expectedMatches} match(es), found ${indices.length}`,
			);
		}
		for (const start of indices) {
			edits.push({ start, end: start + from.length, to, replacementIndex });
		}
	}

	edits.sort((left, right) => left.start - right.start || left.end - right.end);
	for (let index = 1; index < edits.length; index += 1) {
		if (edits[index].start < edits[index - 1].end) {
			throw new Error("replacement matches overlap; manifest is ambiguous");
		}
	}

	let result = "";
	let cursor = 0;
	for (const edit of edits) {
		result += content.slice(cursor, edit.start) + edit.to;
		cursor = edit.end;
	}
	return result + content.slice(cursor);
}

export async function prepareReplaceText(operation, context) {
	const targetPath = resolveInside(context.foundryRoot, operation.target, "target");
	if (!(await pathExists(targetPath))) {
		return { state: "MISSING", operation, targetPath };
	}

	const originalData = await fs.readFile(targetPath);
	const currentSha256 = sha256(originalData);
	if (currentSha256 === operation.patchedSha256) {
		return {
			state: "PATCHED",
			operation,
			targetPath,
			currentSha256,
			patchedSha256: operation.patchedSha256,
		};
	}

	if (operation.legacyPatchedSha256.includes(currentSha256)) {
		const backup = await readValidBackup(context.backupRoot, operation);
		if (backup.status !== "VALID") {
			return {
				state: "OUTDATED",
				operation,
				targetPath,
				currentSha256,
				patchedSha256: operation.patchedSha256,
				reason: "a valid original backup is required to update this text patch",
			};
		}
		try {
			const patchedData = Buffer.from(
				transformText(backup.data.toString("utf8"), operation.replacements),
				"utf8",
			);
			if (sha256(patchedData) !== operation.patchedSha256) {
				throw new Error("patchedSha256 does not match the replacement result; run refresh-manifest");
			}
			return {
				state: "OUTDATED",
				operation,
				targetPath,
				currentSha256,
				originalData: backup.data,
				patchedData,
				patchedSha256: operation.patchedSha256,
			};
		} catch (error) {
			return { state: "ERROR", operation, targetPath, currentSha256, reason: error.message };
		}
	}

	if (currentSha256 !== operation.originalSha256) {
		return {
			state: "UNKNOWN",
			operation,
			targetPath,
			currentSha256,
			patchedSha256: operation.patchedSha256,
		};
	}

	try {
		const patchedData = Buffer.from(
			transformText(originalData.toString("utf8"), operation.replacements),
			"utf8",
		);
		if (sha256(patchedData) !== operation.patchedSha256) {
			throw new Error("patchedSha256 does not match the replacement result; run refresh-manifest");
		}
		return {
			state: "ORIGINAL",
			operation,
			targetPath,
			currentSha256,
			originalData,
			patchedData,
			patchedSha256: operation.patchedSha256,
		};
	} catch (error) {
		return { state: "ERROR", operation, targetPath, currentSha256, reason: error.message };
	}
}

export async function applyReplaceText(prepared) {
	await atomicWrite(prepared.targetPath, prepared.patchedData);
}
