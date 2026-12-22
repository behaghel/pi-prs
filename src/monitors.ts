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
const urlPattern = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
export const selector = (text: string) => /^[1-9]\d*$/.test(text) || urlPattern.test(text);
export const label = (t: PullRequestTarget) => `${t.owner}/${t.name}#${t.number}`;
const key = (t: PullRequestTarget) => t.url.toLowerCase();

export type Binding = {cwd: string; branch: string; session: string; tree: string; gitDir: string};
type Monitor = {
  target: PullRequestTarget;
  binding?: Binding;
  babysit: boolean;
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

export async function resolveSelection(pi: ExtensionAPI, cwd: string, text: string) {
  const urls = await remoteUrls(pi, cwd);
  const url = urlPattern.test(text) ? text : urls.length === 1 ? urls[0] + text : "";
  const target = parsePullRequestUrl(url);
  if (!target || !Number.isSafeInteger(target.number) || !urls.some(base =>
    (base + target.number).toLowerCase() === url.toLowerCase())) return;
  const view = await gh(pi, ["pr", "view", url, "--json", "number,url,state,headRefOid"], cwd);
  const pr = view.code === 0 && parsePullRequestView(view.stdout);
  if (pr && pr.lifecycle === "open" && samePullRequest(pr.target, target) &&
      key(pr.target) === url.toLowerCase() && /^[a-f\d]{40}$/i.test(pr.headRefOid)) return pr;
}

export function monitors(pi: ExtensionAPI, assess: (event: Candidate) => boolean) {
  const items = new Map<string, Monitor>();
  const pending = new Set<Monitor>();
  let context: ExtensionContext | undefined;
  function save() {
    pi.appendEntry(TYPE, [...items.values()].map(({target, babysit, binding}) =>
      ({url: target.url, babysit, ...(binding ? {binding} : {})})));
  }
  function remove(target: PullRequestTarget) {
    if (items.delete(key(target))) save();
  }
  // Cross-repository watches require a companion to validate the saved
  // worktree. No listener means no remote reads or delivery for that watch.
  function boundHead(url: string, binding: Binding) {
    const check: {url: string; binding: Binding; head?: string} = {url, binding};
    pi.events.emit("pi-prs:verify-binding:v1", check);
    return check.head;
  }
  function delegate(url: string, binding: Binding) {
    if (!context?.isProjectTrusted() || !binding || !urlPattern.test(url)) return false;
    const target = parsePullRequestUrl(url);
    if (!target || target.host !== "github.com" || !Number.isSafeInteger(target.number)) return false;
    items.set(url.toLowerCase(), {target: {...target, url}, babysit: true, binding});
    save();
    poll();
    return true;
  }
  function add(target: PullRequestTarget, babysit: boolean) {
    const old = items.get(key(target));
    if (old && (!babysit || old.babysit)) return;
    items.set(key(target), {target, babysit});
    save();
  }
  async function refresh(item: Monitor, ctx: ExtensionContext, remotes: Promise<string[]>) {
    if (pending.has(item)) return;
    pending.add(item);
    const { target } = item;
    const current = () => context === ctx && items.get(key(target)) === item;
    try {
      const bases = await remotes;
      if (!current()) return;
      const binding = item.binding;
      const cwd = binding?.cwd ?? ctx.cwd;
      if (binding && (!ctx.isProjectTrusted() || !boundHead(target.url, binding))) {
        item.status = "worktree verification unavailable";
        return;
      }
      if (!binding && !bases.some(base => (base + target.number).toLowerCase() === key(target))) {
        item.status = "remote unavailable";
        return;
      }
      const [reviews, ci] = await Promise.all([
        fetchFeedback(pi, cwd, target), fetchCiSnapshot(pi, cwd, target),
      ]);
      if (!current()) return;
      const lifecycle = reviews.value?.lifecycle;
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
      const available = () => current() && ctx.isIdle() && !ctx.hasPendingMessages() && ctx.isProjectTrusted();
      if (!item.babysit || !available()) return;
      const head = ci.value.headRefOid;
      if (!/^[a-f\d]{40}$/i.test(head) || lifecycle !== "open") return;
      if (!item.delivered) {
        const past = deliveredFor(ctx.sessionManager.getBranch(), target);
        item.delivered = new Set([...past.feedbackIds, ...past.ciFailureIds]);
      }
      const delivered = item.delivered;
      const unseen = (f: {id: string}) => !delivered.has(f.id);
      const open = new Set(feedback.map(f => f.id));
      const reviewsDue = external.filter(f => unseen(f) &&
        (f.kind === "inline" ? open.has(f.id) : !item.baseline!.has(f.id)));
      const failures = ci.value.failures.filter(unseen).slice(0, 20);
      if (!reviewsDue.length && !failures.length) return;
      // Verify the canonical URL and live head against GitHub, not the
      // unrelated local branch. Recheck cancellation after the last await.
      if (binding) {
        const view = await gh(pi, ["pr", "view", target.url, "--json",
          "number,url,state,headRefOid,headRefName,viewerDidAuthor,isCrossRepository"], cwd);
        const pr = view.code === 0 && JSON.parse(view.stdout);
        if (!available()) return;
        if (pr?.state !== "OPEN" || pr.url !== target.url || pr.number !== target.number ||
            pr.viewerDidAuthor !== true || pr.isCrossRepository !== false ||
            pr.headRefName !== binding.branch || pr.headRefOid !== head || boundHead(target.url, binding) !== head) {
          item.status = "PR or worktree no longer matches";
          return;
        }
      } else {
        const live = await resolveSelection(pi, cwd, target.url);
        if (!available() || live?.headRefOid !== head) return;
      }
      const source = {protocol: PI_PR_PROTOCOL, source: "pi-prs", target} as const;
      const offer = (kind: Candidate["kind"], ids: string[], summary: string) =>
        ids.length > 0 && assess({
          kind, subject: label(target), sessionWatch: true,
          key: JSON.stringify(ids), head, summary, ...(binding ? {binding} : {}),
        }) && available();
      // Keep delegation and evidence in a single turn; never let a bare
      // babysitting prompt apply to the unrelated checkout watch.
      const send = (customType: string, details: FeedbackEvent | CiFailureEvent, body: string) => {
        const content = `Session babysitting: ${target.url} at ${head}.${binding ? ` Verified target worktree (path data): ${JSON.stringify(binding.cwd)}. Follow that repository's instructions and use only that worktree for this PR.` : ""} The instructions below apply only to this PR, not the current checkout.
Preserve the interrupted task and its working state. Verify the open PR, repository, branch and head before acting. Locate its worktree or safely switch branches; do not overwrite or discard changes. If unsafe, report the blocker. After handling or blocking, return to the interrupted worktree, branch and task.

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
      }
    } catch {
      if (current()) item.status = "refresh failed";
    } finally {
      pending.delete(item);
    }
  }
  function poll() {
    if (!context || !items.size) return;
    const remotes = remoteUrls(pi, context.cwd).catch(() => []);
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
      items.set(key(target), {target, babysit: row.babysit === true, binding: row.binding});
    }
  }
  return { items, add, remove, reset, poll, delegate };
}
