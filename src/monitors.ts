import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_PR_PROTOCOL, type PullRequestTarget, type CiFailureEvent, type FeedbackEvent } from "./api.ts";
import { babysitPrompt } from "./babysit.ts";
import { CI_FAILURE_MESSAGE_TYPE, formatCiFailureMessage } from "./ci-message.ts";
import { FEEDBACK_MESSAGE_TYPE } from "./message.ts";
import { formatModelMessage } from "./format.ts";
import { fetchCiSnapshot } from "./ci.ts";
import { createRepositoryContext, parsePullRequestUrl, parsePullRequestView } from "./discovery.ts";
import { gh, git } from "./exec.ts";
import type { Candidate } from "./poller.ts";
import { fetchFeedback } from "./feedback.ts";
import { deliveredFor, samePullRequest } from "./watch-state.ts";

// Retain the original storage key for existing session delegations.
const TYPE = "pi-prs-deferred-watches";
const CONFLICT = "pi-prs-merge-conflict";
const MERGED = "pi-prs-merged";
const urlPattern = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
export const explicitUrl = (url: string) => /^https:\/\/github\.com\/[a-z\d][a-z\d-]*\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d{0,14}$/i.test(url);
export const selector = (text: string) => /^[1-9]\d*$/.test(text) || urlPattern.test(text);
export const label = (t: PullRequestTarget) => `${t.owner}/${t.name}#${t.number}`;
const key = (t: PullRequestTarget) => t.url.toLowerCase();

type Monitor = {
  target: PullRequestTarget;
  babysit: boolean;
  independent?: boolean;
  conflictHead?: string;
  status?: string;
  fingerprint?: string;
  seen?: Set<string>;
  delivered?: Set<string>;
  baseline?: Set<string>;
};

async function remoteUrls(pi: ExtensionAPI, cwd: string) {
  const remotes = await git(pi, ["config", "--get-regexp", "^remote\\..*\\.url$"], cwd);
  const bases = createRepositoryContext(remotes, "").plan?.baseRepositories ?? [];
  return bases.map(b => `https://${b.host}/${b.owner}/${b.name}/pull/`);
}

export async function resolveSelection(pi: ExtensionAPI, cwd: string, text: string, expected: "open" | "merged" = "open") {
  let url = text;
  const urls = explicitUrl(text) ? undefined : await remoteUrls(pi, cwd);
  if (urls && !urlPattern.test(text)) url = urls.length === 1 ? urls[0] + text : "";
  const target = parsePullRequestUrl(url);
  if (!target || !Number.isSafeInteger(target.number)) return;
  if (urls && !urls.some(base => (base + target.number).toLowerCase() === url.toLowerCase())) return;
  const view = await gh(pi, ["pr", "view", url, "--json", "number,url,state,headRefOid,mergeStateStatus"], cwd);
  const pr = view.code === 0 && parsePullRequestView(view.stdout);
  if (pr && pr.lifecycle === expected && samePullRequest(pr.target, target) &&
      key(pr.target) === url.toLowerCase() && /^[a-f\d]{40}$/i.test(pr.headRefOid)) return pr;
}

