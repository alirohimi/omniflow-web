import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

// Base is env-driven. DEFAULT (root-domain deploys: Cloudflare Pages / Vercel):
// BASE_URL unset -> base '/'. GitHub Pages subpath FALLBACK: pages.yml sets
// BASE_URL=/omniflow-web/ via PAGES_BASE. vite.config.ts reads process.env
// directly, so both paths need no source changes.

// Task 017 — VITE_SITE_URL build-time injection
// Replaces the <!-- %SITE_URL_META% --> marker in index.html with the
// absolute-URL SEO tags when VITE_SITE_URL is set at build time; removes the
// marker (tags omitted, static OG/Twitter tags remain) when unset. Also
// rewrites %VITE_SITE_URL% in the copied public/ files (robots.txt,
// sitemap.xml) in dist after the publicDir copy, degrading to the
// documented example domain when unset. No new dependencies.
function siteMetaPlugin() {
  const site = String(process.env.VITE_SITE_URL || '').trim();
  const FALLBACK = 'https://omniflow.example'; // documented placeholder only
  const urlTags = site
    ? [
        `<link rel="canonical" href="${site}/" />`,
        `<meta property="og:url" content="${site}/" />`,
        `<meta property="og:image" content="${site}/icon-512.png" />`,
        `<meta name="twitter:image" content="${site}/icon-512.png" />`,
      ]
    : [];
  return {
    name: 'omniflow-site-meta',
    transformIndexHtml(html: string) {
      const injection = urlTags.length ? urlTags.join('\n    ') : '';
      return html.replace(
        '<!-- %SITE_URL_META% -->',
        injection ? `<!-- %SITE_URL_META% (build-injected) -->\n    ${injection}` : ''
      );
    },
    closeBundle() {
      // Public files are copied to outDir after generateBundle; rewrite the
      // placeholder in the final dist artifacts. Build runs from repo root.
      const outDir = resolve(process.cwd(), 'dist');
      const effective = site || FALLBACK;
      for (const name of ['sitemap.xml', 'robots.txt']) {
        const p = resolve(outDir, name);
        if (existsSync(p)) {
          writeFileSync(p, readFileSync(p, 'utf8').split('%VITE_SITE_URL%').join(effective));
        }
      }
      // Task 017 (CF Pages SPA routing fix): on Cloudflare Pages a 404.html in
      // the publish dir takes precedence over the `/* -> /index.html 200`
      // catch-all in _redirects, so unknown client paths would serve the
      // custom-404 page (HTTP 404) instead of booting the SPA shell. When the
      // build targets CF Pages (CF_PAGES=true is set by the CF Pages build
      // environment; mirrored locally for wrangler-based deploys), exclude the
      // 404.html from the publish dir so the catch-all owns all unknown paths.
      // Vercel keeps 404.html (its SPA rewrite + custom 404 semantics differ)
      // and the GH Pages subpath fallback is unaffected.
      if (process.env.CF_PAGES === 'true') {
        rmSync(resolve(outDir, '404.html'), { force: true });
      }
    },
  };
}

export default defineConfig({
  base: process.env.BASE_URL || '/',
  plugins: [react(), siteMetaPlugin()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // CI runners are slow: the async vault tests (store-extended, vault-race)
    // use real timers + polling; the default 5s testTimeout can be exceeded on
    // a cold runner even with 10s internal waits. 30s absorbs the slack.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
  build: {
    sourcemap: false,
    target: 'es2020',
  },
});
