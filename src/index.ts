import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  PI_PR_CI_FAILURE_CHANNEL,
  PI_PR_FEEDBACK_CHANNEL,
  PI_PR_PROTOCOL,
  PI_PR_STATE_CHANNEL,
  type FeedbackEvent,
  type PullRequestTarget,
  isCiFailureEvent,
  isFeedbackEvent,
} from "./api.ts";
import { BABYSIT_MESSAGE_TYPE, BABYSIT_PROMPT } from "./babysit.ts";
import {
  CI_FAILURE_MESSAGE_TYPE,
  formatCiFailureMessage,
  registerCiFailureRenderer,
} from "./ci-message.ts";
import { explicitUrl, label, monitors, resolveSelection, selector } from "./monitors.ts";
import { currentBranch, discoverPullRequest, parseWatchExpectation } from "./discovery.ts";
import { creation } from "./creation.ts";
import { checkoutConflict } from "./checkout-conflict.ts";
import { createFooterPublisher } from "./footer.ts";
import { formatModelMessage } from "./format.ts";
import { loadHtmlConverter } from "./markdown.ts";
import { FEEDBACK_MESSAGE_TYPE, registerFeedbackRenderer } from "./message.ts";
import { type Candidate, createPoller } from "./poller.ts";
import {
  restoreWatch,
  samePullRequest,
  WATCH_STATE_TYPE,
  type WatchState,
} from "./watch-state.ts";

const USAGE = "Usage: /pr watch [--babysit] [number|PR-URL|PR-commit-URL] | /pr list | /pr unwatch [number|PR-URL] | /pr auto [offer|on|off|reset]";

