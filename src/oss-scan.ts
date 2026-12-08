import dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';
import { execFileSync } from 'child_process';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN!;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY!;
const CHANNEL_ID = 'C0B05TYPEQH'; // trc1-admin
const MODEL = process.env.OSS_SCAN_MODEL || 'claude-opus-5';

const SCRAP_SYNC_DIR = '/opt/axel/scrap-sync-trc-deploy';
const CAPABILITIES_FILE = process.env.OSS_SCAN_CAPABILITIES || path.join(__dirname, '..', 'oss-scan-capabilities.md');
const LEDGER_FILE = '/var/lib/claude-slack-bridge/oss-scan-ledger.json';

const DRY_RUN = process.argv.includes('--dry-run');

// Filter thresholds. Deliberately blunt — the point is to cut obvious noise
// before spending tokens, not to make the judgment call.
const MIN_STARS = 20;
const MAX_STALE_DAYS = 550; // ~18 months since last push
const SHORTLIST_SIZE = 8; // how many get their README read per lane
const SEARCH_THROTTLE_MS = 2200; // GitHub search API allows 30 req/min authed

// SPDX keys that are unambiguously fine for a commercial SaaS to depend on.
// Everything else — including "" (GitHub could not detect one, which is NOT the
// same as unlicensed; our own foundry-stack is FSL and reports "") — is passed
// to Claude flagged as needing a manual check.
const PERMISSIVE = new Set([
  'mit', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause', 'isc',
  '0bsd', 'unlicense', 'mpl-2.0', 'cc0-1.0',
]);

type Repo = {
  fullName: string;
  description: string;
  stargazersCount: number;
  updatedAt: string;
  license: { key: string; name: string };
  isArchived: boolean;
  isFork: boolean;
  url: string;
  language: string;
};

type LedgerEntry = {
  firstSeen: string;
  stars: number;
  verdict: string;
  reason: string;
  linkedTo?: string[]; // "owner/repo#123" we've already commented on
};
type Ledger = Record<string, LedgerEntry>;

type Verdict = {
  fullName: string;
  verdict: 'surface' | 'skip';
  reason: string;
  whatWeDelete: string;
  note: string;
  matchWorkItem?: { repo: string; number: number };
};

// ---------------------------------------------------------------- plumbing

function loadLedger(): Ledger {
  try {
    return JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function saveLedger(ledger: Ledger): void {
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(ledger, null, 2), { mode: 0o600 });
}

async function postToSlack(text: string): Promise<void> {
  if (DRY_RUN) {
    console.log('\n===== SLACK POST (dry run) =====\n' + text + '\n===== END =====\n');
    return;
  }
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: CHANNEL_ID, text }),
  });
  const body = (await res.json()) as { ok: boolean; error?: string };
  if (!body.ok) throw new Error(`Slack postMessage failed: ${body.error}`);
}

