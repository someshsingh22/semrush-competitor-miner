/**
 * Find URL-level organic competitors for a domain via the SEMrush API.
 *
 * Pipeline:
 *   1. domain_organic     → top URLs for the target domain (by traffic)
 *   2. url_organic        → top keywords each URL ranks for
 *   3. phrase_organic     → for each keyword, which competitor domains/URLs also rank?
 *
 * Outputs:
 *   output/<domain>-url-competitors.csv   — flat: url, keyword, competitor_domain, competitor_url, position
 *   output/<domain>-url-competitor-report.html  — self-contained per-URL tables
 *
 * Usage:
 *   npx tsx src/find-url-competitors.ts --domain airindia.com --country in
 *   npx tsx src/find-url-competitors.ts --domain airindia.com --country in --top-urls 30 --top-kws 10
 *
 * Flags:
 *   --domain <d>         target domain                         (required)
 *   --country <c>        SEMrush database code                 (default: us)
 *   --top-urls <N>       how many top URLs to analyse          (default: 20)
 *   --top-kws <N>        top N keywords per URL by volume      (default: 15)
 *   --top-competitors <N> top N competing domains per keyword  (default: 10)
 *   --output-dir <path>  where to write output files           (default: ./output)
 *   --no-html            skip HTML report generation
 */

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = resolve(__dirname, '../.env');
const API_BASE = 'https://api.semrush.com/';
const INTER_REQUEST_DELAY_MS = 350; // polite delay between API calls

// Generic high-traffic aggregators that are never useful URL-level competitors
const GENERIC_DOMAINS = new Set([
  'en.wikipedia.org', 'www.wikipedia.org', 'wikipedia.org',
  'www.reddit.com', 'reddit.com',
  'www.youtube.com', 'youtube.com',
  'www.facebook.com', 'facebook.com',
  'www.instagram.com', 'instagram.com',
  'www.twitter.com', 'twitter.com', 'x.com',
  'www.linkedin.com', 'linkedin.com',
  'www.quora.com', 'quora.com',
  'www.google.com', 'google.com',
  'www.tiktok.com', 'tiktok.com',
  'www.pinterest.com', 'pinterest.com',
]);

interface Args {
  domain: string;
  country: string;
  topUrls: number;
  topKws: number;
  topCompetitors: number;
  outputDir: string;
  noHtml: boolean;
}

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const opt = (flag: string, dflt: string | null = null): string | null => {
    const i = a.indexOf(flag);
    return i !== -1 && a[i + 1] ? a[i + 1] : dflt;
  };
  const domain = opt('--domain');
  if (!domain) {
    console.error('Required: --domain <domain>');
    console.error('Example: npx tsx src/find-url-competitors.ts --domain airindia.com --country in');
    process.exit(1);
  }
  return {
    domain,
    country: opt('--country', 'us')!,
    topUrls: parseInt(opt('--top-urls', '20')!, 10),
    topKws: parseInt(opt('--top-kws', '15')!, 10),
    topCompetitors: parseInt(opt('--top-competitors', '10')!, 10),
    outputDir: opt('--output-dir', join(process.cwd(), 'output'))!,
    noHtml: a.includes('--no-html'),
  };
}

function loadApiKey(): string {
  const fromEnv = process.env.SEMRUSH_API_KEY;
  if (fromEnv) return fromEnv.trim();
  try {
    const text = readFileSync(ENV_PATH, 'utf-8');
    const m = text.match(/^SEMRUSH_API_KEY=(.+)$/m);
    if (m) return m[1].trim();
  } catch { /* fall through */ }
  throw new Error(`SEMRUSH_API_KEY not set. Add it to .env or set the environment variable.`);
}

async function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function semrushGet(params: Record<string, string>): Promise<string> {
  const url = `${API_BASE}?` + new URLSearchParams(params).toString();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SEMrush HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const text = await res.text();
  if (text.startsWith('ERROR 50')) return ''; // nothing found — not a failure
  if (text.startsWith('ERROR')) throw new Error(`SEMrush error: ${text.split('\n')[0]}`);
  return text;
}

