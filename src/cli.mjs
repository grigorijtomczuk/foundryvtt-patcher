#!/usr/bin/env node
import path from "node:path";
import { apply, refreshManifest, restore, verify } from "./patcher.mjs";
import { sha256File } from "./lib/hash.mjs";

function usage() {
  console.log(`Usage:
  node src/cli.mjs apply <foundry-root> [--dry-run]
  node src/cli.mjs verify <foundry-root>
  node src/cli.mjs restore <foundry-root>
  node src/cli.mjs refresh-manifest <foundry-root>
  node src/cli.mjs hash <file>`);
}

async function main(argv) {
  const [command, inputPath, ...flags] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    usage();
    return 0;
  }
  if (!inputPath) {
    usage();
    throw new Error(`missing path for command: ${command}`);
  }

  if (command === "hash") {
    if (flags.length > 0) throw new Error(`unexpected argument: ${flags[0]}`);
    console.log("SHA-256:");
    console.log(await sha256File(path.resolve(inputPath)));
    return 0;
  }

  const allowedFlags = command === "apply" ? new Set(["--dry-run"]) : new Set();
  for (const flag of flags) {
    if (!allowedFlags.has(flag)) throw new Error(`unexpected argument: ${flag}`);
  }

  const target = path.resolve(inputPath);
  let result;
  if (command === "apply") result = await apply(target, { dryRun: flags.includes("--dry-run") });
  else if (command === "verify") result = await verify(target);
  else if (command === "restore") result = await restore(target);
  else if (command === "refresh-manifest") {
    result = await refreshManifest(target);
    console.log(`Updated hashes for ${result.updated} operation(s): ${result.manifestPath}`);
    return 0;
  }
  else {
    usage();
    throw new Error(`unknown command: ${command}`);
  }
  return result.ok ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`[ERROR] ${error.message}`);
  process.exitCode = 1;
}
