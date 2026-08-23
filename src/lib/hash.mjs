import { createHash } from "node:crypto";
import fs from "node:fs/promises";

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export async function sha256File(filePath) {
  return sha256(await fs.readFile(filePath));
}

export function isSha256(value) {
  return typeof value === "string" && /^[a-f\d]{64}$/i.test(value);
}
