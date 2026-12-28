// Builds dist/ from content/*.json + src/.
//
// BUILD_TARGET:
//   local      (default) base path "", indexable, no CNAME — dev + lighthouse
//   preview    base path "/Website" (the repo's Pages project site), noindex everywhere,
//              no CNAME, proposed pages included — what Alanna reviews before launch
//   production base path "", indexable, writes CNAME, refuses unless every page is approved

import { readFile, writeFile, readdir, mkdir, rm, copyFile, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRenderer } from './lib/template.js';
import sharp from 'sharp';
import { processImages } from './images.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const SRC = path.join(ROOT, 'src');
const CONTENT = path.join(ROOT, 'content');

const TARGETS = {
  local: { base: '', noindex: false, cname: false, requireApproved: false },
  preview: { base: '/Website', noindex: true, cname: false, requireApproved: false },
  production: { base: '', noindex: false, cname: true, requireApproved: true },
};

const FONTS = [400, 500, 700, 800].map((w) => `inter-latin-${w}-normal.woff2`);
const REQUIRED_PAGE_FIELDS = ['route', 'template', 'status', 'title', 'description'];

// Favicon: the P mark alone. It is the first run of opaque columns in the logo; the
// crop stops at the transparent gap before the wordmark.
// The phone number never breaks across lines ("533-" / "3585"). Only visible text in <body>
// is wrapped; attributes, <head>, and <script>/<style> contents are left alone. Spaces next to
// the number become non-breaking, since flex containers (buttons) would drop them. The page
// title is the exception: "Call (928) 533-3585" is wider than a phone at that size, so it may
// break after "Call".
function keepPhoneTogether(html, number) {
  const start = html.indexOf('<body');
  const head = html.slice(0, start);
  const body = html.slice(start).split(/(<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>)/);
  return head + body.map((part, i) => (i % 2 ? part : part.replace(/(<h1\b[^>]*)?>([^<]+)(?=<)/g, (m, h1 = '', text) => {
    const space = h1 ? ' ' : '&nbsp;';
    return h1 + '>' + text.split(number).map((t, j, all) => (j > 0 ? t.replace(/^ /, space) : t)
      .replace(j < all.length - 1 ? / $/ : /(?!)/, space)).join(`<span class="nowrap">${number}</span>`);
  }))).join('');
}

async function makeFavicon(logo, out) {
  if (!existsSync(logo)) return;
  const { data, info } = await sharp(logo).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const colOpaque = (x) => {
    for (let y = 0; y < info.height; y++) if (data[y * info.width + x] > 40) return true;
    return false;
  };
  let x = 0;
  while (x < info.width && !colOpaque(x)) x++;
  while (x < info.width && colOpaque(x)) x++;
  // Two pipelines: sharp's trim() in the same pipeline as extract() sees the uncropped size.
  const mark = await sharp(logo)
    .extract({ left: 0, top: 0, width: Math.min(x + 2, info.width), height: info.height })
    .png()
    .toBuffer();
  await sharp(mark)
    .trim({ threshold: 10 })
    .resize(64, 64, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } })
    .png()
    .toFile(out);
}

// Open Graph image: the logo centered on white, 1200x630.
async function makeOgImage(logo, out) {
  if (!existsSync(logo)) return;
  const mark = await sharp(logo).resize({ width: 960, withoutEnlargement: true }).png().toBuffer();
  await sharp({ create: { width: 1200, height: 630, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } })
    .composite([{ input: mark, gravity: 'center' }])
    .flatten({ background: '#ffffff' })
    .png({ compressionLevel: 9, palette: true, quality: 90 })
    .toFile(out);
}

