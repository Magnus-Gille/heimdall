'use strict';

/**
 * pqc-audit.js — Daily Post-Quantum & Cryptography readiness audit (HEIM-140).
 *
 * Implements Layer 2 & 3 of the Grimnir PQC operating model (GRIM-285):
 *   - TLS endpoints: `openssl s_client -groups X25519MLKEM768` checking
 *     negotiated key exchange, full certificate chain key types, and expiry.
 *   - Local SSH posture: `sshd -T` KEX algorithms + public host/user key types
 *     (never reads private keys).
 *   - Tailscale peers: `tailscale status --json` peer version floor (>= 1.106.4).
 *   - Software floors: `cloudflared`, `openssh` (PQ KEX + ML-DSA), `openssl`.
 *
 * Policy maps every finding to `green`, `yellow`, or `red` using NIST status
 * (ok / deprecated / disallowed_2028) and root-program deadlines (2027-03-15).
 * Only state transitions are logged as events; `red` raises a critical alert
 * (pushed via Ratatoskr/Telegram), `yellow` raises a quiet warning alert, and
 * `green` resolves any prior alert.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  createAlert,
  resolveAlert,
  upsertServiceSnapshot,
  getServiceSnapshot,
} = require('./db');
const { logEvent } = require('./events');

const SERVICE_NAME = 'pqc-audit';
const CATEGORY = 'pqc';
const HOST = 'control-node';
const DEFAULT_CADENCE_MS = 24 * 60 * 60 * 1000;
const EXEC_TIMEOUT_MS = 10_000;
const COMMITTED_CONFIG_PATH = path.join(__dirname, '..', 'heimdall.config.json');

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  cadence_hours: 24,
  cert_expiry_warn_days: 30,
  cert_expiry_crit_days: 14,
  software_floors: Object.freeze({
    tailscale: '1.106.4',
    cloudflared: '2026.10.0',
    openssh_pq_kex: '9.9',
    openssh_mldsa: '10.6',
    openssl: '3.5.0',
  }),
  endpoints: Object.freeze([
    { id: 'gille-ai', hostname: 'gille.ai', port: 443 },
    { id: 'www-gille-ai', hostname: 'www.gille.ai', port: 443 },
    { id: 'munin-memory-gille-ai', hostname: 'munin-memory.gille.ai', port: 443 },
    { id: 'heimdall-gille-ai', hostname: 'heimdall.gille.ai', port: 443 },
    { id: 'inference-gille-ai', hostname: 'inference.gille.ai', port: 443 },
    { id: 'tickets-gille-ai', hostname: 'tickets.gille.ai', port: 443 },
    { id: 'mimir-gille-ai', hostname: 'mimir.gille.ai', port: 443 },
  ]),
});

const SEVERITY_RANK = Object.freeze({ green: 0, yellow: 1, red: 2 });

function maxSeverity(...levels) {
  return levels.reduce((best, cur) => (
    (SEVERITY_RANK[cur] ?? 0) > (SEVERITY_RANK[best] ?? 0) ? cur : best
  ), 'green');
}

/**
 * Compare dotted numeric versions (supports OpenSSH `10.0p2` and calver `2026.2.0`).
 * Returns -1 if a < b, 0 if equal, 1 if a > b, or null if unparseable.
 */
function parseVersionParts(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/(\d+(?:\.\d+)+)(?:p(\d+))?/);
  if (!m) return null;
  const parts = m[1].split('.').map((n) => Number.parseInt(n, 10));
  if (m[2] !== undefined) parts.push(Number.parseInt(m[2], 10));
  return parts.every(Number.isFinite) ? parts : null;
}

function compareVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function loadPqcConfig(
  configPath = process.env.HEIMDALL_CONFIG_PATH || COMMITTED_CONFIG_PATH,
  committedPath = COMMITTED_CONFIG_PATH,
) {
  const overlay = configPath === committedPath ? null : readJson(configPath);
  const committed = readJson(committedPath);
  const raw = (overlay && Object.prototype.hasOwnProperty.call(overlay, 'pqc_audit'))
    ? overlay.pqc_audit
    : (committed && committed.pqc_audit) || {};

  const endpoints = Array.isArray(raw.endpoints)
    ? raw.endpoints.filter((ep) => ep && typeof ep.hostname === 'string' && ep.hostname.trim())
      .map((ep) => ({
        id: ep.id || ep.hostname.replace(/[^a-zA-Z0-9]+/g, '-'),
        hostname: ep.hostname.trim(),
        port: Number.isInteger(ep.port) && ep.port > 0 ? ep.port : 443,
      }))
    : DEFAULT_CONFIG.endpoints;

  return {
    enabled: raw.enabled !== false,
    cadenceMs: Number.isFinite(raw.cadence_hours) && raw.cadence_hours > 0
      ? raw.cadence_hours * 3600_000
      : DEFAULT_CADENCE_MS,
    certExpiryWarnDays: Number.isFinite(raw.cert_expiry_warn_days)
      ? raw.cert_expiry_warn_days
      : DEFAULT_CONFIG.cert_expiry_warn_days,
    certExpiryCritDays: Number.isFinite(raw.cert_expiry_crit_days)
      ? raw.cert_expiry_crit_days
      : DEFAULT_CONFIG.cert_expiry_crit_days,
    softwareFloors: {
      ...DEFAULT_CONFIG.software_floors,
      ...(raw.software_floors && typeof raw.software_floors === 'object' ? raw.software_floors : {}),
    },
    endpoints,
  };
}

/** Classify a certificate public key description into a normalized key label. */
function normalizeCertKeyType(x509Text) {
  if (/NIST CURVE:\s*P-384|ASN1 OID:\s*secp384r1/i.test(x509Text)) return 'P-384';
  if (/NIST CURVE:\s*P-256|ASN1 OID:\s*prime256v1/i.test(x509Text)) return 'P-256';
  if (/NIST CURVE:\s*P-521|ASN1 OID:\s*secp521r1/i.test(x509Text)) return 'P-521';
  if (/Public Key Algorithm:\s*ED25519/i.test(x509Text)) return 'Ed25519';
  if (/ML-DSA/i.test(x509Text)) return 'ML-DSA';
  const rsa = x509Text.match(/Public-Key:\s*\((\d+)\s*bit\)/i);
  if (rsa && /rsaEncryption/i.test(x509Text)) return `RSA-${rsa[1]}`;
  return 'unknown';
}

function parseNotAfterMs(x509Text) {
  const m = x509Text.match(/Not After\s*:\s*(.+)/i);
  if (!m) return null;
  const ts = Date.parse(m[1].trim());
  return Number.isFinite(ts) ? ts : null;
}

function extractPemCerts(sClientOutput) {
  const matches = sClientOutput.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  return matches || [];
}

function extractNegotiatedKex(sClientOutput) {
  const patterns = [
    /Negotiated TLS1\.3 group:\s*([^\s\r\n]+)/i,
    /Server Temp Key:\s*([^,\r\n]+)/i,
    /Peer Temp Key:\s*([^,\r\n]+)/i,
  ];
  for (const re of patterns) {
    const m = sClientOutput.match(re);
    if (m) return m[1].trim();
  }
  return 'unknown';
}

function isPqTlsGroup(group) {
  return /MLKEM|KYBER|SNTRUP/i.test(String(group || ''));
}

