import { applyOperation, operationHandlers, prepareOperation } from "./lib/operations/index.mjs";
import { atomicWrite, isDirectory, pathExists, resolveInside } from "./lib/filesystem.mjs";
import { createBackup, inspectBackup, readValidBackup } from "./lib/backup.mjs";
import { isSha256, sha256 } from "./lib/hash.mjs";
import { transformText } from "./lib/operations/replace-text.mjs";

import { createConfig } from "./config.mjs";
import { createLogger } from "./lib/logger.mjs";
import fs from "node:fs/promises";
import packageJson from "../package.json" with { type: "json" };
import path from "node:path";

const BLOCKING_STATES = new Set(["UNKNOWN", "MISSING", "ERROR"]);

function requireString(value, field) {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${field} must be a non-empty string`);
	}
}

function orderOperationFields(operation, hashes) {
	const {
		id,
		type,
		target,
		source,
		replacements,
		originalSha256: _originalSha256,
		patchedSha256: _patchedSha256,
		legacyPatchedSha256: _legacyPatchedSha256,
		...additionalFields
	} = operation;
	return {
		id,
		type,
		target,
		...(source === undefined ? {} : { source }),
		...(replacements === undefined ? {} : { replacements }),
		...additionalFields,
		originalSha256: hashes.originalSha256,
		patchedSha256: hashes.patchedSha256,
		legacyPatchedSha256: hashes.legacyPatchedSha256,
	};
}

export function validateManifest(manifest, { requireHashes = true } = {}) {
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
		throw new Error("manifest must be a JSON object");
	}
	requireString(manifest.foundryVersion, "foundryVersion");
	if (!Array.isArray(manifest.operations)) {
		throw new Error("operations must be an array");
	}

	const ids = new Set();
	const targets = new Set();
	for (const [index, operation] of manifest.operations.entries()) {
		const prefix = `operations[${index}]`;
		if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
			throw new Error(`${prefix} must be an object`);
		}
		requireString(operation.id, `${prefix}.id`);
		if (ids.has(operation.id)) throw new Error(`duplicate operation id: ${operation.id}`);
		ids.add(operation.id);

		if (!(operation.type in operationHandlers)) {
			throw new Error(`${prefix}.type is not supported: ${operation.type}`);
		}
		requireString(operation.target, `${prefix}.target`);
		if (targets.has(operation.target)) {
			throw new Error(`multiple operations target the same file: ${operation.target}`);
		}
		targets.add(operation.target);

		for (const field of ["originalSha256", "patchedSha256"]) {
			if (requireHashes && !isSha256(operation[field])) {
				throw new Error(`${prefix}.${field} must be a 64-character SHA-256 hash`);
			}
			if (operation[field] !== undefined) {
				if (!isSha256(operation[field])) {
					throw new Error(`${prefix}.${field} must be a 64-character SHA-256 hash`);
				}
				operation[field] = operation[field].toLowerCase();
			}
		}
		if (
			operation.originalSha256 !== undefined &&
			operation.originalSha256 === operation.patchedSha256
		) {
			throw new Error(`${prefix}.originalSha256 and .patchedSha256 must differ`);
		}
		if (operation.legacyPatchedSha256 === undefined) operation.legacyPatchedSha256 = [];
		if (!Array.isArray(operation.legacyPatchedSha256)) {
			throw new Error(`${prefix}.legacyPatchedSha256 must be an array`);
		}
		operation.legacyPatchedSha256 = operation.legacyPatchedSha256.map((hash, hashIndex) => {
			if (!isSha256(hash)) {
				throw new Error(
					`${prefix}.legacyPatchedSha256[${hashIndex}] must be a 64-character SHA-256 hash`,
				);
			}
			return hash.toLowerCase();
		});
		const knownHashes = new Set(operation.legacyPatchedSha256);
		if (knownHashes.size !== operation.legacyPatchedSha256.length) {
			throw new Error(`${prefix}.legacyPatchedSha256 contains duplicate hashes`);
		}
		if (knownHashes.has(operation.originalSha256) || knownHashes.has(operation.patchedSha256)) {
			throw new Error(`${prefix}.legacyPatchedSha256 repeats a current hash`);
		}

		if (operation.type === "replaceFile") {
			requireString(operation.source, `${prefix}.source`);
		} else if (operation.type === "replaceText") {
			if (!Array.isArray(operation.replacements) || operation.replacements.length === 0) {
				throw new Error(`${prefix}.replacements must be a non-empty array`);
			}
			for (const [replacementIndex, replacement] of operation.replacements.entries()) {
				const replacementPrefix = `${prefix}.replacements[${replacementIndex}]`;
				requireString(replacement?.from, `${replacementPrefix}.from`);
				requireString(replacement?.to, `${replacementPrefix}.to`);
				if (replacement.from === replacement.to) {
					throw new Error(`${replacementPrefix}.from and .to must differ`);
				}
				if (!Number.isInteger(replacement.expectedMatches) || replacement.expectedMatches <= 0) {
					throw new Error(`${replacementPrefix}.expectedMatches must be a positive integer`);
				}
			}
		}
	}
	return manifest;
}

export async function loadManifest(config) {
	const manifestPath = path.join(config.patchSetRoot, "manifest.json");
	let raw;
	try {
		raw = await fs.readFile(manifestPath, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") throw new Error(`patch manifest not found: ${manifestPath}`);
		throw error;
	}
	try {
		return validateManifest(JSON.parse(raw));
	} catch (error) {
		if (error instanceof SyntaxError)
			throw new Error(`invalid JSON in ${manifestPath}: ${error.message}`);
		throw error;
	}
}

async function detectInstalledVersion(foundryRoot) {
	const packagePath = path.join(foundryRoot, "package.json");
	if (!(await pathExists(packagePath))) return null;
	try {
		const metadata = JSON.parse(await fs.readFile(packagePath, "utf8"));
		return typeof metadata.version === "string" ? metadata.version : null;
	} catch {
		return null;
	}
}

export async function validateFoundryInstallation(foundryRoot) {
	const resolvedRoot = path.resolve(foundryRoot);
	const requiredDirectories = ["dist", "dist/core", "dist/server"];
	const missing = [];
	for (const directory of requiredDirectories) {
		if (!(await isDirectory(path.join(resolvedRoot, directory)))) missing.push(directory);
	}
	if (missing.length > 0) {
		throw new Error(`not a Foundry installation; missing directories: ${missing.join(", ")}`);
	}

	const detectedVersion = await detectInstalledVersion(resolvedRoot);
	if (!detectedVersion) {
		throw new Error("could not detect Foundry version from the root package.json");
	}
	return { foundryRoot: resolvedRoot, detectedVersion };
}

async function createContext(foundryRoot, options) {
	const installation = await validateFoundryInstallation(foundryRoot);
	const config = createConfig(installation.detectedVersion, options.config);
	const manifest = await loadManifest(config);
	if (manifest.foundryVersion !== installation.detectedVersion) {
		throw new Error(
			`Foundry version ${installation.detectedVersion} does not match patch set ${manifest.foundryVersion}`,
		);
	}
	return { ...config, ...installation, manifest };
}

export async function refreshManifest(foundryRoot, options = {}) {
	const installation = await validateFoundryInstallation(foundryRoot);
	const config = createConfig(installation.detectedVersion, options.config);
	const manifestPath = path.join(config.patchSetRoot, "manifest.json");
	const manifest = validateManifest(
		JSON.parse(await fs.readFile(manifestPath, "utf8")),
		{ requireHashes: false },
	);
	if (manifest.foundryVersion !== installation.detectedVersion) {
		throw new Error(
			`Foundry version ${installation.detectedVersion} does not match patch set ${manifest.foundryVersion}`,
		);
	}

	for (const [operationIndex, operation] of manifest.operations.entries()) {
		const targetPath = resolveInside(installation.foundryRoot, operation.target, "target");
		const backupPath = resolveInside(config.backupRoot, operation.target, "backup target");
		let originalData;
		if (await pathExists(backupPath)) {
			originalData = await fs.readFile(backupPath);
			if (
				operation.originalSha256 &&
				sha256(originalData) !== operation.originalSha256
			) {
				throw new Error(`existing backup has unexpected SHA-256: ${operation.target}`);
			}
		} else {
			if (!(await pathExists(targetPath))) {
				throw new Error(`target is missing: ${operation.target}`);
			}
			originalData = await fs.readFile(targetPath);
			const targetSha256 = sha256(originalData);
			const knownPatched = new Set([
				operation.patchedSha256,
				...operation.legacyPatchedSha256,
			].filter(Boolean));
			if (
				knownPatched.has(targetSha256) ||
				(operation.originalSha256 && targetSha256 !== operation.originalSha256)
			) {
				throw new Error(
					`no clean original or valid backup is available for ${operation.target}`,
				);
			}
		}

		const originalSha256 = sha256(originalData);
		let patchedData;
		if (operation.type === "replaceFile") {
			const sourcePath = resolveInside(config.patchSetRoot, operation.source, "source");
			if (!(await pathExists(sourcePath))) {
				throw new Error(`replacement source is missing: ${operation.source}`);
			}
			patchedData = await fs.readFile(sourcePath);
		} else {
			patchedData = Buffer.from(
				transformText(originalData.toString("utf8"), operation.replacements),
				"utf8",
			);
		}
		const patchedSha256 = sha256(patchedData);
		const history = new Set([
			...operation.legacyPatchedSha256,
			operation.patchedSha256,
		].filter(Boolean));
		history.delete(originalSha256);
		history.delete(patchedSha256);
		manifest.operations[operationIndex] = orderOperationFields(operation, {
			originalSha256,
			patchedSha256,
			legacyPatchedSha256: [...history],
		});
	}

	validateManifest(manifest);
	await atomicWrite(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	return { manifest, manifestPath, updated: manifest.operations.length };
}

async function prepareAll(context) {
	const prepared = [];
	for (const operation of context.manifest.operations) {
		try {
			prepared.push(await prepareOperation(operation, context));
		} catch (error) {
			prepared.push({ state: "ERROR", operation, reason: error.message });
		}
	}
	return prepared;
}

function printState(logger, item) {
	logger.status(item.state, item.operation.target);
	if (item.state === "UNKNOWN") {
		if (item.operation.originalSha256) {
			logger.line(`  Expected original: ${item.operation.originalSha256}`);
		}
		if (item.patchedSha256) logger.line(`  Expected patched:  ${item.patchedSha256}`);
		logger.line(`  Actual:            ${item.currentSha256 ?? "unavailable"}`);
		if (item.reason) logger.line(`  Reason:            ${item.reason}`);
		logger.line("  File was not modified.");
	} else if (item.state === "ERROR" && item.reason) {
		logger.reason(item.reason);
	}
}

function stateCounts(items) {
	const counts = { PATCHED: 0, OUTDATED: 0, ORIGINAL: 0, UNKNOWN: 0, MISSING: 0, ERROR: 0 };
	for (const item of items) counts[item.state] = (counts[item.state] ?? 0) + 1;
	return counts;
}

function printVerifySummary(logger, items) {
	const counts = stateCounts(items);
	logger.line();
	logger.line("Summary:");
	logger.line(`  Patched:  ${counts.PATCHED}`);
	logger.line(`  Outdated: ${counts.OUTDATED}`);
	logger.line(`  Original: ${counts.ORIGINAL}`);
	logger.line(`  Unknown:  ${counts.UNKNOWN}`);
	logger.line(`  Missing:  ${counts.MISSING}`);
	logger.line(`  Errors:   ${counts.ERROR}`);
}

function printHeader(logger, context, command) {
	logger.line(`Foundry Patcher v${packageJson.version}`);
	logger.line(`Target: ${context.foundryRoot}`);
	logger.line(`Foundry patch set: v${context.manifest.foundryVersion}`);
	logger.line(`Detected Foundry version: ${context.detectedVersion}`);
	if (command) logger.line(`Command: ${command}`);
	logger.line();
	logger.status("OK", "Foundry installation detected");
	logger.status("OK", "Patch manifest loaded");
	logger.line();
}

export async function verify(foundryRoot, options = {}) {
	const logger = options.logger ?? createLogger();
	const context = await createContext(foundryRoot, options);
	printHeader(logger, context, "verify");
	const prepared = await prepareAll(context);
	for (const item of prepared) printState(logger, item);
	printVerifySummary(logger, prepared);
	return {
		ok: !prepared.some((item) => BLOCKING_STATES.has(item.state)),
		items: prepared,
		context,
	};
}

export async function apply(foundryRoot, options = {}) {
	const logger = options.logger ?? createLogger();
	const dryRun = options.dryRun === true;
	const context = await createContext(foundryRoot, options);
	printHeader(logger, context, dryRun ? "apply --dry-run" : "apply");
	const prepared = await prepareAll(context);

	let blocked = prepared.some((item) => BLOCKING_STATES.has(item.state));
	for (const item of prepared) {
		if (BLOCKING_STATES.has(item.state)) printState(logger, item);
		if (["ORIGINAL", "OUTDATED", "PATCHED"].includes(item.state)) {
			const backup = await inspectBackup(context.backupRoot, item.operation);
			item.backup = backup;
			if (backup.status === "INVALID") {
				item.state = "ERROR";
				item.reason = `existing backup has unexpected SHA-256: ${backup.actualSha256}`;
				blocked = true;
				printState(logger, item);
			}
			if (item.state === "OUTDATED" && (backup.status !== "VALID" || !item.patchedData)) {
				item.state = "ERROR";
				item.reason = item.reason ?? "a valid original backup is required to update this patch";
				blocked = true;
				printState(logger, item);
			}
		}
	}

	if (blocked) {
		logger.line();
		logger.line("Patch set was not applied. No target files were changed.");
		return { ok: false, items: prepared, context };
	}

	let patched = 0;
	let skipped = 0;
	for (const item of prepared) {
		if (item.state === "PATCHED") {
			logger.status("SKIP", `${item.operation.target} — already patched`);
			skipped += 1;
			continue;
		}

		if (item.backup.status === "MISSING") {
			if (dryRun) logger.status("WOULD BACKUP", item.operation.target);
			else {
				await createBackup(context.backupRoot, item.operation, item.originalData);
				logger.status("BACKUP", item.operation.target);
			}
		}
		if (dryRun) logger.status("WOULD PATCH", item.operation.target);
		else {
			await applyOperation(item);
		const actualSha256 = sha256(await fs.readFile(item.targetPath));
			if (actualSha256 !== item.patchedSha256) {
				throw new Error(`post-write SHA-256 verification failed for ${item.operation.target}`);
		}
		logger.status("PATCHED", item.operation.target);
		}
		patched += 1;
	}

	logger.line();
	logger.line(
		dryRun ? "Dry run completed successfully. No files were changed." : "Completed successfully.",
	);
	logger.line(`Patched: ${patched}`);
	logger.line(`Skipped: ${skipped}`);
	logger.line("Failed:  0");
	return { ok: true, items: prepared, context, patched, skipped, dryRun };
}

export async function restore(foundryRoot, options = {}) {
	const logger = options.logger ?? createLogger();
	const context = await createContext(foundryRoot, options);
	printHeader(logger, context, "restore");
	const prepared = await prepareAll(context);
	let failed = 0;
	let restored = 0;
	let skipped = 0;

	for (const item of prepared) {
		if (item.state === "ORIGINAL") {
			logger.status("SKIP", `${item.operation.target} — already original`);
			skipped += 1;
			continue;
		}
		if (item.state === "UNKNOWN" || item.state === "ERROR") {
			logger.status(
				"ERROR",
				`${item.operation.target} — refusing to overwrite ${item.state.toLowerCase()} target`,
			);
			failed += 1;
			continue;
		}
		const backup = await readValidBackup(context.backupRoot, item.operation);
		if (backup.status !== "VALID") {
			logger.status("ERROR", `No valid backup for ${item.operation.target}`);
			failed += 1;
			continue;
		}

		await atomicWrite(item.targetPath, backup.data);
		if (sha256(await fs.readFile(item.targetPath)) !== backup.actualSha256) {
			logger.status(
				"ERROR",
				`${item.operation.target} — restored file failed SHA-256 verification`,
			);
			failed += 1;
			continue;
		}
		logger.status("RESTORED", item.operation.target);
		restored += 1;
	}

	logger.line();
	logger.line(failed === 0 ? "Restore completed successfully." : "Restore completed with errors.");
	logger.line(`Restored: ${restored}`);
	logger.line(`Skipped:  ${skipped}`);
	logger.line(`Failed:   ${failed}`);
	return { ok: failed === 0, items: prepared, context, restored, skipped, failed };
}
