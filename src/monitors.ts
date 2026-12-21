import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PullRequestTarget } from "./api.ts";
import { fetchCiSnapshot } from "./ci.ts";
import { createRepositoryContext, parsePullRequestUrl, parsePullRequestView } from "./discovery.ts";
import { gh, git } from "./exec.ts";
import type { Candidate } from "./poller.ts";
import { fetchFeedback } from "./feedback.ts";
import { samePullRequest } from "./watch-state.ts";

// Only the checkout watch may publish footer state, start turns or delegate a wake.
const TYPE = "pi-prs-deferred-watches";
const urlPattern = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
export const selector = (text: string) => /^[1-9]\d*$/.test(text) || urlPattern.test(text);
export const label = (t: PullRequestTarget) => `${t.owner}/${t.name}#${t.number}`;
const key = (t: PullRequestTarget) => t.url.toLowerCase();

type Monitor = {
  target: PullRequestTarget;
  babysit: boolean;
  status?: string;
  fingerprint?: string;
  seen?: Set<string>;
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
    pi.appendEntry(TYPE, [...items.values()].map(({target, babysit}) => ({url: target.url, babysit})));
  }
  function remove(target: PullRequestTarget) {
    if (items.delete(key(target))) save();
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
      if (!bases.some(base => (base + target.number).toLowerCase() === key(target))) {
        item.status = "remote unavailable";
        return;
      }
      const [reviews, ci] = await Promise.all([
        fetchFeedback(pi, ctx.cwd, target), fetchCiSnapshot(pi, ctx.cwd, target),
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
      const fresh = item.seen && external.some(f => !item.seen!.has(f.id));
      item.seen = new Set(external.map(f => f.id));
      const feedback = openFeedback.filter(f => !viewerLogin || f.author !== viewerLogin);
      const fingerprint = JSON.stringify([feedback.map(f => f.id), ci.value.failures.map(f => f.id)]);
      item.status = `${reviews.value.unresolvedThreadCount} unresolved, CI ${ci.value.status?.state ?? "unknown"}`;
      if (fresh || (item.fingerprint !== fingerprint && (feedback.length || ci.value.failures.length))) {
        const reason = fresh ? "new feedback · " : "";
        ctx.ui.notify(`${label(target)} · ${reason}${item.status} · follow-up deferred`, "info");
      }
      // Never promote a different checkout to an actionable watch. Offer
      // current findings for advisory triage only, including after busy work.
      if (item.babysit && feedback.length) assess({
        kind: "review", subject: label(target), observeOnly: true,
        key: JSON.stringify(feedback.map(f => f.id)), head: ci.value.headRefOid,
        summary: feedback.slice(0, 5).map(f => `${f.path ?? ""}: ${f.body.slice(0, 160)}`).join("\n"),
      });
      if (item.babysit && ci.value.failures.length) assess({
        kind: "ci", subject: label(target), observeOnly: true,
        key: JSON.stringify(ci.value.failures.map(f => f.id)), head: ci.value.headRefOid,
        summary: ci.value.failures.map(f => f.name).join(", ").slice(0, 1000),
      });
      item.fingerprint = fingerprint;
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
      items.set(key(target), {target, babysit: row.babysit === true});
    }
  }
  return { items, add, remove, reset, poll };
}