export default async function (pi: ExtensionAPI) {
  await loadHtmlConverter();

  let sessionActive = false;
  let savedTarget: PullRequestTarget | undefined;

  const footer = createFooterPublisher(pi);
  let interrupted = false;
  let prompting = false;
  pi.on("ui_prompt_start", () => { prompting = true; });
  pi.on("ui_prompt_end", () => { prompting = false; });
  pi.on("agent_settled", async event => {
    if (event.aborted) interrupted = true;
    await auto.settle(event.aborted);
    if (!event.aborted && babysitting) await conflict.check();
  });
  pi.on("input", event => { if (event.source === "interactive") interrupted = false; });
  // Optional synchronous veto. The host can assess relevance out of band;
  // the next poll must still find the event and validate its own watch.
  const allow = (candidate: Candidate) => {
    if (prompting || interrupted) return false;
    const request: Candidate & {allowed?: boolean} = {...candidate};
    pi.events.emit("pi:availability:v1", request);
    return request.allowed !== false;
  };
  const deferred = monitors(pi, allow);
  const conflict = checkoutConflict(pi, allow);
  let babysitting = false;
  let revision = 0;
  const auto = creation(pi, () => revision, allow, target => {
    if (savedTarget && samePullRequest(savedTarget, target)) return false;
    deferred.add(target, true, true);
    deferred.poll();
    return true;
  });

  const poller = createPoller({
    pi, allow,
    // Hand off before the primary watch is cleared. The session monitor
    // persists the pending decision and independently verifies the merge.
    onMerged: () => {
      if (sessionActive && savedTarget && babysitting) deferred.add(savedTarget, true);
    },
    onDetach: () => {
      if (sessionActive && savedTarget) deferred.add(savedTarget, babysitting);
    },
    onWatchChange: (target) => {
      if (!sessionActive) return;
      if (!target && !savedTarget) return;
      if (target && savedTarget && samePullRequest(target, savedTarget)) return;
      pi.appendEntry<WatchState>(WATCH_STATE_TYPE, {
        version: 1,
        target: target ?? null,
      });
      savedTarget = target;
      babysitting = false;
      if (target) deferred.remove(target);
    },
    onState: (state) => {
      conflict.update(state);
      pi.events.emit(PI_PR_STATE_CHANNEL, { ...state, additive: true, checkoutConflicts: true });
      if (babysitting) void conflict.check();
      deferred.poll();
      footer.publish(state);
    },
    onCiFailure: (event) => {
      // Outside a session the listener drops events; keep them unseen instead.
      if (!sessionActive) return false;
      pi.events.emit(PI_PR_CI_FAILURE_CHANNEL, event);
      return true;
    },
    onFeedback: (target, feedback) => {
      pi.events.emit(PI_PR_FEEDBACK_CHANNEL, {
        protocol: PI_PR_PROTOCOL,
        source: "pi-prs",
        target,
        feedback,
      } satisfies FeedbackEvent);
    },
  });

  registerFeedbackRenderer(pi);
  registerCiFailureRenderer(pi);

  const stopCiListener = pi.events.on(PI_PR_CI_FAILURE_CHANNEL, (raw) => {
    if (!sessionActive || !isCiFailureEvent(raw) || raw.failures.length === 0)
      return;
    pi.sendMessage(
      {
        customType: CI_FAILURE_MESSAGE_TYPE,
        content: formatCiFailureMessage(raw),
        display: true,
        details: raw,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  // Any extension may publish review feedback on this channel; pi-prs turns it
  // into a follow-up message for the agent.
  const stopFeedbackListener = pi.events.on(PI_PR_FEEDBACK_CHANNEL, (raw) => {
    if (!sessionActive || !isFeedbackEvent(raw) || raw.feedback.length === 0) {
      return;
    }
    pi.sendMessage(
      {
        customType: FEEDBACK_MESSAGE_TYPE,
        content: formatModelMessage(raw.target, raw.feedback),
        display: true,
        details: raw,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  pi.registerCommand("pr", {
    description:
      "Watch pull request feedback and CI failures, optionally with babysitting instructions",
    getArgumentCompletions: (prefix) => {
      const options = [
        {
          value: "watch",
          label: "watch",
          description: "Load review feedback and CI failures, then watch",
        },
        {
          value: "watch --babysit",
          label: "watch --babysit",
          description: "Watch and assess feedback, fix valid findings, reply and resolve",
        },
        { value: "unwatch", label: "unwatch", description: "Stop watching one PR" },
        { value: "list", label: "list", description: "List monitored pull requests" },
        ...["offer", "on", "off", "reset"].map(mode => ({value: `auto ${mode}`, label: `auto ${mode}`,
          description: mode === "reset" ? "Reset global and current session choices to ask" :
            "This session: ask after creation, babysit verified creations, or do nothing"})),
      ];
      const matches = options.filter((option) =>
        option.value.startsWith(prefix),
      );
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      const action = words[0];

      if (action === "auto" && (words.length === 1 || (words.length === 2 && ["offer", "on", "off", "reset"].includes(words[1]!)))) {
        if (words.length === 2) ++revision;
        return auto.configure(words[1], ctx);
      }
      const watches = [...deferred.items.values()];
      if (savedTarget) {
        const state = poller.currentState();
        const pr = state?.pullRequest;
        watches.unshift({ target: savedTarget, babysit: babysitting,
          status: state?.health === "ok" && pr?.watching
            ? `checkout, ${pr.unresolvedThreadCount} unresolved, CI ${pr.ci?.state ?? "unknown"}`
            : state?.health ?? "checking" });
      }
      if (action === "list" && words.length === 1) {
        ctx.ui.notify(watches.map(w => `${label(w.target)} · ${w.babysit ? "babysit" : "watch"} · ${w.status ?? "checking"}`).join("\n") || "No pull request is being watched", "info");
        return;
      }
      if (action === "unwatch" && (words.length === 1 || (words.length === 2 && selector(words[1]!)))) {
        const spec = words[1]?.toLowerCase();
        const matches = watches.filter(({target}) => !spec || String(target.number) === spec || target.url.toLowerCase() === spec);
        if (matches.length > 1 || (spec && !matches.length)) {
          ctx.ui.notify(matches.length ? "Specify one PR number or URL from /pr list" : "That pull request is not watched", "warning");
          return;
        }
        ++revision;
        const selected = matches[0]?.target;
        if (selected && selected !== savedTarget) {
          deferred.remove(selected);
          ctx.ui.notify(`Stopped watching ${label(selected)}`, "info");
          return;
        }
        const stopped = poller.unwatch();
        ctx.ui.notify(
          stopped
            ? "Stopped watching the pull request"
            : "No pull request is being watched",
          "info",
        );
        return;
      }

      const babysit = words[1] === "--babysit";
      const [url, extra] = words.slice(babysit ? 2 : 1);
      let expected = url ? parseWatchExpectation(url) : undefined;
      if (action !== "watch" || extra || (url && !expected && !selector(url))) {
        ctx.ui.notify(USAGE, action ? "warning" : "info");
        return;
      }

      const token = ++revision;
      if (url && !expected) {
        const selected = await resolveSelection(pi, ctx.cwd, url);
        if (token !== revision) return;
        if (!selected) {
          ctx.ui.notify("Cannot verify an open PR. Check GitHub access or use its full GitHub.com URL.", "error");
          return;
        }
        // A full URL is a session target, not a hint for branch discovery.
        // Keep a pre-existing checkout watch on its original delivery path.
        const independent = explicitUrl(url);
        const active = savedTarget && samePullRequest(savedTarget, selected.target);
        let checkout = false;
        if (!independent || active) {
          const branch = await currentBranch(pi, ctx.cwd);
          if (token !== revision) return;
          const current = await discoverPullRequest(pi, ctx.cwd, branch);
          if (token !== revision) return;
          checkout = !!current.pullRequest && samePullRequest(current.pullRequest.target, selected.target);
        }
        if (!checkout) {
          if (active) {
            ctx.ui.notify("Already watching this PR; checkout verification pending", "info");
            return;
          }
          deferred.add(selected.target, babysit, independent);
          deferred.poll();
          const mode = deferred.items.get(selected.target.url.toLowerCase())?.babysit ? "session babysitting" : "notifications only";
          ctx.ui.notify(`Watching ${label(selected.target)}; ${mode}`, "info");
          return;
        }
        expected = selected;
      }
      const result = await poller.watch(
        ctx.cwd,
        babysit
          ? () => {
              babysitting = true;
              // Use the same synchronous enqueue path as feedback. sendUserMessage
              // awaits input hooks before queuing, even while the agent is busy.
              pi.sendMessage(
                {
                  customType: BABYSIT_MESSAGE_TYPE,
                  content: BABYSIT_PROMPT,
                  display: true,
                },
                { deliverAs: "followUp", triggerTurn: true },
              );
            }
          : undefined,
        expected,
      );
      if (!result.ok) {
        ctx.ui.notify(`Cannot watch pull request: ${result.error}`, "error");
        return;
      }
      const target = result.target!;
      ctx.ui.notify(
        `Watching ${target.owner}/${target.name}#${target.number}`,
        "info",
      );
    },
  });

  const startSession = (ctx: ExtensionContext, tree = false) => {
    // Shutdown stops timers, not the persisted watch intent. Rebuild from the
    // active branch on reattachment and tree navigation, without a babysit prompt.
    poller.stop();
    ++revision;
    interrupted = prompting = false;
    conflict.reset(ctx);
    const ready = auto.reset(ctx, tree);
    deferred.reset(ctx);
    const entries = ctx.sessionManager.getBranch();
    const resume = restoreWatch(entries);
    const lastWatch = entries.findLastIndex(e => e.type === "custom" && e.customType === WATCH_STATE_TYPE);
    babysitting = !!resume && entries.slice(lastWatch + 1).some(e => e.type === "custom_message" && e.customType === BABYSIT_MESSAGE_TYPE);
    savedTarget = resume?.target;
    sessionActive = true;
    poller.start(ctx.cwd, resume);
    return ready;
  };
  pi.on("session_start", (_event, ctx) => startSession(ctx));
  pi.on("session_tree", (_event, ctx) => startSession(ctx, true));

  pi.on("session_shutdown", () => {
    sessionActive = false;
    ++revision;
    conflict.reset();
    auto.reset();
    deferred.reset();
    poller.stop();
    footer.clear();
    footer.dispose();
    stopFeedbackListener();
    stopCiListener();
  });
}
