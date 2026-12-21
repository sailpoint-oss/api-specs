#!/usr/bin/env node
/**
 * build-labeled-specs.js
 *
 * For each entry in labeled-specs.config.json, builds a dereferenced spec and a
 * Postman collection that hold only the operations with that x-sailpoint-labels value.
 *
 *   node scripts/build-labeled-specs.js           build everything
 *   node scripts/build-labeled-specs.js --names   print the entry names, one per line
 *
 * Run from the repo root, after dereferenced/deref-sailpoint-api.yaml is built.
 */

"use strict";

const fs            = require("fs");
const path          = require("path");
const { spawnSync } = require("child_process");
const yaml          = require("js-yaml");
const { filterSpecByLabel } = require("./filter-spec-by-label");

const REPO_ROOT = path.resolve(__dirname, "..");
const SOURCE    = path.join(REPO_ROOT, "dereferenced", "deref-sailpoint-api.yaml");
const config    = JSON.parse(fs.readFileSync(path.join(__dirname, "labeled-specs.config.json"), "utf8"));

if (process.argv.includes("--names")) {
  console.log(config.map(c => c.name).join("\n"));
  process.exit(0);
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`[ERROR] ${cmd} ${args.join(" ")} failed`);
    process.exit(1);
  }
}

const source = yaml.load(fs.readFileSync(SOURCE, "utf8"));

for (const { label, name, title } of config) {
  const { spec, operations } = filterSpecByLabel(source, label, title);
  const base       = `dereferenced/deref-sailpoint-api.${name}`;
  const collection = `postman/collections/sailpoint-api-${name}.json`;

  fs.writeFileSync(path.join(REPO_ROOT, `${base}.yaml`), yaml.dump(spec, { lineWidth: -1, noRefs: true }));
  fs.writeFileSync(path.join(REPO_ROOT, `${base}.json`), JSON.stringify(spec, null, 2));
  console.log(`${label}: ${operations} operations, ${Object.keys(spec.paths).length} paths -> ${base}.{yaml,json}`);

  run("openapi2postmanv2", [
    "-s", `${base}.yaml`, "-o", collection, "-p",
    "-c", "postman-script/openapi2postman-config.json",
  ]);
  run("node", ["postman-script/modify-collection.js", collection]);
}
