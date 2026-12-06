// Daily Vercel Cron: rebuild static blog pages after WordPress publishes or updates posts.
export default async function handler(req, res) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!process.env.CRON_SECRET || bearer !== process.env.CRON_SECRET) {
    res.status(401).json({ message: 'Unauthorized' });
    return;
  }

  const wpBase = (process.env.VITE_WP_API_URL || '').replace(/\/+$/, '');
  const deployHook = process.env.VERCEL_DEPLOY_HOOK_URL;
  const siteUrl = (process.env.VITE_SITE_URL || 'https://guidedwealthy.in').replace(/\/+$/, '');
  if (!wpBase || !deployHook) {
    res.status(503).json({
      message: 'VITE_WP_API_URL and VERCEL_DEPLOY_HOOK_URL must be configured',
    });
    return;
  }

  try {
    const sitemapResponse = await fetch(`${siteUrl}/sitemap.xml`, { cache: 'no-store' });
    if (!sitemapResponse.ok) {
      throw new Error(`Could not read the deployed sitemap (${sitemapResponse.status})`);
    }
    const sitemap = await sitemapResponse.text();
    const deployedPosts = new Map();
    for (const match of sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
      const locationMatch = match[1].match(/<loc>([^<]*)<\/loc>/);
      const modifiedMatch = match[1].match(/<lastmod>([^<]*)<\/lastmod>/);
      if (!locationMatch || !modifiedMatch) continue;
      const location = decodeXml(locationMatch[1]);
      const slug = new URL(location).pathname.match(/^\/blog\/([a-z0-9-]+)\/?$/)?.[1];
      if (slug) deployedPosts.set(slug, modifiedMatch[1]);
    }

    const firstResponse = await fetch(
      `${wpBase}/posts?_embed&per_page=100&page=1&status=publish`,
      { headers: { Accept: 'application/json' } },
    );
    if (!firstResponse.ok) {
      throw new Error(`WordPress request failed (${firstResponse.status})`);
    }
    const totalPages = Number(firstResponse.headers.get('X-WP-TotalPages'));
    if (!Number.isInteger(totalPages) || totalPages < 0) {
      throw new Error('WordPress response did not include a valid X-WP-TotalPages header');
    }

    const currentPosts = new Map();
    for (let page = 1; page <= totalPages; page++) {
      const response = page === 1
        ? firstResponse
        : await fetch(
            `${wpBase}/posts?_embed&per_page=100&page=${page}&status=publish`,
            { headers: { Accept: 'application/json' } },
          );
      if (!response.ok) {
        throw new Error(`WordPress request for page ${page} failed (${response.status})`);
      }
      const posts = await response.json();
      for (const post of posts) {
        if (post.status !== 'publish' || !post.slug) continue;
        const modified = post.modified_gmt
          ? `${post.modified_gmt}Z`
          : post.modified || post.date;
        currentPosts.set(post.slug, modified);
      }
    }

    const changed = [...currentPosts].some(([slug, modified]) => {
      const deployedModified = deployedPosts.get(slug);
      return !deployedModified || deployedModified !== modified;
    }) || [...deployedPosts.keys()].some((slug) => !currentPosts.has(slug));

    if (!changed) {
      res.status(200).json({ message: 'Blog is current', publishedPosts: currentPosts.size });
      return;
    }

    const hookUrl = new URL(deployHook);
    if (hookUrl.protocol !== 'https:') {
      throw new Error('VERCEL_DEPLOY_HOOK_URL must use HTTPS');
    }
    const deployResponse = await fetch(hookUrl, { method: 'POST' });
    if (!deployResponse.ok) {
      throw new Error(`Vercel deploy hook failed (${deployResponse.status})`);
    }
    res.status(200).json({
      message: 'Triggered a deployment for WordPress blog changes',
      publishedPosts: currentPosts.size,
    });
  } catch (error) {
    console.error('[rebuild-blog] failed:', error);
    res.status(500).json({ message: 'Could not check or rebuild blog pages' });
  }
}

function decodeXml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}
