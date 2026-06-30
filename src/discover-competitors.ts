/**
 * Discover top organic competitors for a domain via the SEMrush API.
 *
 * Calls the SEMrush `domain_organic_organic` endpoint (Organic Competitors
 * report), filters out brand-adjacent domains and general-internet noise,
 * and prints a ranked table to stdout. Optionally writes a CSV with a
 * `selected` flag that you can edit before downstream analysis.
 *
 * Note: results are based on ORGANIC (non-paid) traffic data. Expect some
 * noise from high-traffic generalist sites even after relevance filtering.
 *
 * Usage:
 *   npx tsx src/discover-competitors.ts --domain airindiaexpress.in --country in
 *   npx tsx src/discover-competitors.ts --domain homedepot.com --country us --write
 *   npx tsx src/discover-competitors.ts --domain okta.com --brand-filter okta --top 8 --write
 *
 * Flags:
 *   --domain <d>           target domain                      (required)
 *   --country <c>          SEMrush database code              (default: us)
 *                          common codes: us, uk, in, au, ca, de, fr, sg
 *   --limit <N>            fetch top N results from API       (default: 50)
 *   --sort {np_desc|cr_desc}  ranking field                   (default: np_desc)
 *                          np_desc = by common keywords (overlap)
 *                          cr_desc = by SEMrush relevance score
 *   --brand-filter "a;b"   semicolon-separated substrings to
 *                          drop from results (e.g. brand variants)
 *   --min-relevance <f>    drop competitors below this Cr score (default: 0.01)
 *   --top <N>              mark top N as selected=Y in CSV   (default: 5)
 *   --output <path>        write CSV to this path            (requires --write)
 *   --write                persist results to CSV            (default: off)
 */

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = resolve(__dirname, '../.env');
const API_BASE = 'https://api.semrush.com/';

// Columns requested from SEMrush:
//   Dn — Domain (competitor)
//   Cr — Competitor Relevance Score (0..1+)
//   Np — Common Keywords (overlap with target domain)
//   Or — Organic Keywords (competitor's total)
//   Ot — Organic Traffic (estimated monthly visits)
//   Oc — Organic Cost (estimated $ value of organic traffic)
//   Ad — Adwords Keywords (paid keyword count)
const COLUMNS = 'Dn,Cr,Np,Or,Ot,Oc,Ad';

interface CompetitorRow {
  domain: string;
  relevance: number;
  commonKeywords: number;
  organicKeywords: number;
  organicTraffic: number;
  organicCost: number;
  adwordsKeywords: number;
}

interface Args {
  domain: string;
  country: string;
  limit: number;
  sort: 'np_desc' | 'cr_desc';
  brandFilter: string[];
  minRelevance: number;
  top: number;
  output: string | null;
  write: boolean;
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
    console.error('Example: npx tsx src/discover-competitors.ts --domain airindiaexpress.in --country in');
    process.exit(1);
  }
  const sortRaw = opt('--sort', 'np_desc')!;
  const filterRaw = opt('--brand-filter', '')!;
  return {
    domain,
    country: opt('--country', 'us')!,
    limit: parseInt(opt('--limit', '50')!, 10),
    sort: sortRaw === 'cr_desc' ? 'cr_desc' : 'np_desc',
    brandFilter: filterRaw
      ? filterRaw.split(';').map(s => s.trim().toLowerCase()).filter(Boolean)
      : [],
    minRelevance: parseFloat(opt('--min-relevance', '0.01')!),
    top: parseInt(opt('--top', '5')!, 10),
    output: opt('--output'),
    write: a.includes('--write'),
  };
}

function loadApiKey(): string {
  let text: string;
  try {
    text = readFileSync(ENV_PATH, 'utf-8');
  } catch {
    const fromEnv = process.env.SEMRUSH_API_KEY;
    if (fromEnv) return fromEnv.trim();
    throw new Error(`No .env file found at ${ENV_PATH} and SEMRUSH_API_KEY not set in environment`);
  }
  const fromEnvVar = process.env.SEMRUSH_API_KEY;
  if (fromEnvVar) return fromEnvVar.trim();
  const m = text.match(/^SEMRUSH_API_KEY=(.+)$/m);
  if (!m) throw new Error('SEMRUSH_API_KEY not found in .env');
  return m[1].trim();
}

function buildUrl(apiKey: string, args: Args): string {
  const params = new URLSearchParams({
    type: 'domain_organic_organic',
    key: apiKey,
    database: args.country,
    domain: args.domain,
    display_limit: String(args.limit),
    display_sort: args.sort,
    export_columns: COLUMNS,
    export_escape: '0',
  });
  return `${API_BASE}?${params.toString()}`;
}

function parseResponse(text: string): CompetitorRow[] {
  if (text.startsWith('ERROR')) throw new Error(text.split('\n')[0]);
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].split(';');
  const idx = {
    domain: header.indexOf('Domain'),
    relevance: header.indexOf('Competitor Relevance'),
    common: header.indexOf('Common Keywords'),
    organic: header.indexOf('Organic Keywords'),
    traffic: header.indexOf('Organic Traffic'),
    cost: header.indexOf('Organic Cost'),
    adwords: header.indexOf('Adwords Keywords'),
  };
  const rows: CompetitorRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(';');
    if (!c[idx.domain]) continue;
    rows.push({
      domain: c[idx.domain],
      relevance: parseFloat(c[idx.relevance]) || 0,
      commonKeywords: parseInt(c[idx.common], 10) || 0,
      organicKeywords: parseInt(c[idx.organic], 10) || 0,
      organicTraffic: parseInt(c[idx.traffic], 10) || 0,
      organicCost: parseFloat(c[idx.cost]) || 0,
      adwordsKeywords: parseInt(c[idx.adwords], 10) || 0,
    });
  }
  return rows;
}