function gh(args: string[], timeout = 30000): string {
  return execFileSync('gh', args, { encoding: 'utf-8', timeout, maxBuffer: 8 * 1024 * 1024 });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ github search

/**
 * Three passes per topic, deduped. None works alone:
 *  - best-match (GitHub's own relevance ranking) is the strongest signal and
 *    the only one that reliably finds the well-maintained mid-size library;
 *  - stars buries that same library under fuzzy 5000-star matches;
 *  - updated returns a firehose of zero-star churn.
 * The ledger stops the overlap from costing more than one judgment per repo.
 */
async function searchRepos(query: string): Promise<Repo[]> {
  const found = new Map<string, Repo>();
  for (const sort of [null, 'stars', 'updated']) {
    try {
      const out = gh([
        'search', 'repos', query,
        ...(sort ? ['--sort', sort] : []),
        '--limit', '20',
        '--json', 'fullName,description,stargazersCount,updatedAt,license,isArchived,isFork,url,language',
      ]);
      for (const r of JSON.parse(out) as Repo[]) found.set(r.fullName, r);
    } catch (e: any) {
      console.error(`  search failed for "${query}" (${sort ?? 'best-match'}): ${e?.message}`);
    }
    await sleep(SEARCH_THROTTLE_MS);
  }
  return [...found.values()];
}

/** Cheap metadata rejects. Returns null if the repo survives. */
function rejectReason(r: Repo): string | null {
  if (r.isArchived) return 'archived';
  if (r.isFork) return 'fork';
  if (r.stargazersCount < MIN_STARS) return `under ${MIN_STARS} stars`;
  const ageDays = (Date.now() - new Date(r.updatedAt).getTime()) / 86400000;
  if (ageDays > MAX_STALE_DAYS) return `no push in ${Math.round(ageDays)} days`;
  return null;
}

function fetchReadme(fullName: string): string {
  try {
    const raw = gh([
      'api', `repos/${fullName}/readme`,
      '-H', 'Accept: application/vnd.github.raw',
    ], 20000);
    return raw.slice(0, 4000);
  } catch {
    return '(README unavailable)';
  }
}

// ------------------------------------------------------------- lane inputs

/** Lane A: hand-seeded list of things we built ourselves. */
function replaceTopics(): { topic: string; query: string }[] {
  const md = fs.readFileSync(CAPABILITIES_FILE, 'utf-8');
  return md
    .split('\n')
    .filter((l) => l.trim().startsWith('- ') && l.includes('→'))
    .map((l) => {
      const [topic, q] = l.replace(/^\s*-\s*/, '').split('→');
      return { topic: topic.trim(), query: q.replace(/`/g, '').trim() };
    })
    .filter((t) => t.query);
}

/** Lane B: roadmap prose + feature-labelled issues, distilled into search topics. */
async function roadmapTopics(): Promise<{ topic: string; query: string }[]> {
  const roadmap = fs.existsSync(path.join(SCRAP_SYNC_DIR, 'ROADMAP.md'))
    ? fs.readFileSync(path.join(SCRAP_SYNC_DIR, 'ROADMAP.md'), 'utf-8').slice(0, 12000)
    : '(no ROADMAP.md)';

  let issues = '(none)';
  for (const repo of ['bitskc/scrap-sync', 'bitskc/recycle-center-axel']) {
    try {
      const out = gh([
        'issue', 'list', '-R', repo, '--state', 'open', '--limit', '60',
        '--json', 'number,title,labels',
      ]);
      const rows = (JSON.parse(out) as any[])
        .filter((i) => i.labels.some((l: any) => ['feature', 'enhancement', 'roadmap', 'idea'].includes(l.name)))
        .map((i) => `#${i.number} ${i.title}`);
      if (rows.length) issues = (issues === '(none)' ? '' : issues + '\n') + rows.join('\n');
    } catch { /* repo unreadable — the other lane still runs */ }
  }

  const topics = await callClaude(
    `Below is the ScrapSync roadmap and the open feature/enhancement issues. Identify up to 8 capabilities we intend to BUILD but have NOT built yet, where a maintained open-source project could plausibly do the work for us.

For each, give a GitHub repo-search query of 2-3 words. GitHub ANDs the terms against name/description/readme, so four or more words reliably returns zero results. Use the words a library author would actually put in their description, not our internal names.

## ROADMAP.md
${roadmap}

## Open feature issues
${issues}`,
    {
      type: 'object',
      properties: {
        topics: {
          type: 'array',
          items: {
            type: 'object',
            properties: { topic: { type: 'string' }, query: { type: 'string' } },
            required: ['topic', 'query'],
            additionalProperties: false,
          },
        },
      },
      required: ['topics'],
      additionalProperties: false,
    },
  );
  return topics.topics ?? [];
}

// ------------------------------------------------------------------ claude

async function callClaude(prompt: string, schema: object, effort = 'high'): Promise<any> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      // Thinking is on by default on Opus 5 and max_tokens caps thinking PLUS
      // output — too low and a long structured verdict truncates into a parse error.
      max_tokens: 16000,
      output_config: { effort, format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as any;
  const text = body.content.find((b: any) => b.type === 'text')?.text ?? '{}';
  return JSON.parse(text);
}

/**
 * Cheap metadata-only pass that picks which candidates are worth reading a
 * README for. Ranking the shortlist by stars instead put a Claude
 * account-rotation CLI and a Swift accessibility wrapper in front of the judge
 * — popularity is not relevance when the query is two fuzzy words.
 */
async function shortlistByRelevance(
  candidates: (Repo & { topic: string })[],
  lane: string,
): Promise<string[]> {
  if (candidates.length <= SHORTLIST_SIZE) return candidates.map((c) => c.fullName);

  const listing = candidates
    .map((c) => `${c.fullName} | ${c.stargazersCount}★ | ${c.language || 'n/a'} | matched: ${c.topic} | ${(c.description || '(no description)').slice(0, 180)}`)
    .join('\n');

  const goal = lane === 'replace'
    ? 'could plausibly replace a hand-rolled implementation of the capability it matched'
    : 'could plausibly deliver a capability we have on the roadmap but have not built';

  const picked = await callClaude(
    `ScrapSync is a commercial multi-tenant SaaS built in TypeScript (Next.js) on Supabase, deployed on Vercel.

Below are GitHub repos found by keyword search. Most are false matches — the queries are two or three words and catch unrelated projects. Pick at most ${SHORTLIST_SIZE} that ${goal}.

Judge on topical relevance to the matched capability, not popularity. A 200-star library that does exactly the thing beats a 5000-star project that merely shares a word. Prefer things we could actually consume from TypeScript/Node or call over HTTP; a Rust crate, a Swift macOS app, or a standalone Java server cannot be linked into our stack — drop those now rather than spending a README on them. Pick fewer than ${SHORTLIST_SIZE} if fewer are plausible. Return exact fullName strings.

${listing}`,
    {
      type: 'object',
      properties: { keep: { type: 'array', items: { type: 'string' } } },
      required: ['keep'],
      additionalProperties: false,
    },
    'low',
  );

  const valid = new Set(candidates.map((c) => c.fullName));
  return (picked.keep ?? []).filter((n: string) => valid.has(n)).slice(0, SHORTLIST_SIZE);
}

/** Open issues and PRs, so a finding can be linked to the work it relates to. */
function openWorkItems(): { repo: string; number: number; title: string; kind: string }[] {
  const items: { repo: string; number: number; title: string; kind: string }[] = [];
  for (const repo of ['bitskc/scrap-sync', 'bitskc/recycle-center-axel']) {
    for (const [cmd, kind] of [['issue', 'issue'], ['pr', 'PR']]) {
      try {
        const out = gh([cmd, 'list', '-R', repo, '--state', 'open', '--limit', '150', '--json', 'number,title']);
        for (const i of JSON.parse(out) as any[]) {
          items.push({ repo, number: i.number, title: i.title, kind });
        }
      } catch { /* one repo unreadable shouldn't kill the scan */ }
    }
  }
  return items;
}

/** Comment the repo link onto the issue/PR it relates to, once. */
function postLinkback(v: Verdict, r: Repo, ledger: Ledger): string | null {
  const m = v.matchWorkItem;
  if (!m?.repo || !m.number) return null;

  const tag = `${m.repo}#${m.number}`;
  const already = ledger[v.fullName]?.linkedTo ?? [];
  if (already.includes(tag)) return null;

  const body = [
    `🔎 **Possibly relevant open-source project** — surfaced by the daily OSS scan.`,
    ``,
    `**[${v.fullName}](${r.url})** — ${r.stargazersCount}★ · ${r.license.key || '⚠️ no license detected — needs a manual check'} · last push ${r.updatedAt.slice(0, 10)}`,
    ``,
    `**Why it may help here:** ${v.reason}`,
    `**What it could cover:** ${v.whatWeDelete}`,
    ...(v.note ? [`**Caveat:** ${v.note}`] : []),
    ``,
    `_Posted automatically for discoverability when this gets picked up. No action implied — nobody has evaluated this beyond the scan._`,
  ].join('\n');

  if (DRY_RUN) {
    console.log(`\n----- WOULD COMMENT ON ${tag} -----\n${body}\n----- END -----\n`);
    return tag;
  }
  try {
    // `gh issue comment` works on PRs too — a PR is an issue to the API.
    gh(['issue', 'comment', String(m.number), '-R', m.repo, '--body', body]);
  } catch (e: any) {
    console.error(`  linkback failed for ${tag}: ${e?.message}`);
    return null;
  }
  // Record and persist immediately. The comment is already on GitHub; if
  // anything downstream throws before the end of the lane, an unsaved ledger
  // would make tomorrow's run post the same comment again.
  const entry = ledger[v.fullName] ?? { firstSeen: new Date().toISOString().slice(0, 10), stars: r.stargazersCount, verdict: 'surface', reason: v.reason };
  ledger[v.fullName] = { ...entry, linkedTo: [...already, tag] };
  saveLedger(ledger);
  console.log(`  linked ${v.fullName} -> ${tag}`);
  return tag;
}

const LANE_BRIEF: Record<string, string> = {
  replace: `Each candidate below was found by searching for a capability we currently maintain OURSELVES, hand-rolled. Your job is to decide whether adopting it would let us DELETE code we own.

Verdict "surface" ONLY if you can name the specific thing we would delete and the library is clearly better maintained than a hand-rolled version — more carriers/formats/edge cases covered, real test suites, active maintainers. A library that merely does the same thing is not worth a migration; say skip.`,

  roadmap: `Each candidate below was found by searching for a capability on our roadmap that we have NOT built yet. Your job is to decide whether it would save us meaningful build time.

Verdict "surface" ONLY if it covers a substantial part of the feature rather than a thin slice we would write in an afternoon. For this lane, "what we delete" means "what we don't have to build".`,
};

async function judge(
  lane: string,
  candidates: (Repo & { topic: string; readme: string })[],
  workItems: { repo: string; number: number; title: string; kind: string }[],
): Promise<Verdict[]> {
  const brief = candidates
    .map((c) => `### ${c.fullName}
- matched capability: ${c.topic}
- ${c.stargazersCount} stars, ${c.language || 'n/a'}, last push ${c.updatedAt.slice(0, 10)}
- license: ${c.license.key || '(none detected — NOT the same as unlicensed; needs a manual check)'}${PERMISSIVE.has(c.license.key) ? ' [permissive]' : ' [NEEDS REVIEW]'}
- ${c.description || '(no description)'}
- README (truncated):
${c.readme}`)
    .join('\n\n');

  return (
    await callClaude(
      `You are triaging open-source projects for ScrapSync — a commercial multi-tenant SaaS (Next.js/TypeScript + Supabase) for recycling-centre repairs, parts, and operations. It is closed-source and hosted.

${LANE_BRIEF[lane]}

Be hard to impress. A quiet day where everything is "skip" is a good outcome; a day where we adopt something we didn't need is not. Most candidates should be skipped.

LICENSING: We are a hosted commercial SaaS. Permissive (MIT/Apache-2.0/BSD/ISC/MPL-2.0) is fine. AGPL is a genuine blocker — skip it unless the value is data or a spec we can reference rather than code we would link. A license marked NEEDS REVIEW must be called out as unresolved in your note; never assume "no license detected" means public domain.

For every candidate return a verdict. For "surface", "whatWeDelete" must name the specific file, module, or unbuilt feature. If you cannot name one, the verdict is "skip".

LINKING TO OUR WORK: For surfaced candidates only, check the open issues and PRs below. If one is about the same problem, set matchWorkItem to its repo and number — we will comment the link there so it is discoverable when that work gets picked up. Require a genuine subject-matter overlap, not a shared word; a comment on an unrelated issue is worse than no comment. Omit matchWorkItem when nothing genuinely matches, and never set it on a skipped candidate.

## Open issues and PRs
${workItems.map((w) => `${w.repo}#${w.number} (${w.kind}) ${w.title}`).join('\n') || '(none)'}

## Candidates
${brief}`,
      {
        type: 'object',
        properties: {
          verdicts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                fullName: { type: 'string' },
                verdict: { type: 'string', enum: ['surface', 'skip'] },
                reason: { type: 'string', description: 'One sentence. Why it does or does not earn attention.' },
                whatWeDelete: { type: 'string', description: 'The specific file/module/unbuilt feature this replaces. Empty string if skipped.' },
                note: { type: 'string', description: 'For surfaced items: the caveat that matters most — licensing, maturity, migration cost. Empty if skipped.' },
                matchWorkItem: {
                  type: 'object',
                  description: 'The open issue/PR this genuinely relates to. Omit entirely if none.',
                  properties: {
                    repo: { type: 'string', description: 'e.g. bitskc/scrap-sync' },
                    number: { type: 'integer' },
                  },
                  required: ['repo', 'number'],
                  additionalProperties: false,
                },
              },
              required: ['fullName', 'verdict', 'reason', 'whatWeDelete', 'note'],
              additionalProperties: false,
            },
          },
        },
        required: ['verdicts'],
        additionalProperties: false,
      },
    )
  ).verdicts ?? [];
}

// -------------------------------------------------------------------- lane

async function runLane(
  lane: string,
  heading: string,
  topics: { topic: string; query: string }[],
  ledger: Ledger,
  workItems: { repo: string; number: number; title: string; kind: string }[],
): Promise<string> {
  const today = new Date().toISOString().slice(0, 10);
  const seen = new Map<string, Repo & { topic: string }>();
  let rejected = 0;
  let alreadyKnown = 0;

  for (const { topic, query } of topics) {
    const repos = await searchRepos(query);
    for (const r of repos) {
      if (seen.has(r.fullName)) continue;

      const reject = rejectReason(r);
      if (reject) {
        rejected++;
        ledger[r.fullName] ??= { firstSeen: today, stars: r.stargazersCount, verdict: 'filtered', reason: reject };
        continue;
      }

      // Already judged. Only resurface on material change: a 50% star jump.
      const prior = ledger[r.fullName];
      if (prior && r.stargazersCount < prior.stars * 1.5) {
        alreadyKnown++;
        continue;
      }

      seen.set(r.fullName, { ...r, topic });
    }
  }

  console.log(`[${lane}] ${topics.length} topics -> ${seen.size} new candidates (${rejected} filtered, ${alreadyKnown} already judged)`);

  if (seen.size === 0) {
    return `${heading}\nNothing new. Searched ${topics.length} topics; ${alreadyKnown} repos already judged, ${rejected} filtered on metadata.`;
  }

  // Two-tier: cheap relevance pass picks what's worth a README, then the
  // expensive judgment runs only on those. Anything not shortlisted stays
  // unledgered so it gets another shot tomorrow rather than vanishing silently.
  const candidates = [...seen.values()].sort((a, b) => b.stargazersCount - a.stargazersCount);
  const keep = new Set(await shortlistByRelevance(candidates.slice(0, 80), lane));
  const shortlist = candidates.filter((c) => keep.has(c.fullName));
  const overflow = candidates.length - shortlist.length;
  console.log(`[${lane}] shortlisted ${shortlist.length}: ${[...keep].join(', ') || '(none)'}`);

  if (shortlist.length === 0) {
    return `${heading}\nNothing relevant. Screened ${candidates.length} new repos; none were on-topic enough to read.\n\n_Searched ${topics.length} topics · ${rejected} filtered on metadata · ${alreadyKnown} already judged._`;
  }

  const withReadmes = shortlist.map((c) => ({ ...c, readme: fetchReadme(c.fullName) }));
  const verdicts = await judge(lane, withReadmes, workItems);

  const surfaced = verdicts.filter((v) => v.verdict === 'surface');
  const lines = [heading];

  if (surfaced.length === 0) {
    lines.push(`Nothing worth your time. Read ${withReadmes.length} candidates in depth; none named something we could drop.`);
  } else {
    for (const v of surfaced) {
      const r = seen.get(v.fullName)!;
      const lic = r.license.key || 'no license detected';
      const linked = postLinkback(v, r, ledger);
      lines.push(
        `\n*<${r.url}|${v.fullName}>* — ${r.stargazersCount}★ · ${lic}${PERMISSIVE.has(r.license.key) ? '' : ' ⚠️'} · last push ${r.updatedAt.slice(0, 10)}`,
        `> *What we'd drop:* ${v.whatWeDelete}`,
        `> ${v.reason}`,
        ...(v.note ? [`> _${v.note}_`] : []),
        ...(linked ? [`> 🔗 Linked on ${linked}`] : []),
      );
    }
  }

  // Ledger last, so a crash mid-lane doesn't mark repos judged that weren't.
  for (const v of verdicts) {
    const repo = seen.get(v.fullName);
    ledger[v.fullName] = {
      ...ledger[v.fullName],
      firstSeen: ledger[v.fullName]?.firstSeen ?? today,
      stars: repo?.stargazersCount ?? 0,
      verdict: v.verdict,
      reason: v.reason,
    };
  }

  const skipped = verdicts.length - surfaced.length;
  lines.push(
    `\n_Searched ${topics.length} topics · ${rejected} filtered on metadata · ${alreadyKnown} already judged · ${skipped} reviewed and skipped${overflow ? ` · ${overflow} queued for tomorrow` : ''}._`,
  );
  return lines.join('\n');
}

// -------------------------------------------------------------------- main

async function main(): Promise<void> {
  const date = new Date().toLocaleDateString('en-US', {
    timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric',
  });
  const ledger = loadLedger();
  const workItems = openWorkItems();
  console.log(`${workItems.length} open issues/PRs available for linkback`);

  // Sequential, not parallel: both lanes share one GitHub search rate limit.
  const replace = await runLane(
    'replace',
    `♻️ *OSS Scan — Replace What We Built* · ${date}`,
    replaceTopics(),
    ledger,
    workItems,
  );
  await postToSlack(replace);
  saveLedger(ledger); // checkpoint — lane B failing shouldn't lose lane A's state

  const roadmap = await runLane(
    'roadmap',
    `🧭 *OSS Scan — Roadmap Coverage* · ${date}`,
    await roadmapTopics(),
    ledger,
    workItems,
  );
  await postToSlack(roadmap);

  saveLedger(ledger);
  console.log(`ledger: ${Object.keys(ledger).length} repos tracked`);
}

main().catch(async (e) => {
  console.error(e);
  await postToSlack(`⚠️ *OSS Scan failed* — ${e?.message ?? e}`).catch(() => {});
  process.exit(1);
});
