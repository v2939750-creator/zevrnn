import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import { db, initDatabase, UPLOADS_DIR } from './db';
import { createApiRouter } from './routes';

let initialized = false;

export function createApiApp(): express.Express {
  if (!initialized) {
    initDatabase();
    initialized = true;
  }

  const app = express();
  app.set('trust proxy', 1);

  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  app.use(
    '/uploads',
    express.static(UPLOADS_DIR, {
      setHeaders: (res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
      },
    })
  );

  app.use(
    express.json({
      limit: '6mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  // SEO XML Sitemap & Robots.txt
  app.get('/sitemap.xml', (req, res) => {
    const baseUrl = process.env.APP_URL?.trim() || `${req.protocol}://${req.get('host')}`;
    const staticRoutes = [
      '/',
      '/shop',
      '/new-arrivals',
      '/best-sellers',
      '/collections',
      '/about',
      '/contact',
      '/faqs',
      '/size-guide',
      '/track-order',
      '/privacy-policy',
      '/terms',
      '/shipping-policy',
      '/return-refund-policy',
    ];
    const products = db.prepare("SELECT slug, created_at FROM products WHERE status = 'active'").all() as Array<{
      slug: string;
      created_at: string;
    }>;

    const urls = [
      ...staticRoutes.map(
        (r) => `  <url><loc>${baseUrl}${r}</loc><changefreq>weekly</changefreq><priority>${r === '/' ? '1.0' : '0.8'}</priority></url>`
      ),
      ...products.map(
        (p) =>
          `  <url><loc>${baseUrl}/product/${encodeURIComponent(p.slug)}</loc><changefreq>daily</changefreq><priority>0.9</priority></url>`
      ),
    ];

    res.setHeader('Content-Type', 'application/xml');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`);
  });

  app.get('/robots.txt', (req, res) => {
    const baseUrl = process.env.APP_URL?.trim() || `${req.protocol}://${req.get('host')}`;
    res.setHeader('Content-Type', 'text/plain');
    res.send(`User-agent: *\nAllow: /\nDisallow: /admin\nSitemap: ${baseUrl}/sitemap.xml\n`);
  });

  app.use('/api', createApiRouter());

  return app;
}
