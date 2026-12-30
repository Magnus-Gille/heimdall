'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isCoreMetric, isValidCustomMetricId, normalizeCustomSlotMeta } = require('./custom-metrics');

const ROOT = __dirname;
const CONTRACT_ROOT = path.join(ROOT, 'contract');
const REGISTRY_ROOT = path.join(ROOT, 'registries');
const CONTRACT_PROVENANCE_SHA256 = '0175eda1b69f9392978d7263fc0c4b5dc3d2482baf0c5fab4edbee060dfa931a';
const REGISTRY_PROVENANCE_SHA256 = '63443c1f206e873f2ca5126a0c3f78a0e077f4d3324a8818e20a23eb22fdbf9a';
const REPOSITORIES = Object.freeze([
  Object.freeze({ owner: 'Magnus-Gille', name: 'gille-inference', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'sagascript', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'munin-memory', workflowPath: '.github/workflows/code-health.yml' }),
  // `branch` is the repository's default branch the collector admits runs from; omitted means 'main'.
  Object.freeze({ owner: 'Magnus-Gille', name: 'tokenatlas', workflowPath: '.github/workflows/code-health.yml', branch: 'master' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'heimdall', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'grimnir', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'brokkr', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'hugin', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'skuld', workflowPath: '.github/workflows/code-health.yml' }),
  Object.freeze({ owner: 'Magnus-Gille', name: 'ratatoskr', workflowPath: '.github/workflows/code-health.yml' }),
]);

