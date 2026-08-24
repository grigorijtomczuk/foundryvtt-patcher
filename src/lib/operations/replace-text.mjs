import fs from "node:fs/promises";
import { readOperationState, readValidBackup } from "../backup.mjs";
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

function transform(content, replacements, direction) {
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
	const content = originalData.toString("utf8");

	if (operation.originalSha256 && currentSha256 === operation.originalSha256) {
		try {
			const patchedContent = transform(content, operation.replacements, "forward");
			return {
				state: "ORIGINAL",
				operation,
				targetPath,
				currentSha256,
				originalData,
				patchedData: Buffer.from(patchedContent, "utf8"),
				patchedSha256: sha256(Buffer.from(patchedContent, "utf8")),
			};
		} catch (error) {
			return { state: "ERROR", operation, targetPath, currentSha256, reason: error.message };
		}
	}

	const backup = await readValidBackup(context.backupRoot, operation);
	if (backup.status === "VALID") {
		try {
			const expectedPatched = transform(
				backup.data.toString("utf8"),
				operation.replacements,
				"forward",
			);
			const expectedPatchedData = Buffer.from(expectedPatched, "utf8");
			const patchedSha256 = sha256(expectedPatchedData);
			if (currentSha256 === patchedSha256) {
				return { state: "PATCHED", operation, targetPath, currentSha256, patchedSha256 };
			}
			const previousState = await readOperationState(context.backupRoot, operation);
			if (previousState?.patchedSha256 === currentSha256) {
				return {
					state: "OUTDATED",
					operation,
					targetPath,
					currentSha256,
					originalData: backup.data,
					patchedData: expectedPatchedData,
					patchedSha256,
					updatingPreviousPatch: true,
				};
			}
			if (currentSha256 === backup.actualSha256) {
				return {
					state: "ORIGINAL",
					operation,
					targetPath,
					currentSha256,
					originalData,
					patchedData: expectedPatchedData,
					patchedSha256,
				};
			}
		} catch {
			// A changed manifest or invalid anchor set is handled by the checks below.
		}
	}

	if (operation.originalSha256) {
		try {
			const reconstructed = transform(content, operation.replacements, "reverse");
			if (sha256(Buffer.from(reconstructed, "utf8")) === operation.originalSha256) {
				return { state: "PATCHED", operation, targetPath, currentSha256 };
			}
		} catch {
			// A failed exact reverse transformation means this is not the known patched state.
		}
		return { state: "UNKNOWN", operation, targetPath, currentSha256 };
	}

	let patchedContent;
	let forwardError;
	try {
		patchedContent = transform(content, operation.replacements, "forward");
	} catch (error) {
		forwardError = error;
	}

	let reverseMatches = false;
	try {
		transform(content, operation.replacements, "reverse");
		reverseMatches = true;
	} catch {
		// Not the exact patched anchor state.
	}

	if (patchedContent !== undefined && !reverseMatches) {
		const patchedData = Buffer.from(patchedContent, "utf8");
		return {
			state: "ORIGINAL",
			operation,
			targetPath,
			currentSha256,
			originalData,
			patchedData,
			patchedSha256: sha256(patchedData),
		};
	}
	if (patchedContent === undefined && reverseMatches) {
		return { state: "PATCHED", operation, targetPath, currentSha256 };
	}

	return {
		state: "UNKNOWN",
		operation,
		targetPath,
		currentSha256,
		reason: patchedContent !== undefined
			? "both original and patched text anchors are present; state is ambiguous"
			: forwardError?.message,
	};
}

export async function applyReplaceText(prepared) {
	await atomicWrite(prepared.targetPath, prepared.patchedData);
}
