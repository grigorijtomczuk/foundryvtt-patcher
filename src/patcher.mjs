import { applyOperation, operationHandlers, prepareOperation } from "./lib/operations/index.mjs";
import { atomicWrite, isDirectory, pathExists } from "./lib/filesystem.mjs";
import { createBackup, inspectBackup, readValidBackup } from "./lib/backup.mjs";
import { removeOperationState, writeOperationState } from "./lib/backup.mjs";
import { isSha256, sha256 } from "./lib/hash.mjs";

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

export function validateManifest(manifest) {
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

		if (operation.type === "replaceFile" && !isSha256(operation.originalSha256)) {
			throw new Error(`${prefix}.originalSha256 must be a 64-character SHA-256 hash`);
		}
		if (operation.originalSha256 !== undefined) {
			if (!isSha256(operation.originalSha256)) {
				throw new Error(`${prefix}.originalSha256 must be a 64-character SHA-256 hash`);
			}
			operation.originalSha256 = operation.originalSha256.toLowerCase();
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
			if (!dryRun) {
				await writeOperationState(
					context.backupRoot,
					item.operation,
					item.currentSha256,
				);
			}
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
		await writeOperationState(context.backupRoot, item.operation, actualSha256);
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
			await removeOperationState(context.backupRoot, item.operation);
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
		await removeOperationState(context.backupRoot, item.operation);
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
