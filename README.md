# semrush-competitor-miner

Discover top organic competitors for any domain using the SEMrush API. Given a domain and country, returns a ranked list of competing domains with traffic and relevance metrics.

> **Note:** Results are based on **organic (non-paid) traffic** data. High-traffic generalist sites (e.g. YouTube, Reddit) are filtered out automatically by the relevance threshold, but some noise may remain — use the `--min-relevance` flag to tighten if needed.

---

## Setup

**Requirements:** Node.js 18+

```bash
# 1. Clone and install
git clone https://github.com/sumbhati_adobe/mdsr-business-context
cd semrush-competitor-miner
npm install

# 2. Add your SEMrush API key
cp .env.example .env
# Edit .env and set: SEMRUSH_API_KEY=your_key_here
```

You can also set the key as an environment variable: `export SEMRUSH_API_KEY=your_key_here`

---

## Usage

```bash
npx tsx src/discover-competitors.ts --domain <domain> --country <country_code>
```

### Examples

```bash
# Air India (India database)
npx tsx src/discover-competitors.ts --domain airindia.com --country in

# Home Depot (US) — save top 5 to CSV
npx tsx src/discover-competitors.ts --domain homedepot.com --country us --write

# Okta — filter out brand variants, mark top 8 as selected
npx tsx src/discover-competitors.ts --domain okta.com --country us --brand-filter okta --top 8 --write

# Save to a specific path
npx tsx src/discover-competitors.ts --domain airindia.com --country in --write --output ./results/airindia-competitors.csv
```

### All flags

| Flag | Default | Description |
|------|---------|-------------|
| `--domain <d>` | *(required)* | Target domain to analyse |
| `--country <c>` | `us` | SEMrush database code (see below) |
| `--limit <N>` | `50` | How many results to fetch from the API |
| `--sort np_desc\|cr_desc` | `np_desc` | Sort by common keywords (`np_desc`) or relevance score (`cr_desc`) |
| `--brand-filter "a;b"` | off | Semicolon-separated substrings — drops competitors whose domain contains these terms |
| `--min-relevance <f>` | `0.01` | Drop competitors below this SEMrush relevance score (Cr). Filters out YouTube, Reddit, etc. |
| `--top <N>` | `5` | Mark top N competitors as `selected=Y` in the output CSV |
| `--output <path>` | `output/<domain>-competitors.csv` | Custom output path (only used with `--write`) |
| `--write` | off | Save results to a CSV file |

### Country codes

| Code | Country |
|------|---------|
| `us` | United States |
| `uk` | United Kingdom |
| `in` | India |
| `au` | Australia |
| `ca` | Canada |
| `de` | Germany |
| `fr` | France |
| `sg` | Singapore |

Full list: https://www.semrush.com/kb/1020-api-databases

---

## Output

### Console (always)

```
target: airindia.com  database: in  results: 23

#   domain                relevance  common_kw  organic_kw  traffic      organic_$    ads_kw
--  --------------------  ---------  ---------  ----------  -----------  -----------  ------
1   indigo.in             0.312      48234      1823456     92834729     45123456     8234
2   spicejet.com          0.289      39821      ...
...
```

### CSV (with `--write`)

```
domain,selected,relevance,common_keywords,organic_keywords,organic_traffic,organic_cost,adwords_keywords,discovered_at
indigo.in,Y,0.3120,48234,1823456,92834729,45123456.00,8234,2026-06-30T10:00:00.000Z
spicejet.com,Y,0.2890,...
```

The `selected` column is `Y` for the top N competitors and `N` for the rest. You can edit this manually before passing the CSV to downstream analysis.

---

## Column definitions

| Column | Description |
|--------|-------------|
| `relevance` | SEMrush Competitor Relevance Score (Cr) — higher = more topically similar |
| `common_keywords` | Number of keywords both domains rank for organically |
| `organic_keywords` | Total organic keywords the competitor ranks for |
| `organic_traffic` | Estimated monthly organic visits (SEMrush estimate) |
| `organic_cost` | Estimated monthly $ value of the competitor's organic traffic |
| `adwords_keywords` | Number of paid search keywords |
