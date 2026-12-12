// ============================================================================
// OmniFlow — production deploy contract tests (Task 017).
//
// Source-reading convention (readFileSync + assert, vitest node env), same
// style as gates.test.ts. Guards the root-domain deploy artifacts: zero
// leftover /omniflow-web/ subpath hardcodes in deploy-target code, presence
// + required markers on every CF Pages / Vercel / shared artifact, and the
// VITE_SITE_URL injection mechanism.
// ============================================================================

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

/** All files under root/dir (recursive), repo-relative. */
function listFiles(dir: string): string[] {
  return (readdirSync(join(root, dir), { recursive: true }) as string[])
    .filter((rel) => statSync(join(root, dir, rel)).isFile())
    .map((rel) => join(dir, rel));
}

const SUBPATH = '/omniflow-web/';

// ---- A1: zero hardcoded subpath in deploy-target code ---------------------
describe('A1: zero /omniflow-web/ in src + public + index.html', () => {
  it('src/ contains no /omniflow-web/ reference (AC1)', () => {
    expect(listFiles('src').filter((rel) => read(rel).includes(SUBPATH))).toEqual([]);
  });
  it('public/ contains no /omniflow-web/ reference (sw.js comment cleaned)', () => {
    expect(listFiles('public').filter((rel) => read(rel).includes(SUBPATH))).toEqual([]);
  });
  it('index.html contains no /omniflow-web/ reference', () => {
    expect(read('index.html')).not.toContain(SUBPATH);
  });
  it('sw.js keeps the subpath-safe self.location mechanism (not the comment)', () => {
    expect(read('public/sw.js')).toContain('self.location');
  });
});

// ---- A2: Cloudflare Pages artifacts ---------------------------------------
describe('A2: CF Pages _redirects + _headers', () => {
  it('_redirects: SPA catch-all /* -> /index.html 200 + 404 documented', () => {
    const s = read('public/_redirects');
    expect(s).toMatch(/\/\*\s+\/index\.html\s+200/);
    expect(s).toContain('404');
  });
  it('_headers: X-Frame-Options DENY + nosniff + Referrer-Policy + CSP', () => {
    const s = read('public/_headers');
    expect(s).toContain('X-Frame-Options: DENY');
    expect(s).toContain('X-Content-Type-Options: nosniff');
    expect(s).toContain('Referrer-Policy:');
    expect(s).toContain('Content-Security-Policy:');
  });
  it('_headers: /assets/* immutable; /sw.js no-cache; /index.html no-cache', () => {
    const s = read('public/_headers');
    expect(s).toMatch(/\/assets\/\*/);
    expect(s).toContain('immutable');
    expect(s).toMatch(/\/sw\.js/);
    expect(s).toContain('no-cache');
    expect(s).toMatch(/\/index\.html/);
  });
});

// ---- A3: Vercel SPA config --------------------------------------------------
describe('A3: vercel.json', () => {
  it('parses; SPA catch-all rewrite to /index.html', () => {
    const cfg = JSON.parse(read('vercel.json')) as {
      rewrites: { source: string; destination: string }[];
      headers: unknown[];
    };
    expect(
      cfg.rewrites.some((r) => r.source === '/(.*)' && r.destination === '/index.html')
    ).toBe(true);
    expect(Array.isArray(cfg.headers)).toBe(true);
  });
  it('mirrors the _headers security posture', () => {
    const s = read('vercel.json');
    expect(s).toContain('X-Frame-Options');
    expect(s).toContain('nosniff');
    expect(s).toContain('Referrer-Policy');
    expect(s).toContain('Content-Security-Policy');
    expect(s).toContain('immutable');
  });
});