function parseSemicolon(text: string): string[][] {
  if (!text.trim()) return [];
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  return lines.slice(1).map(l => l.split(';'));
}

// Step 1 + 2 combined: fetch domain_organic (keyword+URL rows), group by URL.
// This mirrors the original aso-valuation-dashboard approach and works for any URL structure.
async function fetchDomainSnapshot(
  apiKey: string,
  domain: string,
  country: string,
  topUrls: number,
  topKwsPerUrl: number
): Promise<Map<string, Array<{ keyword: string; position: number; volume: number; cpc: number; traffic: number }>>> {
  console.log(`  fetching domain_organic snapshot for ${domain} [${country}] (up to 10k rows)...`);
  const text = await semrushGet({
    type: 'domain_organic',
    key: apiKey,
    database: country,
    domain,
    display_limit: '10000',
    display_sort: 'tr_desc',
    export_columns: 'Ph,Po,Nq,Cp,Ur,Tr',
    export_escape: '0',
  });
  if (!text) return new Map();

  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(';');
  const iPad = header.indexOf('Keyword');
  const iPos = header.indexOf('Position');
  const iVol = header.indexOf('Search Volume');
  const iCpc = header.indexOf('CPC');
  const iUrl = header.indexOf('Url');
  const iTr  = header.indexOf('Traffic');

  // Group by URL, tracking traffic sum per URL for ranking
  const byUrl = new Map<string, {
    traffic: number;
    kws: Array<{ keyword: string; position: number; volume: number; cpc: number; traffic: number }>;
  }>();

  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(';');
    const rawUrl = c[iUrl];
    if (!rawUrl || rawUrl === 'Url') continue;
    const keyword = c[iPad];
    if (!keyword || keyword === 'Keyword') continue;

    // Normalise URL to path (drop protocol/host added by SEMrush)
    let normUrl: string;
    try {
      const u = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
      normUrl = `${u.hostname}${u.pathname}`.replace(/\/$/, '') || rawUrl;
    } catch {
      normUrl = rawUrl;
    }

    const traffic = parseFloat(c[iTr]) || 0;
    const entry = byUrl.get(normUrl) ?? { traffic: 0, kws: [] };
    entry.traffic += traffic;
    entry.kws.push({
      keyword,
      position: parseInt(c[iPos], 10) || 99,
      volume: parseInt(c[iVol], 10) || 0,
      cpc: parseFloat(c[iCpc]) || 0,
      traffic,
    });
    byUrl.set(normUrl, entry);
  }

  // Pick topUrls by traffic, then topKwsPerUrl by volume per URL
  const sorted = Array.from(byUrl.entries())
    .sort((a, b) => b[1].traffic - a[1].traffic)
    .slice(0, topUrls);

  const out = new Map<string, Array<{ keyword: string; position: number; volume: number; cpc: number; traffic: number }>>();
  for (const [url, { kws }] of sorted) {
    const topKws = kws
      .sort((a, b) => b.volume - a.volume)
      .slice(0, topKwsPerUrl);
    out.set(url, topKws);
  }

  console.log(`  ${byUrl.size} unique URLs in snapshot, analysing top ${out.size}`);
  return out;
}

// Step 3: for a keyword, get which domains/URLs also rank
async function fetchPhraseOrganic(
  apiKey: string,
  keyword: string,
  country: string,
  limit: number,
  excludeDomain: string
): Promise<Array<{ domain: string; url: string; position: number }>> {
  const text = await semrushGet({
    type: 'phrase_organic',
    key: apiKey,
    database: country,
    phrase: keyword,
    display_limit: String(limit),
    export_columns: 'Dn,Ur,Po',
    export_escape: '0',
  });
  if (!text) return [];

  const header = text.trim().split(/\r?\n/)[0].split(';');
  const rows = parseSemicolon(text);
  const iDn = header.indexOf('Domain');
  const iUr = header.indexOf('Url');
  const iPo = header.indexOf('Position');

  const excludeBase = excludeDomain.replace(/^www\./, '');
  return rows
    .filter(c => {
      const d = (c[iDn] ?? '').toLowerCase().trim();
      return d && d !== 'Domain' && !d.includes(excludeBase) && !GENERIC_DOMAINS.has(d);
    })
    .map(c => ({
      domain: (c[iDn] ?? '').toLowerCase().trim(),
      url: c[iUr] ?? '',
      position: parseInt(c[iPo], 10) || 99,
    }));
}

