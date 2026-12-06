// Build-time prerenderer.
// Runs AFTER `vite build` (client → dist/) and `vite build --ssr` (→ dist-ssr/).
// For every static route it renders the React tree to an HTML body string,
// injects per-route SEO <head> tags into the built index.html template and
// writes a real static document (e.g. dist/services/index.html) so crawlers —
// including non-JS ones (UC Browser, older WebViews) — receive full content.
// Also emits dist/sitemap.xml from the route table + live WordPress posts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
dotenv.config({ path: path.join(ROOT, '.env') });

const entry = await import(pathToFileURL(path.join(ROOT, 'dist-ssr', 'prerender-entry.js')).href);
const { renderRoute, buildHeadTags, headTagsToString, getAllStaticPaths, SITE_URL } = entry;

// ── Load all published WordPress posts for blog page content + metadata ──
const WP_BASE = (process.env.VITE_WP_API_URL || '').replace(/\/+$/, '');
/** @type {Record<string,any>} */
const blogPosts = {};
let blogPaths = [];
if (!WP_BASE) {
  console.error('[prerender] VITE_WP_API_URL is required to prerender published blog articles');
  process.exit(1);
}
try {
    const pageSize = 100;
    const firstUrl = `${WP_BASE}/posts?_embed&per_page=${pageSize}&page=1&status=publish`;
    const firstResponse = await fetch(firstUrl, { headers: { Accept: 'application/json' } });
    if (!firstResponse.ok) {
      throw new Error(`WordPress request failed (${firstResponse.status})`);
    }
    const totalPages = Number(firstResponse.headers.get('X-WP-TotalPages'));
    if (!Number.isInteger(totalPages) || totalPages < 0) {
      throw new Error('WordPress response did not include a valid X-WP-TotalPages header');
    }

    for (let page = 1; page <= totalPages; page++) {
      const response = page === 1
        ? firstResponse
        : await fetch(`${WP_BASE}/posts?_embed&per_page=${pageSize}&page=${page}&status=publish`, {
            headers: { Accept: 'application/json' },
          });
      if (!response.ok) {
        throw new Error(`WordPress request for page ${page} failed (${response.status})`);
      }
      const posts = await response.json();
      for (const p of posts) {
        if (p.status !== 'publish' || !p.slug) continue;
        const image = p.jetpack_featured_media_url || p._embedded?.['wp:featuredmedia']?.[0]?.source_url;
        if (!p.title?.rendered || !p.date || !p.content?.rendered || !image) {
          throw new Error(`Published WordPress post "${p.slug}" is missing its title, date, article body, or featured image`);
        }
        blogPosts[p.slug] = p;
        blogPaths.push({ path: `/blog/${p.slug}`, lastmod: p.modified_gmt || p.modified || p.date });
      }
    }
    console.log(`[prerender] loaded ${blogPaths.length} published WordPress post(s)`);
  } catch (e) {
    console.error('[prerender] WordPress fetch failed; cannot prerender blog pages:', e.message);
    process.exit(1);
}
// Expose to the (already-imported) seoConfig via the global it reads.
globalThis.__PRERENDER_BLOG_POSTS__ = blogPosts;

// ── Read the built client index.html as our template ──
const templatePath = path.join(DIST, 'index.html');
if (!fs.existsSync(templatePath)) {
  console.error('[prerender] dist/index.html missing — run `vite build` first.');
  process.exit(1);
}
const rawTemplate = fs.readFileSync(templatePath, 'utf8');

// Strip the template's placeholder <title> + description meta so per-route
// tags are the single source of truth (avoids duplicate tags).
function baseTemplate() {
  return rawTemplate
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace(/<meta\s+name=["']description["'][^>]*>/i, '');
}

function buildDocument(routePath, template) {
  const headTags = headTagsToString(buildHeadTags(routePath));
  const blogSlug = routePath.match(/^\/blog\/([a-z0-9-]+)$/)?.[1];
  const blogPost = blogSlug ? blogPosts[blogSlug] : undefined;
  const blogSeoScript = blogPost
    ? `<script>globalThis.__PRERENDER_BLOG_SEO__=${JSON.stringify({ [blogSlug]: {
        title: blogPost.title,
        excerpt: blogPost.excerpt,
        date: blogPost.date,
        date_gmt: blogPost.date_gmt,
        modified: blogPost.modified,
        modified_gmt: blogPost.modified_gmt,
        author: blogPost.author,
        link: blogPost.link,
        jetpack_featured_media_url: blogPost.jetpack_featured_media_url,
        _embedded: {
          author: blogPost._embedded?.author,
          'wp:featuredmedia': blogPost._embedded?.['wp:featuredmedia'],
        },
      } }).replace(/</g, '\\u003c')}</script>`
    : '';
  let bodyHtml = '';
  try {
    bodyHtml = renderRoute(routePath);
  } catch (e) {
    if (/^\/blog\/[^/]+$/.test(routePath)) {
      throw new Error(`[prerender] failed to render blog article ${routePath}: ${e.message}`);
    }
    console.warn(`[prerender] render failed for ${routePath}, writing head-only shell: ${e.message}`);
    bodyHtml = '';
  }
  let html = template.replace('</head>', `    ${headTags}\n    ${blogSeoScript}\n  </head>`);
  html = html.replace(/<div id="root"><\/div>/, `<div id="root">${bodyHtml}</div>`);
  return html;
}

const template = baseTemplate();

// ── Write one static HTML file per route ──
const uniquePaths = new Map();
for (const item of [
  ...getAllStaticPaths().map((p) => ({ path: p, lastmod: null })),
  ...blogPaths,
]) {
  const normalizedPath = item.path.replace(/\/+$/, '') || '/';
  const previous = uniquePaths.get(normalizedPath);
  if (!previous || (item.lastmod && (!previous.lastmod || item.lastmod > previous.lastmod))) {
    uniquePaths.set(normalizedPath, { ...item, path: normalizedPath });
  }
}
const allPaths = [...uniquePaths.values()];

let written = 0;
for (const { path: routePath } of allPaths) {
  const html = buildDocument(routePath, template);
  const clean = routePath.replace(/\/+$/, '') || '/';
  const dir =
    clean === '/'
      ? DIST
      : path.join(DIST, ...clean.split('/').filter(Boolean));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
  written++;
}
console.log(`[prerender] wrote ${written} static HTML document(s)`);

// ── Generate sitemap.xml (excludes noindex pages) ──
function sitemapEntry(routePath, lastmod) {
  const loc = `${SITE_URL}${routePath === '/' ? '/' : routePath}`;
  const timestamp = lastmod && /^\d{4}-\d{2}-\d{2}T/.test(lastmod)
    ? (/Z$|[+-]\d{2}:\d{2}$/.test(lastmod) ? lastmod : `${lastmod}Z`)
    : lastmod?.slice(0, 10);
  const lm = timestamp ? `\n    <lastmod>${escapeXml(timestamp)}</lastmod>` : '';
  return `  <url>\n    <loc>${escapeXml(loc)}</loc>${lm}\n  </url>`;
}

function escapeXml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const { getSeoForPath } = entry;
const sitemapPaths = allPaths.filter((r) => {
  const seo = getSeoForPath(r.path.replace(/\/+$/, '') || '/');
  return !seo || !seo.noindex;
});
const xml =
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapPaths.map((r) => sitemapEntry(r.path, r.lastmod)).join('\n') +
  `\n</urlset>\n`;
fs.writeFileSync(path.join(DIST, 'sitemap.xml'), xml, 'utf8');
console.log(`[prerender] sitemap.xml → ${sitemapPaths.length} URLs`);
