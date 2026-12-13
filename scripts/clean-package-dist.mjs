import { rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageRoot = resolve(process.cwd());
const output = process.argv[2] ?? "dist";
if (output !== "dist" && output !== "build") {
  throw new Error(`Refusing to clean unexpected output directory: ${output}`);
}
const outputPath = resolve(packageRoot, output);

if (packageRoot === repoRoot) {
  throw new Error("Refusing to clean dist from the repository root");
}

if (dirname(outputPath) !== packageRoot || basename(outputPath) !== output) {
  throw new Error(`Refusing to clean unexpected path: ${outputPath}`);
}

rmSync(outputPath, { recursive: true, force: true });