// ─── Data types ──────────────────────────────────────────────────────────────

interface KeywordCompetitors {
  keyword: string;
  volume: number;
  cpc: number;
  custPosition: number;
  competitors: Array<{ domain: string; url: string; position: number }>;
}

interface UrlResult {
  url: string;
  traffic: number;
  keywords: KeywordCompetitors[];
  topCompetitorDomains: Array<{ domain: string; score: number; appearances: number }>;
}

// ─── CSV writer ───────────────────────────────────────────────────────────────

function writeCsv(results: UrlResult[], path: string): void {
  const header = 'customer_url,keyword,search_volume,cpc,customer_position,competitor_domain,competitor_url,competitor_position';
  const lines: string[] = [];
  for (const r of results) {
    for (const kw of r.keywords) {
      if (kw.competitors.length === 0) {
        lines.push([r.url, kw.keyword, kw.volume, kw.cpc.toFixed(2), kw.custPosition, '', '', ''].join(','));
      } else {
        for (const c of kw.competitors) {
          lines.push([
            r.url, `"${kw.keyword}"`, kw.volume, kw.cpc.toFixed(2), kw.custPosition,
            c.domain, `"${c.url}"`, c.position,
          ].join(','));
        }
      }
    }
  }
  writeFileSync(path, header + '\n' + lines.join('\n') + '\n', 'utf-8');
}

// ─── HTML report ─────────────────────────────────────────────────────────────