// ---- A4: shared SEO / 404 / favicon artifacts ------------------------------
describe('A4: robots.txt, sitemap.xml, 404.html, favicon.ico', () => {
  it('robots.txt: User-agent allow + build-time Sitemap placeholder', () => {
    const s = read('public/robots.txt');
    expect(s).toContain('User-agent: *');
    expect(s).toContain('Sitemap: %VITE_SITE_URL%/sitemap.xml');
  });
  it('sitemap.xml: valid urlset with build-time canonical placeholder', () => {
    const s = read('public/sitemap.xml');
    expect(s).toContain('<urlset');
    expect(s).toContain('<loc>%VITE_SITE_URL%/</loc>');
  });
  it('404.html: custom page, on-theme dark, links back to app root', () => {
    const s = read('public/404.html');
    expect(s).toContain('<!doctype html>');
    expect(s).toContain('#020617');
    expect(s).toMatch(/href="\.\//);
  });
  it('favicon.ico exists and is non-empty', () => {
    expect(statSync(join(root, 'public/favicon.ico')).size).toBeGreaterThan(0);
  });
});

// ---- A5: index.html SEO head -------------------------------------------------
describe('A5: index.html head (AC4)', () => {
  const html = () => read('index.html');
  it('has static Open Graph tags', () => {
    expect(html()).toContain('<meta property="og:title"');
    expect(html()).toContain('<meta property="og:description"');
    expect(html()).toContain('<meta property="og:type"');
    expect(html()).toContain('<meta property="og:site_name"');
  });
  it('has static Twitter Card tags', () => {
    expect(html()).toContain('<meta name="twitter:card"');
    expect(html()).toContain('<meta name="twitter:title"');
    expect(html()).toContain('<meta name="twitter:description"');
  });
  it('has a standard icon link (favicon.ico)', () => {
    expect(html()).toContain('<link rel="icon" href="favicon.ico" />');
  });
  it('marks the build-injected URL-dependent block (canonical/og:url/og:image/twitter:image)', () => {
    expect(html()).toContain('%SITE_URL_META%');
  });
});

// ---- A6: VITE_SITE_URL injection mechanism -----------------------------------
describe('A6: VITE_SITE_URL build-time injection (vite.config.ts)', () => {
  it('siteMetaPlugin injects canonical + og/twitter absolute URLs, degrades when unset', () => {
    const s = read('vite.config.ts');
    expect(s).toContain('VITE_SITE_URL');
    expect(s).toContain('%SITE_URL_META%');
    expect(s).toContain('rel="canonical"');
    expect(s).toContain('transformIndexHtml');
    expect(s).toContain('closeBundle');
  });
  it('excludes 404.html from the CF Pages publish dir so the _redirects catch-all owns unknown paths', () => {
    // CF Pages precedence quirk: a 404.html in the publish dir shadows the
    // `/* -> /index.html 200` catch-all, turning SPA deep-link refreshes into
    // HTTP 404s. The CF_PAGES=true build must drop it from dist/.
    const s = read('vite.config.ts');
    expect(s).toMatch(/CF_PAGES/);
    expect(s).toMatch(/404\.html/);
    expect(s).toMatch(/rmSync\(resolve\(outDir,\s*'404\.html'\)/);
  });
});

// ---- A7: .env.example -----------------------------------------------------------
describe('A7: .env.example documents all 8 VITE_ vars, placeholders only', () => {
  const vars = [
    'VITE_SUPABASE_URL',
    'VITE_SUPABASE_ANON_KEY',
    'VITE_SUPABASE_REST_URL',
    'VITE_YAHOO_RELAY_URL',
    'VITE_OWNIFLOW_VAULT_TABLE',
    'VITE_OWNIFLOW_TABLES',
    'VITE_ADACODE_RELAY_URL',
    'VITE_SITE_URL',
  ];
  it('contains every VITE_ var name', () => {
    const s = read('.env.example');
    for (const v of vars) expect(s).toContain(v);
  });
  it('uses placeholders, never real secrets', () => {
    const s = read('.env.example');
    expect(s).toContain('YOUR-PROJECT');
    expect(s).not.toMatch(/eyJhbGci/); // no JWT-shaped key material
  });
});

// ---- A8: subpath fallback is documented, not default ---------------------------
describe('A8: GitHub Pages subpath is a documented fallback', () => {
  it('pages.yml keeps PAGES_BASE with fallback documentation', () => {
    const s = read('.github/workflows/pages.yml');
    expect(s).toContain('PAGES_BASE: /omniflow-web/');
    expect(s).toMatch(/fallback|subpath/);
  });
});
