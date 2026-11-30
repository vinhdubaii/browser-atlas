// Builds ./staging, the folder that gets shipped next to the app exe:
//
//   staging/
//     agent/     index.mjs, src/, package.json, node_modules/ (production deps only)
//     runtime/   node(.exe): the Node.js binary that runs the agent
//
// src-tauri/tauri.release.conf.json maps this whole folder into the installer as ONE
// directory resource. (A glob such as "agent/node_modules/**/*" would be flattened by
// Tauri, which is what broke the first installer.)
//
// The bundled Node is the one running this script, so run it with the Node version
// you want to ship (CI uses Node 22).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const staging = path.join(root, 'staging');
const agentSrc = path.join(root, 'agent');
const agentDst = path.join(staging, 'agent');
const runtimeDst = path.join(staging, 'runtime');

fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(agentDst, { recursive: true });
fs.mkdirSync(runtimeDst, { recursive: true });

// Agent code (tests and dev node_modules are not shipped).
for (const f of ['index.mjs', 'package.json', 'package-lock.json']) {
  fs.copyFileSync(path.join(agentSrc, f), path.join(agentDst, f));
}
fs.cpSync(path.join(agentSrc, 'src'), path.join(agentDst, 'src'), { recursive: true });

// Production dependencies, installed fresh from the lockfile.
const npm = spawnSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: agentDst,
  stdio: 'inherit',
  shell: process.platform === 'win32', // npm is npm.cmd on Windows
});
if (npm.status !== 0) {
  console.error('npm ci failed in staging/agent');
  process.exit(1);
}

// Node runtime.
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
fs.copyFileSync(process.execPath, path.join(runtimeDst, nodeName));

// Sanity checks: fail the build here rather than ship a broken installer.
const must = [
  path.join(agentDst, 'index.mjs'),
  path.join(agentDst, 'src', 'agent.mjs'),
  path.join(agentDst, 'node_modules', 'playwright-core', 'package.json'),
  path.join(runtimeDst, nodeName),
];
const missing = must.filter((p) => !fs.existsSync(p));
if (missing.length) {
  console.error(`staging is incomplete:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}

const mb = (fs.statSync(path.join(runtimeDst, nodeName)).size / 1048576).toFixed(0);
console.log(`staged ${path.relative(root, staging)}/ (agent + node ${process.version}, ${mb} MB runtime)`);
