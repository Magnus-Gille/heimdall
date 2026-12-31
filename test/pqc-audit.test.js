'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase, getServiceSnapshot, getActiveAlerts } = require('../src/db');
const {
  compareVersions,
  probeTlsEndpoint,
  probeLocalSsh,
  probeTailscalePeers,
  probeSoftwareFloors,
  diffFindings,
  runPqcAudit,
  DEFAULT_CONFIG,
} = require('../src/pqc-audit');

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    cadenceMs: 24 * 3600_000,
    certExpiryWarnDays: 30,
    certExpiryCritDays: 14,
    softwareFloors: { ...DEFAULT_CONFIG.software_floors },
    endpoints: [{ id: 'gille-ai', hostname: 'gille.ai', port: 443 }],
    ...overrides,
  };
}

describe('pqc-audit', () => {
  it('compares semver, calver, and OpenSSH versions accurately', () => {
    assert.equal(compareVersions('1.106.6', '1.106.4'), 1);
    assert.equal(compareVersions('1.106.2', '1.106.4'), -1);
    assert.equal(compareVersions('2026.2.0', '2026.10.0'), -1);
    assert.equal(compareVersions('2026.12.1', '2026.10.0'), 1);
    assert.equal(compareVersions('10.0p2', '9.9'), 1);
    assert.equal(compareVersions('10.0p2', '10.6'), -1);
    assert.equal(compareVersions('3.5.10', '3.5.0'), 1);
  });

  it('classifies TLS PQ KEX + P-384 chain as green and P-256 leaf as yellow', () => {
    const nowMs = Date.parse('2026-12-31T00:00:00Z');
    const mockExec = (bin, args) => {
      if (bin === 'openssl' && args[0] === 's_client') {
        return [
          'Negotiated TLS1.3 group: X25519MLKEM768',
          '-----BEGIN CERTIFICATE-----',
          'LEAF',
          '-----END CERTIFICATE-----',
          '-----BEGIN CERTIFICATE-----',
          'CA',
          '-----END CERTIFICATE-----',
        ].join('\n');
      }
      if (bin === 'openssl' && args[0] === 'x509') {
        // Distinguish by stdin isn't passed here; test green first
        return 'Public Key Algorithm: id-ecPublicKey\nASN1 OID: secp384r1\nNIST CURVE: P-384\nNot After : Mar 15 00:00:00 2027 GMT\n';
      }
      throw new Error(`unexpected ${bin}`);
    };

    const green = probeTlsEndpoint({ id: 'gille', hostname: 'gille.ai', port: 443 }, makeConfig(), { execFileSync: mockExec, nowMs });
    assert.equal(green.severity, 'green');
    assert.equal(green.kex, 'X25519MLKEM768');
    assert.equal(green.leaf_key, 'P-384');

    const mockP256Leaf = (bin, args, opts) => {
      if (bin === 'openssl' && args[0] === 's_client') {
        return 'Negotiated TLS1.3 group: X25519MLKEM768\n-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n';
      }
      if (opts.input.includes('LEAF')) {
        return 'ASN1 OID: prime256v1\nNIST CURVE: P-256\nNot After : Mar 04 00:00:00 2027 GMT\n';
      }
      return 'ASN1 OID: secp384r1\nNIST CURVE: P-384\nNot After : Mar 04 00:00:00 2029 GMT\n';
    };
    const yellow = probeTlsEndpoint({ id: 'heimdall', hostname: 'heimdall.gille.ai', port: 443 }, makeConfig(), { execFileSync: mockP256Leaf, nowMs });
    assert.equal(yellow.severity, 'yellow');
    assert.equal(yellow.leaf_key, 'P-256');
    assert.equal(yellow.nist_status, 'deprecated');
  });

  it('flags missing PQ KEX or P-256 CA cert as red', () => {
    const nowMs = Date.parse('2026-12-31T00:00:00Z');
    const mockRed = (bin, args, opts) => {
      if (bin === 'openssl' && args[0] === 's_client') {
        return 'Server Temp Key: X25519, 253 bits\n-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n';
      }
      if (opts.input.includes('CA')) {
        return 'NIST CURVE: P-256\nNot After : Mar 04 00:00:00 2028 GMT\n';
      }
      return 'NIST CURVE: P-384\nNot After : Mar 04 00:00:00 2027 GMT\n';
    };
    const red = probeTlsEndpoint({ id: 'bad', hostname: 'bad.example', port: 443 }, makeConfig(), { execFileSync: mockRed, nowMs });
    assert.equal(red.severity, 'red');
    assert.equal(red.root_program_status, 'fail_2027_03_15');
  });

  it('flags Tailscale peers below 1.106.4 and outdated software floors', () => {
    const tsExec = () => JSON.stringify({
      Self: { HostName: 'huginmunin', TailscaleVersion: '1.106.6' },
      Peer: {
        a: { HostName: 'm5', TailscaleVersion: '1.106.4', Online: true },
        b: { HostName: 'old-node', TailscaleVersion: '1.102.0', Online: true },
      },
    });
    const ts = probeTailscalePeers(makeConfig(), { execFileSync: tsExec });
    assert.equal(ts.severity, 'yellow');
    assert.deepEqual(ts.below_floor, ['old-node (1.102.0)']);

    const swExec = (bin) => {
      if (bin === 'cloudflared') return 'cloudflared version 2026.2.0 (built 2026-02-01)';
      if (bin === 'ssh') return 'OpenSSH_10.0p2 Debian-7, OpenSSL 3.5.10';
      if (bin === 'openssl') return 'OpenSSL 3.5.10 15 Dec 2026';
      throw new Error(`unexpected ${bin}`);
    };
    const sw = probeSoftwareFloors(makeConfig(), { execFileSync: swExec });
    assert.equal(sw.find((f) => f.id === 'software:cloudflared').severity, 'yellow');
    assert.equal(sw.find((f) => f.id === 'software:openssh').severity, 'yellow');
    assert.equal(sw.find((f) => f.id === 'software:openssl').severity, 'green');

    // Regression: `ssh -V` writes to stderr with exit code 0
    const swStderr = probeSoftwareFloors(makeConfig(), {
      execFileSync: swExec,
      spawnSync: () => ({ status: 0, stdout: '', stderr: 'OpenSSH_10.0p2 Debian-7, OpenSSL 3.5.10\n' }),
    });
    const sshFinding = swStderr.find((f) => f.id === 'software:openssh');
    assert.equal(sshFinding.severity, 'yellow');
    assert.equal(sshFinding.version, '10.0p2');
  });

  it('evaluates local SSH PQ KEX and host key types without reading private keys', () => {
    const ssh = probeLocalSsh({
      execFileSync: () => 'kexalgorithms mlkem768x25519-sha256,sntrup761x25519-sha512\n',
      readdirSync: () => ['ssh_host_ed25519_key.pub', 'ssh_host_ecdsa_key.pub'],
      readFileSync: (p) => (p.includes('ecdsa') ? 'ecdsa-sha2-nistp256 AAAA' : 'ssh-ed25519 AAAA'),
    });
    assert.equal(ssh.severity, 'yellow');
    assert.deepEqual(ssh.host_keys, ['Ed25519', 'P-256']);
  });

  it('runs daily cadence, diffs transitions, updates snapshot, and resolves alerts when green', () => {
    const db = openDatabase(':memory:');
    const now1 = Date.parse('2026-12-31T08:00:00Z');
    let leafCurve = 'P-256';

    const deps = {
      execFileSync: (bin, args) => {
        if (bin === 'openssl' && args[0] === 's_client') {
          return 'Negotiated TLS1.3 group: X25519MLKEM768\n-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n';
        }
        if (bin === 'openssl' && args[0] === 'x509') {
          return `NIST CURVE: ${leafCurve}\nNot After : Mar 15 00:00:00 2027 GMT\n`;
        }
        if (bin === 'sshd') return 'kexalgorithms mlkem768x25519-sha256\n';
        if (bin === 'tailscale') return JSON.stringify({ Self: { HostName: 'pi', TailscaleVersion: '1.106.6' }, Peer: {} });
        if (bin === 'cloudflared') return 'cloudflared version 2026.12.0';
        if (bin === 'ssh') return 'OpenSSH_10.6p1';
        if (bin === 'openssl' && args[0] === 'version') return 'OpenSSL 3.5.10';
        return '';
      },
      readdirSync: () => ['ssh_host_ecdsa384_key.pub'],
      readFileSync: () => 'ecdsa-sha2-nistp384 AAAA',
    };

    const first = runPqcAudit(db, { nowMs: now1, config: makeConfig(), deps });
    assert.equal(first.ran, true);
    assert.equal(first.status, 'degraded');
    assert.equal(first.summary.yellow, 1);
    assert.equal(first.changes.length, 1);
    assert.equal(getActiveAlerts(db).some((a) => a.title === 'PQC audit tls:gille.ai' && a.severity === 'warning'), true);

    // Within 24h cadence: skipped
    const skipped = runPqcAudit(db, { nowMs: now1 + 3600_000, config: makeConfig(), deps });
    assert.equal(skipped.ran, false);
    assert.equal(skipped.skipped, true);

    // Next day, leaf upgraded to P-384 -> yellow -> green transition + alert resolved
    leafCurve = 'P-384';
    const second = runPqcAudit(db, { nowMs: now1 + 25 * 3600_000, config: makeConfig(), deps });
    assert.equal(second.ran, true);
    assert.equal(second.status, 'ok');
    assert.deepEqual(second.changes.map((c) => `${c.id}:${c.from}->${c.to}`), ['tls:gille.ai:yellow->green']);
    assert.equal(getActiveAlerts(db).some((a) => a.title === 'PQC audit tls:gille.ai'), false);

    const snap = getServiceSnapshot(db, 'pqc-audit');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.descriptor.summary.green, 6);
    db.close();
  });

  it('reports only severity transitions in diffFindings', () => {
    const prev = [
      { id: 'a', severity: 'green', detail: 'ok' },
      { id: 'b', severity: 'yellow', detail: 'old' },
    ];
    const cur = [
      { id: 'a', severity: 'green', detail: 'still ok' },
      { id: 'b', severity: 'yellow', detail: 'still yellow' },
    ];
    assert.deepEqual(diffFindings(prev, cur), []);
  });
});
