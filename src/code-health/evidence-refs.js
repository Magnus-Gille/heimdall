'use strict';

/**
 * evidence-refs.js — pure, filesystem-free default resolver for subjective
 * Code Health `module_refs`.
 *
 * Maps registered slot refs and bounded repository-relative module paths or
 * known `ref:{module,feature,slot}-*` labels into safe display strings (<= 80 chars).
 * Never reads the host filesystem, never performs I/O, and never leaks URLs,
 * absolute paths, path traversals, or opaque internal IDs.
 */

const { EXPECTED_SLOTS } = require('./registry');

const MAX_REFS = 64;
const MAX_LABEL_LEN = 80;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/; // eslint-disable-line no-control-regex
const UNSAFE_SCHEME_OR_ABS = /(?:https?|file|ssh|ftp):\/\/|^(?:~\/|\/|[A-Za-z]:\\)/iu;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SAFE_REF_TOKEN = /^ref:[A-Za-z0-9][A-Za-z0-9:_./-]{0,255}$/;

function isSafeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_LABEL_LEN) return false;
  if (CONTROL_CHARS.test(value) || UNSAFE_SCHEME_OR_ABS.test(value)) return false;
  if (value.includes('\\') || value.includes('//') || value.startsWith('/') || value.endsWith('/')) return false;
  const parts = value.split('/');
  return parts.length > 0 && parts.every((part) => SAFE_SEGMENT.test(part));
}

function formatSlug(value) {
  return value.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatSlotLabel(slot) {
  if (!slot || typeof slot.metric !== 'string') return null;
  const metricLabel = formatSlug(slot.metric);
  const label = typeof slot.scope === 'string' && slot.scope && slot.scope !== 'repository'
    ? `${slot.scope} · ${metricLabel}`
    : metricLabel;
  return label ? label.slice(0, MAX_LABEL_LEN) : null;
}

function resolveOneRef(ref, repoSlots) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 260 || CONTROL_CHARS.test(trimmed) || UNSAFE_SCHEME_OR_ABS.test(trimmed)) {
    return null;
  }
  if (FORBIDDEN_KEYS.has(trimmed)) return null;

  if (trimmed.startsWith('ref:')) {
    if (!SAFE_REF_TOKEN.test(trimmed)) return null;
    const slot = repoSlots ? repoSlots.get(trimmed) : null;
    if (slot) return formatSlotLabel(slot);

    const match = /^ref:(module|feature|slot)-(.+)$/.exec(trimmed);
    if (!match) return null;
    const [, kind, rest] = match;
    if (!isSafeRelativePath(rest)) return null;
    if (kind === 'module') {
      const formatted = rest.includes('/') ? rest : formatSlug(rest);
      return formatted ? formatted.slice(0, MAX_LABEL_LEN) : null;
    }
    const formatted = `${kind}: ${rest.includes('/') ? rest : formatSlug(rest)}`;
    return formatted.length <= MAX_LABEL_LEN ? formatted : formatted.slice(0, MAX_LABEL_LEN);
  }

  return isSafeRelativePath(trimmed) ? trimmed : null;
}

/**
 * Resolve bounded module references purely in memory.
 * Signature matches the existing `codeHealthProviders.resolveEvidenceRefs` hook.
 */
function resolveEvidenceRefs(_db, refs, { repoName } = {}) {
  const out = {};
  if (!Array.isArray(refs) || refs.length === 0) return out;
  const repoSlots = typeof repoName === 'string' ? EXPECTED_SLOTS.get(repoName)?.byRef || null : null;
  const seen = new Set();
  for (const ref of refs) {
    if (seen.size >= MAX_REFS) break;
    if (typeof ref !== 'string' || seen.has(ref)) continue;
    seen.add(ref);
    const label = resolveOneRef(ref, repoSlots);
    if (label && label.trim() && label.length <= MAX_LABEL_LEN && !UNSAFE_SCHEME_OR_ABS.test(label)) {
      out[ref] = label.trim();
    }
  }
  return out;
}

module.exports = { resolveEvidenceRefs, isSafeRelativePath };
