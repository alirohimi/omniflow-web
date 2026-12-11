#!/usr/bin/env node
// adacode-relay-supervisor.cjs  (v2)
//
// Keeps the adaCode relay alive and the deployed app pointed at a WORKING
// Cloudflare quick tunnel. Quick tunnels are ephemeral: the URL is only
// valid while cloudflared runs and CHANGES on every (re)start. This
// supervisor:
//
//   1. starts the Node relay (tools/adacode-relay-node.cjs) on :8790
//   2. starts a Cloudflare quick tunnel -> captures the new URL
//   3. writes the URL to public/adacode-relay.json and pushes to GitHub
//      so the deployed app picks it up without a rebuild
//   4. on child exit, restarts the specific child that died (not both)
//   5. waits for the new tunnel URL to be detected before publishing
//
// Usage:  node tools/adacode-relay-supervisor.cjs
//
// Env:
//   RELAY_PORT    (default 8790)
//   CF_BIN        (default: search common locations)
//   GITHUB_TOKEN  (or auto-read from /opt/data/home/.git-credentials)
//   REPO          (default alirohimi/omniflow-web)

'use strict';

const { spawn } = require('node:child_process');
const { accessSync, existsSync } = require('node:fs');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');

const REPO = process.env.REPO || 'alirohimi/omniflow-web';
const REPO_ROOT = process.env.REPO_ROOT || '/opt/data/.gitfresh-omniflow2';
const RELAY_JSON = process.env.RELAY_JSON || path.join(REPO_ROOT, 'public', 'adacode-relay.json');
const CF_BIN =
  process.env.CF_BIN ||
  ['/opt/data/home/.local/bin/cloudflared', '/usr/local/bin/cloudflared'].find((p) => {
    try {
      accessSync(p);
      return true;
    } catch {
      return false;
    }
  }) ||
  'cloudflared';

// ---------- logging ----------
function log(...a) {
  console.log(`[supervisor ${new Date().toISOString()}]`, ...a);
}

// ---------- token ----------
function loadToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const cred = require('node:fs')
      .readFileSync('/opt/data/home/.git-credentials', 'utf8')
      .split('\n')[0]
      .trim();
    const m = cred.match(/^https:\/\/[^:]+:([^@]+)@/);
    if (m) return m[1];
  } catch {}
  throw new Error('No GITHUB_TOKEN and could not read /opt/data/home/.git-credentials');
}

// ---------- git publish ----------
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(' ')} -> ${code}: ${err}`)),
    );
    p.on('error', reject);
  });
}

async function publishRelayJson(newUrl, label) {
  const json = JSON.stringify({ relayUrl: newUrl }, null, 2) + '\n';
  await writeFile(RELAY_JSON, json);
  log(`wrote ${RELAY_JSON} -> ${newUrl}`);

  const token = loadToken();
  // Use git CLI with token in URL.
  await run('git', ['-C', REPO_ROOT, 'add', 'public/adacode-relay.json']);
  const msg = `relay: publish working tunnel ${newUrl}\n\n${label || 'auto-published by supervisor'}`;
  // --allow-empty: if the file hasn't actually changed (e.g. same URL), still commit.
  await run('git', [
    '-C',
    REPO_ROOT,
    'commit',
    '--allow-empty',
    '-m',
    msg,
    'public/adacode-relay.json',
  ]).catch(async () => {
    // If nothing to commit, skip.
  });
  // Rebase on origin/main to avoid non-ff rejection.
  await run('git', ['-C', REPO_ROOT, 'fetch', 'origin', 'main']);
  const ahead = (
    await run('git', ['-C', REPO_ROOT, 'rev-list', '--count', 'origin/main..HEAD'])
  ).trim();
  if (ahead !== '0') {
    await run('git', ['-C', REPO_ROOT, 'rebase', 'origin/main']).catch(() =>
      run('git', ['-C', REPO_ROOT, 'rebase', '--abort']).catch(() => {}),
    );
  }
  await run('git', [
    '-C',
    REPO_ROOT,
    'push',
    `https://x-access-token:${token}@github.com/alirohimi/omniflow-web.git`,
    'HEAD:main',
  ]);
  log(`published ${label || ''} via git push`);
}

// ---------- health probe ----------
async function probeUrl(url) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer adacode-relay-key' },
      body: JSON.stringify({
        model: 'adacode-3.0-flash',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 5,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- main ----------
async function main() {
  let relay = null;
  let cf = null;
  let currentUrl = null;
  let publishedAt = 0; // timestamp of last successful publish

  function killChild(c) {
    if (c && !c.killed) {
      try {
        c.kill('SIGTERM');
      } catch {}
    }
  }

  function startRelay() {
    relay = spawn('node', [path.join(REPO_ROOT, 'tools', 'adacode-relay-node.cjs')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    relay.stdout.on('data', (d) => log('relay:', d.toString().trim()));
    relay.stderr.on('data', (d) => log('relay-err:', d.toString().trim()));
    relay.on('exit', (code) => {
      log(`relay exited code=${code}`);
      relay = null;
      // Wait 3s, restart relay. Do NOT restart the tunnel.
      setTimeout(startRelay, 3000);
    });
  }

  function startTunnel() {
    const seen = new Set();
    cf = spawn(CF_BIN, ['tunnel', '--url', 'http://127.0.0.1:8790'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    const sink = (chunk) => {
      for (const ln of chunk.toString().split('\n')) {
        const m = ln.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m && !seen.has(m[0])) {
          seen.add(m[0]);
          log(`tunnel url detected: ${m[0]}`);
          onTunnelUrl(m[0]);
        }
      }
    };
    cf.stderr.on('data', sink);
    cf.stdout?.on?.('data', sink);
    cf.on('exit', (code) => {
      log(`tunnel exited code=${code}`);
      cf = null;
      // Wait 5s, restart tunnel. Do NOT restart the relay.
      setTimeout(startTunnel, 5000);
    });
  }

  async function onTunnelUrl(url) {
    if (url === currentUrl) return;
    currentUrl = url;
    log(`relaying ${url} -> publishing to deployed app`);
    try {
      await publishRelayJson(url, `tunnel ${url}`);
      publishedAt = Date.now();
      log('publish succeeded');
    } catch (e) {
      log(`publish failed: ${e.message}`);
    }
  }

  log('starting relay + tunnel...');
  startRelay();
  await new Promise((r) => setTimeout(r, 1500));
  startTunnel();

  // Block forever (or until killed).
  await new Promise(() => {});
}

main().catch((e) => {
  log('FATAL', e.message);
  process.exit(1);
});