// Drop competitors whose domain contains any of the brand filter terms.
// Useful to remove brand-variant domains (e.g. coxhealth.com when mining cox.com).
function filterBrandedDomains(rows: CompetitorRow[], brandTerms: string[]): CompetitorRow[] {
  if (brandTerms.length === 0) return rows;
  return rows.filter(r => !brandTerms.some(t => r.domain.toLowerCase().includes(t)));
}

// Drop general-internet aggregators (reddit, youtube, etc.) by relevance threshold.
// SEMrush's Cr score is ~0 for sites that rank on millions of unrelated keywords;
// vertical competitors land around 0.01–0.20.
function filterByRelevance(rows: CompetitorRow[], minRelevance: number): CompetitorRow[] {
  if (minRelevance <= 0) return rows;
  return rows.filter(r => r.relevance >= minRelevance);
}

function formatTable(target: string, country: string, rows: CompetitorRow[]): string {
  if (rows.length === 0) return '(no competitors returned)';
  const fmtInt = (n: number) => n.toLocaleString();
  const fmtDol = (n: number) => `$${Math.round(n).toLocaleString()}`;
  const fmtRel = (n: number) => n.toFixed(3);

  const cols: Array<[string, (r: CompetitorRow, i: number) => string]> = [
    ['#', (_r, i) => String(i + 1)],
    ['domain', r => r.domain],
    ['relevance', r => fmtRel(r.relevance)],
    ['common_kw', r => fmtInt(r.commonKeywords)],
    ['organic_kw', r => fmtInt(r.organicKeywords)],
    ['traffic', r => fmtInt(r.organicTraffic)],
    ['organic_$', r => fmtDol(r.organicCost)],
    ['ads_kw', r => fmtInt(r.adwordsKeywords)],
  ];

  const header = cols.map(([h]) => h);
  const body = rows.map((r, i) => cols.map(([, f]) => f(r, i)));
  const widths = header.map((h, col) =>
    Math.max(h.length, ...body.map(row => row[col].length))
  );
  const fmtRow = (row: string[]) =>
    row.map((cell, i) => cell.padEnd(widths[i])).join('  ');

  return [
    `target: ${target}  database: ${country}  results: ${rows.length}`,
    '',
    fmtRow(header),
    fmtRow(widths.map(w => '-'.repeat(w))),
    ...body.map(fmtRow),
  ].join('\n');
}

function writeCsv(rows: CompetitorRow[], topN: number, outputPath: string): void {
  mkdirSync(dirname(outputPath), { recursive: true });
  const discoveredAt = new Date().toISOString();
  const header = [
    'domain', 'selected', 'relevance', 'common_keywords',
    'organic_keywords', 'organic_traffic', 'organic_cost',
    'adwords_keywords', 'discovered_at',
  ].join(',');
  const lines = rows.map((r, i) =>
    [
      r.domain,
      i < topN ? 'Y' : 'N',
      r.relevance.toFixed(4),
      r.commonKeywords,
      r.organicKeywords,
      r.organicTraffic,
      r.organicCost.toFixed(2),
      r.adwordsKeywords,
      discoveredAt,
    ].join(',')
  );
  writeFileSync(outputPath, header + '\n' + lines.join('\n') + '\n', 'utf-8');
}

async function main(): Promise<void> {
  const args = parseArgs();
  const apiKey = loadApiKey();

  const brandNote = args.brandFilter.length > 0
    ? ` brand_filter=[${args.brandFilter.join(', ')}]`
    : '';
  console.log(
    `fetching organic competitors for ${args.domain} [${args.country}], top ${args.limit}, sort=${args.sort}${brandNote}...`
  );

  const url = buildUrl(apiKey, args);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SEMrush ${res.status}: ${await res.text()}`);
  const text = await res.text();

  if (text.startsWith('ERROR 50')) {
    console.log('(no competitors found — ERROR 50 NOTHING FOUND)');
    console.log('Try a different --country code or check the domain is indexed by SEMrush.');
    return;
  }

  const rawRows = parseResponse(text);
  const afterBrand = filterBrandedDomains(rawRows, args.brandFilter);
  const rows = filterByRelevance(afterBrand, args.minRelevance);

  const droppedBrand = rawRows.length - afterBrand.length;
  const droppedRel = afterBrand.length - rows.length;

  console.log();
  console.log(formatTable(args.domain, args.country, rows));

  const notes: string[] = [];
  if (droppedBrand > 0) notes.push(`${droppedBrand} brand-adjacent`);
  if (droppedRel > 0) notes.push(`${droppedRel} below Cr ${args.minRelevance}`);
  if (notes.length > 0) console.log(`\n(filtered out ${notes.join(', ')})`);

  if (args.write) {
    const outputPath = args.output
      ?? join(process.cwd(), 'output', `${args.domain}-competitors.csv`);
    writeCsv(rows, args.top, outputPath);
    const selected = Math.min(args.top, rows.length);
    console.log(`\nwrote ${outputPath}`);
    console.log(`  ${rows.length} candidates total, top ${selected} marked selected=Y`);
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
