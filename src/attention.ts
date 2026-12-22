// Portable, read-only boundary for an optional external session launcher.
// No extension runtime, model, UI, scheduler or session writes.
import { execFile } from "node:child_process";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { PullRequestTarget } from "./api.ts";
import { BABYSIT_MESSAGE_TYPE } from "./babysit.ts";
import { parseCiSnapshot } from "./ci.ts";
import { discoverPullRequest, parsePullRequestUrl, parsePullRequestView } from "./discovery.ts";
import { gh, type Executor } from "./exec.ts";
import { fetchFeedback } from "./feedback.ts";
import { deliveredFor, restoreWatch, WATCH_STATE_TYPE } from "./watch-state.ts";

export const attentionProtocol = 1;
type Checkout = { repository?: string; branch: string; head: string; url?: string };
type Watch = {
  target: PullRequestTarget;
  checkout?: Checkout;
  feedbackIds: string[];
  ciFailureIds: string[];
  conflictHead?: string;
  merged: boolean;
};
export type Attention = {version: 1; watches: Watch[]};
type Decision = "ready" | "waiting" | "closed" | "retry";
const githubUrl = /^https:\/\/github\.com\/[a-z\d][a-z\d-]*\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d{0,14}$/i;

/** Capture only the active conversation branch. Call after host eligibility checks. */
export function captureAttention(entries: readonly SessionEntry[], checkout?: Checkout): Attention | undefined {
  const watches = new Map<string, Watch>();
  function add(url: string, primary?: string) {
    if (!githubUrl.test(url)) return;
    const parsed = parsePullRequestUrl(url);
    if (!parsed) return;
    const target = {...parsed, url};
    const watch: Watch = {...deliveredFor(entries, target), merged:false};
    if (primary && checkout) watch.checkout = {branch:checkout.branch, head:checkout.head};
    for (const entry of entries) {
      if (entry.type !== "custom_message") continue;
      const details = entry.details as {url?:string; head?:string; watch?:string} | undefined;
      if (!details) continue;
      if (primary && entry.customType === "pr-merge-conflict" && details.watch === primary)
        watch.conflictHead = details.head;
      if (details.url !== url) continue;
      if (!primary && entry.customType === "pi-prs-merge-conflict") watch.conflictHead = details.head;
      if (entry.customType === "pi-prs-merged") watch.merged = true;
    }
    watches.set(url.toLowerCase(), watch);
  }
  const last = entries.findLast(e => e.type === "custom" && e.customType === "pi-prs-deferred-watches");
  if (last?.type === "custom" && Array.isArray(last.data)) {
    for (const row of last.data) {
      if (row?.babysit !== true || typeof row.url !== "string") continue;
      const pr = parsePullRequestUrl(row.url);
      if (!pr || (row.independent !== true && `${pr.owner}/${pr.name}`.toLowerCase() !== checkout?.repository)) continue;
      add(row.url);
    }
  }
  const primary = restoreWatch(entries);
  const index = entries.findLastIndex(e => e.type === "custom" && e.customType === WATCH_STATE_TYPE);
  if (primary && checkout?.url === primary.target.url && entries[index]?.id && entries.slice(index + 1).some(e =>
    e.type === "custom_message" && e.customType === BABYSIT_MESSAGE_TYPE)) {
    add(primary.target.url, entries[index]!.id);
  }
  return watches.size ? {version:1, watches:[...watches.values()]} : undefined;
}

const run: Executor["exec"] = (command, args, options) => new Promise(resolve => {
  execFile(command, args, {...options, encoding:"utf8"}, (error, stdout, stderr) =>
    resolve({code:error ? -1 : 0, stdout, stderr}));
});

async function inspect(pi: Executor, cwd: string, watch: Watch): Promise<Decision> {
  const {target, checkout} = watch;
  if (!githubUrl.test(target.url)) return "retry";
  const view = await gh(pi, ["pr", "view", target.url, "--json",
    "number,url,state,headRefOid,mergeStateStatus,statusCheckRollup"], cwd);
  if (view.code !== 0) return "retry";
  const pr = parsePullRequestView(view.stdout);
  if (!pr || pr.target.url.toLowerCase() !== target.url.toLowerCase() || pr.target.number !== target.number)
    return "retry";
  if (pr.lifecycle === "closed") return "closed";
  if (!/^[a-f\d]{40}$/i.test(pr.headRefOid)) return "retry";
  if (pr.lifecycle === "merged") return watch.merged ? "closed" : "ready";
  if (checkout && pr.headRefOid !== checkout.head) return "waiting";
  const ci = parseCiSnapshot(view.stdout, target.url);
  if (!ci?.open) return "retry";
  const feedback = (await fetchFeedback(pi, cwd, pr.target)).value;
  if (feedback?.lifecycle !== "open") return "retry";
  const review = feedback.openFeedback.some(f => !watch.feedbackIds.includes(f.id) &&
    (!feedback.viewerLogin || f.author !== feedback.viewerLogin));
  const failed = ci.failures.some(f => !watch.ciFailureIds.includes(f.id));
  const conflict = ci.conflicting && watch.conflictHead !== ci.headRefOid;
  if (!review && !failed && !conflict) return "waiting";
  if (checkout) {
    const live = (await discoverPullRequest(pi, cwd, checkout.branch)).pullRequest;
    if (!live || live.target.url !== target.url || live.lifecycle !== "open" || live.headRefOid !== checkout.head)
      return "retry";
    if (!review && !failed && live.mergeState !== "conflicting") return "waiting";
  }
  return "ready";
}

/** One pass. A positive result is a hint to resume, never a delivery receipt. */
export async function checkAttention(ticket: Attention, cwd: string, exec = run): Promise<Decision> {
  if (ticket?.version !== attentionProtocol || !Array.isArray(ticket.watches)) return "retry";
  let result: Decision = "closed";
  for (const watch of ticket.watches) {
    try {
      const decision = await inspect({exec}, cwd, watch);
      if (decision === "ready") return decision;
      if (decision === "retry" || result === "closed") result = decision;
    } catch { result = "retry"; }
  }
  return result;
}
