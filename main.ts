// Entrypoint for the make.fun grader sandbox (no network, no secrets):
// copies PREDICTED.json next to this file to /output/PREDICTED.json.
// The live trading bot itself is bot.mjs; bind.mjs creates PREDICTED.json.
import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "PREDICTED.json");
const outDir = process.env.OUTPUT_DIR || "/output";

if (!existsSync(source)) {
  console.error("PREDICTED.json missing: run bind.mjs first");
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log("PREDICTED.json copied to", join(outDir, "PREDICTED.json"));