// Redirect stub for a retired URL: GitHub Pages cannot send 301s, so the page refreshes
// immediately, names the destination as canonical, and stays out of the index and sitemap.
function redirectStub(to, canonical) {
  const esc = (v) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const href = esc(to);
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Redirecting</title>\n<meta name="robots" content="noindex">\n<link rel="canonical" href="${esc(canonical)}">\n<meta http-equiv="refresh" content="0; url=${href}">\n</head>\n<body data-redirect>\n<p><a href="${href}">Continue</a></p>\n</body>\n</html>\n`;
}

const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));

async function loadDir(dir, ext) {
  const out = {};
  if (!existsSync(dir)) return out;
  for (const f of await readdir(dir)) {
    if (f.endsWith(ext)) out[path.basename(f, ext)] = await readFile(path.join(dir, f), 'utf8');
  }
  return out;
}

function outputPath(route) {
  if (route.endsWith('.html')) return path.join(DIST, route);
  return path.join(DIST, route, 'index.html');
}

async function buildCss(base) {
  const parts = await Promise.all(
    ['tokens.css', 'base.css', 'components.css'].map((f) => readFile(path.join(SRC, 'assets/css', f), 'utf8')),
  );
  return parts
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/url\(\//g, `url(${base}/`)
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export async function build(targetName = process.env.BUILD_TARGET || 'local') {
  const target = TARGETS[targetName];
  if (!target) throw new Error(`Unknown BUILD_TARGET "${targetName}"`);
  const { base } = target;

  // Content
  const shared = await readJson(path.join(CONTENT, 'shared.json'));
  // Customer reviews (scripts/reviews.js keeps content/data/reviews.json in sync with Google).
  const reviewsFile = path.join(CONTENT, 'data/reviews.json');
  const reviewsData = existsSync(reviewsFile) ? await readJson(reviewsFile) : { items: [] };
  // The reel scrolls one full set, then a second, inert copy, so the loop is seamless.
  const LONG_REVIEW = 260; // characters; longer quotes are clamped with "Read full review"
  const reviewItems = reviewsData.items.map((r) => {
    if (!r.name?.trim() || !r.text?.trim()) throw new Error(`content/data/reviews.json: review ${r.id} needs a name and text`);
    const rating = Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5 ? r.rating : null;
    return {
      name: r.name.trim(),
      initial: r.name.trim().charAt(0).toUpperCase(),
      paragraphs: r.text.split('\n').map((l) => l.trim()).filter(Boolean),
      long: r.text.length > LONG_REVIEW,
      rating,
      stars: rating ? Array.from({ length: rating }, () => 1) : [],
      clone: false,
    };
  });
  const reviews = {
    count: reviewItems.length,
    loopSeconds: Math.max(30, reviewItems.length * 9),
    loop: [...reviewItems, ...reviewItems.map((r) => ({ ...r, clone: true }))],
  };
  const pages = [];
  for (const f of (await readdir(CONTENT)).filter((f) => f.endsWith('.json') && f !== 'shared.json')) {
    const page = await readJson(path.join(CONTENT, f));
    for (const k of REQUIRED_PAGE_FIELDS) {
      if (!page[k]) throw new Error(`content/${f}: missing "${k}"`);
    }
    if (!['proposed', 'approved'].includes(page.status)) {
      throw new Error(`content/${f}: status must be "proposed" or "approved"`);
    }
    pages.push({ ...page, file: f });
  }

  const routes = new Map();
  for (const p of pages) {
    if (routes.has(p.route)) throw new Error(`Duplicate route ${p.route} (${routes.get(p.route)}, ${p.file})`);
    routes.set(p.route, p.file);
  }

  if (target.requireApproved) {
    const pending = pages.filter((p) => p.status !== 'approved');
    if (pending.length) {
      throw new Error(
        `Production build refused — not approved by Alanna:\n${pending.map((p) => `  ${p.route} (content/${p.file})`).join('\n')}`,
      );
    }
  }

  // Links only render when their page exists, so nav never points at a missing route.
  const exists = (route) => routes.has(route.split('#')[0] || '/');
  const links = (list) => list.filter((l) => exists(l.route));

  // Output
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  const img = await processImages(path.join(SRC, 'assets/img/src'), path.join(DIST, 'assets/img'), `${base}/assets/img`);
  // Alt text lives in content, never in the pipeline. `.belowFold` is the lazy-loaded variant.
  for (const [name, entry] of Object.entries(img)) {
    if (shared.imageAlt?.[name] !== undefined) entry.alt = shared.imageAlt[name];
    entry.lazy = false;
    entry.belowFold = { ...entry, lazy: true };
  }
  await makeFavicon(path.join(SRC, 'assets/img/src/logo.png'), path.join(DIST, 'assets/img/favicon.png'));
  await makeOgImage(path.join(SRC, 'assets/brand/logo-hires.png'), path.join(DIST, 'assets/img/og.png'));
  for (const f of await readdir(path.join(SRC, 'assets/img'))) {
    if (f.endsWith('.svg')) {
      const name = path.basename(f, '.svg');
      await copyFile(path.join(SRC, 'assets/img', f), path.join(DIST, 'assets/img', f));
      img[name] = { svg: `${base}/assets/img/${f}` };
    }
  }

  await mkdir(path.join(DIST, 'assets/fonts'), { recursive: true });
  for (const f of FONTS) {
    await copyFile(path.join(ROOT, 'node_modules/@fontsource/inter/files', f), path.join(DIST, 'assets/fonts', f));
  }
  await cp(path.join(SRC, 'assets/js'), path.join(DIST, 'assets/js'), { recursive: true });
  const css = await buildCss(base);
  const layout = await readFile(path.join(SRC, 'layouts/base.html'), 'utf8');
  const templates = await loadDir(path.join(SRC, 'pages'), '.html');
  const render = createRenderer(await loadDir(path.join(SRC, 'partials'), '.html'));

  // One JSON-LD block per page: the LocalBusiness node first, then the page's breadcrumb
  // and, on service pages, a Service node provided by the business.
  const business = { ...shared.schema };
  if (!business.sameAs?.length) delete business.sameAs;
  const { '@context': context, ...businessNode } = business;
  const pageSchemaFor = (page) => {
    const url = shared.site.url + page.route;
    const graph = [businessNode];
    if (page.route !== '/' && page.route !== '/404.html' && page.breadcrumb) {
      const trail = [{ name: 'Home', url: `${shared.site.url}/` }, ...page.breadcrumb.map((b) => ({ name: b.name, url: shared.site.url + b.route }))];
      graph.push({
        '@type': 'BreadcrumbList',
        itemListElement: trail.map((b, i) => ({ '@type': 'ListItem', position: i + 1, name: b.name, item: b.url })),
      });
    }
    if (page.serviceSchema) {
      graph.push({
        '@type': 'Service',
        '@id': `${url}#service`,
        name: page.serviceSchema.name,
        serviceType: page.serviceSchema.serviceType,
        description: page.description,
        url,
        provider: { '@id': businessNode['@id'] },
        areaServed: businessNode.areaServed,
        hoursAvailable: businessNode.openingHoursSpecification,
      });
    }
    return JSON.stringify({ '@context': context, '@graph': graph }).replace(/</g, '\\u003c');
  };
  const year = new Date().getFullYear();

  // Any content object with "photoId" gets `photo` (the lazy image entry) for {{> picture }}.
  const withPhotos = (value, file) => {
    if (Array.isArray(value)) return value.map((v) => withPhotos(v, file));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = withPhotos(v, file);
    if (value.photoId) {
      const entry = img[value.photoId];
      if (!entry) throw new Error(`content/${file}: no image src/assets/img/src/${value.photoId}.*`);
      out.photo = entry.belowFold;
    }
    return out;
  };

  for (const rawPage of pages) {
    const page = withPhotos(rawPage, rawPage.file);
    const tpl = templates[page.template];
    if (tpl === undefined) throw new Error(`content/${page.file}: no template src/pages/${page.template}.html`);
    const ctx = {
      ...shared,
      page,
      img,
      base,
      year,
      css,
      pageSchema: pageSchemaFor(page),
      reviews,
      noindex: target.noindex,
      canonical: page.route === '/404.html' ? null : shared.site.url + page.route,
      fullTitle: `${page.title} ${shared.site.titleSuffix}`,
      nav: links(shared.nav),
      footerServices: links(shared.footer.services),
      footerAreas: links(shared.footer.areas),
      footerCompany: links(shared.footer.company),
      exists: Object.fromEntries([...routes.keys()].map((r) => [r, true])),
    };
    ctx.body = render(tpl, ctx, `pages/${page.template}`);
    const html = keepPhoneTogether(render(layout, ctx, 'layouts/base'), shared.phone.display);
    const out = outputPath(page.route);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, html);
  }

  // Root files
  const indexable = pages.filter((p) => p.route !== '/404.html');
  const sitemap =
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    indexable.map((p) => `  <url><loc>${shared.site.url}${p.route}</loc></url>`).join('\n') +
    '\n</urlset>\n';
  await writeFile(path.join(DIST, 'sitemap.xml'), sitemap);
  await writeFile(
    path.join(DIST, 'robots.txt'),
    target.noindex ? 'User-agent: *\nDisallow: /\n' : `User-agent: *\nAllow: /\n\nSitemap: ${shared.site.url}/sitemap.xml\n`,
  );
  for (const { from, to } of shared.redirects ?? []) {
    if (routes.has(from)) throw new Error(`shared.json redirects: ${from} is a live page route`);
    if (!routes.has(to.split('?')[0])) throw new Error(`shared.json redirects: ${from} points at missing route ${to}`);
    const out = outputPath(from);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, redirectStub(base + to, shared.site.url + to));
  }
  await copyFile(path.join(CONTENT, 'llms.txt'), path.join(DIST, 'llms.txt'));
  if (target.cname) await writeFile(path.join(DIST, 'CNAME'), new URL(shared.site.url).host + '\n');
  await writeFile(path.join(DIST, '.nojekyll'), '');
  // Read by audit.js; lives outside dist/ so it never deploys.
  await writeFile(path.join(ROOT, '.build-info.json'), JSON.stringify({ target: targetName, base }, null, 2));

  return { target: targetName, pages: pages.map((p) => ({ route: p.route, status: p.status })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  build()
    .then((r) => {
      const proposed = r.pages.filter((p) => p.status !== 'approved').length;
      console.log(`Built ${r.pages.length} pages for ${r.target} → dist/ (${proposed} proposed, ${r.pages.length - proposed} approved)`);
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
