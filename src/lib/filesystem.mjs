import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";

export async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function isDirectory(directoryPath) {
  try {
    return (await fs.stat(directoryPath)).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function resolveInside(root, relativePath, label = "path") {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error(`${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error(`${label} must be relative: ${relativePath}`);
  }

  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, relativePath);
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (relative === "" || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes its allowed root: ${relativePath}`);
  }
  return resolvedPath;
}

export async function atomicWrite(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const suffix = randomBytes(6).toString("hex");
  const temporaryPath = `${filePath}.${process.pid}-${suffix}.patcher-tmp`;

  try {
    await fs.writeFile(temporaryPath, data, { flag: "wx" });
    try {
      const stats = await fs.stat(filePath);
      await fs.chmod(temporaryPath, stats.mode);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}
