'use strict';
/*
 * GDBME provenance tool  (Ed25519, D-038)   Owner-run only.
 *
 * The canonicalize()/canonicalJson() functions below MUST stay byte-for-byte
 * identical to the same functions inside n8n node P01. If they diverge, a
 * signature this tool produces will NOT verify inside the workflow.
 *
 * Subcommands:
 *   keygen [privKeyOutPath]
 *       Generate an Ed25519 key pair. Writes the PUBLIC key to
 *       control/pipeline_ed25519_pub.pem and the PRIVATE key to
 *       privKeyOutPath (default below). The private key is never printed.
 *
 *   sign <jobFile> <privKeyPath>
 *       Parse <jobFile> (YAML), build its canonical form (the job minus
 *       provenance.signature, recursively key-sorted JSON), Ed25519-sign it,
 *       and write the base64 signature into provenance.signature.
 *
 *   verify <jobFile> [pubKeyPath]
 *       Re-check a job's signature the exact way P01 will (local dry-run
 *       before the live P01 flip).
 *
 * keygen uses only Node built-ins. sign/verify need the 'yaml' package
 * (run: npm install   in this folder first).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUB_KEY_PATH = 'C:/Users/<USER>/.n8n-files/stage8b/control/pipeline_ed25519_pub.pem';
const DEFAULT_PRIV = 'C:/Users/<USER>/.gdbme-keys/pipeline_ed25519_priv.pem';

// ---- shared canonicalization (keep identical to P01) -----------------------
function canonicalize(v) {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonicalize(v[k]);
    return out;
  }
  return v;
}
function canonicalJson(job) {
  const clone = JSON.parse(JSON.stringify(job));
  if (clone && clone.provenance && typeof clone.provenance === 'object') delete clone.provenance.signature;
  if (clone) delete clone._stage8b;
  return JSON.stringify(canonicalize(clone));
}
function parseJob(file) {
  const YAML = require('yaml');
  return YAML.parse(fs.readFileSync(file, 'utf8'));
}

function keygen(privOut) {
  const priv = privOut || DEFAULT_PRIV;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.mkdirSync(path.dirname(PUB_KEY_PATH), { recursive: true });
  fs.mkdirSync(path.dirname(priv), { recursive: true });
  fs.writeFileSync(PUB_KEY_PATH, publicKey, 'utf8');
  fs.writeFileSync(priv, privateKey, 'utf8');
  const fp = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
  console.log('Ed25519 key pair generated.');
  console.log('  PUBLIC  ->', PUB_KEY_PATH);
  console.log('  PRIVATE ->', priv);
  console.log('  (keep the private key secret: never commit it, never put it in n8n or chat)');
  console.log('  public-key fingerprint (sha256, first 16 hex):', fp);
}

function sign(jobFile, privPath) {
  if (!jobFile || !privPath) throw new Error('usage: sign <jobFile> <privKeyPath>');
  const job = parseJob(jobFile);
  if (!job || !job.provenance || typeof job.provenance !== 'object')
    throw new Error('job has no provenance block; need provenance.run_id and provenance.timestamp before signing');
  const key = crypto.createPrivateKey(fs.readFileSync(privPath, 'utf8'));
  const sig = crypto.sign(null, Buffer.from(canonicalJson(job), 'utf8'), key);
  job.provenance.signature = sig.toString('base64');
  const YAML = require('yaml');
  fs.writeFileSync(jobFile, YAML.stringify(job), 'utf8');
  console.log('Signed OK. provenance.signature written (base64, ' + sig.length + '-byte Ed25519). File:', jobFile);
}

function verify(jobFile, pubPath) {
  if (!jobFile) throw new Error('usage: verify <jobFile> [pubKeyPath]');
  const job = parseJob(jobFile);
  const sig = job && job.provenance && job.provenance.signature;
  if (!sig) { console.log('VERIFY: FAIL (no provenance.signature)'); process.exit(2); }
  const key = crypto.createPublicKey(fs.readFileSync(pubPath || PUB_KEY_PATH, 'utf8'));
  const ok = crypto.verify(null, Buffer.from(canonicalJson(job), 'utf8'), key, Buffer.from(sig, 'base64'));
  console.log('VERIFY:', ok ? 'PASS (signature valid)' : 'FAIL (signature does not verify)');
  process.exit(ok ? 0 : 3);
}

const [cmd, a, b] = process.argv.slice(2);
try {
  if (cmd === 'keygen') keygen(a);
  else if (cmd === 'sign') sign(a, b);
  else if (cmd === 'verify') verify(a, b);
  else {
    console.log('GDBME provenance tool');
    console.log('  node provenance-tool.js keygen [privKeyOutPath]');
    console.log('  node provenance-tool.js sign   <jobFile> <privKeyPath>');
    console.log('  node provenance-tool.js verify <jobFile> [pubKeyPath]');
    process.exit(1);
  }
} catch (e) { console.error('ERROR:', e.message); process.exit(1); }
