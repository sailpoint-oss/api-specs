#!/usr/bin/env node
/**
 * filter-spec-by-label.js
 *
 * Keeps only the operations that carry a given `x-sailpoint-labels` value,
 * then prunes the tags and components that nothing references.
 *
 * Library: const { filterSpecByLabel } = require("./filter-spec-by-label");
 * CLI:     node scripts/filter-spec-by-label.js <in.yaml> <label> <title> <out.yaml> [out.json]
 */

"use strict";

const fs   = require("fs");
const yaml = require("js-yaml");

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const LABEL_KEY    = "x-sailpoint-labels";

function collectRefs(node, refs) {
  if (Array.isArray(node)) {
    node.forEach(n => collectRefs(n, refs));
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") refs.add(v);
      else collectRefs(v, refs);
    }
  }
}

// "#/components/schemas/Foo/properties/bar" -> ["schemas", "Foo"]
function parseComponentRef(ref) {
  const m = /^#\/components\/([^/]+)\/([^/]+)/.exec(ref);
  if (!m) return null;
  const unescape = s => s.replace(/~1/g, "/").replace(/~0/g, "~");
  return [m[1], unescape(m[2])];
}

function filterSpecByLabel(spec, label, title) {
  const out = { ...spec, paths: {} };
  delete out["x-webhooks"];

  let kept = 0;
  for (const [pathKey, item] of Object.entries(spec.paths || {})) {
    const next = {};
    let hasOp = false;
    for (const [k, v] of Object.entries(item)) {
      if (HTTP_METHODS.includes(k)) {
        if (Array.isArray(v[LABEL_KEY]) && v[LABEL_KEY].includes(label)) {
          next[k] = v;
          hasOp = true;
          kept++;
        }
      } else {
        next[k] = v; // path-level parameters, servers, summary, description
      }
    }
    if (hasOp) out.paths[pathKey] = next;
  }

  if (kept === 0) {
    throw new Error(`No operations match label ${label}`);
  }

  if (title) out.info = { ...spec.info, title };

  // Tags: keep only those used by a kept operation.
  const usedTags = new Set();
  for (const item of Object.values(out.paths)) {
    for (const m of HTTP_METHODS) (item[m]?.tags || []).forEach(t => usedTags.add(t));
  }
  if (spec.tags) out.tags = spec.tags.filter(t => usedTags.has(t.name));

  // Components: keep what the kept paths reach, transitively.
  const components = spec.components || {};
  const keep = {};
  const seen = new Set();
  const queue = [];

  const enqueue = node => {
    const refs = new Set();
    collectRefs(node, refs);
    for (const r of refs) queue.push(r);
  };

  enqueue(out.paths);
  // Security requirements name schemes without a $ref.
  const schemeNames = new Set();
  const addSecurity = sec => (sec || []).forEach(req => Object.keys(req).forEach(n => schemeNames.add(n)));
  addSecurity(spec.security);
  for (const item of Object.values(out.paths)) {
    for (const m of HTTP_METHODS) addSecurity(item[m]?.security);
  }
  for (const n of schemeNames) {
    if (components.securitySchemes?.[n]) {
      (keep.securitySchemes ||= {})[n] = components.securitySchemes[n];
    }
  }

  while (queue.length) {
    const parsed = parseComponentRef(queue.pop());
    if (!parsed) continue;
    const [type, name] = parsed;
    const id = `${type}/${name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const def = components[type]?.[name];
    if (def === undefined) continue;
    (keep[type] ||= {})[name] = def;
    enqueue(def);
  }

  // Preserve original component ordering.
  out.components = {};
  for (const type of Object.keys(components)) {
    if (!keep[type]) continue;
    out.components[type] = {};
    for (const name of Object.keys(components[type])) {
      if (name in keep[type]) out.components[type][name] = components[type][name];
    }
  }

  return { spec: out, operations: kept };
}

module.exports = { filterSpecByLabel };

if (require.main === module) {
  const [input, label, title, outYaml, outJson] = process.argv.slice(2);
  if (!input || !label || !title || !outYaml) {
    console.error("Usage: filter-spec-by-label.js <in.yaml> <label> <title> <out.yaml> [out.json]");
    process.exit(2);
  }
  const { spec, operations } = filterSpecByLabel(yaml.load(fs.readFileSync(input, "utf8")), label, title);
  fs.writeFileSync(outYaml, yaml.dump(spec, { lineWidth: -1, noRefs: true }));
  if (outJson) fs.writeFileSync(outJson, JSON.stringify(spec, null, 2));
  console.log(`${label}: ${operations} operations, ${Object.keys(spec.paths).length} paths`);
}
