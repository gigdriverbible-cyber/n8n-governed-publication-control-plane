#!/usr/bin/env node
'use strict';
/*
 * sanitize-export.js
 *
 * Prepares n8n workflow exports (and companion text files) for publication.
 *
 * This script contains NO sensitive literal. Every string it removes comes
 * from a local patterns file that is never committed. Run it with that file.
 *
 * Usage:
 *   node sanitize-export.js <patterns.json> <in> <out> [<in> <out> ...]
 *   node sanitize-export.js <patterns.json> --assert-tree <dir>
 *
 * Sanitize mode, for each pair:
 *   .json input  - keep only the fields worth publishing (name, nodes,
 *                  connections, settings); refuse an export whose draft is not
 *                  the published version; apply replacements; re-parse.
 *   other input  - apply replacements only.
 *   Then: reconcile replacement counts against the patterns file's "expect"
 *   block and assert that no replaced or forbidden string survives.
 *   All-or-nothing: if any input fails, or any output already exists,
 *   nothing is written.
 *
 * Assert-tree mode: scan every file under <dir> (skipping .git) for every
 * replaced or forbidden string. Exit 1 on any hit.
 *
 * Reports never print a matched string, only pattern ids and counts.
 */
const fs = require('fs');
const path = require('path');

const KEEP = ['name', 'nodes', 'connections', 'settings'];

function die(msg) {
  console.error('FAIL: ' + msg);
  process.exit(1);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withG(flags) {
  const f = flags || '';
  return f.includes('g') ? f : f + 'g';
}

function withoutG(flags) {
  return (flags || '').replace(/g/g, '');
}

function loadPatterns(file) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const replace = (cfg.replace || []).map((r) => {
    if (!r.id || typeof r.to !== 'string' || (!r.regex && !r.literal)) {
      die('malformed replace entry in patterns file');
    }
    const source = r.regex ? r.regex : escapeRe(r.literal);
    return {
      id: r.id,
      re: new RegExp(source, withG(r.flags)),
      test: new RegExp(source, withoutG(r.flags)),
      to: r.to,
    };
  });
  const forbid = replace.map((r) => ({ id: r.id, test: r.test })).concat(
    (cfg.forbid || []).map((f) => {
      if (!f.id || (!f.regex && !f.literal)) die('malformed forbid entry in patterns file');
      const source = f.regex ? f.regex : escapeRe(f.literal);
      return { id: f.id, test: new RegExp(source, withoutG(f.flags)) };
    })
  );
  return { replace, forbid, expect: cfg.expect || {} };
}

function forbiddenHits(text, forbid) {
  return forbid.filter((f) => f.test.test(text)).map((f) => f.id);
}

function prepJson(raw, rep) {
  let wf = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(wf.nodes) && wf.data && Array.isArray(wf.data.nodes)) wf = wf.data;
  if (!Array.isArray(wf.nodes)) throw new Error('no nodes array found');
  if (wf.versionId != null && wf.activeVersionId != null && wf.versionId !== wf.activeVersionId) {
    throw new Error('versionId != activeVersionId: this export is an unpublished draft, not the running version');
  }
  rep.active = wf.active === undefined ? 'absent' : wf.active;
  rep.published_version_match = wf.activeVersionId == null ? 'no activeVersionId in export' : true;
  rep.dropped_top_level_keys = Object.keys(wf).filter((k) => !KEEP.includes(k));
  rep.pinData = wf.pinData && Object.keys(wf.pinData).length
    ? 'PRESENT, dropped; pinned nodes: ' + Object.keys(wf.pinData).join(', ')
    : 'absent or empty';
  rep.staticData = wf.staticData && Object.keys(wf.staticData).length
    ? 'PRESENT, dropped; keys: ' + Object.keys(wf.staticData).join(', ')
    : 'absent or empty';
  const out = {};
  for (const k of KEEP) if (k in wf) out[k] = wf[k];
  rep.node_count = out.nodes.length;
  return JSON.stringify(out, null, 2) + '\n';
}

function sanitizeOne(input, output, pat) {
  const rep = { input, output, counts: {}, problems: [] };
  try {
    const isJson = /\.json$/i.test(input);
    let text = fs.readFileSync(input, 'utf8');
    if (isJson) text = prepJson(text, rep);
    for (const r of pat.replace) {
      const n = (text.match(r.re) || []).length;
      rep.counts[r.id] = n;
      if (n) text = text.replace(r.re, () => r.to);
    }
    if (isJson) JSON.parse(text);
    const base = path.basename(output);
    for (const [id, byFile] of Object.entries(pat.expect)) {
      if (Object.prototype.hasOwnProperty.call(byFile, base) && rep.counts[id] !== byFile[base]) {
        rep.problems.push(`count mismatch for ${id}: expected ${byFile[base]}, replaced ${rep.counts[id]}`);
      }
    }
    const hits = forbiddenHits(text, pat.forbid);
    if (hits.length) rep.problems.push('forbidden string survived: ' + hits.join(', '));
    rep.text = text;
  } catch (e) {
    rep.problems.push(e.message);
  }
  return rep;
}

function walk(dir, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

function assertTree(dir, pat) {
  const files = walk(dir, []);
  let failed = false;
  for (const f of files) {
    const hits = forbiddenHits(fs.readFileSync(f, 'utf8'), pat.forbid);
    console.log(`${hits.length ? 'HIT ' : 'OK  '} ${path.relative(dir, f)}${hits.length ? '  -> ' + hits.join(', ') : ''}`);
    if (hits.length) failed = true;
  }
  console.log(`\nASSERTION (tree, ${files.length} files): ${failed ? 'FAIL' : 'PASS'}`);
  process.exit(failed ? 1 : 0);
}

function main() {
  const [patternsFile, ...rest] = process.argv.slice(2);
  if (!patternsFile || rest.length === 0) {
    die('usage: sanitize-export.js <patterns.json> <in> <out> [...] | <patterns.json> --assert-tree <dir>');
  }
  const pat = loadPatterns(patternsFile);

  if (rest[0] === '--assert-tree') {
    if (!rest[1]) die('--assert-tree needs a directory');
    return assertTree(rest[1], pat);
  }

  if (rest.length % 2 !== 0) die('inputs and outputs must be given in pairs');
  const reports = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (path.resolve(rest[i]) === path.resolve(rest[i + 1])) die('input and output are the same file: ' + rest[i]);
    reports.push(sanitizeOne(rest[i], rest[i + 1], pat));
  }

  for (const r of reports) {
    if (fs.existsSync(r.output)) r.problems.push('output already exists; refusing to overwrite');
  }

  let failed = false;
  for (const r of reports) {
    const { text, ...shown } = r;
    console.log(JSON.stringify(shown, null, 2));
    if (r.problems.length) failed = true;
  }

  if (failed) die('ASSERTION FAIL - nothing written');

  for (const r of reports) {
    fs.mkdirSync(path.dirname(r.output), { recursive: true });
    fs.writeFileSync(r.output, r.text, { encoding: 'utf8', flag: 'wx' });
  }
  console.log(`\nASSERTION PASS - wrote ${reports.length} file(s)`);
}

main();