export function monitors(pi: ExtensionAPI, assess: (event: Candidate) => boolean) {
  const items = new Map<string, Monitor>();
  const pending = new Set<Monitor>();
  let context: ExtensionContext | undefined;
  function save() {
    pi.appendEntry(TYPE, [...items.values()].map(({target, babysit, independent}) =>
      ({url: target.url, babysit, ...(independent ? {independent: true} : {})})));
  }
  function remove(target: PullRequestTarget) {
    if (items.delete(key(target))) save();
  }
  function add(target: PullRequestTarget, babysit: boolean, independent = false) {
    const old = items.get(key(target));
    if (old && (!babysit || old.babysit) && (!independent || old.independent)) return;
    items.set(key(target), {target, babysit: babysit || !!old?.babysit, independent: independent || old?.independent});
    save();
  }
  async function refresh(item: Monitor, ctx: ExtensionContext, remotes: () => Promise<string[]>) {
    if (pending.has(item)) return;
    pending.add(item);
    const { target } = item;
    const current = () => context === ctx && items.get(key(target)) === item;
    try {
      const bases = item.independent ? undefined : await remotes();
      if (!current()) return;
      if (bases && !bases.some(base => (base + target.number).toLowerCase() === key(target))) {
        item.status = "remote unavailable";
        return;
      }
      const [reviews, ci] = await Promise.all([
        fetchFeedback(pi, ctx.cwd, target), fetchCiSnapshot(pi, ctx.cwd, target, true),
      ]);
      if (!current()) return;
      const lifecycle = reviews.value?.lifecycle;
      const available = () => current() && ctx.isIdle() && !ctx.hasPendingMessages() && ctx.isProjectTrusted();
      if (lifecycle === "merged" && item.babysit) {
        item.status = "merged · reassessment pending";
        // A saved message can outlive the in-memory removal after a restart.
        const delivered = ctx.sessionManager.getBranch().some(entry =>
          entry.type === "custom_message" && entry.customType === MERGED &&
          (entry.details as {url?: string} | undefined)?.url === target.url);
        if (delivered) return remove(target);
        if (!available()) return;
        const live = await resolveSelection(pi, ctx.cwd, target.url, "merged");
        if (!live || !available()) return;
        const head = live.headRefOid;
        if (!assess({kind: "merged", subject: label(target), key: target.url, head,
          sessionWatch: true, summary: "PR merged; reassess existing commitments"}) || !available()) return;
        pi.sendMessage({
          customType: MERGED, display: true, details: {url: target.url, head},
          content: `GitHub reports ${target.url} merged (PR head ${head}). Review babysitting ends here. Merge is not deployment, proof of effectiveness, or new authorization.
Reassess only existing commitments for this PR. Respect later instructions, holds, cancellations and unanswered decisions. Continue agreed work if independent of deployment. If it depends on deployment, check existing evidence and keep or register the agreed follow-up where supported; do not activate or poll. Otherwise wait for operator instructions. Do not invent work or repeat completed steps. Preserve and return to any interrupted assignment.`,
        }, {deliverAs: "followUp", triggerTurn: true});
        if (current()) remove(target);
        return;
      }
      if (lifecycle === "closed" || lifecycle === "merged") {
        remove(target);
        ctx.ui.notify(`${label(target)} ${lifecycle}; stopped watching`, "info");
        return;
      }
      if (!reviews.value || !ci.value?.open) throw Error("No current snapshot");
      const { feedback: all, openFeedback, viewerLogin } = reviews.value;
      const external = all.filter(f => !viewerLogin || f.author !== viewerLogin);
      item.baseline ??= new Set(external.map(f => f.id));
      const fresh = item.seen && external.some(f => !item.seen!.has(f.id));
      item.seen = new Set(external.map(f => f.id));
      const feedback = openFeedback.filter(f => !viewerLogin || f.author !== viewerLogin);
      const fingerprint = JSON.stringify([feedback.map(f => f.id), ci.value.failures.map(f => f.id)]);
      item.status = `${reviews.value.unresolvedThreadCount} unresolved, CI ${ci.value.status?.state ?? "unknown"}`;
      if (fresh || (item.fingerprint !== fingerprint && (feedback.length || ci.value.failures.length))) {
        const reason = fresh ? "new feedback · " : "";
        ctx.ui.notify(`${label(target)} · ${reason}${item.status}`, "info");
      }
      item.fingerprint = fingerprint;
      if (!item.babysit || !available()) return;
      const head = ci.value.headRefOid;
      if (!/^[a-f\d]{40}$/i.test(head) || lifecycle !== "open") return;
      if (!item.delivered) {
        const entries = ctx.sessionManager.getBranch();
        const past = deliveredFor(entries, target);
        for (const entry of entries) {
          if (entry.type !== "custom_message" ||
              (entry.customType !== CONFLICT && entry.customType !== "pr-merge-conflict")) continue;
          const detail = entry.details as {url?: string; head?: string} | undefined;
          if (detail?.url === target.url) item.conflictHead = detail.head;
        }
        item.delivered = new Set([...past.feedbackIds, ...past.ciFailureIds]);
      }
      const delivered = item.delivered;
      const unseen = (f: {id: string}) => !delivered.has(f.id);
      const open = new Set(feedback.map(f => f.id));
      const reviewsDue = external.filter(f => unseen(f) &&
        (f.kind === "inline" ? open.has(f.id) : !item.baseline!.has(f.id)));
      const failures = ci.value.failures.filter(unseen).slice(0, 20);
      const conflict = ci.value.conflicting && item.conflictHead !== head;
      if (!reviewsDue.length && !failures.length && !conflict) return;
      // Verify the canonical URL and live head against GitHub, not the
      // unrelated local branch. Recheck cancellation after the last await.
      const live = await resolveSelection(pi, ctx.cwd, target.url);
      if (!available() || live?.headRefOid !== head) return;
      const source = {protocol: PI_PR_PROTOCOL, source: "pi-prs", target} as const;
      const offer = (kind: Candidate["kind"], ids: string[], summary: string) =>
        ids.length > 0 && assess({
          kind, subject: label(target), sessionWatch: true,
          key: JSON.stringify(ids), head, summary,
        }) && available();
      // Keep delegation and evidence in a single turn; never let a bare
      // babysitting prompt apply to the unrelated checkout watch.
      const send = (customType: string, details: FeedbackEvent | CiFailureEvent | {url: string; head: string}, body: string) => {
        const content = `Session babysitting: ${target.url} at ${head}. The instructions below apply only to this PR, not the current checkout.
Preserve the interrupted task and its working state. Verify the open PR, repository, branch and head before acting. Locate or prepare an appropriate worktree under the target repository's rules. Do not assume the current checkout belongs to it, overwrite changes or discard work. If unsafe, report the blocker. After handling or blocking, return to the interrupted worktree, branch and task.

${babysitPrompt(label(target))}\n\n${body}`;
        pi.sendMessage({customType, details, content, display: true}, {deliverAs: "followUp", triggerTurn: true});
      };
      const summary = reviewsDue.slice(0, 5)
        .map(f => `${f.path ?? ""}: ${f.body.slice(0, 160)}`).join("\n");
      if (offer("review", reviewsDue.map(f => f.id), summary)) {
        send(FEEDBACK_MESSAGE_TYPE, {...source, feedback: reviewsDue}, formatModelMessage(target, reviewsDue));
        for (const f of reviewsDue) delivered.add(f.id);
        return;
      }
      if (offer("ci", failures.map(f => f.id), failures.map(f => f.name).join(", ").slice(0, 1000))) {
        const event = {...source, headRefOid: head, failures};
        send(CI_FAILURE_MESSAGE_TYPE, event, formatCiFailureMessage(event));
        for (const f of failures) delivered.add(f.id);
        return;
      }
      if (conflict && live.mergeState === "conflicting" && offer("conflict", [head], "Merge conflict")) {
        send(CONFLICT, {url: target.url, head},
          "GitHub reports a merge conflict. Verify the current head and base, resolve unambiguous conflicts on the PR branch, test and push per repository rules. Escalate ambiguous choices. Never force-push, merge the PR or deploy.");
        item.conflictHead = head;
      }
    } catch {
      if (current()) item.status = "refresh failed";
    } finally {
      pending.delete(item);
    }
  }
  function poll() {
    if (!context || !items.size) return;
    const cwd = context.cwd;
    let lookup: Promise<string[]> | undefined;
    const remotes = () => lookup ??= remoteUrls(pi, cwd).catch(() => []);
    for (const item of items.values()) void refresh(item, context, remotes);
  }
  function reset(ctx?: ExtensionContext) {
    context = ctx;
    items.clear();
    const last = ctx?.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === TYPE);
    if (last?.type !== "custom" || !Array.isArray(last.data)) return;
    for (const row of last.data) {
      if (typeof row?.url !== "string" || !urlPattern.test(row.url)) continue;
      const parsed = parsePullRequestUrl(row.url);
      if (!parsed || !Number.isSafeInteger(parsed.number)) continue;
      const target = {...parsed, url: row.url};
      // Do not silently broaden older checkout-derived watches on upgrade.
      const independent = row.independent === true && explicitUrl(row.url);
      items.set(key(target), {target, babysit: row.babysit === true, independent});
    }
  }
  return { items, add, remove, reset, poll };
}
