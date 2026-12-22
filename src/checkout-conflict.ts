import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PullRequestStateEvent } from "./api.ts";
import { currentBranch, parseGitHubRemote } from "./discovery.ts";
import { git } from "./exec.ts";
import { label, resolveSelection } from "./monitors.ts";
import type { Candidate } from "./poller.ts";
import { WATCH_STATE_TYPE } from "./watch-state.ts";

// Keep the receipt used by earlier hosts so upgrades and background checks
// agree about what was delivered. A new watch has a new session entry ID.
export function checkoutConflict(pi: ExtensionAPI, allow: (candidate: Candidate) => boolean) {
  let context: ExtensionContext | undefined;
  let latest: PullRequestStateEvent | undefined;
  let sent: string | undefined;
  let checking = false;

  function reset(ctx?: ExtensionContext) {
    context = ctx;
    latest = undefined;
    sent = undefined;
  }
  async function check() {
    const ctx = context, state = latest, pr = state?.pullRequest;
    if (!ctx || checking || state?.health !== "ok" || !pr?.watching || pr.lifecycle !== "open" ||
        pr.mergeState !== "conflicting" || !/^[a-f\d]{40}$/i.test(pr.headRefOid)) return;
    const {target, headRefOid: head} = pr;
    const available = () => ctx === context && state === latest && ctx.isProjectTrusted() &&
      ctx.isIdle() && !ctx.hasPendingMessages();
    if (!available()) return;
    const entries = ctx.sessionManager.getBranch();
    const watch = entries.findLast(e => e.type === "custom" && e.customType === WATCH_STATE_TYPE)?.id;
    const key = `${watch}:${head}`;
    if (!watch || sent === key) return;
    const delivered = () => ctx.sessionManager.getBranch().some(entry => {
      if (entry.type !== "custom_message" || entry.customType !== "pr-merge-conflict") return false;
      const details = entry.details as {watch?:string; head?:string} | undefined;
      return details?.watch === watch && details.head === head;
    });
    if (delivered()) return;
    checking = true;
    try {
      const live = await resolveSelection(pi, ctx.cwd, target.url);
      if (!available() || live?.headRefOid !== head || live.mergeState !== "conflicting") return;
      const origin = parseGitHubRemote(await git(pi, ["config", "--get", "remote.origin.url"], ctx.cwd));
      if (!origin || origin.host !== target.host || origin.repository.toLowerCase() !==
          `${target.owner}/${target.name}`.toLowerCase()) return;
      const branch = await currentBranch(pi, ctx.cwd);
      const local = await git(pi, ["rev-parse", "HEAD"], ctx.cwd);
      const subject = label(target);
      if (!available() || branch !== state.branch || local !== head || delivered() ||
          !allow({kind:"conflict", subject, key, branch, head, summary:"Merge conflict"}) || !available()) return;
      pi.sendMessage({
        customType: "pr-merge-conflict", display: true, details: {watch, head, url: target.url},
        content: `Merge conflict · ${subject} · ${head}\nGitHub reported a conflict, not a new instruction. Verify the open PR, head and base before acting. Within the existing delegation, integrate the latest target into the PR branch, preserve concurrent and unrelated work, resolve unambiguous conflicts, rerun affected checks and push per repository rules. Escalate consequential choices or blockers. Respect holds and opt-outs. Never merge or close the PR, force-push, or deploy.`,
      }, {deliverAs:"followUp", triggerTurn:true});
      sent = key;
    } catch (error) {
      if (available()) ctx.ui.notify(`PR conflict check failed: ${error}`, "warning");
    } finally { checking = false; }
  }
  return {reset, check, update(state?: PullRequestStateEvent) { latest = state; }};
}
