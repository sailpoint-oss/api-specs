#!/usr/bin/env node

/**
 * Prepares the dereferenced SailPoint API specs for Cloudflare API Shield
 * Schema Validation and uploads them to each configured Cloudflare zone.
 *
 * Commands:
 *   prepare  Write the reduced specs to a folder and print their sizes. No network.
 *   list     Show the schemas that are in each zone.
 *   upload   Replace each spec's schema in each zone.
 *
 * Options:
 *   --config <file>       Configuration file (default: scripts/cloudflare-schemas.config.json)
 *   --zone <a,b>          Only these zones (zone name). Default: all zones.
 *   --spec <a,b>          Only these specs (spec name). Default: all specs.
 *   --out <dir>           Output folder for "prepare" (default: cloudflare-schemas)
 *   --save-operations     After upload, save the schema's new operations in Web Assets.
 *   --enable-validation   After upload, save operations and turn on validation.
 *   --force               Upload even when the zone already has the same content.
 *   --dry-run             Show what "upload" will do. Do not change Cloudflare.
 *
 * Environment:
 *   CLOUDFLARE_TOKEN      Token with the "Domain API Gateway" (or "Account API Gateway") permission.
 *   CLOUDFLARE_IDN_ZONES  IDN zones, as "domain:zoneId" pairs separated by commas.
 *   CLOUDFLARE_NERM_ZONES NERM zones, in the same format.
 *   Example: CLOUDFLARE_IDN_ZONES=api.cloud.sailpoint.com:0123456789abcdef0123456789abcdef
 *   Each group in the configuration names its variable in "zonesEnv".
 *
 * Schema names in Cloudflare have the form "<spec name>@<content hash>". The hash lets the
 * script skip specs that did not change. A schema named exactly "<spec name>", or a name in
 * the spec's "aliases" list (for example, an earlier manual upload), is also treated as an
 * earlier version and replaced.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API_BASE = 'https://api.cloudflare.com/client/v4';
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG = path.join(__dirname, 'cloudflare-schemas.config.json');
const OPERATIONS_BATCH_SIZE = 100;
const PAGE_SIZE = 50;

// Keys that carry documentation only. Schema validation does not use them.
const STRIP_KEYS = new Set(['description', 'summary', 'example', 'examples', 'externalDocs']);

// Keys whose values are maps of user-chosen names (for example, property names).
// The keys inside these maps are never stripped, so a property named "description" stays.
const NAME_MAP_KEYS = new Set([
  'properties', 'patternProperties', 'definitions', '$defs', 'paths', 'responses',
  'headers', 'content', 'encoding', 'links', 'callbacks', 'variables', 'mapping', 'scopes',
]);

// Keys whose values are data, not OpenAPI structure. Their contents are kept as they are.
const OPAQUE_KEYS = new Set(['enum', 'default', 'const', 'required']);

// ---------------------------------------------------------------------------
// Spec preparation
// ---------------------------------------------------------------------------

function stripDocs(node, parentKey, inNameMap) {
  if (Array.isArray(node)) {
    return node.map((item) => stripDocs(item, parentKey, false));
  }
  if (node === null || typeof node !== 'object') {
    return node;
  }

  const result = {};
  for (const [key, value] of Object.entries(node)) {
    if (!inNameMap && (STRIP_KEYS.has(key) || key.startsWith('x-'))) {
      continue;
    }
    if (!inNameMap && OPAQUE_KEYS.has(key)) {
      result[key] = value;
      continue;
    }
    // The children of "components" (schemas, parameters, ...) are name maps.
    // A value in a name map is a normal OpenAPI object again.
    const childIsNameMap = !inNameMap && (NAME_MAP_KEYS.has(key) || parentKey === 'components');
    result[key] = stripDocs(value, inNameMap ? null : key, childIsNameMap);
  }
  return result;
}

function replaceServerDomain(node, sourceDomain, targetDomain) {
  if (Array.isArray(node)) {
    node.forEach((item) => replaceServerDomain(item, sourceDomain, targetDomain));
    return;
  }
  if (node === null || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node.servers)) {
    for (const server of node.servers) {
      if (typeof server.url === 'string') {
        server.url = server.url.split(sourceDomain).join(targetDomain);
      }
      for (const variable of Object.values(server.variables || {})) {
        if (typeof variable.default === 'string') {
          variable.default = variable.default.split(sourceDomain).join(targetDomain);
        }
        if (Array.isArray(variable.enum)) {
          variable.enum = variable.enum.map((v) => (typeof v === 'string' ? v.split(sourceDomain).join(targetDomain) : v));
        }
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'servers') {
      replaceServerDomain(value, sourceDomain, targetDomain);
    }
  }
}

function prepareSpec(spec, zone) {
  const filePath = path.resolve(REPO_ROOT, spec.file);
  const raw = fs.readFileSync(filePath, 'utf8');
  const doc = stripDocs(JSON.parse(raw), null, false);
  replaceServerDomain(doc, zone.sourceDomain, zone.apiDomain);
  const source = JSON.stringify(doc);
  const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 12);
  return { source, hash, originalSize: Buffer.byteLength(raw), size: Buffer.byteLength(source) };
}

// ---------------------------------------------------------------------------
// Cloudflare API
// ---------------------------------------------------------------------------

async function cf(method, apiPath, body) {
  const token = process.env.CLOUDFLARE_TOKEN;
  if (!token) {
    throw new Error('CLOUDFLARE_TOKEN is not set.');
  }
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${API_BASE}${apiPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if ((response.status === 429 || response.status >= 500) && attempt < 5) {
      const waitMs = 2000 * attempt;
      console.warn(`  ${method} ${apiPath} returned ${response.status}. Retry in ${waitMs / 1000}s.`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`${method} ${apiPath} returned ${response.status} with a body that is not JSON: ${text.slice(0, 500)}`);
    }
    if (!response.ok || json.success === false) {
      const errors = (json.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ');
      throw new Error(`${method} ${apiPath} failed with ${response.status}. ${errors || text.slice(0, 500)}`);
    }
    return json;
  }
}

async function cfListAll(apiPath, query = {}) {
  const items = [];
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ ...query, page: String(page), per_page: String(PAGE_SIZE) });
    const json = await cf('GET', `${apiPath}?${params}`);
    items.push(...(json.result || []));
    const info = json.result_info || {};
    const total = info.total_count ?? items.length;
    if (!json.result || json.result.length === 0 || items.length >= total) {
      return items;
    }
  }
}

const listSchemas = (zoneId) =>
  cfListAll(`/zones/${zoneId}/schema_validation/schemas`, { omit_source: 'true' });

const createSchema = async (zoneId, name, source) =>
  (await cf('POST', `/zones/${zoneId}/schema_validation/schemas`, {
    kind: 'openapi_v3',
    name,
    source,
    validation_enabled: false,
  })).result;

const deleteSchema = (zoneId, schemaId) =>
  cf('DELETE', `/zones/${zoneId}/schema_validation/schemas/${schemaId}`);

const enableValidation = (zoneId, schemaId) =>
  cf('PATCH', `/zones/${zoneId}/schema_validation/schemas/${schemaId}`, { validation_enabled: true });

// Save the source of a schema before it is deleted, so that it can be uploaded again.
async function backupSchema(zone, schema, options) {
  const json = await cf('GET', `/zones/${zone.zoneId}/schema_validation/schemas/${schema.schema_id}`);
  const source = json.result && json.result.source;
  if (!source) {
    throw new Error(`Schema ${schema.schema_id} returned no source to back up. Nothing was deleted.`);
  }
  const dir = path.resolve(options.backupDir || 'cloudflare-schemas/backup', zone.name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${schema.schema_id}_${schema.name.replace(/[^A-Za-z0-9._@-]/g, '_')}`);
  fs.writeFileSync(file, source);
  return { schema, source, file };
}

// Upload deleted schemas again, with their original names and validation settings.
async function restoreSchemas(zone, removed) {
  if (removed.length === 0) {
    return;
  }
  console.error('  The new schema was not uploaded. Restore the deleted schema(s):');
  for (const { schema, source, file } of removed) {
    try {
      await cf('POST', `/zones/${zone.zoneId}/schema_validation/schemas`, {
        kind: 'openapi_v3',
        name: schema.name,
        source,
        validation_enabled: Boolean(schema.validation_enabled),
      });
      console.error(`    Restored ${schema.name}.`);
    } catch (error) {
      console.error(`    Could not restore ${schema.name}: ${error.message}`);
      console.error(`    Upload ${file} by hand to restore it.`);
    }
  }
}

// Save the schema's operations that are not yet in Web Assets. Return a message that
// shows the total, because "0 new" is normal when an earlier version saved them already.
async function saveNewOperations(zoneId, schemaId) {
  const operationsPath = `/zones/${zoneId}/schema_validation/schemas/${schemaId}/operations`;
  const operations = await cfListAll(operationsPath, { operation_status: 'new' });
  const body = operations.map(({ method, host, endpoint }) => ({ method, host, endpoint }));
  for (let i = 0; i < body.length; i += OPERATIONS_BATCH_SIZE) {
    await cf('POST', `/zones/${zoneId}/api_gateway/operations`, body.slice(i, i + OPERATIONS_BATCH_SIZE));
  }
  const all = await cf('GET', `${operationsPath}?page=1&per_page=5`);
  const total = (all.result_info && all.result_info.total_count) ?? 'unknown';
  if (total === 0) {
    console.warn('  WARNING: Cloudflare found no operations in this schema. Check the servers and paths.');
  }
  return `The schema has ${total} operation(s). Saved ${body.length} that were not yet in Web Assets.`;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function isVersionOf(schema, spec) {
  return schema.name === spec.name
    || schema.name.startsWith(`${spec.name}@`)
    || (spec.aliases || []).includes(schema.name);
}

function formatSize(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function commandPrepare(config, options) {
  const outDir = path.resolve(options.out || 'cloudflare-schemas');
  fs.mkdirSync(outDir, { recursive: true });
  const rows = [];
  for (const zone of config.zones) {
    for (const spec of zone.specs) {
      const prepared = prepareSpec(spec, zone);
      const outFile = path.join(outDir, `${zone.name}`, `${spec.name}.json`);
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, prepared.source);
      rows.push([zone.name, spec.name, formatSize(prepared.originalSize), formatSize(prepared.size), prepared.hash]);
    }
  }
  console.table(rows.map(([zone, spec, before, after, hash]) => ({ zone, spec, before, after, hash })));
  console.log(`Wrote the prepared specs to ${outDir}`);
}

async function commandList(config) {
  for (const zone of config.zones) {
    const schemas = await listSchemas(zone.zoneId);
    console.log(`\n${zone.name} (${zone.zoneId}): ${schemas.length} schema(s)`);
    for (const s of schemas) {
      console.log(`  ${s.schema_id}  ${s.validation_enabled ? 'enabled ' : 'disabled'}  ${s.created_at}  ${s.name}`);
    }
  }
}

async function uploadOne(zone, spec, options) {
  const prepared = prepareSpec(spec, zone);
  const name = `${spec.name}@${prepared.hash}`;
  const label = `[${zone.name}] ${spec.name}`;
  console.log(`\n${label}: ${formatSize(prepared.originalSize)} -> ${formatSize(prepared.size)} (${name})`);

  const existing = (await listSchemas(zone.zoneId)).filter((s) => isVersionOf(s, spec));
  const current = existing.find((s) => s.name === name);
  const older = existing.filter((s) => s.name !== name);
  const wasEnabled = existing.some((s) => s.validation_enabled);
  const enable = options.enableValidation || wasEnabled;
  const saveOps = options.saveOperations || enable;

  if (current && !options.force) {
    const needsEnable = enable && !current.validation_enabled;
    if (!needsEnable && older.length === 0) {
      console.log(`  Content did not change (${current.schema_id}). Skip.`);
      return 'unchanged';
    }
    // An earlier run uploaded this content but did not finish. Do the remaining steps.
    console.log(`  Content did not change (${current.schema_id}). Finish the earlier run.`);
    console.log(`  Delete: ${older.map((s) => `${s.name} (${s.schema_id})`).join(', ') || 'none'}`);
    console.log(`  Turn on validation: ${needsEnable ? 'yes' : 'no'}.`);
    if (options.dryRun) {
      return 'dry-run';
    }
    if (needsEnable || options.saveOperations) {
      console.log(`  ${await saveNewOperations(zone.zoneId, current.schema_id)}`);
    }
    for (const s of older) {
      await deleteSchema(zone.zoneId, s.schema_id);
      console.log(`  Deleted old schema ${s.name} (${s.schema_id}).`);
    }
    if (needsEnable) {
      await enableValidation(zone.zoneId, current.schema_id);
      console.log('  Turned on validation.');
    }
    return 'finished earlier run';
  }

  const toReplace = current ? existing : older;
  console.log(`  Replace: ${toReplace.map((s) => `${s.name} (${s.schema_id})`).join(', ') || 'none'}`);
  console.log(`  Save operations: ${saveOps ? 'yes' : 'no'}. Turn on validation: ${enable ? 'yes' : 'no'}${wasEnabled ? ' (the earlier version had validation on)' : ''}.`);
  if (options.dryRun) {
    return 'dry-run';
  }

  // Upload the new version first, with validation off, so that the old version stays in
  // place if the upload fails. If the upload fails (for example, because of the size
  // quota), delete the old versions and try again.
  let created;
  let deleted = false;
  try {
    created = await createSchema(zone.zoneId, name, prepared.source);
  } catch (error) {
    if (toReplace.length === 0) {
      throw error;
    }
    console.warn(`  Upload failed: ${error.message}`);
    console.warn('  Back up and delete the old version(s), then try the upload again.');
    const removed = [];
    try {
      for (const s of toReplace) {
        const backup = await backupSchema(zone, s, options);
        await deleteSchema(zone.zoneId, s.schema_id);
        removed.push(backup);
        console.log(`  Deleted old schema ${s.name} (${s.schema_id}). Backup: ${backup.file}`);
      }
      deleted = true;
      created = await createSchema(zone.zoneId, name, prepared.source);
    } catch (retryError) {
      await restoreSchemas(zone, removed);
      throw retryError;
    }
  }
  console.log(`  Uploaded schema ${created.schema_id}.`);

  if (saveOps) {
    console.log(`  ${await saveNewOperations(zone.zoneId, created.schema_id)}`);
  }
  if (!deleted) {
    for (const s of toReplace) {
      await deleteSchema(zone.zoneId, s.schema_id);
      console.log(`  Deleted old schema ${s.name} (${s.schema_id}).`);
    }
  }
  if (enable) {
    await enableValidation(zone.zoneId, created.schema_id);
    console.log('  Turned on validation.');
  }
  return 'uploaded';
}

async function commandUpload(config, options) {
  const results = [];
  for (const zone of config.zones) {
    for (const spec of zone.specs) {
      try {
        results.push({ zone: zone.name, spec: spec.name, result: await uploadOne(zone, spec, options) });
      } catch (error) {
        console.error(`  ERROR: ${error.message}`);
        results.push({ zone: zone.name, spec: spec.name, result: `failed: ${error.message}` });
      }
    }
  }
  console.log('');
  console.table(results);
  writeStepSummary(results, options);
  if (results.some((r) => r.result.startsWith('failed'))) {
    process.exitCode = 1;
  }
}

function writeStepSummary(results, options) {
  if (!process.env.GITHUB_STEP_SUMMARY) {
    return;
  }
  const lines = [
    `## Cloudflare schema upload${options.dryRun ? ' (dry run)' : ''}`,
    '',
    '| Zone | Spec | Result |',
    '| --- | --- | --- |',
    ...results.map((r) => `| ${r.zone} | ${r.spec} | ${r.result.replace(/\|/g, '\\|')} |`),
    '',
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    switch (arg) {
      case '--config': options.config = rest[++i]; break;
      case '--zone': options.zone = rest[++i]; break;
      case '--spec': options.spec = rest[++i]; break;
      case '--out': options.out = rest[++i]; break;
      case '--save-operations': options.saveOperations = true; break;
      case '--enable-validation': options.enableValidation = true; break;
      case '--force': options.force = true; break;
      case '--dry-run': options.dryRun = true; break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { command, options };
}

function filterList(items, filter, keys, kind) {
  if (!filter) {
    return items;
  }
  const wanted = filter.split(',').map((s) => s.trim()).filter(Boolean);
  if (wanted.length === 0) {
    return items;
  }
  const unknown = wanted.filter((w) => !items.some((item) => keys.some((k) => item[k] === w)));
  if (unknown.length > 0) {
    throw new Error(`Unknown ${kind}: ${unknown.join(', ')}`);
  }
  return items.filter((item) => keys.some((k) => wanted.includes(item[k])));
}

// Each group (for example, IDN or NERM) names an environment variable ("zonesEnv") that
// holds its zones as a comma-separated list of "domain:zoneId" pairs:
//   CLOUDFLARE_IDN_ZONES=api.cloud.sailpoint.com:<zone id>,api.example.com:<zone id>
// The domain is the zone's API domain. It replaces the group's "sourceDomain" in "servers".
// The zone IDs stay out of the repository.
function resolveZones(groups) {
  const zones = [];
  for (const group of groups) {
    const value = (process.env[group.zonesEnv] || '').trim();
    if (!value) {
      console.warn(`No zones for ${group.name}. Set ${group.zonesEnv} to "domain:zoneId,domain:zoneId".`);
      process.exitCode = 1;
      continue;
    }
    for (const entry of value.split(',').map((s) => s.trim()).filter(Boolean)) {
      const [domain, zoneId, ...extra] = entry.split(':').map((s) => s.trim());
      if (!domain || !zoneId || extra.length > 0 || !/^[0-9a-f]{32}$/i.test(zoneId)) {
        // Do not print the entry. It can contain a zone ID.
        throw new Error(`${group.zonesEnv} has an entry that is not "domain:zoneId" (32 hex characters).`);
      }
      if (process.env.GITHUB_ACTIONS === 'true') {
        // GitHub hides the whole secret in logs, but not the parts of it. Hide each zone ID.
        console.log(`::add-mask::${zoneId}`);
      }
      zones.push({
        name: domain,
        group: group.name,
        zoneId,
        sourceDomain: group.sourceDomain,
        apiDomain: domain,
        specs: group.specs,
      });
    }
  }
  const names = zones.map((z) => z.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate) {
    throw new Error(`The zone ${duplicate} is listed more than once.`);
  }
  return zones;
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const config = JSON.parse(fs.readFileSync(options.config || DEFAULT_CONFIG, 'utf8'));
  config.zones = resolveZones(config.groups);
  config.zones = filterList(config.zones, options.zone, ['name'], 'zone');
  // Each zone has its own specs. With --spec, keep only the zones that have a selected spec.
  const allSpecs = config.zones.flatMap((zone) => zone.specs);
  const selected = new Set(filterList(allSpecs, options.spec, ['name'], 'spec'));
  for (const zone of config.zones) {
    zone.specs = zone.specs.filter((spec) => selected.has(spec));
  }
  config.zones = config.zones.filter((zone) => zone.specs.length > 0);

  switch (command) {
    case 'prepare': return commandPrepare(config, options);
    case 'list': return commandList(config);
    case 'upload': return commandUpload(config, options);
    default:
      console.error('Usage: node scripts/cloudflare-schema-upload.js <prepare|list|upload> [options]');
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { stripDocs, replaceServerDomain, prepareSpec };
