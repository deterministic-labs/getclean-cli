// Checks that a packed package holds what is meant to be published, and nothing else:
// for each src/<name>.ts the build's dist/<name>.js, for each src/<name>.json its copy dist/<name>.json,
// and besides them only the files that npm adds to every package (package.json, a README, a LICENSE).
// So a file left in dist/ by an older build, a source file or a test cannot be published unseen.
// Run after the build and the pack: pnpm exec tsx scripts/check-package.ts <the packed .tgz>
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tarball = process.argv[2];
if (!tarball) {
  console.error("usage: pnpm exec tsx scripts/check-package.ts <the packed .tgz>");
  process.exit(2);
}

/** npm packs these whatever "files" says, in any case and with any extension. */
const ALWAYS = /^(package\.json|readme(\.[^/]+)?|licen[cs]e(\.[^/]+)?)$/i;

const packed = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
  .split("\n")
  .filter(line => line !== "" && !line.endsWith("/"))
  .map(line => line.replace(/^package\//, ""))
  .sort();

/** Every file under a folder of the repository, as a path from the repository's root. */
const filesIn = (folder: string): string[] =>
  readdirSync(join(root, folder)).flatMap(name =>
    statSync(join(root, folder, name)).isDirectory() ? filesIn(`${folder}/${name}`) : [`${folder}/${name}`],
  );

/** What the build makes of src/, as tsconfig.build.json has it: rootDir src, outDir dist. */
const built = filesIn("src")
  .flatMap(path => (path.endsWith(".ts") ? [path.replace(/\.ts$/, ".js")] : path.endsWith(".json") ? [path] : []))
  .map(path => path.replace(/^src\//, "dist/"))
  .sort();

const unexpected = packed.filter(path => !built.includes(path) && !ALWAYS.test(path));
const missing = built.filter(path => !packed.includes(path));

console.log(`${packed.length} files in ${tarball}:`);
for (const path of packed) console.log(`  ${path}`);
for (const path of unexpected) console.error(`packed, and neither made by the build from src/ nor a file that npm always adds: ${path}`);
for (const path of missing) console.error(`made by the build from src/, and not packed: ${path}`);
if (unexpected.length + missing.length > 0) process.exit(1);