function probeTlsEndpoint(ep, config, deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  const nowMs = deps.nowMs || Date.now();
  const id = `tls:${ep.hostname}`;

  try {
    const out = exec(
      'openssl',
      [
        's_client',
        '-servername', ep.hostname,
        '-connect', `${ep.hostname}:${ep.port}`,
        '-groups', 'X25519MLKEM768',
        '-showcerts',
      ],
      { input: '', encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const kex = extractNegotiatedKex(out);
    const pems = extractPemCerts(out);
    const chain = pems.map((pem, idx) => {
      const text = exec(
        'openssl',
        ['x509', '-noout', '-text'],
        { input: pem, encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const keyType = normalizeCertKeyType(text);
      const notAfterMs = parseNotAfterMs(text);
      const daysLeft = notAfterMs !== null ? Math.floor((notAfterMs - nowMs) / 86_400_000) : null;
      return { position: idx === 0 ? 'leaf' : 'ca', keyType, notAfter: notAfterMs ? new Date(notAfterMs).toISOString() : null, daysLeft };
    });

    const leaf = chain[0] || null;
    const caCerts = chain.slice(1);
    const reasons = [];
    let severity = 'green';
    let nistStatus = 'ok';
    let rootProgramStatus = 'ok';

    if (!isPqTlsGroup(kex)) {
      severity = maxSeverity(severity, 'red');
      nistStatus = 'deprecated';
      reasons.push(`no PQ TLS KEX (got ${kex})`);
    }

    if (!leaf) {
      severity = maxSeverity(severity, 'red');
      reasons.push('no leaf certificate returned');
    } else {
      if (leaf.keyType === 'P-256') {
        severity = maxSeverity(severity, 'yellow');
        nistStatus = 'deprecated';
        reasons.push('leaf key is P-256 (NIST deprecated)');
      } else if (leaf.keyType === 'RSA-2048') {
        severity = maxSeverity(severity, 'red');
        nistStatus = 'disallowed_2028';
        reasons.push('leaf key is RSA-2048');
      } else if (leaf.keyType === 'unknown') {
        severity = maxSeverity(severity, 'yellow');
        reasons.push('leaf key type unknown');
      }

      if (leaf.daysLeft !== null) {
        if (leaf.daysLeft <= config.certExpiryCritDays) {
          severity = maxSeverity(severity, 'red');
          reasons.push(`cert expires in ${leaf.daysLeft}d`);
        } else if (leaf.daysLeft <= config.certExpiryWarnDays) {
          severity = maxSeverity(severity, 'yellow');
          reasons.push(`cert expires in ${leaf.daysLeft}d`);
        }
      }
    }

    for (const ca of caCerts) {
      if (ca.keyType === 'P-256' || ca.keyType === 'RSA-2048') {
        severity = maxSeverity(severity, 'red');
        rootProgramStatus = 'fail_2027_03_15';
        reasons.push(`CA/intermediate key is ${ca.keyType}`);
      }
    }

    return {
      id,
      kind: 'tls',
      target: ep.hostname,
      severity,
      nist_status: nistStatus,
      root_program_status: rootProgramStatus,
      kex,
      leaf_key: leaf ? leaf.keyType : 'unknown',
      ca_keys: caCerts.map((c) => c.keyType),
      days_left: leaf ? leaf.daysLeft : null,
      detail: reasons.length ? reasons.join('; ') : `PQ KEX ${kex}, leaf ${leaf.keyType}, ${leaf.daysLeft ?? '?'}d left`,
    };
  } catch (err) {
    return {
      id,
      kind: 'tls',
      target: ep.hostname,
      severity: 'red',
      nist_status: 'unknown',
      root_program_status: 'unknown',
      detail: `TLS probe failed: ${err.message}`,
    };
  }
}

function classifySshPubKeyLine(line) {
  const token = String(line || '').trim().split(/\s+/)[0];
  if (!token) return null;
  if (token === 'ecdsa-sha2-nistp384') return 'P-384';
  if (token === 'ecdsa-sha2-nistp256') return 'P-256';
  if (token === 'ecdsa-sha2-nistp521') return 'P-521';
  if (token === 'ssh-ed25519') return 'Ed25519';
  if (token === 'ssh-rsa') return 'RSA';
  if (/mldsa/i.test(token)) return 'ML-DSA';
  return token;
}

function probeLocalSsh(deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  const readdir = deps.readdirSync || fs.readdirSync;
  const readFile = deps.readFileSync || fs.readFileSync;
  const id = 'ssh:control-node';

  const reasons = [];
  let severity = 'green';
  let nistStatus = 'ok';
  let kexList = [];
  const hostKeys = [];

  try {
    const sshdT = exec('sshd', ['-T'], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
    const m = sshdT.match(/^kexalgorithms\s+(.+)$/im);
    if (m) {
      kexList = m[1].trim().split(',').map((s) => s.trim()).filter(Boolean);
      const hasPq = kexList.some((k) => /mlkem768x25519|sntrup761/i.test(k));
      if (!hasPq) {
        severity = maxSeverity(severity, 'red');
        nistStatus = 'deprecated';
        reasons.push('sshd missing PQ hybrid KEX');
      }
    }
  } catch {
    // sshd -T may require root on some systems; fall back gracefully without false red.
    reasons.push('sshd -T unavailable (non-root)');
  }

  try {
    const files = readdir('/etc/ssh').filter((f) => /^ssh_host_.*_key\.pub$/.test(f));
    for (const file of files) {
      const content = readFile(path.join('/etc/ssh', file), 'utf8');
      const keyType = classifySshPubKeyLine(content);
      if (keyType) hostKeys.push(keyType);
    }
    if (hostKeys.length > 0) {
      const hasP384OrPq = hostKeys.some((k) => k === 'P-384' || k === 'P-521' || k === 'ML-DSA');
      const hasP256 = hostKeys.includes('P-256');
      if (!hasP384OrPq) {
        severity = maxSeverity(severity, 'yellow');
        nistStatus = 'deprecated';
        reasons.push(`no P-384/ML-DSA host key (have: ${hostKeys.join(', ')})`);
      }
      if (hasP256) {
        severity = maxSeverity(severity, 'yellow');
        nistStatus = 'deprecated';
        reasons.push('ECDSA P-256 host key present');
      }
    }
  } catch {
    // Ignore if /etc/ssh is unreadable in test/non-Linux environments.
  }

  return {
    id,
    kind: 'ssh',
    target: 'control-node',
    severity,
    nist_status: nistStatus,
    root_program_status: 'ok',
    kex: kexList,
    host_keys: hostKeys,
    detail: reasons.length ? reasons.join('; ') : `PQ SSH KEX active; host keys: ${hostKeys.join(', ') || 'checked'}`,
  };
}

function probeTailscalePeers(config, deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  const floor = config.softwareFloors.tailscale;
  const id = 'tailscale:peers';

  try {
    const raw = exec('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
    const data = JSON.parse(raw);
    const nodes = [];
    if (data.Self) {
      nodes.push({ name: data.Self.HostName || 'self', version: data.Self.TailscaleVersion || data.Version || null, online: true });
    }
    for (const peer of Object.values(data.Peer || {})) {
      nodes.push({ name: peer.HostName || peer.DNSName || 'peer', version: peer.TailscaleVersion || null, online: peer.Online !== false });
    }

    const below = [];
    for (const node of nodes) {
      if (!node.version) continue;
      const cmp = compareVersions(node.version, floor);
      if (cmp !== null && cmp < 0) {
        below.push(`${node.name} (${node.version})`);
      }
    }

    const severity = below.length ? 'yellow' : 'green';
    return {
      id,
      kind: 'tailscale',
      target: 'tailnet',
      severity,
      nist_status: below.length ? 'deprecated' : 'ok',
      root_program_status: 'ok',
      floor,
      peer_count: nodes.length,
      below_floor: below,
      detail: below.length
        ? `${below.length} peer(s) below Tailscale ${floor}: ${below.join(', ')}`
        : `all ${nodes.length} Tailscale peers >= ${floor}`,
    };
  } catch (err) {
    return {
      id,
      kind: 'tailscale',
      target: 'tailnet',
      severity: 'yellow',
      nist_status: 'unknown',
      root_program_status: 'unknown',
      floor,
      detail: `tailscale status unavailable: ${err.message}`,
    };
  }
}

function probeSoftwareFloors(config, deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  const floors = config.softwareFloors;
  const findings = [];

  // 1. cloudflared
  try {
    const out = exec('cloudflared', ['--version'], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
    const ver = (out.match(/version\s+(\d{4}\.\d+\.\d+)/i) || [])[1] || null;
    const cmp = ver ? compareVersions(ver, floors.cloudflared) : null;
    const ok = cmp !== null && cmp >= 0;
    findings.push({
      id: 'software:cloudflared',
      kind: 'software',
      target: 'cloudflared',
      version: ver,
      floor: floors.cloudflared,
      severity: ok ? 'green' : 'yellow',
      nist_status: ok ? 'ok' : 'deprecated',
      root_program_status: 'ok',
      detail: ok ? `cloudflared ${ver} >= ${floors.cloudflared}` : `cloudflared ${ver || 'unknown'} < ${floors.cloudflared}`,
    });
  } catch (err) {
    findings.push({
      id: 'software:cloudflared',
      kind: 'software',
      target: 'cloudflared',
      severity: 'yellow',
      nist_status: 'unknown',
      root_program_status: 'unknown',
      detail: `cloudflared probe failed: ${err.message}`,
    });
  }

  // 2. OpenSSH (`ssh -V` exits 0 while writing version info to stderr)
  try {
    let out = '';
    if (deps.spawnSync || !deps.execFileSync) {
      const sp = deps.spawnSync || spawnSync;
      const res = sp('ssh', ['-V'], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
      if (res.error) throw res.error;
      out = `${res.stdout || ''}\n${res.stderr || ''}`;
    } else {
      try {
        out = exec('ssh', ['-V'], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        out = `${e.stdout || ''}\n${e.stderr || ''}`;
      }
    }
    const ver = (out.match(/OpenSSH_(\d+\.\d+(?:p\d+)?)/i) || [])[1] || null;
    const pqOk = ver ? (compareVersions(ver, floors.openssh_pq_kex) ?? -1) >= 0 : false;
    const mldsaOk = ver ? (compareVersions(ver, floors.openssh_mldsa) ?? -1) >= 0 : false;
    let severity = 'green';
    let nistStatus = 'ok';
    let detail = `OpenSSH ${ver} >= ${floors.openssh_mldsa} (PQ KEX + ML-DSA)`;
    if (!pqOk) {
      severity = 'red';
      nistStatus = 'deprecated';
      detail = `OpenSSH ${ver || 'unknown'} < ${floors.openssh_pq_kex} (missing PQ KEX)`;
    } else if (!mldsaOk) {
      severity = 'yellow';
      nistStatus = 'disallowed_2028';
      detail = `OpenSSH ${ver} supports PQ KEX (>= ${floors.openssh_pq_kex}), below ML-DSA floor ${floors.openssh_mldsa}`;
    }
    findings.push({
      id: 'software:openssh',
      kind: 'software',
      target: 'openssh',
      version: ver,
      floor: floors.openssh_mldsa,
      severity,
      nist_status: nistStatus,
      root_program_status: 'ok',
      detail,
    });
  } catch (err) {
    findings.push({
      id: 'software:openssh',
      kind: 'software',
      target: 'openssh',
      severity: 'yellow',
      nist_status: 'unknown',
      root_program_status: 'unknown',
      detail: `OpenSSH probe failed: ${err.message}`,
    });
  }

  // 3. OpenSSL
  try {
    const out = exec('openssl', ['version'], { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] });
    const ver = (out.match(/OpenSSL\s+(\d+\.\d+\.\d+)/i) || [])[1] || null;
    const ok = ver ? (compareVersions(ver, floors.openssl) ?? -1) >= 0 : false;
    findings.push({
      id: 'software:openssl',
      kind: 'software',
      target: 'openssl',
      version: ver,
      floor: floors.openssl,
      severity: ok ? 'green' : 'yellow',
      nist_status: ok ? 'ok' : 'deprecated',
      root_program_status: 'ok',
      detail: ok ? `OpenSSL ${ver} >= ${floors.openssl}` : `OpenSSL ${ver || 'unknown'} < ${floors.openssl}`,
    });
  } catch (err) {
    findings.push({
      id: 'software:openssl',
      kind: 'software',
      target: 'openssl',
      severity: 'yellow',
      nist_status: 'unknown',
      root_program_status: 'unknown',
      detail: `OpenSSL probe failed: ${err.message}`,
    });
  }

  return findings;
}

function diffFindings(prevFindings, curFindings) {
  const prevMap = new Map((prevFindings || []).map((f) => [f.id, f]));
  const changes = [];
  for (const cur of curFindings) {
    const prev = prevMap.get(cur.id);
    if (!prev) {
      if (cur.severity !== 'green') {
        changes.push({ id: cur.id, from: 'none', to: cur.severity, detail: cur.detail });
      }
      continue;
    }
    if (prev.severity !== cur.severity) {
      changes.push({ id: cur.id, from: prev.severity, to: cur.severity, detail: cur.detail });
    }
  }
  return changes;
}

function alertTitleFor(finding) {
  return `PQC audit ${finding.id}`;
}

function runPqcAudit(db, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const config = opts.config || loadPqcConfig();
  if (!config.enabled) {
    return { ran: false, skipped: true, reason: 'disabled' };
  }

  const prevSnap = getServiceSnapshot(db, SERVICE_NAME);
  if (!opts.force && prevSnap && prevSnap.fetchedAt) {
    const prevMs = Date.parse(prevSnap.fetchedAt);
    if (Number.isFinite(prevMs) && (nowMs - prevMs) < config.cadenceMs) {
      return { ran: false, skipped: true, reason: 'fresh', lastFetchedAt: prevSnap.fetchedAt };
    }
  }

  const deps = { ...(opts.deps || {}), nowMs };
  const findings = [
    ...config.endpoints.map((ep) => probeTlsEndpoint(ep, config, deps)),
    probeLocalSsh(deps),
    probeTailscalePeers(config, deps),
    ...probeSoftwareFloors(config, deps),
  ];

  const prevFindings = prevSnap?.descriptor?.findings || [];
  const changes = diffFindings(prevFindings, findings);

  const counts = { green: 0, yellow: 0, red: 0 };
  for (const f of findings) {
    counts[f.severity] = (counts[f.severity] || 0) + 1;
  }

  const create = opts.createAlert || createAlert;
  const resolve = opts.resolveAlert || resolveAlert;
  const logEvt = opts.logEvent || logEvent;

  for (const f of findings) {
    const title = alertTitleFor(f);
    if (f.severity === 'red') {
      create(db, HOST, CATEGORY, 'critical', title, `${f.target}: ${f.detail}`);
    } else if (f.severity === 'yellow') {
      create(db, HOST, CATEGORY, 'warning', title, `${f.target}: ${f.detail}`);
    } else {
      resolve(db, HOST, title);
    }
  }

  for (const ch of changes) {
    const evtSev = ch.to === 'red' ? 'critical' : (ch.to === 'yellow' ? 'warning' : 'info');
    logEvt(db, HOST, CATEGORY, evtSev, `PQC state change (${ch.id}): ${ch.from} -> ${ch.to} (${ch.detail})`);
  }

  const overallStatus = counts.red > 0 ? 'down' : (counts.yellow > 0 ? 'degraded' : 'ok');
  const fetchedAt = new Date(nowMs).toISOString();
  const descriptor = {
    schema_version: 'pqc-audit-v1',
    checked_at: fetchedAt,
    summary: counts,
    changes,
    findings,
  };

  upsertServiceSnapshot(db, {
    service: SERVICE_NAME,
    kind: 'pqc-audit',
    status: overallStatus,
    descriptor,
    fetchedAt,
    reachable: true,
    schemaVersion: 'pqc-audit-v1',
    source: 'heimdall-collector',
    error: null,
  });

  return { ran: true, skipped: false, status: overallStatus, summary: counts, changes, findings };
}

module.exports = {
  SERVICE_NAME,
  CATEGORY,
  DEFAULT_CONFIG,
  compareVersions,
  loadPqcConfig,
  normalizeCertKeyType,
  probeTlsEndpoint,
  probeLocalSsh,
  probeTailscalePeers,
  probeSoftwareFloors,
  diffFindings,
  runPqcAudit,
};