function sourceBranch(source) {
  return source.branch ?? 'main';
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function verifyFiles(root, provenance, expectedManifestSha256) {
  const manifestBytes = fs.readFileSync(path.join(root, 'provenance.json'));
  if (sha256(manifestBytes) !== expectedManifestSha256) throw new Error('code-health provenance manifest hash mismatch');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  for (const item of provenance) {
    const bytes = fs.readFileSync(path.join(root, item.path));
    if (sha256(bytes) !== item.sha256) throw new Error(`code-health source hash mismatch: ${item.path}`);
  }
  return manifest;
}

function assertUniqueSlots(slots, repository) {
  const slotRefs = new Set();
  for (const slot of slots) {
    const validMetric = slot && typeof slot.metric === 'string'
      && (isCoreMetric(slot.metric) || (slot.custom === true && isValidCustomMetricId(slot.metric)));
    if (!slot || typeof slot.slot_ref !== 'string' || !validMetric || slotRefs.has(slot.slot_ref)) {
      throw new Error(`invalid or duplicate expected slot in ${repository.owner}/${repository.name}`);
    }
    slotRefs.add(slot.slot_ref);
  }
  if (!slots.length) throw new Error(`empty expected slot registry in ${repository.owner}/${repository.name}`);
}

function normalizeSlotEntry(metric, rawSlot, { scope = null, customDefs = null } = {}) {
  const base = {
    slot_ref: rawSlot.slot_ref,
    metric,
    ...(scope ? { scope } : {}),
    language: rawSlot.language,
    platform: rawSlot.platform,
    feature_refs: Array.isArray(rawSlot.feature_refs) ? rawSlot.feature_refs : [],
    scope_version: rawSlot.scope_version,
    metric_version: rawSlot.metric_version ?? null,
    freshness_ms: rawSlot.freshness_hours != null
      ? rawSlot.freshness_hours * 60 * 60 * 1000
      : rawSlot.freshness_days * 24 * 60 * 60 * 1000,
  };
  if (isCoreMetric(metric)) return base;
  if (!isValidCustomMetricId(metric)) {
    throw new Error(`invalid custom metric identifier: ${metric}`);
  }
  const defaults = customDefs && typeof customDefs === 'object' ? customDefs[metric] : null;
  return { ...base, ...normalizeCustomSlotMeta(rawSlot, defaults) };
}

function normalizeFlatSlots(registry, repository) {
  if (registry.repository?.owner !== repository.owner || registry.repository?.name !== repository.name || registry.contract_version !== '1.0'
    || !Array.isArray(registry.slots)) {
    throw new Error(`${repository.name} slot registry identity is invalid`);
  }
  const slots = registry.slots.map((slot) => normalizeSlotEntry(slot.metric, slot, { customDefs: registry.custom_metrics }));
  assertUniqueSlots(slots, repository);
  return slots;
}

function normalizeScopedSlots(registry, repository) {
  if (registry.repository?.owner !== repository.owner || registry.repository?.name !== repository.name || registry.contract_version !== '1.0'
    || !Array.isArray(registry.scopes)) {
    throw new Error(`${repository.name} producer registry identity is invalid`);
  }
  const slots = [];
  for (const scope of registry.scopes) {
    if (!scope || typeof scope.name !== 'string' || !scope.slots || typeof scope.slots !== 'object' || Array.isArray(scope.slots)) {
      throw new Error(`${repository.name} scope registry is malformed`);
    }
    for (const [metric, slot] of Object.entries(scope.slots)) {
      slots.push(normalizeSlotEntry(metric, slot, { scope: scope.name, customDefs: registry.custom_metrics }));
    }
  }
  assertUniqueSlots(slots, repository);
  return slots;
}

// Registries with one unscoped slot per metric (`<repo>/slots.json`).
function loadFlatSlots(repository) {
  const registry = readJson(path.join(REGISTRY_ROOT, repository.name, 'slots.json'));
  return normalizeFlatSlots(registry, repository);
}

function loadExpectedSlots() {
  const contractManifest = readJson(path.join(CONTRACT_ROOT, 'provenance.json'));
  verifyFiles(CONTRACT_ROOT, contractManifest.files, CONTRACT_PROVENANCE_SHA256);

  const registryManifest = readJson(path.join(REGISTRY_ROOT, 'provenance.json'));
  const sourceFiles = registryManifest.sources.map((source) => ({ path: source.local_path, sha256: source.sha256 }));
  const registryManifestBytes = fs.readFileSync(path.join(REGISTRY_ROOT, 'provenance.json'));
  if (sha256(registryManifestBytes) !== REGISTRY_PROVENANCE_SHA256) throw new Error('producer registry provenance hash mismatch');
  for (const source of registryManifest.sources) {
    if (!source.repository || !/^[a-f0-9]{40}$/.test(source.revision)
      || !/^[a-f0-9]{40}$/.test(source.source_git_blob)
      || !/^[a-f0-9]{64}$/.test(source.sha256)) throw new Error('producer registry provenance is malformed');
    const bytes = fs.readFileSync(path.join(ROOT, source.local_path));
    if (sha256(bytes) !== source.sha256) throw new Error(`producer registry hash mismatch: ${source.local_path}`);
  }
  if (sourceFiles.length !== REPOSITORIES.length) throw new Error('producer registry source inventory is incomplete');

  const gilleSlots = loadFlatSlots(REPOSITORIES[0]);
  const muninSlots = loadFlatSlots(REPOSITORIES[2]);
  const tokenatlasSlots = loadFlatSlots(REPOSITORIES[3]);
  const heimdallSlots = loadFlatSlots(REPOSITORIES[4]);
  const grimnirSlots = loadFlatSlots(REPOSITORIES[5]);
  const brokkrSlots = loadFlatSlots(REPOSITORIES[6]);
  const huginSlots = loadFlatSlots(REPOSITORIES[7]);
  const skuldSlots = loadFlatSlots(REPOSITORIES[8]);
  const ratatoskrSlots = loadFlatSlots(REPOSITORIES[9]);

  const saga = readJson(path.join(REGISTRY_ROOT, 'sagascript/code-health-producer-v1.json'));
  const sagaSlots = normalizeScopedSlots(saga, REPOSITORIES[1]);

  const byRepository = new Map([
    ['gille-inference', { source: REPOSITORIES[0], slots: gilleSlots }],
    ['sagascript', { source: REPOSITORIES[1], slots: sagaSlots }],
    ['munin-memory', { source: REPOSITORIES[2], slots: muninSlots }],
    ['tokenatlas', { source: REPOSITORIES[3], slots: tokenatlasSlots }],
    ['heimdall', { source: REPOSITORIES[4], slots: heimdallSlots }],
    ['grimnir', { source: REPOSITORIES[5], slots: grimnirSlots }],
    ['brokkr', { source: REPOSITORIES[6], slots: brokkrSlots }],
    ['hugin', { source: REPOSITORIES[7], slots: huginSlots }],
    ['skuld', { source: REPOSITORIES[8], slots: skuldSlots }],
    ['ratatoskr', { source: REPOSITORIES[9], slots: ratatoskrSlots }],
  ]);
  for (const value of byRepository.values()) {
    value.slots = value.slots.map((slot) => Object.freeze({ ...slot, feature_refs: Object.freeze([...(slot.feature_refs ?? [])]) }));
    value.byRef = new Map(value.slots.map((slot) => [slot.slot_ref, slot]));
    Object.freeze(value.slots);
    Object.freeze(value);
  }
  return byRepository;
}

const EXPECTED_SLOTS = loadExpectedSlots();

function sourceForRepository(owner, name) {
  if (owner !== 'Magnus-Gille') return null;
  return EXPECTED_SLOTS.get(name)?.source ?? null;
}

module.exports = {
  REPOSITORIES,
  EXPECTED_SLOTS,
  sourceForRepository,
  sourceBranch,
  CONTRACT_ROOT,
  normalizeFlatSlots,
  normalizeScopedSlots,
};