function renderHtml(domain: string, country: string, results: UrlResult[], generatedAt: string): string {
  const fmtInt = (n: number) => n.toLocaleString('en-US');
  const fmtMoney = (n: number) => n >= 1000 ? `$${(n / 1000).toFixed(1)}K` : `$${n.toFixed(2)}`;

  const urlBlocks = results.map(r => {
    const topDomains = r.topCompetitorDomains.slice(0, 5);

    const kwRows = r.keywords.map(kw => {
      const compCells = kw.competitors.slice(0, 5).map(c =>
        `<span class="comp-chip">${c.domain} <span class="pos">#${c.position}</span></span>`
      ).join(' ');
      return `<tr>
        <td class="mono">${escHtml(kw.keyword)}</td>
        <td class="num">${fmtInt(kw.volume)}</td>
        <td class="num">$${kw.cpc.toFixed(2)}</td>
        <td class="num">#${kw.custPosition}</td>
        <td class="comp-cell">${compCells || '<span class="empty-inline">—</span>'}</td>
      </tr>`;
    }).join('');

    const topDomainBadges = topDomains.map(d =>
      `<span class="domain-badge">${escHtml(d.domain)} <span class="score">${d.appearances}kw</span></span>`
    ).join(' ');

    return `<div class="url-block">
      <div class="url-header">
        <span class="url-path">${escHtml(r.url)}</span>
        <span class="url-meta">~${fmtInt(Math.round(r.traffic))} traffic/mo · ${r.keywords.length} keywords analysed</span>
      </div>
      <div class="top-domains">
        <span class="sub-title">Top competing domains:</span> ${topDomainBadges || '<span class="empty-inline">none found</span>'}
      </div>
      <div class="kw-table-wrap">
        <table class="inner-table">
          <thead><tr>
            <th>Keyword</th><th>Volume</th><th>CPC</th><th>Your rank</th><th>Competitor domains ranking for this keyword</th>
          </tr></thead>
          <tbody>${kwRows}</tbody>
        </table>
      </div>
    </div>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${escHtml(domain)} — URL-level Competitor Report</title>
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;line-height:1.5;color:#1a1a2e;background:#f4f6f9;padding:0}
  header{background:#1a1a2e;color:#fff;padding:20px 32px}
  header h1{font-size:1.25rem;font-weight:600}
  header p{font-size:0.8rem;opacity:0.6;margin-top:3px}
  .note{background:#fff8e1;border-left:4px solid #f59e0b;padding:10px 18px;margin:16px 28px 0;border-radius:4px;font-size:12px;color:#78350f}
  .container{padding:16px 28px 40px}
  .meta{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:16px}
  .meta-card{background:#fff;border-radius:7px;padding:10px 16px;min-width:140px;box-shadow:0 1px 3px rgba(0,0,0,.07)}
  .meta-card .label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280}
  .meta-card .value{font-size:1.2rem;font-weight:700;margin-top:1px}

  .url-block{background:#fff;border-radius:8px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.07);overflow:hidden;border-left:4px solid #6366f1}
  .url-header{display:flex;align-items:baseline;gap:12px;padding:10px 16px;background:#f0f2ff;border-bottom:1px solid #e5e7eb;flex-wrap:wrap}
  .url-path{font-family:monospace;font-size:12px;font-weight:600;color:#1a1a2e;flex:1;word-break:break-all}
  .url-meta{font-size:11px;color:#6b7280;white-space:nowrap}
  .top-domains{padding:8px 16px;background:#fafbff;border-bottom:1px solid #f0f0f0;font-size:12px}
  .sub-title{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:#9ca3af;margin-right:6px}
  .domain-badge{display:inline-flex;align-items:center;gap:3px;background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:600;margin:2px}
  .domain-badge .score{color:#6366f1;font-weight:400}

  .kw-table-wrap{overflow-x:auto}
  .inner-table{width:100%;border-collapse:collapse;font-size:12px}
  .inner-table thead tr{background:#f9fafb}
  .inner-table th{padding:7px 12px;text-align:left;font-weight:600;font-size:11px;color:#6b7280;white-space:nowrap;border-bottom:1px solid #e5e7eb}
  .inner-table td{padding:6px 12px;border-bottom:1px solid #f3f4f6;vertical-align:top}
  .inner-table tbody tr:last-child td{border-bottom:none}
  .inner-table tbody tr:hover td{background:#f8f9ff}
  .mono{font-family:monospace;font-size:11px}
  .num{text-align:right;font-variant-numeric:tabular-nums;color:#374151;white-space:nowrap}
  .comp-cell{font-size:11px}
  .comp-chip{display:inline-flex;align-items:center;gap:2px;background:#f3f4f6;border-radius:10px;padding:2px 7px;margin:1px;color:#374151;font-size:11px}
  .comp-chip .pos{color:#6366f1;font-weight:600}
  .empty-inline{color:#9ca3af;font-style:italic}
  footer{text-align:center;padding:20px;font-size:11px;color:#9ca3af}
</style>
</head>
<body>
<header>
  <h1>${escHtml(domain)} — URL-level Competitor Report</h1>
  <p>Source: SEMrush url_organic + phrase_organic · Database: ${escHtml(country)} · Generated: ${escHtml(generatedAt)}</p>
</header>
<div class="note">
  ⚠️ <strong>Organic traffic only.</strong> Competitors shown are domains ranking for the same keywords as each URL in organic search — not paid. Use keyword volume and CPC to prioritise which keywords matter most.
</div>
<div class="container">
  <div class="meta">
    <div class="meta-card"><div class="label">Domain</div><div class="value">${escHtml(domain)}</div></div>
    <div class="meta-card"><div class="label">Country</div><div class="value">${escHtml(country)}</div></div>
    <div class="meta-card"><div class="label">URLs Analysed</div><div class="value">${results.length}</div></div>
    <div class="meta-card"><div class="label">Total Keywords</div><div class="value">${results.reduce((s, r) => s + r.keywords.length, 0).toLocaleString()}</div></div>
  </div>
  ${urlBlocks}
</div>
<footer>Generated by semrush-competitor-miner · SEMrush url_organic + phrase_organic · Organic data only</footer>
</body>
</html>`;
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs();
  const apiKey = loadApiKey();

  console.log(`\nURL-level competitor mining for ${args.domain} [${args.country}]`);
  console.log(`  top-urls=${args.topUrls}  top-kws=${args.topKws}  top-competitors=${args.topCompetitors}\n`);

  // Step 1+2: get top URLs and their keywords from domain_organic snapshot
  const urlKwMap = await fetchDomainSnapshot(apiKey, args.domain, args.country, args.topUrls, args.topKws);
  if (urlKwMap.size === 0) {
    console.error('No URL/keyword data found. Check domain and country code.');
    process.exit(1);
  }
  console.log(`\nQuerying phrase_organic for competitor URLs...\n`);

  const results: UrlResult[] = [];
  const urlEntries = Array.from(urlKwMap.entries());

  for (let i = 0; i < urlEntries.length; i++) {
    const [url, kwData] = urlEntries[i];
    const traffic = kwData.reduce((s, k) => s + k.traffic, 0);
    console.log(`[${i + 1}/${urlEntries.length}] ${url}  (${kwData.length} kws)`);

    // Step 3: for each keyword, find competing domains/URLs
    const kwCompetitors: KeywordCompetitors[] = [];
    const domainScore = new Map<string, number>();

    for (const kw of kwData) {
      process.stdout.write(`  "${kw.keyword}" (vol=${kw.volume})...`);
      await sleep(INTER_REQUEST_DELAY_MS);
      const comps = await fetchPhraseOrganic(apiKey, kw.keyword, args.country, args.topCompetitors, args.domain);
      process.stdout.write(` ${comps.map(c => c.domain).slice(0, 3).join(', ') || '(none)'}\n`);

      for (const c of comps) {
        domainScore.set(c.domain, (domainScore.get(c.domain) ?? 0) + 1);
      }

      kwCompetitors.push({
        keyword: kw.keyword,
        volume: kw.volume,
        cpc: kw.cpc,
        custPosition: kw.position,
        competitors: comps,
      });
    }

    const topCompetitorDomains = Array.from(domainScore.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([domain, appearances]) => ({ domain, score: appearances, appearances }));

    results.push({ url, traffic, keywords: kwCompetitors, topCompetitorDomains });
    console.log(`  top competitors: ${topCompetitorDomains.slice(0, 5).map(d => d.domain).join(', ')}\n`);
  }

  // Write outputs
  mkdirSync(args.outputDir, { recursive: true });
  const slug = args.domain.replace(/[^a-z0-9.-]/gi, '-');
  const generatedAt = new Date().toISOString().slice(0, 10);

  const csvPath = join(args.outputDir, `${slug}-url-competitors.csv`);
  writeCsv(results, csvPath);
  console.log(`\nCSV written: ${csvPath}`);

  if (!args.noHtml) {
    const htmlPath = join(args.outputDir, `${slug}-url-competitor-report.html`);
    writeFileSync(htmlPath, renderHtml(args.domain, args.country, results, generatedAt), 'utf-8');
    console.log(`HTML written: ${htmlPath}`);
  }

  // Summary
  console.log('\n── Summary ──────────────────────────────────────────────');
  const allDomains = new Map<string, number>();
  for (const r of results) {
    for (const d of r.topCompetitorDomains) {
      allDomains.set(d.domain, (allDomains.get(d.domain) ?? 0) + d.appearances);
    }
  }
  const globalTop = Array.from(allDomains.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10);
  console.log('Top competing domains across all URLs:');
  globalTop.forEach(([d, score], i) => console.log(`  ${i + 1}. ${d}  (${score} keyword appearances)`));
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
