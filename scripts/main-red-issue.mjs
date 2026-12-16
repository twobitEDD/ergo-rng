#!/usr/bin/env node
/**
 * Keeps one `main-red` issue in step with CI on main (seven chats merge here in parallel):
 *   red   → open it (or comment on the open one) naming the commit and the run
 *   green → comment and close it
 * Env from the workflow: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, RUN_URL.
 * MAIN_RED_DRY_RUN=1 prints the requests instead of sending writes.
 */

const mode = process.argv[2];
const repo = process.env.GITHUB_REPOSITORY ?? 'twobitEDD/ergo-rng';
const sha = process.env.GITHUB_SHA ?? '';
const runUrl = process.env.RUN_URL ?? '';
const dryRun = process.env.MAIN_RED_DRY_RUN === '1';
const LABEL = 'main-red';

async function gh(path, method = 'GET', body) {
   if (dryRun && method !== 'GET') {
      console.log(`dry-run: ${method} ${path} ${body ? JSON.stringify(body).slice(0, 400) : ''}`);
      return null;
   }
   const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
         authorization: `Bearer ${process.env.GH_TOKEN}`,
         accept: 'application/vnd.github+json',
         'user-agent': 'ergo-main-red',
         ...(body ? { 'content-type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
   });
   if (!res.ok && !(method === 'POST' && path === '/labels' && res.status === 422)) {
      throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
   }
   return res.status === 204 ? null : res.json();
}

async function commitLine() {
   if (!sha) return 'unknown commit';
   try {
      const commit = await gh(`/commits/${sha}`);
      const title = commit?.commit?.message?.split('\n')[0] ?? '';
      return `\`${sha.slice(0, 8)}\` ${title}`;
   } catch {
      return `\`${sha.slice(0, 8)}\``;
   }
}

async function main() {
   if (mode !== 'red' && mode !== 'green') throw new Error('usage: main-red-issue.mjs red|green');
   const open = (await gh(`/issues?state=open&labels=${LABEL}&per_page=5`)) ?? [];
   const issue = open[0];
   const line = await commitLine();

   if (mode === 'green') {
      if (!issue) return console.log('main is green, no open main-red issue');
      await gh(`/issues/${issue.number}/comments`, 'POST', { body: `Green again at ${line}. ${runUrl}` });
      await gh(`/issues/${issue.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
      return console.log(`closed #${issue.number}`);
   }

   if (issue) {
      await gh(`/issues/${issue.number}/comments`, 'POST', { body: `Still red at ${line}. ${runUrl}` });
      return console.log(`commented on #${issue.number}`);
   }
   await gh('/labels', 'POST', { name: LABEL, color: 'b60205', description: 'CI on main is failing' });
   const created = await gh('/issues', 'POST', {
      title: `main is red: ${line.replace(/`/g, '')}`.slice(0, 200),
      labels: [LABEL],
      body: [
         `CI failed on main at ${line}.`,
         '',
         `Run: ${runUrl}`,
         '',
         'Until this closes, PRs fail for reasons that are not theirs. The chat whose merge broke it fixes it first;',
         'everyone else rebases after the fix lands. Usually two PRs that were each green merged together',
         '(for example one bumps a version another one hard-codes). This issue closes itself on the next green main.'
      ].join('\n')
   });
   console.log(created ? `opened #${created.number}` : 'dry-run: would open an issue');
}

main().catch((err) => {
   // Never turn a red run into a confusing second failure; the run is already red.
   console.error(`main-red-issue: ${err.message}`);
});
