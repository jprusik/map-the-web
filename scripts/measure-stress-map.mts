// Reports artifact sizes for a generated stress map: the JSONC source, the
// minified build output, and that output under gzip and brotli.
//
//   node scripts/measure-stress-map.mts [--out=.stress]
//
// Expects `generate-stress-map.mts` and then `build.mts` to have already run
// against the same output directory.

import { createReadStream, statSync, existsSync, readFileSync } from "fs";
import { createGzip, createBrotliCompress } from "zlib";
import { pipeline } from "stream/promises";
import { Writable } from "stream";
import { join } from "path";
import { red, cyan } from "./utils.mts";

const DEFAULT_OUT_DIR = ".stress";

let outDir = DEFAULT_OUT_DIR;

for (const argument of process.argv.slice(2)) {
  const outMatch = argument.match(/^--out=(.+)$/);
  if (!outMatch) {
    console.error(red(`Unrecognized argument: ${argument}`));
    console.error("Usage: measure-stress-map.mts [--out=<dir>]");
    process.exit(1);
  }
  outDir = outMatch[1];
}

const sourceFile = join(outDir, "maps", "forms", "forms.jsonc");
const artifactFile = join(outDir, "dist", "forms.v1.json");

for (const file of [sourceFile, artifactFile]) {
  if (!existsSync(file)) {
    console.error(
      red(`Missing ${file}. Run the generator and the build first.`),
    );
    process.exit(1);
  }
}

/**
 * Compressed size via streaming, so artifacts larger than the maximum buffer
 * length can still be measured.
 */
async function compressedSize(
  file: string,
  transform: NodeJS.ReadWriteStream,
): Promise<number> {
  let total = 0;
  const counter = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      callback();
    },
  });
  await pipeline(createReadStream(file), transform, counter);
  return total;
}

const sourceBytes = statSync(sourceFile).size;
const minifiedBytes = statSync(artifactFile).size;

const gzipBytes = await compressedSize(artifactFile, createGzip({ level: 9 }));
const brotliBytes = await compressedSize(artifactFile, createBrotliCompress());

/**
 * Host count is read back out of the artifact so the report always describes
 * the bytes actually measured. Counting the generator's host-key pattern by
 * streaming avoids `JSON.parse` on artifacts too large to hold in memory.
 */
async function countGeneratedHosts(file: string): Promise<number> {
  // Comfortably longer than any single host key, so a key split across a chunk
  // boundary is still wholly present in the next window.
  const carryLength = 64;
  let carry = "";
  let count = 0;

  for await (const chunk of createReadStream(file, { encoding: "utf-8" })) {
    const window = carry + (chunk as string);
    // Generated host keys are `[subdomain.]<word>-<index>.example`.
    const pattern = /"[a-z][a-z.-]*-\d+\.example":/g;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(window)) !== null) {
      // Matches lying wholly inside the carry were counted last iteration.
      if (match.index + match[0].length > carry.length) {
        count++;
      }
    }

    carry = window.slice(-carryLength);
  }

  return count;
}

const hostCount = await countGeneratedHosts(artifactFile);

const formatBytes = (bytes: number): string => {
  const mebibytes = bytes / 1024 / 1024;
  return `${bytes.toLocaleString("en-US")} (${mebibytes.toFixed(2)} MiB)`;
};

const metaFile = join(outDir, "generator.json");
const generatorSettings = existsSync(metaFile)
  ? (JSON.parse(readFileSync(metaFile, "utf-8")) as {
      complexity: string;
      seed: number;
    })
  : null;

const rows: [string, string][] = [
  ["host entries", hostCount.toLocaleString("en-US")],
  ["source forms.jsonc", formatBytes(sourceBytes)],
  ["minified forms.v1.json", formatBytes(minifiedBytes)],
  ["gzip (level 9) of minified", formatBytes(gzipBytes)],
  ["brotli (default) of minified", formatBytes(brotliBytes)],
  ["bytes per host (minified)", (minifiedBytes / hostCount).toFixed(1)],
  ["bytes per host (brotli)", (brotliBytes / hostCount).toFixed(1)],
];

const labelWidth = Math.max(...rows.map(([label]) => label.length));

const heading = generatorSettings
  ? `Stress map artifact sizes (${outDir}, complexity=${generatorSettings.complexity}, seed=${generatorSettings.seed})`
  : `Stress map artifact sizes (${outDir})`;

console.log(cyan(heading));
for (const [label, value] of rows) {
  console.log(`  ${label.padEnd(labelWidth)}  ${value}`);
}
