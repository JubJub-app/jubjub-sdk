// Subresource Integrity hashes for the pinned releases.
//
// sri.json (repo root, served at https://jubjub-app.github.io/jubjub-sdk/sri.json)
// maps every released version to the sha384 integrity value of its
// v/<version>/jubjub-sdk.umd.js. A page that loads a pinned version with
// <script integrity="..."> runs only those exact bytes.
//
// A released version's entry never changes: scripts/release.mjs adds the
// entry for a new version and refuses to overwrite one that differs, and
// scripts/check-release.mjs fails when any v/<version>/ file no longer
// matches its entry or has none.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const BUNDLE = 'jubjub-sdk.umd.js';
export const MANIFEST = 'sri.json';

export function integrityOf(bytes) {
  return `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}

export function readManifest(root) {
  const p = join(root, MANIFEST);
  if (!existsSync(p)) return {};
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function writeManifest(root, manifest) {
  const sorted = Object.fromEntries(
    Object.keys(manifest)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((k) => [k, manifest[k]]),
  );
  writeFileSync(join(root, MANIFEST), `${JSON.stringify(sorted, null, 2)}\n`);
}

export function releasedVersions(root) {
  const dir = join(root, 'v');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, BUNDLE)))
    .map((d) => d.name);
}

/** Problems with the manifest against v/, as plain sentences. */
export function manifestProblems(root) {
  const manifest = readManifest(root);
  const problems = [];
  const versions = releasedVersions(root);
  for (const version of versions) {
    const actual = integrityOf(readFileSync(join(root, 'v', version, BUNDLE)));
    if (!manifest[version]) problems.push(`${MANIFEST} has no entry for v/${version}/`);
    else if (manifest[version] !== actual) problems.push(`v/${version}/${BUNDLE} does not match its ${MANIFEST} entry`);
  }
  for (const version of Object.keys(manifest)) {
    if (!versions.includes(version)) problems.push(`${MANIFEST} names ${version} but v/${version}/ is missing`);
  }
  return problems;
}
